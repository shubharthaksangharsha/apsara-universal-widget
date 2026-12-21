/**
 * Gemini-Only Stateful Graph Engine (`GraphAutomationRunner`)
 *
 * Implements a LangGraph/OpenMUSE-inspired StateGraph using `@google/genai` only:
 *   Nodes:
 *     perceive     -> captures monitor, open windows, Jev AX/CDP element tree & PNG
 *     reason       -> Gemini 4 Interactions (`computer_use` + Jev ID tools + OS fast actions + `yield_to_user`)
 *     safety_gate  -> pauses for explicit HITL confirmation before risky sends/purchases/deletes
 *     take_control -> pauses mid-thread so the user can manually act (VNC/desktop), then resumes seamlessly
 *     act          -> executes deterministic `jev_*` / `os_fast_action` / Wayland Computer Use actions
 *
 * Every node saves a durable SQLite checkpoint (`GraphCheckpointer`).
 */

const {
  abortableSleep,
  captureScreenshot,
  captureZoomRegion,
  captureThumbnailBase64,
  classifyActionSafety,
  executeDesktopAction,
  extractModelText,
  isTransientApiError,
  summarizeActionArgs,
} = require('./computer-use');
const { DEFAULT_CU_MODEL, getCuEscalationChain } = require('./models');
const { apiKeyPool } = require('./api-key-pool');
const {
  captureJevPerception,
  executeJevAction,
  executeOsFastAction,
  formatJevPromptContext,
} = require('./jev-perception');
const { GraphCheckpointer } = require('./checkpointer');

const GRAPH_SYSTEM_INSTRUCTION = `You are Apsara, a Gemini 4 Stateful Desktop Automation Agent controlling a Linux desktop (Omarchy / Hyprland Wayland).

Prefer the fastest reliable execution path at every node:
1. FAST OS PATH: To open an app, focus an already-open window, switch workspaces, copy text, or open a URL directly, call \`os_fast_action\` instead of clicking through menus!
2. JEV STRUCTURED PATH: When the \`Jev Interactive Elements\` list shows an exact matching element ID (\`J1\`, \`J2\`, ...), prefer \`jev_click\` or \`jev_type\` by \`element_id\` — it uses verified accessibility/DOM coordinates with zero coordinate drift.
3. COMPUTER USE VISION PATH: For canvas UIs, unlabelled icons, scrolling, hotkeys, drag-and-drop, or anything missing from Jev elements, use standard Computer Use actions (\`click\`, \`type\`, \`hotkey\`, \`scroll\`, \`press_key\`, \`wait\`).
4. HUMAN TAKE CONTROL (\`yield_to_user\`): If you hit a login wall, 2FA prompt, OTP, or CAPTCHA that only the human should solve, call \`yield_to_user\` cleanly so the user can take control and hand back when ready.
5. SAFETY GATES: Do NOT pause on normal prep steps. Only emit \`safety_decision\` or pause before irreversible final actions (sending emails/messages, payments, checkouts, destructive deletes).
6. When the goal is complete, respond clearly in concise plain text describing what was accomplished.`;

const GRAPH_CUSTOM_TOOLS = [
  {
    type: 'function',
    name: 'jev_click',
    description: 'Click a structured UI element by its Jev ID (e.g. J1, J2) from the live accessibility/DOM element table.',
    parameters: {
      type: 'object',
      properties: {
        element_id: { type: 'string', description: 'Exact element ID such as J1 or J2.' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        double_click: { type: 'boolean' },
        intent: { type: 'string', description: 'Short explanation of why this click is performed.' },
      },
      required: ['element_id', 'intent'],
    },
  },
  {
    type: 'function',
    name: 'jev_type',
    description: 'Focus a structured Jev input element by element_id, type text cleanly, and optionally press Enter.',
    parameters: {
      type: 'object',
      properties: {
        element_id: { type: 'string', description: 'Exact Jev ID of the input field.' },
        text: { type: 'string' },
        press_enter: { type: 'boolean' },
        intent: { type: 'string' },
      },
      required: ['element_id', 'text', 'intent'],
    },
  },
  {
    type: 'function',
    name: 'os_fast_action',
    description:
      'Execute a fast deterministic Hyprland/Linux OS shortcut without clicking: launch_app, focus_window, switch_workspace, open_url, or set_clipboard.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['launch_app', 'focus_window', 'switch_workspace', 'open_url', 'set_clipboard'],
        },
        target: { type: 'string', description: 'App command/name, window match, workspace number, URL, or clipboard string.' },
        intent: { type: 'string' },
      },
      required: ['action', 'target', 'intent'],
    },
  },
  {
    type: 'function',
    name: 'zoom_region',
    description: 'Capture a high-detail cropped screenshot of a small UI region (normalized 0-999 coords) when tiny icons or text need closer inspection.',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'integer', description: 'Left normalized X (0-999).' },
        y: { type: 'integer', description: 'Top normalized Y (0-999).' },
        width: { type: 'integer', description: 'Normalized width (50-500, default 260).' },
        height: { type: 'integer', description: 'Normalized height (50-500, default 260).' },
        intent: { type: 'string' },
      },
      required: ['x', 'y', 'intent'],
    },
  },
  {
    type: 'function',
    name: 'yield_to_user',
    description: 'Pause automation and grant human Take Control when hitting login, 2FA/OTP, CAPTCHA, or ambiguity.',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'What the human needs to complete before handing back.' },
      },
      required: ['reason'],
    },
  },
];

function summarizeGraphAction(fname, args = {}) {
  if (fname === 'jev_click') return String(args.element_id || '').toUpperCase();
  if (fname === 'jev_type') return `${String(args.element_id || '').toUpperCase()} "${String(args.text || '').slice(0, 28)}"`;
  if (fname === 'os_fast_action') return `${args.action}: ${String(args.target || '').slice(0, 32)}`;
  if (fname === 'yield_to_user') return String(args.reason || 'Take Control').slice(0, 40);
  return summarizeActionArgs(fname, args);
}

class GraphAutomationRunner {
  constructor({
    ai = null,
    getAi = null,
    model = DEFAULT_CU_MODEL,
    maxTurns = 28,
    onEvent,
    dbPath,
    checkpointer = null,
    perceiver = captureJevPerception,
    screenshotter = captureScreenshot,
    thumbnailer = captureThumbnailBase64,
  } = {}) {
    this.ai = ai;
    this.getAi = getAi;
    this.model = model;
    this.lastUsedModel = model;
    this.maxTurns = maxTurns;
    this.onEvent = onEvent || (() => {});
    this.checkpointer = checkpointer || new GraphCheckpointer({ dbPath });
    this._perceiver = perceiver;
    this._screenshotter = screenshotter;
    this._thumbnailer = thumbnailer;

    this.activeTask = null;
    this.pendingGates = new Map();
    this._takeControlWaiter = null;
    this._taskSeq = 0;

    const latest = this.checkpointer.getLatestThread({ includePreview: true });
    if (latest && (latest.status === 'running' || latest.status === 'awaiting_approval')) {
      // Mark interrupted mid-crash daemon runs as stopped cleanly so user can inspect or resume
      this.snapshot = {
        ...latest,
        status: latest.takeControl ? 'take_control' : 'stopped',
        pendingGate: null,
        summary: latest.takeControl
          ? 'Paused in Take Control (ready to Hand Back)'
          : latest.summary || 'Previous run paused when backend restarted.',
      };
      this.checkpointer.saveCheckpoint(latest.threadId, this.snapshot, {
        stepSeq: latest.steps?.length || 0,
        nodeName: this.snapshot.currentNode || 'stopped',
      });
    } else if (latest) {
      this.snapshot = {
        ...latest,
        cuModel: model || latest.cuModel,
        jevCount: 0,
      };
    } else {
      this.snapshot = {
        threadId: null,
        taskId: null,
        goal: '',
        status: 'idle',
        currentNode: 'idle',
        cuModel: model,
        monitor: '',
        width: 0,
        height: 0,
        jevCount: 0,
        takeControl: false,
        takeControlReason: '',
        previousInteractionId: '',
        thought: '',
        summary: '',
        error: null,
        steps: [],
        pendingGate: null,
        previewBase64: null,
      };
    }
  }

  _emit(evt) {
    this._applyEventToSnapshot(evt);
    this.onEvent(evt);
  }

  _applyEventToSnapshot(evt) {
    const s = this.snapshot;
    if (evt.type === 'cu_started') {
      this.snapshot = {
        threadId: evt.threadId || evt.taskId,
        taskId: evt.taskId,
        goal: evt.goal,
        status: 'running',
        currentNode: evt.currentNode || 'perceive',
        cuModel: evt.cuModel || this.lastUsedModel || this.model,
        monitor: evt.monitor || '',
        width: evt.width || 0,
        height: evt.height || 0,
        jevCount: evt.jevCount || 0,
        takeControl: false,
        takeControlReason: '',
        previousInteractionId: evt.previousInteractionId || '',
        thought: '',
        summary: '',
        error: null,
        steps: Array.isArray(evt.steps) ? evt.steps : [],
        pendingGate: null,
        previewBase64: evt.preview || s.previewBase64,
      };
    } else if (evt.type === 'cu_node') {
      s.currentNode = evt.node || s.currentNode;
      if (evt.jevCount !== undefined) s.jevCount = evt.jevCount;
    } else if (evt.type === 'cu_cu_model') {
      s.cuModel = evt.cuModel;
      this.lastUsedModel = evt.cuModel;
    } else if (evt.type === 'cu_thought') {
      s.thought = evt.text || s.thought;
    } else if (evt.type === 'cu_step') {
      const idx = s.steps.findIndex((st) => st.seq === evt.seq);
      const item = {
        seq: evt.seq,
        turn: evt.turn,
        action: evt.action,
        source: evt.source || 'vision',
        intent: evt.intent,
        argsSummary: evt.argsSummary || '',
        status: evt.status,
        error: evt.error || null,
      };
      if (idx >= 0) s.steps[idx] = item;
      else s.steps = [...s.steps.slice(-39), item];
      if (evt.status === 'running') {
        s.status = 'running';
        s.currentNode = 'act';
        s.pendingGate = null;
      }
    } else if (evt.type === 'cu_gate') {
      s.status = 'awaiting_approval';
      s.currentNode = 'safety_gate';
      s.pendingGate = {
        gateId: evt.gateId,
        taskId: evt.taskId,
        action: evt.action,
        intent: evt.intent,
        argsSummary: evt.argsSummary || '',
        explanation: evt.explanation || '',
        source: evt.source || 'gemini_safety',
      };
    } else if (evt.type === 'cu_take_control') {
      s.takeControl = Boolean(evt.active);
      s.takeControlReason = evt.reason || '';
      if (evt.active) {
        s.status = 'take_control';
        s.currentNode = 'take_control';
      } else {
        s.status = 'running';
        s.currentNode = 'perceive';
      }
    } else if (evt.type === 'cu_preview') {
      s.previewBase64 = evt.preview || s.previewBase64;
      s.monitor = evt.monitor || s.monitor;
    } else if (evt.type === 'cu_done') {
      s.status = evt.status || 'done';
      s.currentNode = evt.status || 'done';
      s.summary = evt.summary || evt.error || s.summary;
      s.error = evt.error || null;
      s.pendingGate = null;
      s.takeControl = false;
      if (evt.preview) s.previewBase64 = evt.preview;
    }
  }

  _persistCheckpoint(nodeName, perception = null) {
    const tid = this.snapshot.threadId || this.snapshot.taskId;
    if (!tid) return;
    const compactPerc = perception
      ? {
          monitor: perception.monitor?.name,
          activeWindow: perception.activeWindow,
          jevCount: perception.elements?.length || 0,
        }
      : null;
    this.checkpointer.saveCheckpoint(tid, this.snapshot, {
      stepSeq: this.snapshot.steps.length,
      nodeName: nodeName || this.snapshot.currentNode,
      perception: compactPerc,
    });
  }

  getStatus({ includePreview = true } = {}) {
    if (includePreview) {
      return { ...this.snapshot, steps: [...this.snapshot.steps] };
    }
    const { previewBase64, ...rest } = this.snapshot;
    return { ...rest, hasPreview: Boolean(previewBase64), steps: [...this.snapshot.steps] };
  }

  listThreads(limit = 15) {
    return this.checkpointer.listThreads(limit);
  }

  getCheckpoints(threadId, limit = 20) {
    return this.checkpointer.getCheckpoints(threadId || this.snapshot.threadId, limit);
  }

  _client() {
    if (this.ai) return this.ai;
    if (typeof this.getAi === 'function') return this.getAi();
    throw new Error('Gemini API client not configured');
  }

  _buildTools(includeCustomTools = true) {
    const cuTool = {
      type: 'computer_use',
      environment: 'desktop',
      enable_prompt_injection_detection: true,
    };
    return includeCustomTools ? [cuTool, ...GRAPH_CUSTOM_TOOLS] : [cuTool];
  }

  _nextStrongerWorkerModel(currentModel) {
    const chain = getCuEscalationChain(DEFAULT_CU_MODEL);
    const idx = chain.indexOf(currentModel);
    if (idx >= 0 && idx + 1 < chain.length) {
      return chain[idx + 1];
    }
    return null;
  }

  async _createInteractionWithRetry(
    paramsBuilder,
    { allowFallbackModels = false, activeModel, allowCustomTools = true, signal }
  ) {
    const ai = this._client();
    const candidates = allowFallbackModels
      ? getCuEscalationChain(activeModel)
      : [activeModel];

    let lastErr = null;
    let customEnabled = allowCustomTools;

    for (const candidateModel of candidates) {
      const maxAttempts = allowFallbackModels ? 1 : 2;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        try {
          const params = paramsBuilder({ customEnabled, model: candidateModel });
          const reqOpts = {
            timeout_ms: allowFallbackModels ? 20000 : 40000,
            retries: { strategy: 'none' },
            ...(signal ? { fetch_options: { signal } } : {}),
          };
          const interaction = await ai.interactions.create(
            {
              ...params,
              model: candidateModel,
            },
            reqOpts
          );
          const u = interaction?.usage || {};
          apiKeyPool.recordUsage({
            apiKey: apiKeyPool.getActiveKey(),
            model: candidateModel,
            inputTokens: u.input_tokens || u.prompt_token_count || 0,
            outputTokens: u.output_tokens || u.candidates_token_count || 0,
            totalTokens: u.total_tokens || u.total_token_count || 0,
            requests: 1,
          });
          return { interaction, usedModel: candidateModel, customEnabled };
        } catch (err) {
          lastErr = err;
          if (err?.name === 'AbortError' || signal?.aborted) throw err;
          const msg = String(err?.message || '').toLowerCase();
          if (/429|rate limit|quota/.test(msg)) {
            apiKeyPool.markExhausted(apiKeyPool.getActiveKey(), err?.message || msg, candidateModel);
          }
          // Fallback cleanly to pure computer_use if a model rejects mixing custom functions
          if (
            customEnabled &&
            Number(err?.status || err?.statusCode || 0) === 400 &&
            (msg.includes('function') || msg.includes('tool') || msg.includes('unsupported'))
          ) {
            customEnabled = false;
            attempt -= 1;
            continue;
          }
          if (!isTransientApiError(err)) throw err;
          if (attempt + 1 < maxAttempts) {
            await abortableSleep(700, signal);
          }
        }
      }
    }
    throw lastErr;
  }

  resolveGate(gateId, approved) {
    const entry = this.pendingGates.get(gateId);
    if (!entry) return false;
    this.pendingGates.delete(gateId);
    entry.resolve(Boolean(approved));
    return true;
  }

  /**
   * Pause the active graph loop in Take Control mode so the human can act manually.
   */
  takeControl(reason = 'Human requested manual control') {
    if (!this.activeTask && this.snapshot.status !== 'take_control') {
      return false;
    }
    if (this.activeTask) {
      this.activeTask.takeControlRequested = true;
      this.activeTask.takeControlReason = reason;
    }
    this._emit({ type: 'cu_take_control', active: true, reason, threadId: this.snapshot.threadId });
    this._persistCheckpoint('take_control');
    return true;
  }

  /**
   * Hand control back to Gemini after manual action; wakes paused graph or resumes saved thread.
   */
  handBackControl(note = 'Human handed back control') {
    if (this._takeControlWaiter) {
      const resolve = this._takeControlWaiter.resolve;
      this._takeControlWaiter = null;
      if (this.activeTask) {
        this.activeTask.takeControlRequested = false;
      }
      this._emit({ type: 'cu_take_control', active: false, reason: note, threadId: this.snapshot.threadId });
      resolve({ note });
      return { ok: true, resumed: true, threadId: this.snapshot.threadId };
    }

    // Resume persisted SQLite checkpoint if process restarted during Take Control
    if (this.snapshot.status === 'take_control' && this.snapshot.goal) {
      const task = this.resumeThread(this.snapshot.threadId, { resumeNote: note });
      return { ok: true, resumed: true, threadId: task.id };
    }
    return { ok: false, error: 'Automation is not paused in Take Control mode' };
  }

  async _waitWhileTakeControl(task, signal) {
    this._emit({
      type: 'cu_take_control',
      active: true,
      reason: task.takeControlReason || 'Manual control active',
      threadId: task.id,
    });
    this._persistCheckpoint('take_control');

    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException(task.stopReason || 'Aborted', 'AbortError'));
        return;
      }
      const onAbort = () => {
        this._takeControlWaiter = null;
        reject(new DOMException(task.stopReason || 'Aborted', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this._takeControlWaiter = {
        taskId: task.id,
        resolve: (payload) => {
          signal.removeEventListener('abort', onAbort);
          resolve(payload || {});
        },
        reject: (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      };
    });
  }

  stopCurrent(reason = 'Stopped by user') {
    if (!this.activeTask) return false;
    const task = this.activeTask;
    task.stopReason = reason;
    task.takeControlRequested = false;
    task.controller.abort(new DOMException(reason, 'AbortError'));
    for (const [gateId, entry] of this.pendingGates.entries()) {
      if (entry.taskId === task.id) {
        this.pendingGates.delete(gateId);
        entry.reject(new DOMException(reason, 'AbortError'));
      }
    }
    if (this._takeControlWaiter?.taskId === task.id) {
      const waiter = this._takeControlWaiter;
      this._takeControlWaiter = null;
      waiter.reject(new DOMException(reason, 'AbortError'));
    }
    return true;
  }

  _waitForGate(taskId, signal) {
    const gateId = `gate_${taskId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const promise = new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const onAbort = () => {
        this.pendingGates.delete(gateId);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.pendingGates.set(gateId, {
        taskId,
        resolve: (approved) => {
          signal.removeEventListener('abort', onAbort);
          resolve(approved);
        },
        reject: (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      });
    });
    return { gateId, promise };
  }

  startTask(goal, { model, threadId = null, resumeNote = '' } = {}) {
    const trimmed = String(goal || '').trim();
    if (!trimmed) throw new Error('Empty automation goal');
    if (this.activeTask) {
      this.stopCurrent('Superseded by new automation task');
    }

    const requestedModel = String(model || this.model || 'gemini-4-hydrogen').trim();
    const id = threadId || `graph_${++this._taskSeq}_${Date.now()}`;
    const savedThread = threadId ? this.checkpointer.getThread(threadId) : null;
    const controller = new AbortController();

    const task = {
      id,
      threadId: id,
      goal: trimmed,
      model: requestedModel,
      status: 'running',
      stepsCount: savedThread?.steps?.length || 0,
      savedSteps: savedThread?.steps || [],
      resumeNote,
      takeControlRequested: false,
      takeControlReason: '',
      controller,
      stopReason: null,
      promise: null,
    };
    this.activeTask = task;
    if (!savedThread) {
      this.checkpointer.createThread({ threadId: id, goal: trimmed, cuModel: requestedModel });
    }
    task.promise = this._runGraph(task).finally(() => {
      if (this.activeTask?.id === id) {
        this.activeTask = null;
      }
    });
    return task;
  }

  resumeThread(threadId, { resumeNote = 'Resuming from saved checkpoint' } = {}) {
    const saved = this.checkpointer.getThread(threadId);
    if (!saved || !saved.goal) {
      throw new Error(`No saved checkpoint found for thread ${threadId}`);
    }
    return this.startTask(saved.goal, {
      model: saved.cuModel || this.model,
      threadId: saved.threadId,
      resumeNote,
    });
  }

  async _runGraph(task) {
    const { id: taskId, goal, controller } = task;
    const signal = controller.signal;
    let stepSeq = task.stepsCount || 0;

    try {
      // NODE: perceive
      let perception = await this._perceiver();
      const monitor = perception.monitor;
      const [initialPng, thumb] = await Promise.all([
        this._screenshotter(monitor),
        this._thumbnailer(monitor),
      ]);

      this._emit({
        type: 'cu_started',
        taskId,
        threadId: taskId,
        goal,
        currentNode: 'perceive',
        cuModel: task.model,
        monitor: monitor.name,
        width: monitor.logicalWidth,
        height: monitor.logicalHeight,
        jevCount: perception.elements.length,
        steps: task.savedSteps || [],
        preview: thumb,
      });
      this._persistCheckpoint('perceive', perception);

      const contextText = formatJevPromptContext(goal, perception, task.resumeNote);

      // NODE: reason (initial)
      this._emit({ type: 'cu_node', taskId, node: 'reason', jevCount: perception.elements.length });
      let activeModel = task.model;
      let interactionModel = activeModel;
      let allowCustomTools = true;
      let consecutiveErrors = 0;
      let lastActionSig = '';
      let repeatActionCount = 0;
      let pendingHandoffNote = '';
      let { interaction, usedModel, customEnabled } = await this._createInteractionWithRetry(
        ({ customEnabled: useCust }) => ({
          system_instruction: GRAPH_SYSTEM_INSTRUCTION,
          generation_config: { thinking_level: 'low' },
          input: [
            { type: 'text', text: contextText },
            { type: 'image', data: initialPng.toString('base64'), mime_type: 'image/png' },
          ],
          tools: this._buildTools(useCust),
        }),
        { allowFallbackModels: true, activeModel, allowCustomTools, signal }
      );
      activeModel = usedModel;
      interactionModel = usedModel;
      allowCustomTools = customEnabled;
      this.snapshot.previousInteractionId = interaction.id || '';
      this._emit({ type: 'cu_cu_model', taskId, cuModel: usedModel });
      this._persistCheckpoint('reason', perception);

      for (let turn = 1; turn <= this.maxTurns; turn++) {
        if (signal.aborted) throw new DOMException(task.stopReason || 'Aborted', 'AbortError');

        // Honor asynchronous human Take Control before invoking actions
        if (task.takeControlRequested) {
          const resumed = await this._waitWhileTakeControl(task, signal);
          perception = await this._perceiver();
          const postHandbackPng = await this._screenshotter(perception.monitor);
          const postThumb = await this._thumbnailer(perception.monitor);
          if (postThumb) {
            this._emit({ type: 'cu_preview', taskId, preview: postThumb, monitor: perception.monitor.name });
          }
          const postRes = await this._createInteractionWithRetry(
            ({ customEnabled: useCust, model: candidateModel }) => ({
              ...(candidateModel === interactionModel && interaction?.id
                ? { previous_interaction_id: interaction.id }
                : { system_instruction: GRAPH_SYSTEM_INSTRUCTION }),
              generation_config: { thinking_level: 'low' },
              input: [
                {
                  type: 'text',
                  text: formatJevPromptContext(
                    goal,
                    perception,
                    `Human completed manual takeover (${resumed.note || 'handed back'}). Continue from the current screen.`
                  ),
                },
                { type: 'image', data: postHandbackPng.toString('base64'), mime_type: 'image/png' },
              ],
              tools: this._buildTools(useCust),
            }),
            { allowFallbackModels: true, activeModel, allowCustomTools, signal }
          );
          interaction = postRes.interaction;
          activeModel = postRes.usedModel;
          interactionModel = postRes.usedModel;
          this.snapshot.previousInteractionId = interaction.id || this.snapshot.previousInteractionId;
        }

        const steps = interaction?.steps || [];
        const functionCalls = steps.filter((s) => s.type === 'function_call');
        const interimThought = extractModelText(interaction);
        if (interimThought && functionCalls.length > 0) {
          this._emit({ type: 'cu_thought', taskId, turn, text: interimThought });
        }

        if (functionCalls.length === 0) {
          const summary = interimThought || 'Completed.';
          task.status = 'done';
          const finalThumb = await this._thumbnailer(perception.monitor);
          this._emit({
            type: 'cu_done',
            taskId,
            threadId: taskId,
            goal,
            cuModel: activeModel,
            status: 'done',
            summary,
            stepsCount: stepSeq,
            preview: finalThumb,
          });
          this._persistCheckpoint('done', perception);
          return { status: 'done', summary, stepsCount: stepSeq, threadId: taskId };
        }

        const results = [];
        for (const call of functionCalls) {
          if (signal.aborted) throw new DOMException(task.stopReason || 'Aborted', 'AbortError');
          if (task.takeControlRequested) break;

          const fname = call.name;
          const args = call.arguments || {};
          const seq = ++stepSeq;
          task.stepsCount = seq;
          const source =
            fname === 'jev_click' || fname === 'jev_type'
              ? 'jev'
              : fname === 'os_fast_action'
                ? 'os'
                : fname === 'yield_to_user'
                  ? 'human'
                  : 'vision';
          const intent = String(args.intent || args.reason || fname);
          const argsSummary = summarizeGraphAction(fname, args);

          // Special Graph Node: yield_to_user -> enters Take Control cleanly
          if (fname === 'yield_to_user') {
            this._emit({
              type: 'cu_step',
              taskId,
              turn,
              seq,
              action: fname,
              source: 'human',
              intent,
              argsSummary,
              status: 'done',
            });
            task.takeControlReason = String(args.reason || 'Human assistance requested');
            const handback = await this._waitWhileTakeControl(task, signal);
            results.push({
              name: fname,
              callId: call.id,
              result: { status: 'ok', handed_back: true, note: handback.note || 'User handed back control' },
            });
            break;
          }

          // NODE: safety_gate
          const safety = classifyActionSafety(fname, args);
          if (safety.status === 'blocked') {
            this._emit({
              type: 'cu_step',
              taskId,
              turn,
              seq,
              action: fname,
              source,
              intent,
              argsSummary,
              status: 'blocked',
              error: safety.explanation,
            });
            task.status = 'blocked';
            this._emit({
              type: 'cu_done',
              taskId,
              threadId: taskId,
              goal,
              cuModel: activeModel,
              status: 'blocked',
              summary: safety.explanation,
              stepsCount: seq,
            });
            this._persistCheckpoint('blocked', perception);
            return { status: 'blocked', summary: safety.explanation, stepsCount: seq };
          }

          let safetyAcknowledged = false;
          if (safety.status === 'require_confirmation') {
            task.status = 'awaiting_approval';
            const { gateId, promise } = this._waitForGate(taskId, signal);
            this._emit({
              type: 'cu_gate',
              taskId,
              gateId,
              seq,
              action: fname,
              intent,
              argsSummary,
              source: safety.source,
              explanation: safety.explanation,
            });
            this._persistCheckpoint('safety_gate', perception);

            const approved = await promise;
            if (!approved) {
              this._emit({
                type: 'cu_step',
                taskId,
                turn,
                seq,
                action: fname,
                source,
                intent,
                argsSummary,
                status: 'denied',
                error: 'Declined by user',
              });
              task.status = 'stopped';
              this._emit({
                type: 'cu_done',
                taskId,
                threadId: taskId,
                goal,
                cuModel: activeModel,
                status: 'stopped',
                summary: `Cancelled before ${intent}`,
                stepsCount: seq,
              });
              this._persistCheckpoint('stopped', perception);
              return { status: 'stopped', summary: `Cancelled before ${intent}`, stepsCount: seq };
            }
            safetyAcknowledged = true;
            task.status = 'running';
          }

          // NODE: act
          this._emit({
            type: 'cu_step',
            taskId,
            turn,
            seq,
            action: fname,
            source,
            intent,
            argsSummary,
            status: 'running',
          });

          const actionResult = {};
          try {
            let execRes;
            if (fname === 'jev_click' || fname === 'jev_type') {
              execRes = await executeJevAction(
                fname,
                args,
                perception.elementsMap,
                perception.monitor,
                perception.monitors,
                signal
              );
            } else if (fname === 'zoom_region') {
              const z = await captureZoomRegion(perception.monitor, args.x, args.y, args.width, args.height);
              execRes = { status: 'ok', region: z.region, _zoomBase64: z.buffer.toString('base64') };
            } else if (fname === 'os_fast_action') {
              execRes = await executeOsFastAction(args, signal);
            } else {
              execRes = await executeDesktopAction(fname, args, perception.monitor, signal, perception.monitors);
            }
            Object.assign(actionResult, execRes);
            if (safetyAcknowledged) actionResult.safety_acknowledgement = true;
            this._emit({
              type: 'cu_step',
              taskId,
              turn,
              seq,
              action: fname,
              source,
              intent,
              argsSummary,
              status: 'done',
            });
          } catch (err) {
            if (err?.name === 'AbortError') throw err;
            actionResult.error = err?.message || String(err);
            if (safetyAcknowledged) actionResult.safety_acknowledgement = true;
            this._emit({
              type: 'cu_step',
              taskId,
              turn,
              seq,
              action: fname,
              source,
              intent,
              argsSummary,
              status: 'error',
              error: actionResult.error,
            });
          }

          results.push({ name: fname, callId: call.id, result: actionResult });

          if (fname !== 'wait' && fname !== 'take_screenshot' && fname !== 'zoom_region') {
            const settleMs = fname === 'jev_click' || fname === 'jev_type' || fname === 'os_fast_action' ? 30 : 75;
            await abortableSleep(settleMs, signal);
          }
        }

        if (task.takeControlRequested) {
          continue;
        }

        // Hybrid Escalation Check: promote fast default model (e.g. 3.5-flash-lite) when stuck/erroring
        if (results.length > 0) {
          const hasErr = results.some((r) => Boolean(r.result?.error));
          consecutiveErrors = hasErr ? consecutiveErrors + 1 : 0;
          if (results.length === 1) {
            const single = results[0];
            if (single.name !== 'wait' && single.name !== 'take_screenshot' && single.name !== 'yield_to_user') {
              const sig = `${single.name}:${JSON.stringify(single.result?.x || '')}:${summarizeGraphAction(single.name, functionCalls[0]?.arguments || {})}`;
              if (sig === lastActionSig) repeatActionCount += 1;
              else {
                repeatActionCount = 0;
                lastActionSig = sig;
              }
            }
          } else {
            repeatActionCount = 0;
          }

          if (consecutiveErrors >= 2 || repeatActionCount >= 2) {
            const stronger = this._nextStrongerWorkerModel(activeModel);
            if (stronger) {
              const prevModel = activeModel;
              const reasonTag = consecutiveErrors >= 2 ? 'repeated action errors' : 'repeated identical step';
              activeModel = stronger;
              consecutiveErrors = 0;
              repeatActionCount = 0;
              lastActionSig = '';
              const recentSummary = this.snapshot.steps
                .slice(-4)
                .map((s) => `#${s.seq} ${s.action}(${s.argsSummary})=${s.status}`)
                .join('; ');
              pendingHandoffNote = `Hybrid worker escalated from ${prevModel} to ${stronger} due to ${reasonTag}. Previous steps: ${recentSummary}. Re-evaluate the current screenshot and Jev elements carefully.`;
              this._emit({
                type: 'cu_cu_model',
                taskId,
                cuModel: stronger,
                escalatedFrom: prevModel,
                reason: reasonTag,
              });
              this._emit({
                type: 'cu_thought',
                taskId,
                turn,
                text: `Hybrid escalation: ${prevModel} → ${stronger} (${reasonTag})`,
              });
            }
          }
        }

        // NODE: perceive (next turn: refreshed screenshot + updated Jev AX/CDP element table)
        this._emit({ type: 'cu_node', taskId, node: 'perceive' });
        perception = await this._perceiver();
        const [pngBuf, stepThumb] = await Promise.all([
          this._screenshotter(perception.monitor),
          this._thumbnailer(perception.monitor),
        ]);
        if (stepThumb) {
          this._emit({ type: 'cu_preview', taskId, preview: stepThumb, monitor: perception.monitor.name });
        }
        this._persistCheckpoint('perceive', perception);

        const b64 = pngBuf.toString('base64');
        const jevSummary = perception.elements
          .slice(0, 30)
          .map((el) => `${el.id}[${el.role}] "${el.name}"`)
          .join(', ');

        const functionResponses = results.map(({ name, callId, result }) => {
          const { _zoomBase64, ...cleanResult } = result || {};
          const items = [
            {
              type: 'text',
              text: JSON.stringify({
                monitor: perception.monitor.name,
                window_app: perception.activeWindow.app,
                window_title: perception.activeWindow.title,
                jev_elements: jevSummary,
                ...cleanResult,
              }),
            },
            {
              type: 'image',
              data: b64,
              mime_type: 'image/png',
            },
          ];
          if (_zoomBase64) {
            items.push({
              type: 'image',
              data: _zoomBase64,
              mime_type: 'image/jpeg',
            });
          }
          return {
            type: 'function_result',
            name,
            call_id: callId,
            result: items,
          };
        });

        // NODE: reason (next turn)
        this._emit({ type: 'cu_node', taskId, node: 'reason', jevCount: perception.elements.length });
        const handoffNote = pendingHandoffNote;
        pendingHandoffNote = '';
        const nextReason = await this._createInteractionWithRetry(
          ({ customEnabled: useCust, model: candidateModel }) => {
            const canContinueThread =
              !handoffNote && candidateModel === interactionModel && Boolean(interaction?.id);
            if (canContinueThread) {
              return {
                previous_interaction_id: interaction.id,
                generation_config: { thinking_level: 'low' },
                input: functionResponses,
                tools: this._buildTools(useCust),
              };
            }
            const fallbackSummary =
              handoffNote ||
              `Continue task seamlessly on ${candidateModel}. Recent steps: ${this.snapshot.steps
                .slice(-4)
                .map((s) => `#${s.seq} ${s.action}=${s.status}`)
                .join('; ')}`;
            return {
              system_instruction: GRAPH_SYSTEM_INSTRUCTION,
              generation_config: { thinking_level: 'low' },
              input: [
                { type: 'text', text: formatJevPromptContext(goal, perception, fallbackSummary) },
                { type: 'image', data: b64, mime_type: 'image/png' },
              ],
              tools: this._buildTools(useCust),
            };
          },
          { allowFallbackModels: true, activeModel, allowCustomTools, signal }
        );
        interaction = nextReason.interaction;
        if (nextReason.usedModel !== activeModel) {
          this._emit({ type: 'cu_cu_model', taskId, cuModel: nextReason.usedModel, escalatedFrom: activeModel });
        }
        activeModel = nextReason.usedModel;
        interactionModel = nextReason.usedModel;
        allowCustomTools = nextReason.customEnabled;
        this.snapshot.previousInteractionId = interaction.id || this.snapshot.previousInteractionId;
        this._persistCheckpoint('reason', perception);
      }

      task.status = 'limit';
      const msg = `Reached step turn limit (${this.maxTurns}) cleanly.`;
      this._emit({
        type: 'cu_done',
        taskId,
        threadId: taskId,
        goal,
        cuModel: activeModel,
        status: 'limit',
        summary: msg,
        stepsCount: stepSeq,
      });
      this._persistCheckpoint('limit', perception);
      return { status: 'limit', summary: msg, stepsCount: stepSeq };
    } catch (err) {
      if (err?.name === 'AbortError') {
        task.status = 'stopped';
        this._emit({
          type: 'cu_done',
          taskId,
          threadId: taskId,
          goal,
          cuModel: task.model,
          status: 'stopped',
          summary: task.stopReason || 'Stopped by user',
          stepsCount: stepSeq,
        });
        this._persistCheckpoint('stopped');
        return { status: 'stopped', summary: task.stopReason || 'Stopped', stepsCount: stepSeq };
      }
      task.status = 'error';
      const msg = err?.message || String(err);
      this._emit({
        type: 'cu_done',
        taskId,
        threadId: taskId,
        goal,
        cuModel: task.model,
        status: 'error',
        summary: msg,
        error: msg,
        stepsCount: stepSeq,
      });
      this._persistCheckpoint('error');
      return { status: 'error', error: msg, stepsCount: stepSeq };
    }
  }
}

module.exports = {
  GraphAutomationRunner,
  GRAPH_CUSTOM_TOOLS,
  GRAPH_SYSTEM_INSTRUCTION,
  summarizeGraphAction,
};

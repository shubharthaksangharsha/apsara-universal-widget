/**
 * Gemini 4 Background Agents & Direct Reasoning Manager
 *
 * Uses the Google GenAI Interactions API (`@google/genai` v2.20+) to run:
 *  - Gemini 4 models (`gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`)
 *  - Deep Research Agent (`deep-research-preview-04-2026`)
 *  - Managed Antigravity Agent (`antigravity-preview-09-2026`)
 *
 * Supports background execution (`background: true`), SSE streaming with
 * `last_event_id` reconnect, polling fallback, cancellation, and persistent
 * run history under `~/.config/apsara-widget/agents.json`.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');
const { GoogleGenAI } = require('@google/genai');
const {
  GEMINI4_MODELS,
  DEFAULT_GEMINI4_MODEL,
  normalizeAgentThinkingLevel,
  resolveGeminiApiKey,
  getCachedGenAIClient,
} = require('./models');

const STATE_DIR = path.join(os.homedir(), '.config', 'apsara-widget');
const AGENTS_STATE_PATH = path.join(STATE_DIR, 'agents.json');
const MAX_HISTORY = 40;
const STREAM_EMIT_INTERVAL_MS = 180;

const emitter = new EventEmitter();
const tasks = new Map(); // id -> task record
const activeAborts = new Map(); // id -> { cancelled: boolean }
const lastStreamEmitAt = new Map(); // id -> timestamp

function nowIso() {
  return new Date().toISOString();
}

function getGenAIClient() {
  return getCachedGenAIClient(GoogleGenAI, { apiKey: resolveGeminiApiKey() });
}

function ensureStateDir() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
  } catch {
    // Ignore when state directory is unwritable in restricted sandboxes
  }
}

function loadHistory() {
  try {
    if (!fs.existsSync(AGENTS_STATE_PATH)) return;
    const raw = JSON.parse(fs.readFileSync(AGENTS_STATE_PATH, 'utf8'));
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      if (!item || !item.id) continue;
      // Mark interrupted tasks from a dead process as failed cleanly
      if (item.status === 'in_progress' || item.status === 'queued') {
        item.status = 'interrupted';
        item.updatedAt = nowIso();
      }
      tasks.set(item.id, item);
    }
  } catch {
    // Ignore corrupted cache
  }
}

function saveHistory() {
  try {
    ensureStateDir();
    const sorted = Array.from(tasks.values())
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    const keepList = sorted.slice(0, MAX_HISTORY);
    const keepIds = new Set(keepList.map((t) => t.id));
    for (const [id, task] of tasks.entries()) {
      if (!keepIds.has(id) && task.status !== 'in_progress' && task.status !== 'queued') {
        tasks.delete(id);
        lastStreamEmitAt.delete(id);
      }
    }
    const list = keepList.map((t) => ({
      ...t,
      outputText: typeof t.outputText === 'string' ? t.outputText.slice(0, 60000) : '',
      thoughtSummary: typeof t.thoughtSummary === 'string' ? t.thoughtSummary.slice(0, 12000) : '',
    }));
    fs.writeFileSync(AGENTS_STATE_PATH, JSON.stringify(list), 'utf8');
  } catch {
    // Best effort persistence
  }
}

loadHistory();

function resolveModelSpec(requestedModel) {
  const clean = String(requestedModel || DEFAULT_GEMINI4_MODEL).trim().toLowerCase();
  const found = GEMINI4_MODELS.find(
    (m) => m.id.toLowerCase() === clean || m.label.toLowerCase() === clean
  );
  if (found) return found;
  if (clean.includes('deep-research')) {
    return GEMINI4_MODELS.find((m) => m.id === 'deep-research-preview-04-2026');
  }
  if (clean.includes('antigravity')) {
    return GEMINI4_MODELS.find((m) => m.id === 'antigravity-preview-09-2026');
  }
  return {
    id: requestedModel || DEFAULT_GEMINI4_MODEL,
    label: requestedModel || DEFAULT_GEMINI4_MODEL,
    kind: 'model',
    defaultThinkingLevel: 'high',
  };
}

function buildCreateParams({
  modelSpec,
  prompt,
  systemInstruction,
  thinkingLevel,
  thinkingSummaries = 'auto',
  previousInteractionId,
  background = true,
  stream = true,
}) {
  const base = {
    input: prompt,
    background: Boolean(background),
    stream: Boolean(stream),
  };

  if (previousInteractionId) {
    base.previous_interaction_id = previousInteractionId;
  }

  if (modelSpec.kind === 'agent') {
    base.agent = modelSpec.id;
    if (modelSpec.id.includes('deep-research')) {
      base.agent_config = {
        type: 'deep-research',
        thinking_summaries: thinkingSummaries === 'none' ? 'none' : 'auto',
      };
    } else if (modelSpec.id.includes('antigravity')) {
      base.environment = 'remote';
      base.agent_config = {
        type: 'antigravity',
        model: 'gemini-4-hydrogen',
      };
    }
    return base;
  }

  base.model = modelSpec.id;
  if (systemInstruction) {
    base.system_instruction = systemInstruction;
  }
  const level = normalizeAgentThinkingLevel(modelSpec.id, thinkingLevel);
  base.generation_config = {
    thinking_level: level,
    ...(thinkingSummaries === 'auto' ? { thinking_summaries: 'auto' } : {}),
  };
  return base;
}

function extractTextFromInteraction(interaction) {
  if (!interaction) return '';
  if (typeof interaction.output_text === 'string' && interaction.output_text.trim()) {
    return interaction.output_text;
  }
  if (Array.isArray(interaction.outputs)) {
    const textBlocks = interaction.outputs
      .filter((o) => o && (o.type === 'text' || typeof o.text === 'string'))
      .map((o) => o.text || '')
      .filter(Boolean);
    if (textBlocks.length > 0) return textBlocks.join('\n');
  }
  if (Array.isArray(interaction.steps)) {
    const parts = [];
    for (const step of interaction.steps) {
      if (step && step.type === 'text' && step.text) parts.push(step.text);
      if (step && Array.isArray(step.content)) {
        for (const c of step.content) {
          if (c && typeof c.text === 'string') parts.push(c.text);
        }
      }
    }
    if (parts.length > 0) return parts.join('\n');
  }
  return '';
}

function emitUpdate(task, extra = {}) {
  task.updatedAt = nowIso();
  if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled' || task.status === 'interrupted') {
    lastStreamEmitAt.delete(task.id);
  }
  tasks.set(task.id, task);
  const snapshot = publicTaskSummary(task);
  emitter.emit('update', { ...snapshot, ...extra });
  return snapshot;
}

function publicTaskSummary(task, { compact = false } = {}) {
  if (!task) return null;
  const fullThought = task.thoughtSummary || '';
  const fullOutput = task.outputText || '';
  const promptText = task.prompt || '';
  return {
    id: task.id,
    interactionId: task.interactionId || null,
    model: task.model,
    modelLabel: task.modelLabel,
    kind: task.kind,
    prompt: compact && promptText.length > 300 ? `${promptText.slice(0, 300)}...` : promptText,
    status: task.status,
    source: task.source || 'ui',
    thinkingLevel: task.thinkingLevel || null,
    thoughtSummary: compact && fullThought.length > 1800 ? fullThought.slice(-1800) : fullThought,
    thoughtLength: fullThought.length,
    outputText: compact && fullOutput.length > 400 ? fullOutput.slice(0, 400) : fullOutput,
    outputLength: fullOutput.length,
    error: task.error || null,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    completedAt: task.completedAt || null,
    notifiedLive: Boolean(task.notifiedLive),
  };
}

/**
 * Consume an Interaction SSE stream and reconnect via `last_event_id` if dropped.
 */
async function consumeInteractionStream(ai, task, initialStream, onUpdate) {
  let stream = initialStream;
  let lastEventId = task.lastEventId || null;
  let attempts = 0;

  while (attempts < 4) {
    const control = activeAborts.get(task.id);
    if (control && control.cancelled) return;

    try {
      for await (const event of stream) {
        if (control && control.cancelled) return;

        if (event.event_id) {
          lastEventId = event.event_id;
          task.lastEventId = lastEventId;
        }

        if (event.interaction && event.interaction.id && !task.interactionId) {
          task.interactionId = event.interaction.id;
        }

        switch (event.event_type) {
          case 'interaction.created':
            task.status = 'in_progress';
            if (event.interaction?.id) task.interactionId = event.interaction.id;
            emitUpdate(task, { eventType: 'created' });
            if (onUpdate) onUpdate(publicTaskSummary(task));
            break;

          case 'interaction.status_update':
            if (event.status) task.status = event.status;
            emitUpdate(task, { eventType: 'status_update' });
            if (onUpdate) onUpdate(publicTaskSummary(task));
            break;

          case 'step.delta': {
            const delta = event.delta;
            if (!delta) break;
            if (delta.type === 'text' && typeof delta.text === 'string') {
              if ((task.outputText || '').length < 120000) {
                task.outputText = (task.outputText || '') + delta.text;
              }
              const nowMs = Date.now();
              if (nowMs - (lastStreamEmitAt.get(task.id) || 0) >= STREAM_EMIT_INTERVAL_MS) {
                lastStreamEmitAt.set(task.id, nowMs);
                emitUpdate(task, { eventType: 'text_delta', deltaText: delta.text });
                if (onUpdate) onUpdate(publicTaskSummary(task));
              }
            } else if (delta.type === 'thought_summary') {
              const thoughtText =
                typeof delta.content === 'string'
                  ? delta.content
                  : delta.content?.text || delta.text || '';
              if (thoughtText) {
                if ((task.thoughtSummary || '').length < 24000) {
                  task.thoughtSummary = (task.thoughtSummary || '') + thoughtText;
                }
                const nowMs = Date.now();
                if (nowMs - (lastStreamEmitAt.get(task.id) || 0) >= STREAM_EMIT_INTERVAL_MS) {
                  lastStreamEmitAt.set(task.id, nowMs);
                  emitUpdate(task, { eventType: 'thought_delta', deltaThought: thoughtText });
                  if (onUpdate) onUpdate(publicTaskSummary(task));
                }
              }
            }
            break;
          }

          case 'interaction.completed': {
            const doneObj = event.interaction;
            task.status = doneObj?.status || 'completed';
            const finalText = extractTextFromInteraction(doneObj);
            if (finalText && (!task.outputText || finalText.length >= task.outputText.length)) {
              task.outputText = finalText;
            }
            task.completedAt = nowIso();
            saveHistory();
            emitUpdate(task, { eventType: 'completed' });
            if (onUpdate) onUpdate(publicTaskSummary(task));
            return;
          }

          case 'error': {
            const errMsg = event.error?.message || event.message || 'Interaction stream error';
            task.error = errMsg;
            task.status = 'failed';
            task.completedAt = nowIso();
            saveHistory();
            emitUpdate(task, { eventType: 'error' });
            if (onUpdate) onUpdate(publicTaskSummary(task));
            return;
          }

          default:
            break;
        }
      }

      // Stream ended cleanly — confirm final status via `get()` if we have interactionId
      if (task.interactionId && task.status === 'in_progress') {
        const latest = await ai.interactions.get(task.interactionId);
        task.status = latest.status || 'completed';
        const finalText = extractTextFromInteraction(latest);
        if (finalText) task.outputText = finalText;
        if (task.status !== 'in_progress') {
          task.completedAt = nowIso();
          saveHistory();
          emitUpdate(task, { eventType: 'completed' });
          if (onUpdate) onUpdate(publicTaskSummary(task));
          return;
        }
      }
      break;
    } catch (streamErr) {
      attempts += 1;
      if (task.interactionId && lastEventId && attempts < 4) {
        await new Promise((r) => setTimeout(r, 1500 * attempts));
        try {
          stream = await ai.interactions.get(task.interactionId, {
            stream: true,
            last_event_id: lastEventId,
          });
          continue;
        } catch {
          // Fall through to polling fallback
        }
      }
      if (task.interactionId) {
        await pollInteractionUntilDone(ai, task, onUpdate);
        return;
      }
      throw streamErr;
    }
  }
}

async function pollInteractionUntilDone(ai, task, onUpdate) {
  const maxPolls = 180; // up to 30 min at 10s interval
  for (let i = 0; i < maxPolls; i++) {
    const control = activeAborts.get(task.id);
    if (control && control.cancelled) return;

    const result = await ai.interactions.get(task.interactionId);
    task.status = result.status || task.status;
    const text = extractTextFromInteraction(result);
    if (text) task.outputText = text;

    if (result.status === 'completed' || result.status === 'failed' || result.status === 'cancelled') {
      if (result.status === 'failed' && result.errors?.length) {
        task.error = result.errors.map((e) => e.message || JSON.stringify(e)).join('; ');
      }
      task.completedAt = nowIso();
      saveHistory();
      emitUpdate(task, { eventType: result.status });
      if (onUpdate) onUpdate(publicTaskSummary(task));
      return;
    }

    emitUpdate(task, { eventType: 'poll' });
    await new Promise((r) => setTimeout(r, 10000));
  }
}

/**
 * Start a background Gemini 4 / Deep Research / Antigravity agent run.
 * Returns immediately with `{ id, status, model, ... }`.
 */
async function runBackgroundAgent({
  model = DEFAULT_GEMINI4_MODEL,
  prompt,
  systemInstruction,
  thinkingLevel,
  thinkingSummaries = 'auto',
  previousInteractionId,
  source = 'ui',
  onUpdate,
}) {
  if (!prompt || !String(prompt).trim()) {
    throw new Error('Prompt is required to launch a Gemini 4 background agent');
  }

  const ai = getGenAIClient();
  const modelSpec = resolveModelSpec(model);
  const resolvedThinking = modelSpec.kind === 'agent'
    ? (modelSpec.defaultThinkingLevel || 'auto')
    : normalizeAgentThinkingLevel(modelSpec.id, thinkingLevel);
  const localId = `agt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

  const task = {
    id: localId,
    interactionId: null,
    model: modelSpec.id,
    modelLabel: modelSpec.label,
    kind: modelSpec.kind,
    prompt: String(prompt).trim(),
    status: 'queued',
    source,
    thinkingLevel: resolvedThinking,
    thoughtSummary: '',
    outputText: '',
    error: null,
    lastEventId: null,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    completedAt: null,
    notifiedLive: false,
  };

  tasks.set(localId, task);
  activeAborts.set(localId, { cancelled: false });
  saveHistory();
  emitUpdate(task, { eventType: 'queued' });

  // Run async loop without blocking caller
  (async () => {
    try {
      const params = buildCreateParams({
        modelSpec,
        prompt: task.prompt,
        systemInstruction,
        thinkingLevel: resolvedThinking,
        thinkingSummaries,
        previousInteractionId,
        background: true,
        stream: true,
      });

      const stream = await ai.interactions.create(params);
      task.status = 'in_progress';
      emitUpdate(task, { eventType: 'started' });
      await consumeInteractionStream(ai, task, stream, onUpdate);
    } catch (err) {
      // Fallback: if streaming create fails, try non-streaming background interaction + poll
      const control = activeAborts.get(localId);
      if (control && control.cancelled) return;

      try {
        const paramsNoStream = buildCreateParams({
          modelSpec,
          prompt: task.prompt,
          systemInstruction,
          thinkingLevel: resolvedThinking,
          thinkingSummaries,
          previousInteractionId,
          background: true,
          stream: false,
        });
        const created = await ai.interactions.create(paramsNoStream);
        task.interactionId = created.id || task.interactionId;
        task.status = created.status || 'in_progress';
        const initialText = extractTextFromInteraction(created);
        if (initialText) task.outputText = initialText;

        if (task.status === 'completed' || task.status === 'failed') {
          task.completedAt = nowIso();
          saveHistory();
          emitUpdate(task, { eventType: task.status });
          return;
        }
        emitUpdate(task, { eventType: 'started' });
        await pollInteractionUntilDone(ai, task, onUpdate);
      } catch (fallbackErr) {
        task.status = 'failed';
        task.error = fallbackErr.message || err.message;
        task.completedAt = nowIso();
        saveHistory();
        emitUpdate(task, { eventType: 'error' });
      }
    } finally {
      activeAborts.delete(localId);
      lastStreamEmitAt.delete(localId);
    }
  })();

  return publicTaskSummary(task);
}

/**
 * Direct synchronous Gemini 4 query via Interactions API (for quick coding/reasoning answers).
 */
async function askGemini4({
  model = DEFAULT_GEMINI4_MODEL,
  prompt,
  systemInstruction,
  thinkingLevel = 'medium',
  thinkingSummaries = 'auto',
  previousInteractionId,
}) {
  if (!prompt || !String(prompt).trim()) {
    throw new Error('Prompt is required');
  }
  const ai = getGenAIClient();
  const modelSpec = resolveModelSpec(model);
  const params = buildCreateParams({
    modelSpec,
    prompt: String(prompt).trim(),
    systemInstruction,
    thinkingLevel,
    thinkingSummaries,
    previousInteractionId,
    background: false,
    stream: false,
  });
  const interaction = await ai.interactions.create(params);
  return {
    interactionId: interaction.id,
    model: modelSpec.id,
    status: interaction.status,
    outputText: extractTextFromInteraction(interaction),
    usage: interaction.usage || null,
  };
}

function findTask(idOrInteractionId) {
  const key = String(idOrInteractionId || '').trim();
  if (!key) return null;
  if (tasks.has(key)) return tasks.get(key);
  for (const t of tasks.values()) {
    if (t.interactionId === key) return t;
  }
  return null;
}

async function getAgentStatus(idOrInteractionId, { refresh = true } = {}) {
  const task = findTask(idOrInteractionId);
  if (!task) return null;

  if (refresh && task.interactionId && (task.status === 'in_progress' || task.status === 'queued')) {
    try {
      const ai = getGenAIClient();
      const remote = await ai.interactions.get(task.interactionId);
      task.status = remote.status || task.status;
      const text = extractTextFromInteraction(remote);
      if (text) task.outputText = text;
      if (remote.status === 'completed' || remote.status === 'failed' || remote.status === 'cancelled') {
        task.completedAt = task.completedAt || nowIso();
        saveHistory();
        emitUpdate(task, { eventType: 'refreshed' });
      }
    } catch {
      // Return cached task state
    }
  }
  return publicTaskSummary(task);
}

function listAgents({ compact = false, limit = MAX_HISTORY } = {}) {
  const maxItems = Number.isFinite(limit) && limit > 0 ? Math.min(MAX_HISTORY, Math.floor(limit)) : MAX_HISTORY;
  return Array.from(tasks.values())
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, maxItems)
    .map((t) => publicTaskSummary(t, { compact }));
}

async function cancelAgent(idOrInteractionId) {
  const task = findTask(idOrInteractionId);
  if (!task) {
    throw new Error(`Agent task not found: ${idOrInteractionId}`);
  }
  const control = activeAborts.get(task.id);
  if (control) control.cancelled = true;

  if (task.interactionId) {
    try {
      const ai = getGenAIClient();
      await ai.interactions.cancel(task.interactionId);
    } catch {
      // Best-effort remote cancellation
    }
  }

  task.status = 'cancelled';
  task.completedAt = nowIso();
  saveHistory();
  return emitUpdate(task, { eventType: 'cancelled' });
}

function clearFinishedAgents() {
  for (const [id, task] of tasks.entries()) {
    if (task.status !== 'in_progress' && task.status !== 'queued') {
      tasks.delete(id);
    }
  }
  saveHistory();
  return listAgents();
}

module.exports = {
  emitter,
  runBackgroundAgent,
  askGemini4,
  getAgentStatus,
  listAgents,
  cancelAgent,
  clearFinishedAgents,
};

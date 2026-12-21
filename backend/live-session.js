/**
 * Apsara Universal Widget — Gemini Live Session Manager
 *
 * Implements the Gemini Live API stack on `@google/genai`:
 *  - Primary model `gemini-4-live` with automatic failover to
 *    `gemini-3.1-flash-live-preview`
 *  - Context window compression (unlimited audio/video session length)
 *  - 2-hour session resumption (`sessionResumption` handle tracking)
 *  - Graceful `goAway` reconnect before connection termination
 *  - Input + Output native audio transcription
 *  - Configurable Automatic VAD, Hybrid VAD (`audioStreamEnd`), & Manual PTT (`activityStart`/`activityEnd`)
 *  - Full-session `sendClientContent` & `sendRealtimeInput` (audio, video, text)
 *  - NON_BLOCKING / BLOCKING function declarations with `INTERRUPT` / `WHEN_IDLE` / `SILENT` scheduling
 *  - Ephemeral client token creation (`ai.authTokens.create`)
 */

const {
  GoogleGenAI,
  Modality,
  Behavior,
  ActivityHandling,
  TurnCoverage,
  StartSensitivity,
  EndSensitivity,
  FunctionResponseScheduling,
} = require('@google/genai');
const {
  DEFAULT_LIVE_MODEL,
  normalizeLiveModelId,
  liveModelCapabilities,
  getLiveFallbackChain,
  resolveGeminiApiKey,
  getCachedGenAIClient,
} = require('./models');

const START_SENSITIVITY_MAP = {
  HIGH: StartSensitivity.START_SENSITIVITY_HIGH,
  LOW: StartSensitivity.START_SENSITIVITY_LOW,
};

const END_SENSITIVITY_MAP = {
  HIGH: EndSensitivity.END_SENSITIVITY_HIGH,
  LOW: EndSensitivity.END_SENSITIVITY_LOW,
};

const SCHEDULING_MAP = {
  INTERRUPT: FunctionResponseScheduling.INTERRUPT,
  WHEN_IDLE: FunctionResponseScheduling.WHEN_IDLE,
  SILENT: FunctionResponseScheduling.SILENT,
};

const DEFAULT_SYSTEM_INSTRUCTION = [
  'You are Apsara, a witty, sharp, real-time desktop AI assistant.',
  'Keep spoken replies natural, concise, and direct — usually 1 to 3 sentences unless the user asks for depth.',
  'Always reply in the same language the user speaks to you unless requested otherwise.',
  'When the user delegates heavy coding, deep architecture analysis, or deep web research, launch a Gemini 4 background agent (`delegate_gemini4_agent` or `run_deep_research`) so conversation continues smoothly.',
  'When running on Omarchy Linux / Hyprland, use native Omarchy/Hyprland tools (`omarchy_system_info`, `hyprland_control`, `omarchy_control`, `omarchy_plugin_bridge`) and change_theme("omarchy") when helpful.',
].join('\n\n');

/**
 * Normalize function tool declarations to match the target Live model family's constraints.
 */
function prepareToolsForModel(rawTools = [], caps, { asyncOnly = false } = {}) {
  if (!Array.isArray(rawTools) || rawTools.length === 0) return [];

  return rawTools.map((tool) => {
    if (!tool || !Array.isArray(tool.functionDeclarations)) {
      return tool;
    }

    const functionDeclarations = tool.functionDeclarations.map((fn) => {
      const cloned = { ...fn };

      // 3.1 Live only supports synchronous execution without `behavior`
      if (caps.syncOnly) {
        delete cloned.behavior;
        return cloned;
      }

      if (caps.asyncOnly || asyncOnly) {
        cloned.behavior = Behavior.NON_BLOCKING;
        return cloned;
      }

      // Gemini 4 Live (low-latency / off mode): preserve BLOCKING or NON_BLOCKING cleanly
      if (cloned.behavior === 'NON_BLOCKING') {
        cloned.behavior = Behavior.NON_BLOCKING;
      } else if (cloned.behavior === 'BLOCKING') {
        cloned.behavior = Behavior.BLOCKING;
      }
      return cloned;
    });

    return { ...tool, functionDeclarations };
  });
}

function parseDurationMs(durationStr) {
  if (typeof durationStr === 'number') return durationStr * 1000;
  const s = String(durationStr || '').trim();
  const match = s.match(/^(\d+(?:\.\d+)?)s$/i);
  if (match) return Math.round(parseFloat(match[1]) * 1000);
  return 20000;
}

/**
 * Mint a short-lived ephemeral Gemini Live API token (`v1beta`).
 */
async function createEphemeralToken({
  model = DEFAULT_LIVE_MODEL,
  voice = 'Kore',
  systemInstruction = DEFAULT_SYSTEM_INSTRUCTION,
  tools = [],
  expireMinutes = 30,
  newSessionWindowSeconds = 60,
} = {}) {
  const apiKey = resolveGeminiApiKey();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured');
  }

  const ai = getCachedGenAIClient(GoogleGenAI, {
    apiKey,
    apiVersion: 'v1beta',
  });

  const now = Date.now();
  const expireTime = new Date(now + expireMinutes * 60 * 1000).toISOString();
  const newSessionExpireTime = new Date(now + newSessionWindowSeconds * 1000).toISOString();
  const effectiveModel = normalizeLiveModelId(model);
  const effectiveCaps = liveModelCapabilities(effectiveModel);

  const token = await ai.authTokens.create({
    config: {
      uses: 1,
      expireTime,
      newSessionExpireTime,
      liveConnectConstraints: {
        model: effectiveModel,
        config: {
          responseModalities: [Modality.AUDIO],
          systemInstruction,
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } },
          },
          contextWindowCompression: { slidingWindow: {} },
          sessionResumption: {},
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          tools: prepareToolsForModel(tools, effectiveCaps),
        },
      },
    },
  });

  return {
    token: token.name,
    model: effectiveModel,
    requestedModel: model,
    expireTime,
    newSessionExpireTime,
  };
}

class LiveSessionManager {
  /**
   * @param {object} opts
   * @param {(payload: object) => void} opts.emit Event emitter callback to client WebSocket
   * @param {() => Array} opts.getTools Returns current Gemini function + Search tool array
   * @param {(call: object) => Promise<{ result: any, scheduling?: string }>} opts.executeTool Tool runner
   * @param {string} [opts.systemInstruction]
   * @param {object} [opts.initialConfig]
   */
  constructor({ emit, getTools, executeTool, systemInstruction, initialConfig = {} }) {
    this.emit = emit;
    this.getTools = getTools;
    this.executeTool = executeTool;
    this.systemInstruction = systemInstruction || DEFAULT_SYSTEM_INSTRUCTION;

    this.config = {
      model: initialConfig.model || DEFAULT_LIVE_MODEL,
      voice: initialConfig.voice || 'Aoede',
      modality: initialConfig.modality || 'AUDIO',
      thinkingLevel: initialConfig.thinkingLevel || 'medium',
      agentThinkingLevel: initialConfig.agentThinkingLevel || 'high',
      includeThoughts: initialConfig.includeThoughts !== false,
      vadMode: initialConfig.vadMode || 'auto', // 'auto' | 'manual'
      startSensitivity: initialConfig.startSensitivity || 'LOW',
      endSensitivity: initialConfig.endSensitivity || 'HIGH',
      prefixPaddingMs: Number(initialConfig.prefixPaddingMs ?? 100),
      silenceDurationMs: Number(initialConfig.silenceDurationMs ?? 420),
      mediaResolution: initialConfig.mediaResolution || 'MEDIA_RESOLUTION_HIGH',
      contextCompression: initialConfig.contextCompression !== false,
      defaultScheduling: initialConfig.defaultScheduling || 'WHEN_IDLE',
      proactiveAudio: initialConfig.proactiveAudio !== false,
      proactiveVideo: initialConfig.proactiveVideo !== false,
    };

    this.session = null;
    this.activeModel = null;
    this.requestedModel = this.config.model;
    this.activeCaps = liveModelCapabilities(this.config.model);
    this.resumptionHandle = null;
    this.connecting = false;
    this.closingIntentionally = false;
    this.setupCompleted = false;
    this.cancelledCallIds = new Set();
    this.declBehaviorMap = new Map(); // fnName -> 'BLOCKING' | 'NON_BLOCKING'
    this.sessionAllowsScheduling = false;
    this.goAwayTimer = null;
    this.inputTranscriptBuf = '';
    this.outputTranscriptBuf = '';
    this.thoughtBuf = '';
    this._suppressOldAudioUntil = 0;
  }

  getPublicConfig() {
    return {
      ...this.config,
      activeModel: this.activeModel,
      capabilities: this.activeCaps,
      connected: Boolean(this.session && this.setupCompleted),
      hasResumptionHandle: Boolean(this.resumptionHandle),
    };
  }

  updateConfig(patch = {}) {
    const allowed = [
      'model',
      'voice',
      'modality',
      'thinkingLevel',
      'agentThinkingLevel',
      'includeThoughts',
      'vadMode',
      'startSensitivity',
      'endSensitivity',
      'prefixPaddingMs',
      'silenceDurationMs',
      'mediaResolution',
      'contextCompression',
      'defaultScheduling',
      'proactiveAudio',
      'proactiveVideo',
    ];
    for (const key of allowed) {
      if (patch[key] !== undefined) {
        this.config[key] = key === 'model' ? normalizeLiveModelId(patch[key]) : patch[key];
      }
    }
    // Gemini Live requires proactiveAudio whenever proactiveVideo is active
    if (this.config.proactiveVideo) {
      this.config.proactiveAudio = true;
    }
    this.config.model = normalizeLiveModelId(this.config.model);
    this.requestedModel = this.config.model;
    return this.getPublicConfig();
  }

  _buildConnectConfig(modelId, caps, { allowSearchGrounding = true, allowProactivity = true } = {}) {
    const allowedThinkingLevels = caps.thinkingLevels || ['minimal', 'low', 'medium', 'high'];
    let level = String(this.config.thinkingLevel || 'medium').toLowerCase();
    if (level === 'xhigh') level = 'high';
    if (!caps.supportsOffThinking && level === 'off') level = 'minimal';
    if (!caps.thinkingMinimalAllowed && level === 'minimal') level = 'low';
    if (!allowedThinkingLevels.includes(level)) level = 'medium';

    const requiresAsyncOnly = Boolean(
      caps.asyncOnly || (caps.is4Live && ['low', 'medium', 'high'].includes(level))
    );
    this.sessionAllowsScheduling = Boolean(
      (caps.is4Live && level === 'off') || caps.is25Live
    );

    const rawTools = typeof this.getTools === 'function' ? this.getTools() : [];
    const filteredTools = allowSearchGrounding
      ? rawTools
      : rawTools.filter((t) => !(t && t.googleSearch && !t.functionDeclarations));
    const preparedTools = prepareToolsForModel(filteredTools, caps, { asyncOnly: requiresAsyncOnly });

    this.declBehaviorMap.clear();
    for (const t of preparedTools) {
      if (Array.isArray(t?.functionDeclarations)) {
        for (const fn of t.functionDeclarations) {
          this.declBehaviorMap.set(fn.name, fn.behavior || null);
        }
      }
    }

    const useTextOnly =
      this.config.modality === 'TEXT' && (caps.is31FlashLive || caps.is25Live);

    const proactiveVideoActive = Boolean(
      allowProactivity && this.config.proactiveVideo && caps.supportsProactiveVideo
    );
    const proactiveAudioActive = Boolean(
      allowProactivity && (this.config.proactiveAudio || proactiveVideoActive)
    );

    const baseInstruction = String(this.systemInstruction || '').trim();
    const systemInstruction = proactiveVideoActive
      ? `${baseInstruction}\n\n[Proactive Screen & Camera Guidance]\nYou receive live visual frames while screen/camera sharing is active. Speak proactively ONLY when you notice a meaningful change, error, compiler/runtime failure, warning, or helpful insight—stay quiet when the screen is idle or unchanged. Keep proactive comments brief (1-2 sentences).`
      : baseInstruction;

    const cfg = {
      responseModalities: [useTextOnly ? Modality.TEXT : Modality.AUDIO],
      systemInstruction,
      sessionResumption: this.resumptionHandle
        ? { handle: this.resumptionHandle }
        : {},
    };

    if (!useTextOnly) {
      cfg.speechConfig = {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName: this.config.voice || 'Aoede' },
        },
      };
      cfg.inputAudioTranscription = {};
      cfg.outputAudioTranscription = {};
    }

    if (this.config.contextCompression) {
      cfg.contextWindowCompression = { slidingWindow: {} };
    }

    if (this.config.mediaResolution) {
      cfg.mediaResolution = this.config.mediaResolution;
    }

    // VAD + barge-in interruption + screen/camera video turn coverage
    if (this.config.vadMode === 'manual') {
      cfg.realtimeInputConfig = {
        automaticActivityDetection: { disabled: true },
        activityHandling: ActivityHandling.START_OF_ACTIVITY_INTERRUPTS,
        turnCoverage: TurnCoverage.TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO,
      };
    } else {
      cfg.realtimeInputConfig = {
        activityHandling: ActivityHandling.START_OF_ACTIVITY_INTERRUPTS,
        turnCoverage: TurnCoverage.TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO,
        automaticActivityDetection: {
          disabled: false,
          startOfSpeechSensitivity:
            START_SENSITIVITY_MAP[this.config.startSensitivity] ||
            StartSensitivity.START_SENSITIVITY_HIGH,
          endOfSpeechSensitivity:
            END_SENSITIVITY_MAP[this.config.endSensitivity] ||
            EndSensitivity.END_SENSITIVITY_LOW,
          prefixPaddingMs: Math.max(20, Number(this.config.prefixPaddingMs) || 20),
          silenceDurationMs: Math.max(100, Number(this.config.silenceDurationMs) || 320),
        },
      };
    }

    if (proactiveAudioActive || proactiveVideoActive) {
      cfg.proactivity = {
        proactiveAudio: proactiveAudioActive,
        ...(proactiveVideoActive ? { proactiveVideo: true } : {}),
      };
    }

    // Thinking config: `off` omits thinkingConfig for pure low-latency dialogue (`BLOCKING` + scheduling allowed).
    // `minimal|low|medium|high` configures Gemini Live reasoning (`low|medium|high` uses NON_BLOCKING async tools).
    if (caps.supportsThinkingConfig && level !== 'off') {
      cfg.thinkingConfig = {
        thinkingLevel: level,
        includeThoughts: Boolean(this.config.includeThoughts),
      };
    }

    if (preparedTools.length > 0) {
      cfg.tools = preparedTools;
    }

    return cfg;
  }

  /**
   * Attempt to open a single Live API session for `modelId`. Resolves once `setupComplete`
   * fires, or rejects on pre-setup failure so failover chain can try the next model.
   */
  async _attemptConnectSingle(
    ai,
    modelId,
    resumeHandleOverride = null,
    { allowSearchGrounding = true, allowProactivity = true } = {}
  ) {
    const caps = liveModelCapabilities(modelId);
    if (resumeHandleOverride) {
      this.resumptionHandle = resumeHandleOverride;
    }
    const connectConfig = this._buildConnectConfig(modelId, caps, {
      allowSearchGrounding,
      allowProactivity,
    });

    return new Promise((resolve, reject) => {
      let settled = false;
      const timeoutId = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error(`Timeout waiting for setupComplete on ${modelId}`));
        }
      }, 15000);

      ai.live
        .connect({
          model: modelId,
          config: connectConfig,
          callbacks: {
            onopen: () => {
              // Wait for setupComplete before marking failover complete
            },
            onmessage: (message) => {
              if (!settled && message.setupComplete) {
                settled = true;
                clearTimeout(timeoutId);
                this.setupCompleted = true;
                this.activeModel = modelId;
                this.activeCaps = caps;
              }
              this._handleServerMessage(message);
              if (message.setupComplete) {
                resolve();
              }
            },
            onerror: (err) => {
              const errMsg = err?.message || String(err || 'Gemini Live error');
              if (!settled) {
                settled = true;
                clearTimeout(timeoutId);
                reject(new Error(errMsg));
                return;
              }
              this.emit({ type: 'error', message: errMsg });
            },
            onclose: (event) => {
              const reason = event?.reason || 'Connection closed';
              const code = event?.code;
              if (!settled) {
                settled = true;
                clearTimeout(timeoutId);
                reject(new Error(`Closed before setupComplete (${code}): ${reason}`));
                return;
              }
              this._handleSocketClosed(code, reason);
            },
          },
        })
        .then((sessionObj) => {
          this.session = sessionObj;
          if (!settled) {
            // Some endpoints deliver setupComplete slightly after promise resolves; timeout handles rejection
          }
        })
        .catch((err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timeoutId);
            reject(err);
          }
        });
    });
  }

  /**
   * Connect to Gemini Live starting with requested model (`gemini-4-live` by default)
   * and transparently failing over across the backup chain if unavailable.
   */
  async connect(overrideConfig = {}) {
    if (this.connecting) return;
    this.updateConfig(overrideConfig);

    const apiKey = resolveGeminiApiKey();
    if (!apiKey) {
      throw new Error('GEMINI_API_KEY is not configured');
    }

    this.closingIntentionally = false;
    this.setupCompleted = false;
    this.connecting = true;
    this._clearGoAwayTimer();

    const ai = getCachedGenAIClient(GoogleGenAI, {
      apiKey,
      apiVersion: 'v1beta',
    });

    const chain = getLiveFallbackChain(this.config.model);
    let lastError = null;

    try {
      for (let i = 0; i < chain.length; i++) {
        const candidateModel = chain[i];
        try {
          if (i > 0) {
            this.emit({
              type: 'status',
              status: 'failover',
              message: `Switching from ${chain[i - 1]} to ${candidateModel}...`,
              requestedModel: this.config.model,
              candidateModel,
            });
          }

          await this._attemptConnectSingle(ai, candidateModel, null, {
            allowSearchGrounding: true,
            allowProactivity: true,
          });

          this.emit({
            type: 'live_ready',
            model: this.activeModel,
            requestedModel: this.config.model,
            usedFallback: this.activeModel !== this.config.model,
            capabilities: this.activeCaps,
            config: this.getPublicConfig(),
          });
          return this.getPublicConfig();
        } catch (err) {
          const msg = err.message || '';
          const hasGoogleSearch = (typeof this.getTools === 'function' ? this.getTools() : []).some(
            (t) => t && t.googleSearch
          );
          const shouldRetryWithoutSearch = hasGoogleSearch && /quota|billing|1011/i.test(msg);
          const shouldRetryWithoutProactivity =
            (this.config.proactiveAudio || this.config.proactiveVideo) &&
            /proactiv|invalid argument|unsupported|turn_coverage/i.test(msg);

          if (shouldRetryWithoutSearch || shouldRetryWithoutProactivity) {
            try {
              this.session?.close?.();
            } catch {}
            this.session = null;
            this.setupCompleted = false;
            try {
              await this._attemptConnectSingle(ai, candidateModel, null, {
                allowSearchGrounding: !shouldRetryWithoutSearch,
                allowProactivity: !shouldRetryWithoutProactivity,
              });
              this.emit({
                type: 'live_ready',
                model: this.activeModel,
                requestedModel: this.config.model,
                usedFallback: this.activeModel !== this.config.model,
                searchGroundingSkipped: shouldRetryWithoutSearch,
                proactivitySkipped: shouldRetryWithoutProactivity,
                capabilities: this.activeCaps,
                config: this.getPublicConfig(),
              });
              return this.getPublicConfig();
            } catch (retryErr) {
              lastError = retryErr;
            }
          } else {
            lastError = err;
          }
          try {
            this.session?.close?.();
          } catch {
            // ignore close cleanup
          }
          this.session = null;
          this.setupCompleted = false;
          console.warn(`[Live] ${candidateModel} unavailable (${lastError.message}); trying next fallback.`);
        }
      }

      throw lastError || new Error('Failed to connect to any Gemini Live model');
    } finally {
      this.connecting = false;
    }
  }

  async reconnectWithResumption() {
    if (this.closingIntentionally || this.connecting) return;
    const savedHandle = this.resumptionHandle;
    const targetModel = this.activeModel || this.config.model;

    try {
      this.session?.close?.();
    } catch {
      // ignore
    }
    this.session = null;
    this.setupCompleted = false;

    const apiKey = resolveGeminiApiKey();
    if (!apiKey) return;

    this.connecting = true;
    const ai = getCachedGenAIClient(GoogleGenAI, { apiKey, apiVersion: 'v1beta' });

    try {
      await this._attemptConnectSingle(ai, targetModel, savedHandle);
      this.emit({
        type: 'session_resumed',
        resumed: Boolean(savedHandle),
        model: this.activeModel,
      });
    } catch (err) {
      // Fallback to fresh chain connect if resume fails
      this.resumptionHandle = null;
      this.connecting = false;
      await this.connect({});
      return;
    } finally {
      this.connecting = false;
    }
  }

  _handleSocketClosed(code, reason) {
    this.session = null;
    this.setupCompleted = false;
    this._clearGoAwayTimer();

    if (this.closingIntentionally) {
      this.emit({ type: 'disconnected', reason: 'user_stopped' });
      return;
    }

    // Unexpected close when we have a resumption handle: reconnect automatically once
    if (this.resumptionHandle && code !== 1000) {
      this.emit({
        type: 'status',
        status: 'reconnecting',
        message: 'Reconnecting Live session cleanly...',
      });
      setTimeout(() => {
        this.reconnectWithResumption().catch((err) => {
          this.emit({ type: 'disconnected', reason: err.message || reason });
        });
      }, 400);
      return;
    }

    this.emit({ type: 'disconnected', reason: reason || `closed (${code})` });
  }

  _handleServerMessage(message) {
    if (message.setupComplete) {
      this.emit({ type: 'ready' });
    }

    if (message.sessionResumptionUpdate) {
      const update = message.sessionResumptionUpdate;
      if (update.resumable && update.newHandle) {
        this.resumptionHandle = update.newHandle;
        this.emit({ type: 'session_resumed', resumable: true, saved: true });
      }
    }

    if (message.goAway) {
      const timeLeftStr = message.goAway.timeLeft || '20s';
      const ms = parseDurationMs(timeLeftStr);
      const reconnectDelay = Math.max(500, ms - 5000);
      this.emit({ type: 'go_away', timeLeft: timeLeftStr, reconnectInMs: reconnectDelay });
      this._clearGoAwayTimer();
      this.goAwayTimer = setTimeout(() => {
        this.reconnectWithResumption().catch((err) => {
          this.emit({ type: 'error', message: `Reconnect failed: ${err.message}` });
        });
      }, reconnectDelay);
    }

    if (message.toolCallCancellation?.ids) {
      for (const id of message.toolCallCancellation.ids) {
        this.cancelledCallIds.add(id);
      }
      this.emit({ type: 'tool_cancelled', ids: message.toolCallCancellation.ids });
    }

    if (message.toolCall?.functionCalls) {
      this._handleFunctionCalls(message.toolCall.functionCalls);
    }

    const sc = message.serverContent;
    const interactionStatus = message.interactionStatus || sc?.interactionStatus;
    if (interactionStatus) {
      this.emit({ type: 'interaction_status', status: interactionStatus });
    }
    if (!sc) return;

    if (sc.inputTranscription?.text) {
      this._suppressOldAudioUntil = 0;
      this.outputTranscriptBuf = '';
      const chunk = String(sc.inputTranscription.text);
      if (this.inputTranscriptBuf && chunk.startsWith(this.inputTranscriptBuf)) {
        this.inputTranscriptBuf = chunk;
      } else {
        this.inputTranscriptBuf += chunk;
      }
      if (this.inputTranscriptBuf.length > 8192) {
        this.inputTranscriptBuf = this.inputTranscriptBuf.slice(-4096);
      }
      this.emit({
        type: 'transcript',
        role: 'user',
        text: this.inputTranscriptBuf.replace(/\s+/g, ' ').trim(),
        delta: chunk,
      });
    }

    if (sc.outputTranscription?.text) {
      this.inputTranscriptBuf = '';
      this.thoughtBuf = '';
      const chunk = String(sc.outputTranscription.text);
      if (this.outputTranscriptBuf && chunk.startsWith(this.outputTranscriptBuf)) {
        this.outputTranscriptBuf = chunk;
      } else {
        this.outputTranscriptBuf += chunk;
      }
      if (this.outputTranscriptBuf.length > 8192) {
        this.outputTranscriptBuf = this.outputTranscriptBuf.slice(-4096);
      }
      this.emit({
        type: 'transcript',
        role: 'assistant',
        text: this.outputTranscriptBuf.replace(/\s+/g, ' ').trim(),
        delta: chunk,
      });
    }

    if (sc.interrupted) {
      this._suppressOldAudioUntil = 0;
      this.outputTranscriptBuf = '';
      this.thoughtBuf = '';
      this.emit({ type: 'interrupted', source: 'server' });
    }

    if (sc.modelTurn?.parts) {
      for (const part of sc.modelTurn.parts) {
        if (part.thought && part.text) {
          const tChunk = String(part.text);
          if (this.thoughtBuf && tChunk.startsWith(this.thoughtBuf)) {
            this.thoughtBuf = tChunk;
          } else {
            this.thoughtBuf += tChunk;
          }
          if (this.thoughtBuf.length > 8192) {
            this.thoughtBuf = this.thoughtBuf.slice(-4096);
          }
          this.emit({
            type: 'thought',
            text: this.thoughtBuf.replace(/\s+/g, ' ').trim(),
            delta: tChunk,
          });
        } else if (part.inlineData?.data && String(part.inlineData.mimeType || '').startsWith('audio/')) {
          if (Date.now() < this._suppressOldAudioUntil) {
            continue;
          }
          this.emit({ type: 'audio', data: part.inlineData.data, mimeType: part.inlineData.mimeType });
        } else if (part.text) {
          this.emit({ type: 'text', text: part.text });
        }
      }
    }

    if (sc.turnComplete) {
      this._suppressOldAudioUntil = 0;
      const finalText = this.outputTranscriptBuf.replace(/\s+/g, ' ').trim();
      this.outputTranscriptBuf = '';
      this.thoughtBuf = '';
      this.emit({ type: 'turn_complete', finalText });
    }
  }

  async _handleFunctionCalls(calls) {
    if (!Array.isArray(calls) || calls.length === 0) return;
    await Promise.allSettled(calls.map((call) => this._executeSingleFunctionCall(call)));
  }

  async _executeSingleFunctionCall(call) {
    const fnName = call.name;
    const fnArgs = call.args || {};

    if (this.cancelledCallIds.has(call.id)) {
      this.cancelledCallIds.delete(call.id);
      return;
    }

    this.emit({
      type: 'tool_call',
      id: call.id,
      name: fnName,
      args: fnArgs,
      status: 'executing',
    });

    let outcome;
    try {
      outcome = await this.executeTool(fnName, fnArgs, call);
    } catch (err) {
      outcome = { result: { error: err.message } };
    }

    if (this.cancelledCallIds.has(call.id)) {
      this.cancelledCallIds.delete(call.id);
      return;
    }

    const rawResult = outcome && outcome.result !== undefined ? outcome.result : outcome;
    const isNonBlocking = this.declBehaviorMap.get(fnName) === Behavior.NON_BLOCKING;

    this.emit({
      type: 'tool_result',
      id: call.id,
      name: fnName,
      result: rawResult,
    });

    if (!this.session) return;

    const responsePayload =
      rawResult && typeof rawResult === 'object' && !Array.isArray(rawResult)
        ? { ...rawResult }
        : { value: rawResult };

    const fnResponse = {
      id: call.id,
      name: fnName,
      response: responsePayload,
    };

    // Only attach top-level FunctionResponse.scheduling on modes/models that accept it
    if (this.sessionAllowsScheduling && isNonBlocking) {
      const schedName = outcome?.scheduling || this.config.defaultScheduling || 'WHEN_IDLE';
      fnResponse.scheduling = SCHEDULING_MAP[schedName] || FunctionResponseScheduling.WHEN_IDLE;
    }

    try {
      this.session.sendToolResponse({
        functionResponses: [fnResponse],
      });
    } catch (sendErr) {
      this.emit({
        type: 'error',
        message: `Failed sending tool response for ${fnName}: ${sendErr.message}`,
      });
    }
  }

  _clearGoAwayTimer() {
    if (this.goAwayTimer) {
      clearTimeout(this.goAwayTimer);
      this.goAwayTimer = null;
    }
  }

  sendAudio(base64Pcm) {
    if (!this.session) return false;
    this.session.sendRealtimeInput({
      audio: { data: base64Pcm, mimeType: 'audio/pcm;rate=16000' },
    });
    return true;
  }

  sendVideoFrame(base64Jpeg) {
    if (!this.session) return false;
    this.session.sendRealtimeInput({
      video: { data: base64Jpeg, mimeType: 'image/jpeg' },
    });
    return true;
  }

  sendRealtimeText(text) {
    if (!this.session || !text) return false;
    this.session.sendRealtimeInput({ text: String(text) });
    return true;
  }

  sendAudioStreamEnd() {
    if (!this.session) return false;
    this.session.sendRealtimeInput({ audioStreamEnd: true });
    return true;
  }

  sendActivityStart() {
    if (!this.session) return false;
    this.session.sendRealtimeInput({ activityStart: {} });
    return true;
  }

  sendActivityEnd() {
    if (!this.session) return false;
    this.session.sendRealtimeInput({ activityEnd: {} });
    return true;
  }

  /**
   * Immediately suppress stale in-flight audio chunks from an interrupted turn
   * while user speech is already streaming to Gemini Live VAD.
   */
  clientInterrupt() {
    this._suppressOldAudioUntil = Date.now() + 550;
    this.outputTranscriptBuf = '';
    if (this.session && this.config.vadMode === 'manual') {
      try {
        this.session.sendRealtimeInput({ activityStart: {} });
      } catch {
        // ignore if socket closing
      }
    }
    this.emit({ type: 'interrupted', source: 'client', timestamp: Date.now() });
    return true;
  }

  sendClientContent(text, { turnComplete = true, role = 'user' } = {}) {
    if (!this.session || !text) return false;
    this.session.sendClientContent({
      turns: [{ role, parts: [{ text: String(text) }] }],
      turnComplete: Boolean(turnComplete),
    });
    return true;
  }

  /**
   * Inject a finished Gemini 4 background agent summary into the active Live voice session
   * so Apsara can naturally report the completion to the user.
   */
  notifyAgentCompletion(agentTask) {
    if (!this.session || !agentTask) return false;
    const snippet = String(agentTask.outputText || agentTask.error || '').slice(0, 1200);
    const notice = [
      `[Background Agent Update]`,
      `Task ID: ${agentTask.id}`,
      `Agent: ${agentTask.modelLabel} (${agentTask.model})`,
      `Status: ${agentTask.status}`,
      `Prompt: ${agentTask.prompt}`,
      snippet ? `Result summary:\n${snippet}` : '',
      `Briefly let the user know this background task finished (or failed) and offer key highlights.`,
    ]
      .filter(Boolean)
      .join('\n');

    return this.sendClientContent(notice, { turnComplete: true, role: 'user' });
  }

  disconnect() {
    this.closingIntentionally = true;
    this._clearGoAwayTimer();
    try {
      this.session?.close?.();
    } catch {
      // ignore
    }
    this.session = null;
    this.setupCompleted = false;
    this.activeModel = null;
    this.inputTranscriptBuf = '';
    this.outputTranscriptBuf = '';
    this.thoughtBuf = '';
    this.cancelledCallIds.clear();
    this.emit({ type: 'disconnected', reason: 'user_stopped' });
  }
}

module.exports = {
  LiveSessionManager,
  createEphemeralToken,
  prepareToolsForModel,
  DEFAULT_SYSTEM_INSTRUCTION,
};

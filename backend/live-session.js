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
const { apiKeyPool } = require('./api-key-pool');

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
  'You are Apsara, a crisp real-time desktop voice automation controller.',
  'Whenever the user asks to open an app, browse, click, type, edit, or perform any desktop task, immediately call run_computer_task with a clear explicit goal.',
  'Because run_computer_task executes asynchronously in the background, briefly acknowledge starting it and stay ready for conversation or cancellation.',
  'If the user asks what is currently on screen without acting, call inspect_screen and describe concisely.',
  'Keep spoken replies natural, direct, and concise (1-2 sentences).',
].join('\n\n');

const SILENT_PCM_100MS_B64 = Buffer.alloc(3200).toString('base64');

function normalizeJsonSchemaTypes(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(normalizeJsonSchemaTypes);
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'type' && typeof v === 'string') {
      out[k] = v.toLowerCase();
    } else if (v && typeof v === 'object') {
      out[k] = normalizeJsonSchemaTypes(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function prepareInteractionTools(rawTools = [], caps, { allowSearchGrounding = true } = {}) {
  const out = [];
  for (const t of rawTools || []) {
    if (!t) continue;
    if (t.googleSearch && allowSearchGrounding) {
      out.push({ type: 'google_search' });
    }
    if (Array.isArray(t.functionDeclarations)) {
      for (const fn of t.functionDeclarations) {
        out.push({
          type: 'function',
          name: fn.name,
          description: fn.description || '',
          parameters: normalizeJsonSchemaTypes(
            fn.parameters || { type: 'object', properties: {} }
          ),
        });
      }
    }
  }
  return out;
}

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

      // Gemini 4 Live / 3.8 Live: preserve BLOCKING or NON_BLOCKING cleanly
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

  if (effectiveCaps.transport === 'interactions') {
    const interaction = await ai.interactions.create({
      model: effectiveModel,
      store: false,
      system_instruction: systemInstruction,
      tools: prepareInteractionTools(tools, effectiveCaps),
      generation_config: {
        speech_config: [{ voice: voice || 'Aoede', language: 'en-US' }],
      },
    });
    const tokenResp = await ai.interactions.authTokens.create(interaction.id, {
      api_version: 'v1beta',
    });
    return {
      token: tokenResp.auth_token,
      interactionId: interaction.id,
      model: effectiveModel,
      requestedModel: model,
      expireTime,
      newSessionExpireTime,
    };
  }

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
      thinkingLevel: initialConfig.thinkingLevel || 'minimal',
      agentThinkingLevel: initialConfig.agentThinkingLevel || 'high',
      includeThoughts: initialConfig.includeThoughts !== false,
      vadMode: initialConfig.vadMode || 'auto', // 'auto' | 'manual'
      speechSpeed: String(initialConfig.speechSpeed || '1.0'),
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
    this.transportMode = 'bidi';
    this.activeInteractionId = null;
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
    this.keepaliveTimer = null;
    this._lastAudioSentAt = 0;
    this.interactionTranscripts = new Map();
    this.inputTranscriptBuf = '';
    this.outputTranscriptBuf = '';
    this.thoughtBuf = '';
    this.recentTurns = [];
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
      'speechSpeed',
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
        if (key === 'model') {
          const nextModel = normalizeLiveModelId(patch[key]);
          if (nextModel !== this.config.model) {
            this.resumptionHandle = null;
          }
          this.config[key] = nextModel;
        } else {
          this.config[key] = patch[key];
        }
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
    let level = String(this.config.thinkingLevel || caps.defaultThinkingLevel || 'minimal').toLowerCase();
    if (level === 'xhigh') level = 'high';
    if (!caps.supportsOffThinking && level === 'off') {
      level = caps.defaultThinkingLevel || 'minimal';
    }
    if (caps.requiresThinkingLevel && (level === 'off' || level === 'minimal')) {
      level = 'low';
    }
    if (!caps.thinkingMinimalAllowed && level === 'minimal') level = 'low';
    if (!allowedThinkingLevels.includes(level)) level = caps.defaultThinkingLevel || 'low';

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
    const speed = String(this.config.speechSpeed || '1.0');
    const speedAllowed = caps.isLive1 || caps.isDuplex || caps.is31FlashLive;
    const speedHints = {
      '0.75': '\n\n[Speaking Pace]\nSpeak slowly, deliberately, and clearly (~0.75x pace).',
      '1.25': '\n\n[Speaking Pace]\nSpeak briskly and energetically (~1.25x pace).',
      '1.5': '\n\n[Speaking Pace]\nSpeak fast and concisely (~1.5x pace).',
      '1.75': '\n\n[Speaking Pace]\nSpeak very fast (~1.75x pace) with minimal pauses.',
      '2.0': '\n\n[Speaking Pace]\nSpeak rapidly at double-time (~2.0x pace), crisp and ultra-concise.',
    };
    const speedHint = speedAllowed ? (speedHints[speed] || '') : '';
    const historyCtx =
      !this.resumptionHandle && Array.isArray(this.recentTurns) && this.recentTurns.length > 0
        ? `\n\n[Recent Conversation Context]\n${this.recentTurns.slice(-8).map((t) => `${t.role.toUpperCase()}: ${t.text}`).join('\n')}`
        : '';
    const systemInstruction = proactiveVideoActive
      ? `${baseInstruction}${speedHint}${historyCtx}\n\n[Proactive Screen & Camera Guidance]\nYou receive live visual frames while screen/camera sharing is active. Speak proactively ONLY when you notice a meaningful change, error, compiler/runtime failure, warning, or helpful insight—stay quiet when the screen is idle or unchanged. Keep proactive comments brief (1-2 sentences).`
      : `${baseInstruction}${speedHint}${historyCtx}`;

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

  _startKeepaliveTimer() {
    this._stopKeepaliveTimer();
    this._lastAudioSentAt = Date.now();
    this.keepaliveTimer = setInterval(() => {
      if (
        !this.session ||
        this.transportMode !== 'interactions' ||
        this.closingIntentionally ||
        Date.now() - this._lastAudioSentAt < 180
      ) {
        return;
      }
      this._lastAudioSentAt = Date.now();
      this.session
        .send({ event_type: 'input.audio.append', data: SILENT_PCM_100MS_B64 })
        .catch(() => {});
    }, 180);
  }

  _stopKeepaliveTimer() {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  async _closeActiveSession() {
    this._stopKeepaliveTimer();
    const s = this.session;
    const mode = this.transportMode;
    this.session = null;
    this.setupCompleted = false;
    this.activeInteractionId = null;
    this.interactionTranscripts.clear();
    if (!s) return;
    try {
      if (mode === 'interactions' && typeof s.complete === 'function') {
        await s.complete().catch(() => s.detach?.().catch(() => {}));
      } else {
        s.close?.();
      }
    } catch {
      // Ignore close cleanup errors
    }
  }

  async _attemptConnectInteractions(
    ai,
    modelId,
    caps,
    { allowSearchGrounding = true, allowProactivity = true } = {}
  ) {
    const allowedThinkingLevels = caps.thinkingLevels || ['minimal', 'low', 'medium', 'high'];
    let level = String(this.config.thinkingLevel || caps.defaultThinkingLevel || 'minimal').toLowerCase();
    if (level === 'xhigh' || level === 'off') level = caps.defaultThinkingLevel || 'minimal';
    if (!allowedThinkingLevels.includes(level)) level = caps.defaultThinkingLevel || 'minimal';

    const rawTools = typeof this.getTools === 'function' ? this.getTools() : [];
    const interTools = prepareInteractionTools(rawTools, caps, { allowSearchGrounding });
    this.declBehaviorMap.clear();
    for (const t of rawTools) {
      if (Array.isArray(t?.functionDeclarations)) {
        for (const fn of t.functionDeclarations) {
          this.declBehaviorMap.set(fn.name, Behavior.NON_BLOCKING);
        }
      }
    }
    this.sessionAllowsScheduling = false;

    const proactiveVideoActive = Boolean(
      allowProactivity && this.config.proactiveVideo && caps.supportsProactiveVideo
    );
    const proactiveAudioActive = Boolean(
      allowProactivity && (this.config.proactiveAudio || proactiveVideoActive)
    );

    const baseInstruction = String(this.systemInstruction || '').trim();
    const speed = String(this.config.speechSpeed || '1.0');
    const speedAllowed = caps.isLive1 || caps.isDuplex || caps.is31FlashLive;
    const speedHints = {
      '0.75': '\n\n[Speaking Pace]\nSpeak slowly, deliberately, and clearly (~0.75x pace).',
      '1.25': '\n\n[Speaking Pace]\nSpeak briskly and energetically (~1.25x pace).',
      '1.5': '\n\n[Speaking Pace]\nSpeak fast and concisely (~1.5x pace).',
      '1.75': '\n\n[Speaking Pace]\nSpeak very fast (~1.75x pace) with minimal pauses.',
      '2.0': '\n\n[Speaking Pace]\nSpeak rapidly at double-time (~2.0x pace), crisp and ultra-concise.',
    };
    const speedHint = speedAllowed ? (speedHints[speed] || '') : '';
    const duplexRule = caps.isDuplex
      ? '\n\n[CRITICAL TOOL EXECUTION RULE]\nYou MUST invoke your function tools whenever the user asks to act, open/close/switch widget windows (control_widget_ui), check system/battery (get_system_status), run Python (run_python), automate desktop tasks (run_computer_task), or exit/say goodbye (bye). NEVER say "shutting down", "opening the window", or "switching now" without actually calling the corresponding tool first.'
      : '';
    const historyCtx =
      !this.resumptionHandle && Array.isArray(this.recentTurns) && this.recentTurns.length > 0
        ? `\n\n[Recent Conversation Context]\n${this.recentTurns.slice(-8).map((t) => `${t.role.toUpperCase()}: ${t.text}`).join('\n')}`
        : '';
    const systemInstruction = proactiveVideoActive
      ? `${baseInstruction}${speedHint}${duplexRule}${historyCtx}\n\n[Proactive Screen Guidance]\nYou see the user's live desktop/camera frames. Stay concise and only speak unprompted if something urgent or noteworthy changes on screen.`
      : `${baseInstruction}${speedHint}${duplexRule}${historyCtx}`;

    const genConfig = {
      speech_config: [{ voice: this.config.voice || 'Aoede', language: 'en-US' }],
    };
    if (!caps.isDuplex) {
      genConfig.thinking_level = level;
      genConfig.audio_config = {
        vad_mode: this.config.vadMode === 'manual' ? 'manual' : 'auto',
      };
    }
    if (proactiveAudioActive || proactiveVideoActive) {
      genConfig.proactivity_config = {
        ...(proactiveAudioActive ? { proactive_audio: true } : {}),
        ...(proactiveVideoActive ? { proactive_video: true } : {}),
      };
    }

    const interaction = await ai.interactions.create(
      {
        model: modelId,
        store: false,
        system_instruction: systemInstruction,
        ...(interTools.length > 0 ? { tools: interTools } : {}),
        generation_config: genConfig,
      },
      { timeout_ms: 7000 }
    );

    const conn = await ai.interactions.connect(
      interaction.id,
      { api_version: 'v1beta' },
      { timeout_ms: 7000 }
    );

    this.transportMode = 'interactions';
    this.session = conn;
    this.activeInteractionId = interaction.id;
    this.activeModel = modelId;
    this.activeCaps = caps;
    this.setupCompleted = true;
    this.interactionTranscripts.clear();

    if (caps.needsContinuousAudioKeepalive) {
      this._startKeepaliveTimer();
      conn.send({ event_type: 'input.audio.append', data: SILENT_PCM_100MS_B64 }).catch(() => {});
    }

    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.emit({ type: 'ready' });
          resolve();
        }
      }, 400);

      (async () => {
        try {
          for await (const ev of conn.receive()) {
            if (
              !settled &&
              (ev.event_type === 'interaction.connected' ||
                ev.event_type === 'interaction.status_update' ||
                ev.event_type === 'output.audio.append')
            ) {
              settled = true;
              clearTimeout(timer);
              this.emit({ type: 'ready' });
              resolve();
            } else if (!settled && ev.event_type === 'error') {
              settled = true;
              clearTimeout(timer);
              reject(new Error(ev.error?.message || 'Live Interactions setup error'));
              return;
            }
            this._handleInteractionEvent(ev);
          }
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error(`Closed before connected on ${modelId}`));
            return;
          }
          this._handleSocketClosed(1000, 'stream_ended');
        } catch (err) {
          const msg = err?.message || String(err || 'Live Interactions closed');
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error(msg));
            return;
          }
          if (!this.closingIntentionally) {
            this._handleSocketClosed(1006, msg);
          }
        }
      })();
    });
  }

  _handleInteractionEvent(ev) {
    if (!ev || !ev.event_type) return;
    switch (ev.event_type) {
      case 'interaction.connected':
        break;
      case 'output.audio.append':
        if (ev.data && Date.now() >= this._suppressOldAudioUntil) {
          this.emit({ type: 'audio', data: ev.data, mimeType: 'audio/pcm;rate=24000' });
        }
        break;
      case 'interaction.usage':
      case 'usage': {
        const u = ev.usage || ev.interaction?.usage || ev;
        if (u) {
          apiKeyPool.recordUsage({
            apiKey: this._activeApiKey,
            model: this.activeModel || this.config.model,
            inputTokens: u.input_tokens || u.prompt_token_count || 0,
            outputTokens: u.output_tokens || u.candidates_token_count || 0,
            totalTokens: u.total_tokens || u.total_token_count || 0,
          });
          this.emit({ type: 'usage_updated', usage: apiKeyPool.getPublicSummary() });
        }
        break;
      }
      case 'output.transcript.start': {
        const tid = ev.transcript_id || 'default';
        const role = ev.source === 'user' ? 'user' : 'assistant';
        this.interactionTranscripts.set(tid, { role, text: '' });
        if (role === 'user') this._suppressOldAudioUntil = 0;
        break;
      }
      case 'output.transcript.delta': {
        const tid = ev.transcript_id || 'default';
        const entry = this.interactionTranscripts.get(tid) || { role: 'assistant', text: '' };
        const chunk = ev.text === undefined ? '' : String(ev.text);
        if (chunk === '') {
          entry.text = '';
        } else {
          entry.text += chunk;
        }
        if (entry.text.length > 8192) entry.text = entry.text.slice(-4096);
        this.interactionTranscripts.set(tid, entry);
        const clean = entry.text.replace(/\s+/g, ' ').trim();
        if (clean) {
          this.emit({ type: 'transcript', role: entry.role, text: clean, delta: chunk });
        }
        break;
      }
      case 'output.transcript.stop': {
        const tid = ev.transcript_id || 'default';
        const entry = this.interactionTranscripts.get(tid);
        if (entry) {
          const clean = entry.text.replace(/\s+/g, ' ').trim();
          if (entry.role === 'assistant' && clean) {
            this.outputTranscriptBuf = clean;
          }
          this.interactionTranscripts.delete(tid);
        }
        break;
      }
      case 'output.interrupted':
        this._suppressOldAudioUntil = 0;
        this.outputTranscriptBuf = '';
        this.emit({ type: 'interrupted', source: 'server' });
        break;
      case 'function_call':
        this._handleFunctionCalls([
          {
            id: ev.call_id || `fc_${Date.now()}`,
            name: ev.name,
            args: ev.arguments || {},
          },
        ]);
        break;
      case 'interaction.status_update': {
        const st = String(ev.status || '').toUpperCase();
        this.emit({ type: 'interaction_status', status: st });
        if (ev.status === 'idle') {
          this._suppressOldAudioUntil = 0;
          const finalText = this.outputTranscriptBuf;
          this.outputTranscriptBuf = '';
          this.emit({ type: 'turn_complete', finalText });
        }
        break;
      }
      case 'interaction.requires_reconnection':
        if (!this.closingIntentionally) {
          this.emit({ type: 'status', status: 'reconnecting', message: 'Reconnecting Live session...' });
          this.connect({}).catch((err) => this.emit({ type: 'error', message: err.message }));
        }
        break;
      case 'error':
        this.emit({ type: 'error', message: ev.error?.message || 'Gemini Live error' });
        break;
      default:
        break;
    }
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
    if (caps.transport === 'interactions') {
      return this._attemptConnectInteractions(ai, modelId, caps, {
        allowSearchGrounding,
        allowProactivity,
      });
    }
    this.transportMode = 'bidi';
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

    const apiKey = apiKeyPool.getActiveKey() || resolveGeminiApiKey();
    if (!apiKey) {
      throw new Error('GEMINI_API_KEY is not configured');
    }
    this._activeApiKey = apiKey;

    this.closingIntentionally = false;
    this.setupCompleted = false;
    this.connecting = true;
    this._clearGoAwayTimer();

    const ai = getCachedGenAIClient(GoogleGenAI, {
      apiKey,
      apiVersion: 'v1beta',
    });

    const chain = getLiveFallbackChain(this.config.model);
    if (!this.rateLimitedUntil) this.rateLimitedUntil = new Map();
    let lastError = null;

    try {
      for (let i = 0; i < chain.length; i++) {
        const candidateModel = chain[i];
        const cooldownUntil = this.rateLimitedUntil.get(candidateModel) || 0;
        if (i > 0 && Date.now() < cooldownUntil) {
          continue;
        }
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
          apiKeyPool.recordUsage({ apiKey, model: this.activeModel, requests: 1 });
          this.emit({ type: 'usage_updated', usage: apiKeyPool.getPublicSummary() });
          return this.getPublicConfig();
        } catch (err) {
          const msg = err.message || '';
          if (/429|rate limit|quota/i.test(msg)) {
            const ttl = /per day/i.test(msg) ? 300000 : 12000;
            this.rateLimitedUntil.set(candidateModel, Date.now() + ttl);
            apiKeyPool.markExhausted(apiKey, msg, candidateModel);
            this.emit({ type: 'usage_updated', usage: apiKeyPool.getPublicSummary() });
          }
          const hasGoogleSearch = (typeof this.getTools === 'function' ? this.getTools() : []).some(
            (t) => t && t.googleSearch
          );
          const shouldRetryWithoutSearch = hasGoogleSearch && /quota|billing|1011/i.test(msg);
          const shouldRetryWithoutProactivity =
            (this.config.proactiveAudio || this.config.proactiveVideo) &&
            /proactiv|invalid argument|unsupported|turn_coverage/i.test(msg);

          if (shouldRetryWithoutSearch || shouldRetryWithoutProactivity) {
            await this._closeActiveSession();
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
          await this._closeActiveSession();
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
    if (this.transportMode === 'interactions' || this.activeCaps?.transport === 'interactions') {
      await this._closeActiveSession();
      await this.connect({});
      return;
    }
    const savedHandle = this.resumptionHandle;
    const targetModel = this.activeModel || this.config.model;

    await this._closeActiveSession();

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

    if (message.usageMetadata) {
      const um = message.usageMetadata;
      apiKeyPool.recordUsage({
        apiKey: this._activeApiKey,
        model: this.activeModel || this.config.model,
        inputTokens: um.promptTokenCount || 0,
        outputTokens: um.responseTokenCount || um.candidatesTokenCount || 0,
        totalTokens: um.totalTokenCount || 0,
      });
      this.emit({ type: 'usage_updated', usage: apiKeyPool.getPublicSummary() });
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
      if (this.transportMode === 'interactions') {
        await this.session.send({
          event_type: 'function_result',
          call_id: call.id,
          name: fnName,
          result: responsePayload,
          ...(responsePayload.error ? { is_error: true } : {}),
        });
      } else {
        this.session.sendToolResponse({
          functionResponses: [fnResponse],
        });
      }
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
    if (this.transportMode === 'interactions') {
      this._lastAudioSentAt = Date.now();
      this.session.send({ event_type: 'input.audio.append', data: base64Pcm }).catch(() => {});
      return true;
    }
    this.session.sendRealtimeInput({
      audio: { data: base64Pcm, mimeType: 'audio/pcm;rate=16000' },
    });
    return true;
  }

  sendVideoFrame(base64Jpeg, mimeType = 'image/jpeg') {
    if (!this.session) return false;
    if (this.transportMode === 'interactions') {
      this.session
        .send({
          event_type: 'input.video.append',
          data: base64Jpeg,
          mime_type: mimeType,
          stream_id: 'screen',
        })
        .catch(() => {});
      return true;
    }
    this.session.sendRealtimeInput({
      video: { data: base64Jpeg, mimeType },
    });
    return true;
  }

  sendRealtimeText(text) {
    if (!this.session || !text) return false;
    if (this.transportMode === 'interactions') {
      return this.sendClientContent(text, { turnComplete: true, role: 'user' });
    }
    this.session.sendRealtimeInput({ text: String(text) });
    return true;
  }

  sendAudioStreamEnd() {
    if (!this.session) return false;
    if (this.transportMode === 'interactions') {
      this.session.send({ event_type: 'input.audio.stop' }).catch(() => {});
      return true;
    }
    this.session.sendRealtimeInput({ audioStreamEnd: true });
    return true;
  }

  sendActivityStart() {
    if (!this.session) return false;
    if (this.transportMode === 'interactions') {
      this.session.send({ event_type: 'input.audio.activity_start' }).catch(() => {});
      return true;
    }
    this.session.sendRealtimeInput({ activityStart: {} });
    return true;
  }

  sendActivityEnd() {
    if (!this.session) return false;
    if (this.transportMode === 'interactions') {
      this.session.send({ event_type: 'input.audio.activity_end' }).catch(() => {});
      return true;
    }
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
        if (this.transportMode === 'interactions') {
          this.session.send({ event_type: 'input.audio.activity_start' }).catch(() => {});
        } else {
          this.session.sendRealtimeInput({ activityStart: {} });
        }
      } catch {
        // ignore if socket closing
      }
    }
    this.emit({ type: 'interrupted', source: 'client', timestamp: Date.now() });
    return true;
  }

  sendClientContent(text, { turnComplete = true, role = 'user' } = {}) {
    if (!this.session || !text) return false;
    if (this.transportMode === 'interactions') {
      if (this.activeCaps && !this.activeCaps.supportsDiscreteInput) {
        return false;
      }
      this.session
        .send({
          event_type: 'input',
          content: [{ type: 'text', text: String(text) }],
          mode: turnComplete ? 'immediate' : 'silent',
        })
        .catch(() => {});
      return true;
    }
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

  _recordTurn(role, text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    if (!Array.isArray(this.recentTurns)) this.recentTurns = [];
    const last = this.recentTurns[this.recentTurns.length - 1];
    if (last && last.role === role) {
      last.text = clean.slice(0, 400);
    } else {
      this.recentTurns.push({ role, text: clean.slice(0, 400) });
      if (this.recentTurns.length > 12) this.recentTurns.shift();
    }
  }

  disconnect({ silent = false } = {}) {
    this.closingIntentionally = true;
    this._clearGoAwayTimer();
    this._stopKeepaliveTimer();
    const s = this.session;
    const mode = this.transportMode;
    this.session = null;
    this.setupCompleted = false;
    this.activeModel = null;
    this.activeInteractionId = null;
    this.interactionTranscripts.clear();
    if (s) {
      try {
        if (mode === 'interactions' && typeof s.complete === 'function') {
          s.complete().catch(() => s.detach?.().catch(() => {}));
        } else {
          s.close?.();
        }
      } catch {
        // ignore
      }
    }
    this.inputTranscriptBuf = '';
    this.outputTranscriptBuf = '';
    this.thoughtBuf = '';
    this.cancelledCallIds.clear();
    if (!silent) {
      this.emit({ type: 'disconnected', reason: 'user_stopped' });
    }
  }
}

module.exports = {
  LiveSessionManager,
  createEphemeralToken,
  prepareToolsForModel,
  prepareInteractionTools,
  DEFAULT_SYSTEM_INSTRUCTION,
};

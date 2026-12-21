/**
 * Apsara Automation Widget — Gemini Model Registry & Capabilities
 *
 * Uses Gemini 4 Live (`gemini-4-live`) as primary with automatic fallback to
 * Gemini 3.1 Live (`gemini-3.1-flash-live-preview`), plus Gemini 4 Computer Use
 * models (`gemini-4-hydrogen` primary + automatic fallbacks) for desktop control.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const AVAILABLE_VOICES = [
  'Aoede',
  'Kore',
  'Puck',
  'Charon',
  'Fenrir',
  'Leda',
  'Orus',
  'Zephyr',
];

const LIVE_MODELS = [
  {
    id: 'gemini-live-1',
    label: 'Gemini Live 1',
    description: 'Primary hybrid voice model that speaks & listens live while tasks run',
    badge: 'HYBRID',
  },
  {
    id: 'gemini-live-duplex-1',
    label: 'Gemini Live Duplex 1',
    description: 'Continuous full-duplex see/hear/speak peer voice stream',
    badge: 'DUPLEX',
  },
  {
    id: 'gemini-4-live',
    label: 'Gemini 4 Live',
    description: 'Unified Bidi Live voice + background reasoning model',
    badge: 'GEMINI 4',
  },
  {
    id: 'gemini-3.8-live-extended-thinking',
    label: '3.8 Live Thinking',
    description: 'Background-reasoning Live voice model with spoken updates',
    badge: 'THINKING',
  },
  {
    id: 'gemini-3.8-live',
    label: '3.8 Live',
    description: 'Async non-blocking Live voice orchestrator',
    badge: 'ASYNC',
  },
  {
    id: 'gemini-3.1-flash-live-preview',
    label: '3.1 Live',
    description: 'Fast synchronous Live failover model',
    badge: 'FAILOVER',
  },
];

const CU_MODELS = [
  {
    id: 'gemini-3.5-flash-lite',
    label: '3.5 Flash Lite',
    description: 'Ultra-fast low-cost default worker with hybrid auto-escalation',
    badge: 'DEFAULT',
  },
  {
    id: 'gemini-4-helium',
    label: '4 Helium',
    description: 'Fast Gen-4 frontier worker for hybrid escalation',
    badge: 'HYBRID UP',
  },
  {
    id: 'gemini-4-hydrogen',
    label: '4 Hydrogen',
    description: 'Balanced frontier desktop Computer Use model',
    badge: 'GEMINI 4',
  },
  {
    id: 'gemini-4-neon',
    label: '4 Neon',
    description: 'Frontier multimodal deep-reasoning Computer Use model',
    badge: 'GEMINI 4',
  },
  {
    id: 'gemini-4-carbon',
    label: '4 Carbon',
    description: 'Heavyweight frontier reasoning for complex visual UIs',
    badge: 'HEAVY',
  },
  {
    id: 'gemini-3.8-flash',
    label: '3.8 Flash',
    description: 'Reliable Flash Computer Use fallback model',
    badge: 'FALLBACK',
  },
  {
    id: 'gemini-4-argon',
    label: '4 Argon',
    description: 'Efficient Gemini 4 frontier Computer Use model',
    badge: 'GEMINI 4',
  },
];

const DEFAULT_LIVE_MODEL = 'gemini-live-1';
const DEFAULT_BACKUP_LIVE_MODEL = 'gemini-4-live';
const DEFAULT_CU_MODEL = 'gemini-3.5-flash-lite';
const ESCALATION_CU_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-4-helium',
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-3.8-flash',
  'gemini-4-argon',
];

function getCuEscalationChain(startModel = DEFAULT_CU_MODEL) {
  const clean = normalizeCuModelId(startModel);
  const startIdx = ESCALATION_CU_MODELS.indexOf(clean);
  if (startIdx >= 0) {
    return ESCALATION_CU_MODELS.slice(startIdx);
  }
  return [clean, ...ESCALATION_CU_MODELS.filter((m) => m !== clean)];
}

function normalizeLiveModelId(model = '') {
  const clean = String(model || DEFAULT_LIVE_MODEL).trim();
  if (LIVE_MODELS.some((m) => m.id === clean)) return clean;
  if (clean.includes('live-duplex')) return 'gemini-live-duplex-1';
  if (clean.includes('gemini-live-1')) return 'gemini-live-1';
  if (clean.includes('3.8-live-extended')) return 'gemini-3.8-live-extended-thinking';
  if (clean.includes('3.8-live')) return 'gemini-3.8-live';
  if (clean.includes('3.1-flash-live')) return 'gemini-3.1-flash-live-preview';
  if (clean.includes('4-live')) return 'gemini-4-live';
  return DEFAULT_LIVE_MODEL;
}

function normalizeCuModelId(model = '') {
  const clean = String(model || DEFAULT_CU_MODEL).trim();
  if (CU_MODELS.some((m) => m.id === clean)) return clean;
  return DEFAULT_CU_MODEL;
}

function detectLiveModelFamily(model = '') {
  const m = String(model || '').toLowerCase().trim();
  if (m.includes('live-duplex')) return 'gemini-live-duplex';
  if (m.includes('gemini-live-1')) return 'gemini-live-1';
  if (m.includes('3.8-live-extended')) return 'gemini-3.8-ext';
  if (m.includes('3.8-live')) return 'gemini-3.8-live';
  if (m.includes('3.1-flash-live')) return 'gemini-3.1';
  if (m.includes('2.5-flash-native-audio')) return 'gemini-2.5';
  return 'gemini-4-live';
}

/**
 * Capability matrix for each Live API family so session setup, transport,
 * thinking, and tool behavior never send unsupported fields.
 */
function liveModelCapabilities(model) {
  const family = detectLiveModelFamily(model);
  const isLive1 = family === 'gemini-live-1';
  const isDuplex = family === 'gemini-live-duplex';
  const isLiveInteractions = isLive1 || isDuplex;
  const is4Live = family === 'gemini-4-live';
  const is38Ext = family === 'gemini-3.8-ext';
  const is38Live = family === 'gemini-3.8-live';
  const is31 = family === 'gemini-3.1';
  const is25 = family === 'gemini-2.5';

  return {
    family,
    transport: isLiveInteractions ? 'interactions' : 'bidi',
    isLiveInteractions,
    isLive1,
    isDuplex,
    is4Live,
    is38Ext,
    is38Live,
    is31FlashLive: is31,
    is25Live: is25,
    syncOnly: is31,
    asyncOnly: isLiveInteractions || is38Ext,
    supportsDiscreteInput: !isDuplex,
    needsContinuousAudioKeepalive: isLiveInteractions,
    supportsThinkingConfig: is4Live || is38Ext || isLive1 || is31 || is25,
    thinkingUsesLevel: is4Live || is38Ext || isLive1 || is31,
    thinkingMinimalAllowed: is4Live || isLive1 || is31,
    supportsOffThinking: is4Live || is38Live,
    requiresThinkingLevel: is38Ext,
    defaultThinkingLevel: is38Ext ? 'low' : 'minimal',
    thinkingLevels: is38Ext
      ? ['low', 'medium', 'high']
      : isLiveInteractions
        ? ['minimal', 'low', 'medium', 'high']
        : is4Live
          ? ['off', 'minimal', 'low', 'medium', 'high']
          : ['minimal', 'low', 'medium', 'high'],
    supportsFunctionScheduling: is4Live || is38Live || is25,
    supportsAffectiveDialog: is25,
    supportsProactiveAudio: is4Live || isLiveInteractions || is38Live || is38Ext || is31 || is25,
    supportsProactiveVideo: is4Live || isLiveInteractions || is38Ext || is31,
    proactiveAudioAlwaysOn: is4Live,
    supportsFullSessionClientContent: is4Live || isLive1 || is38Live || is38Ext || is31,
    tracksInteractionStatus: is4Live || isLiveInteractions || is38Ext,
  };
}

/**
 * Build ordered Live model failover chain starting from `requestedModel`.
 */
function getLiveFallbackChain(requestedModel = DEFAULT_LIVE_MODEL) {
  const requested = normalizeLiveModelId(requestedModel);
  const baseOrder = [
    requested,
    DEFAULT_LIVE_MODEL,
    DEFAULT_BACKUP_LIVE_MODEL,
    'gemini-3.8-live-extended-thinking',
    'gemini-3.8-live',
    'gemini-3.1-flash-live-preview',
  ];
  return [...new Set(baseOrder.filter(Boolean))];
}

const resolvedKeyCache = new Map();
const cachedGenAIClients = new Map();

/**
 * Load GEMINI_API_KEY from environment or standard local Omarchy/Apsara files.
 */
function resolveGeminiApiKey(envVarName = 'GEMINI_API_KEY') {
  const direct = process.env[envVarName] || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (direct && !direct.includes('your_')) return direct.trim();

  if (resolvedKeyCache.has(envVarName)) {
    return resolvedKeyCache.get(envVarName);
  }

  const candidateFiles = [
    path.join(__dirname, '.env'),
    path.join(os.homedir(), '.config', 'apsara-widget', 'env'),
    path.join(os.homedir(), '.env'),
  ];

  for (const filePath of candidateFiles) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const match = trimmed.match(/^(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.+)$/);
        if (!match) continue;
        const key = match[1];
        const val = match[2].replace(/^['"]|['"]$/g, '').trim();
        if ((key === envVarName || key === 'GEMINI_API_KEY' || key === 'GOOGLE_API_KEY') && val && !val.includes('your_')) {
          resolvedKeyCache.set(envVarName, val);
          return val;
        }
      }
    } catch {
      // Ignore unreadable env files
    }
  }
  return '';
}

/**
 * Reuse a cached GoogleGenAI client instance per (apiKey, apiVersion) pair.
 */
function getCachedGenAIClient(GoogleGenAI, { apiKey, apiVersion } = {}) {
  const key = apiKey || resolveGeminiApiKey();
  if (!key) {
    throw new Error('GEMINI_API_KEY is not configured');
  }
  const cacheKey = `${key}::${apiVersion || 'default'}`;
  let client = cachedGenAIClients.get(cacheKey);
  if (!client) {
    if (cachedGenAIClients.size >= 4) {
      cachedGenAIClients.clear();
    }
    client = new GoogleGenAI(
      apiVersion ? { apiKey: key, httpOptions: { apiVersion } } : { apiKey: key }
    );
    cachedGenAIClients.set(cacheKey, client);
  }
  return client;
}

module.exports = {
  AVAILABLE_VOICES,
  LIVE_MODELS,
  DEFAULT_LIVE_MODEL,
  DEFAULT_BACKUP_LIVE_MODEL,
  CU_MODELS,
  DEFAULT_CU_MODEL,
  ESCALATION_CU_MODELS,
  getCuEscalationChain,
  GEMINI4_MODELS: CU_MODELS,
  DEFAULT_GEMINI4_MODEL: DEFAULT_CU_MODEL,
  normalizeLiveModelId,
  normalizeCuModelId,
  detectLiveModelFamily,
  liveModelCapabilities,
  getLiveFallbackChain,
  resolveGeminiApiKey,
  getCachedGenAIClient,
};

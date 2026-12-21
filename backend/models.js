/**
 * Apsara Universal Widget — Gemini Model Registry & Capabilities
 *
 * Uses Gemini 4 Live (`gemini-4-live`) as primary with automatic fallback to
 * Gemini 3.1 Live (`gemini-3.1-flash-live-preview`), plus Gemini 4 models &
 * managed agents for background execution.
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
    id: 'gemini-4-live',
    label: 'Gemini 4 Live',
    description: 'Primary real-time native audio & vision Live model',
    badge: 'PRIMARY',
  },
  {
    id: 'gemini-3.1-flash-live-preview',
    label: 'Gemini 3.1 Live',
    description: 'Fast real-time Live API model',
    badge: 'LIVE',
  },
];

const DEFAULT_LIVE_MODEL = 'gemini-4-live';
const DEFAULT_BACKUP_LIVE_MODEL = 'gemini-3.1-flash-live-preview';

const GEMINI4_MODELS = [
  {
    id: 'gemini-4-hydrogen',
    label: '4 Hydrogen',
    kind: 'model',
    description: 'Fast frontier coding & agentic model (1M context, thinking: low/medium/high/xhigh)',
    defaultThinkingLevel: 'high',
    supportedThinkingLevels: ['low', 'medium', 'high', 'xhigh'],
  },
  {
    id: 'gemini-4-neon',
    label: '4 Neon',
    kind: 'model',
    description: 'Frontier intelligence with fast end-to-end completion (low/medium/high/xhigh)',
    defaultThinkingLevel: 'high',
    supportedThinkingLevels: ['low', 'medium', 'high', 'xhigh'],
  },
  {
    id: 'gemini-4-carbon',
    label: '4 Carbon',
    kind: 'model',
    description: 'Strongest reasoning model for architecture, hard debugging & science (low/medium/high)',
    defaultThinkingLevel: 'medium',
    supportedThinkingLevels: ['low', 'medium', 'high'],
  },
  {
    id: 'gemini-4-argon',
    label: '4 Argon',
    kind: 'model',
    description: 'Efficient Gemini 4 frontier reasoning with lower token spend (low/medium/high)',
    defaultThinkingLevel: 'medium',
    supportedThinkingLevels: ['low', 'medium', 'high'],
  },
  {
    id: 'deep-research-preview-04-2026',
    label: 'Deep Research',
    kind: 'agent',
    description: 'Autonomous web search, reading & cited research report agent',
    defaultThinkingLevel: 'auto',
    supportedThinkingLevels: ['auto'],
  },
  {
    id: 'antigravity-preview-09-2026',
    label: 'Antigravity Agent',
    kind: 'agent',
    description: 'Managed agent with remote Linux sandbox, code execution & file tools (Gemini 4 Hydrogen)',
    defaultThinkingLevel: 'high',
    supportedThinkingLevels: ['low', 'medium', 'high', 'xhigh'],
  },
];

const DEFAULT_GEMINI4_MODEL = 'gemini-4-hydrogen';

function normalizeAgentThinkingLevel(modelId = DEFAULT_GEMINI4_MODEL, requested = 'high') {
  const spec = GEMINI4_MODELS.find((m) => m.id === modelId);
  const allowed = spec?.supportedThinkingLevels || ['low', 'medium', 'high', 'xhigh'];
  const clean = String(requested || spec?.defaultThinkingLevel || 'high').toLowerCase().trim();
  if (allowed.includes(clean)) return clean;
  if (clean === 'xhigh' && !allowed.includes('xhigh')) return 'high';
  if (clean === 'minimal' || clean === 'off') return allowed.includes('low') ? 'low' : allowed[0];
  return spec?.defaultThinkingLevel || 'high';
}

function normalizeLiveModelId(model = '') {
  const clean = String(model || DEFAULT_LIVE_MODEL).trim();
  if (clean === 'gemini-3.1-flash-live-preview') return 'gemini-3.1-flash-live-preview';
  return 'gemini-4-live';
}

function detectLiveModelFamily(model = '') {
  const m = String(model || '').toLowerCase().trim();
  if (m.includes('3.1-flash-live')) return 'gemini-3.1';
  if (m.includes('2.5-flash-native-audio')) return 'gemini-2.5';
  return 'gemini-4-live';
}

/**
 * Capability matrix for each Live API family so session setup, thinking,
 * and tool behavior never send unsupported fields.
 */
function liveModelCapabilities(model) {
  const family = detectLiveModelFamily(model);
  const is4Live = family === 'gemini-4-live';
  const is31 = family === 'gemini-3.1';
  const is25 = family === 'gemini-2.5';

  return {
    family,
    is4Live,
    is31FlashLive: is31,
    is25Live: is25,
    syncOnly: is31,
    asyncOnly: false,
    supportsThinkingConfig: is4Live || is31 || is25,
    thinkingUsesLevel: is4Live || is31,
    thinkingMinimalAllowed: is4Live || is31,
    supportsOffThinking: is4Live,
    thinkingLevels: is4Live
      ? ['off', 'minimal', 'low', 'medium', 'high']
      : ['minimal', 'low', 'medium', 'high'],
    supportsFunctionScheduling: is4Live || is25,
    supportsAffectiveDialog: is25,
    supportsProactiveAudio: is4Live || is31 || is25,
    supportsProactiveVideo: is4Live || is31,
    proactiveAudioAlwaysOn: is4Live,
    supportsFullSessionClientContent: is4Live || is31,
    tracksInteractionStatus: is4Live,
  };
}

/**
 * Build ordered Live model failover chain starting from `requestedModel`.
 */
function getLiveFallbackChain(requestedModel = DEFAULT_LIVE_MODEL) {
  const requested = normalizeLiveModelId(requestedModel);
  const baseOrder = [requested, DEFAULT_BACKUP_LIVE_MODEL];
  return [...new Set(baseOrder.filter(Boolean))];
}

const resolvedKeyCache = new Map();
const cachedGenAIClients = new Map();

/**
 * Load GEMINI_API_KEY from environment or standard local Omarchy/Apsara files (cached per process).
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
 * Reuse a cached GoogleGenAI client instance per (apiKey, apiVersion) pair so sockets and SDK metadata aren't rebuilt on every call.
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
  GEMINI4_MODELS,
  DEFAULT_GEMINI4_MODEL,
  normalizeLiveModelId,
  normalizeAgentThinkingLevel,
  detectLiveModelFamily,
  liveModelCapabilities,
  getLiveFallbackChain,
  resolveGeminiApiKey,
  getCachedGenAIClient,
};

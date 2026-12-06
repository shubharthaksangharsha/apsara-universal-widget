/**
 * Apsara Universal Widget — Gemini Model Registry & Capabilities
 *
 * Keeps Gemini 4 Live as the primary live voice selection with automatic
 * failover to Gemini 3.8 Live / 3.8 Extended Thinking / 3.1 Flash Live Preview,
 * plus Gemini 4 models & managed agents for background execution.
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
    label: '4 Live (Auto)',
    description: 'Primary Gemini 4 Live voice with automatic failover to 3.8 Live & 3.1 Live',
    badge: 'PRIMARY',
  },
  {
    id: 'gemini-3.8-live',
    label: '3.8 Live',
    description: 'Ultra-low-latency native audio dialogue with interleaved reasoning & async tools',
    badge: 'FAST',
  },
  {
    id: 'gemini-3.8-live-extended-thinking',
    label: '3.8 Thinking',
    description: 'Background reasoning with spoken fillers, thought summaries & interactionStatus',
    badge: 'THINK',
  },
  {
    id: 'gemini-3.1-flash-live-preview',
    label: '3.1 Live (Backup)',
    description: 'Reliable backup Live API model with synchronous tool calling',
    badge: 'BACKUP',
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
  },
  {
    id: 'gemini-4-neon',
    label: '4 Neon',
    kind: 'model',
    description: 'Frontier intelligence with fast end-to-end completion across engineering & analysis',
    defaultThinkingLevel: 'high',
  },
  {
    id: 'gemini-4-carbon',
    label: '4 Carbon',
    kind: 'model',
    description: 'Strongest reasoning model for architecture, hard debugging, science & security',
    defaultThinkingLevel: 'high',
  },
  {
    id: 'gemini-4-argon',
    label: '4 Argon',
    kind: 'model',
    description: 'Efficient Gemini 4 frontier reasoning with lower token spend per turn',
    defaultThinkingLevel: 'high',
  },
  {
    id: 'deep-research-preview-04-2026',
    label: 'Deep Research',
    kind: 'agent',
    description: 'Autonomous web search, reading & cited research report agent',
    defaultThinkingLevel: 'auto',
  },
  {
    id: 'antigravity-preview-09-2026',
    label: 'Antigravity Agent',
    kind: 'agent',
    description: 'Managed agent with remote Linux sandbox, code execution & file tools (Gemini 4 Hydrogen)',
    defaultThinkingLevel: 'high',
  },
];

const DEFAULT_GEMINI4_MODEL = 'gemini-4-hydrogen';

function detectLiveModelFamily(model = '') {
  const m = String(model || '').toLowerCase().trim();
  if (m.includes('4-live')) return 'gemini-4-live';
  if (m.includes('3.8-live-extended')) return 'gemini-3.8-extended';
  if (m.includes('3.8-live')) return 'gemini-3.8';
  if (m.includes('3.1-flash-live')) return 'gemini-3.1';
  if (m.includes('2.5-flash-native-audio')) return 'gemini-2.5';
  return 'gemini-3.8';
}

/**
 * Capability matrix for each Live API family so session setup, thinking,
 * proactivity, and tool behavior never send unsupported fields.
 */
function liveModelCapabilities(model) {
  const family = detectLiveModelFamily(model);
  const is4Live = family === 'gemini-4-live';
  const is38Extended = family === 'gemini-3.8-extended';
  const is38 = family === 'gemini-3.8' || is4Live;
  const is31 = family === 'gemini-3.1';
  const is25 = family === 'gemini-2.5';

  return {
    family,
    is4Live,
    is38Live: is38,
    is38Extended,
    is31FlashLive: is31,
    is25Live: is25,
    syncOnly: is31,
    asyncOnly: is38Extended,
    supportsThinkingConfig: is31 || is38Extended || is25,
    thinkingUsesLevel: is31 || is38Extended,
    thinkingMinimalAllowed: is31,
    supportsFunctionScheduling: is38 || is25,
    supportsAffectiveDialog: is25,
    supportsProactiveAudioToggle: is25,
    proactiveAudioAlwaysOn: is38 || is38Extended,
    supportsFullSessionClientContent: is38 || is38Extended || is31,
    tracksInteractionStatus: is38Extended,
  };
}

/**
 * Build ordered Live model failover chain starting from `requestedModel`.
 * Always preserves Gemini 3.8 Live and Gemini 3.1 Flash Live Preview as backups.
 */
function getLiveFallbackChain(requestedModel = DEFAULT_LIVE_MODEL) {
  const requested = String(requestedModel || DEFAULT_LIVE_MODEL).trim();
  const baseOrder = [
    requested,
    'gemini-3.8-live',
    'gemini-3.1-flash-live-preview',
    'gemini-3.8-live-extended-thinking',
  ];
  return [...new Set(baseOrder.filter(Boolean))];
}

/**
 * Load GEMINI_API_KEY from environment or standard local Omarchy/Apsara files.
 */
function resolveGeminiApiKey(envVarName = 'GEMINI_API_KEY') {
  const direct = process.env[envVarName] || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (direct && !direct.includes('your_')) return direct.trim();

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
          return val;
        }
      }
    } catch {
      // Ignore unreadable env files
    }
  }
  return '';
}

module.exports = {
  AVAILABLE_VOICES,
  LIVE_MODELS,
  DEFAULT_LIVE_MODEL,
  DEFAULT_BACKUP_LIVE_MODEL,
  GEMINI4_MODELS,
  DEFAULT_GEMINI4_MODEL,
  detectLiveModelFamily,
  liveModelCapabilities,
  getLiveFallbackChain,
  resolveGeminiApiKey,
};

/**
 * Apsara Shared Automation Gateway
 * - Gemini 4 Live + 3.1 Live failover voice controller
 * - Gemini 4 Stateful Graph Engine (OS fast path + Jev AX/CDP elements + Computer Use)
 * - Durable SQLite checkpoints + Take Control / Hand Back handoff
 * - Serves BOTH native Omarchy/Web WS (`/`) AND ngrok-like/Android framed binary WS (`/bridge` + `POST /command`)
 */

const express = require('express');
const WebSocket = require('ws');
const cors = require('cors');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { GoogleGenAI } = require('@google/genai');
require('dotenv').config();

const {
  AVAILABLE_VOICES,
  LIVE_MODELS,
  DEFAULT_LIVE_MODEL,
  CU_MODELS,
  DEFAULT_CU_MODEL,
  normalizeLiveModelId,
  normalizeCuModelId,
  liveModelCapabilities,
  resolveGeminiApiKey,
  getCachedGenAIClient,
} = require('./models');
const { GraphAutomationRunner } = require('./graph-runner');
const { getToolDeclarations, createAutomationExecutor } = require('./tools');
const { LiveSessionManager, createEphemeralToken } = require('./live-session');
const { apiKeyPool } = require('./api-key-pool');
const { memoryManager, reminderManager } = require('./memory-reminders');
const {
  getOmarchyTheme,
  watchOmarchyTheme,
  getOmarchySystemInfo,
  isOmarchy,
  isHyprland,
  isWayland,
} = require('./omarchy');

const FRAME_AUDIO = 1;
const FRAME_JSON = 2;
const FRAME_AI_AUDIO = 3;

const DEBUG_LOG = process.env.DEBUG_LOG !== 'false';
const debugLog = (...args) => {
  if (DEBUG_LOG) console.log(...args);
};

function packFrame(kind, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const out = Buffer.allocUnsafe(5 + body.length);
  out.writeUInt8(kind, 0);
  out.writeUInt32BE(body.length, 1);
  body.copy(out, 5);
  return out;
}

const AUTOMATION_SYSTEM_PROMPT = `You are Apsara, a fast, natural real-time voice controller for Omarchy Linux (Hyprland Wayland).
- Prefer direct, fast tools BEFORE desktop automation:
  - Battery, CPU, RAM, disk, volume, audio devices, or active window: ALWAYS call get_system_status.
  - Math, calculations, conversions, file/text/JSON parsing, quick scripts, or local data queries: ALWAYS call run_python (Python 3 interpreter) instead of opening apps or automating the screen.
  - Bluetooth: use bluetooth_control to check or change paired/connected devices, scan, or toggle Bluetooth.
  - Monitors: use monitor_control (Monitor Play) to read or change resolution, refresh rate, scale, position, rotation, or brightness.
  - Games: use game_control (Game Manager) to list, launch, stop, pause, or resume games.
  - Face unlock: use facecam_control (FaceCam Lock) to check status or open settings.
  - Turbo & Display Control: use turbo_display_control for CPU/GPU temps & MHz, Power Boost (unlock 400 MHz), Power Profile (saver/balanced/perf), Auto-Unlock <500MHz watcher, thermald, Hyprland animations/blur, Laptop eDP-1 / Kogan DP-3 enable/disable, Kogan input (dp1/hdmi1/hdmi2), Kogan DP-3 refresh rate (60/100/144/165/180 Hz), and Primary GPU (intel/nvidia).
- Use run_computer_task ONLY when a task is complex and requires GUI/desktop/browser interaction (opening apps, clicking UI, typing in apps, multi-step web workflows). Call it ONCE with a complete, clear goal.
- Once run_computer_task returns started: true, do NOT call run_computer_task again for the same request — briefly confirm in 1 short sentence while our hybrid Graph Engine (Gemini 3.5 Flash Lite + Jev AX/CDP + auto-escalation to Gemini 4) runs in the background.
- If asked about progress while a task is running, call get_automation_status.
- If the user asks to take over / log in themselves, call take_control; when they say hand back / continue / I'm done, call hand_back_control.
- If a step pauses for approval (final Send or payment), tell the user to tap Approve or Deny.
- If the user asks what is on screen without acting, call inspect_screen and summarize concisely.
- When the user says goodbye, stop listening, or close, call bye.
- You control all widget UI/UX via control_widget_ui (minimize, restore, normal_mode, open_settings, close_settings, toggle_settings, show_automation, hide_automation, show_preview, hide_preview, show_transcript, hide_transcript, expand_transcript, compact_transcript, clear_transcript, show_text_bar, hide_text_bar, mute_mic, unmute_mic, close), settings/audio devices via control_apsara_settings, and restarts via restart_apsara.
- Closing or hiding the automation/agent window (hide_automation) returns to normal mode (never stays minimized). Stay in normal mode unless asked to minimize or switch windows. When running screen automation or asked to get out of the way, use control_widget_ui with action="minimize".
- Keep spoken answers natural, crisp, and direct (1-2 sentences).`;

const LIVE_CONFIG_PATH = path.join(os.homedir(), '.config', 'apsara-widget', 'live-config.json');
let serverLiveConfig = {
  model: normalizeLiveModelId(process.env.GEMINI_LIVE_MODEL || DEFAULT_LIVE_MODEL),
  cuModel: normalizeCuModelId(process.env.GEMINI_CU_MODEL || DEFAULT_CU_MODEL),
  voice: process.env.GEMINI_LIVE_VOICE || 'Aoede',
  modality: 'AUDIO',
  thinkingLevel: 'minimal',
  includeThoughts: true,
  vadMode: 'auto',
  speechSpeed: '1.0',
  startSensitivity: 'LOW',
  endSensitivity: 'HIGH',
  prefixPaddingMs: 100,
  silenceDurationMs: 420,
  mediaResolution: 'MEDIA_RESOLUTION_HIGH',
  contextCompression: true,
  defaultScheduling: 'WHEN_IDLE',
  proactiveAudio: true,
  proactiveVideo: false,
  audioDucking: true,
  duckVolumePct: 20,
};

function normalizeSpeechSpeed(v) {
  const allowed = ['0.75', '1.0', '1.25', '1.5', '1.75', '2.0'];
  const s = String(v || '1.0').replace(/x$/i, '').trim();
  if (allowed.includes(s)) return s;
  const n = Number(s);
  if (!Number.isFinite(n)) return '1.0';
  let best = '1.0';
  let bestDist = Infinity;
  for (const cand of allowed) {
    const d = Math.abs(Number(cand) - n);
    if (d < bestDist) {
      bestDist = d;
      best = cand;
    }
  }
  return best;
}

function clampDuckPct(v, fallback = 20) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(5, Math.min(90, Math.round(n)));
}

function loadServerLiveConfig() {
  try {
    if (!fs.existsSync(LIVE_CONFIG_PATH)) return;
    const saved = JSON.parse(fs.readFileSync(LIVE_CONFIG_PATH, 'utf8'));
    if (saved && typeof saved === 'object') {
      serverLiveConfig = { ...serverLiveConfig, ...saved };
      serverLiveConfig.model = normalizeLiveModelId(serverLiveConfig.model);
      serverLiveConfig.cuModel = normalizeCuModelId(serverLiveConfig.cuModel);
      serverLiveConfig.audioDucking = serverLiveConfig.audioDucking !== false;
      serverLiveConfig.duckVolumePct = clampDuckPct(serverLiveConfig.duckVolumePct, 20);
    }
  } catch {
    // Ignore malformed config
  }
}

function saveServerLiveConfig(patch = {}) {
  serverLiveConfig = { ...serverLiveConfig, ...patch };
  serverLiveConfig.model = normalizeLiveModelId(serverLiveConfig.model);
  serverLiveConfig.cuModel = normalizeCuModelId(serverLiveConfig.cuModel);
  serverLiveConfig.audioDucking = serverLiveConfig.audioDucking !== false;
  serverLiveConfig.duckVolumePct = clampDuckPct(serverLiveConfig.duckVolumePct, 20);
  try {
    fs.mkdirSync(path.dirname(LIVE_CONFIG_PATH), { recursive: true });
    fs.writeFileSync(LIVE_CONFIG_PATH, JSON.stringify(serverLiveConfig, null, 2), 'utf8');
  } catch {
    // Best-effort persistence
  }
  return { ...serverLiveConfig };
}

loadServerLiveConfig();

const WAKEWORD_CONFIG_PATH = path.join(os.homedir(), '.config', 'apsara-widget', 'wakeword-config.json');
const WAKEWORD_STATUS_PATH = '/tmp/apsara-wakeword-status.json';
const VOICE_WS_ACTIVE_PATH = '/tmp/apsara-voice-ws-active';

let wakewordConfig = {
  enabled: true,
  keyword: 'Apsara',
  sound: 'play.wav',
  threshold: 0.65,
  patience: 2,
  cooldown: 2.0,
  minRms: 0.004,
  autoStartVoice: true,
  wakeGreeting: true,
};

function resolveSoundsDir() {
  const candidates = [
    path.join(__dirname, '..', 'assets', 'sounds'),
    path.join(os.homedir(), 'apsara-kws', 'assets', 'sounds'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return candidates[0];
}

function formatWakeSoundLabel(filename) {
  if (filename === 'chime_play.wav') return 'Chime: chime_play.wav';
  return `Steam: ${filename}`;
}

function listWakewordSounds() {
  const dir = resolveSoundsDir();
  if (!fs.existsSync(dir)) return [];
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith('.wav'))
    .sort((a, b) => {
      if (a === 'play.wav') return -1;
      if (b === 'play.wav') return 1;
      return a.localeCompare(b);
    });
  return files.map((filename) => ({
    id: filename,
    label: formatWakeSoundLabel(filename),
    path: path.join(dir, filename),
  }));
}

function loadWakewordConfig() {
  try {
    if (!fs.existsSync(WAKEWORD_CONFIG_PATH)) return;
    const saved = JSON.parse(fs.readFileSync(WAKEWORD_CONFIG_PATH, 'utf8'));
    if (saved && typeof saved === 'object') {
      wakewordConfig = { ...wakewordConfig, ...saved };
      wakewordConfig.sound = path.basename(String(wakewordConfig.sound || 'play.wav'));
    }
  } catch {
    // Ignore malformed config
  }
}

function saveWakewordConfig(patch = {}) {
  const next = { ...wakewordConfig };
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
  if (typeof patch.autoStartVoice === 'boolean') next.autoStartVoice = patch.autoStartVoice;
  if (typeof patch.wakeGreeting === 'boolean') next.wakeGreeting = patch.wakeGreeting;
  if (typeof patch.sound === 'string' && patch.sound.trim()) {
    const cleanSound = path.basename(patch.sound.trim());
    const available = listWakewordSounds();
    if (available.length === 0 || available.some((s) => s.id === cleanSound)) {
      next.sound = cleanSound;
    }
  }
  if (patch.threshold !== undefined && !Number.isNaN(Number(patch.threshold))) {
    next.threshold = Math.max(0.35, Math.min(0.95, Number(patch.threshold)));
  }
  if (patch.cooldown !== undefined && !Number.isNaN(Number(patch.cooldown))) {
    next.cooldown = Math.max(0.5, Math.min(10.0, Number(patch.cooldown)));
  }
  if (patch.patience !== undefined && !Number.isNaN(Number(patch.patience))) {
    next.patience = Math.max(1, Math.min(6, Math.round(Number(patch.patience))));
  }
  wakewordConfig = next;
  try {
    fs.mkdirSync(path.dirname(WAKEWORD_CONFIG_PATH), { recursive: true });
    fs.writeFileSync(WAKEWORD_CONFIG_PATH, JSON.stringify(wakewordConfig, null, 2), 'utf8');
  } catch {
    // Best-effort persistence
  }
  return { ...wakewordConfig };
}

let wakewordStartingUntil = 0;

function readWakewordStatus() {
  try {
    if (!fs.existsSync(WAKEWORD_STATUS_PATH)) {
      if (Date.now() < wakewordStartingUntil) {
        return { running: false, paused: true, reason: 'starting', starting: true };
      }
      return { running: false };
    }
    const status = JSON.parse(fs.readFileSync(WAKEWORD_STATUS_PATH, 'utf8'));
    if (status && typeof status.pid === 'number' && !fs.existsSync(`/proc/${status.pid}`)) {
      if (Date.now() < wakewordStartingUntil) {
        return { running: false, paused: true, reason: 'starting', starting: true };
      }
      return { running: false };
    }
    return status;
  } catch {
    return { running: false };
  }
}

function syncWakewordService(enabled, onDone) {
  const widgetBin = path.join(__dirname, '..', 'bin', 'apsara-widget');
  const finish = () => {
    if (typeof onDone === 'function') {
      try {
        onDone();
      } catch {
        // ignore callback error
      }
    }
  };

  if (enabled) {
    const cur = readWakewordStatus();
    if (cur && cur.running) {
      finish();
      return;
    }
    wakewordStartingUntil = Date.now() + 12000;
    const cmd = fs.existsSync(widgetBin) ? widgetBin : 'systemctl';
    const args = fs.existsSync(widgetBin)
      ? ['wakeword-start']
      : ['--user', 'start', 'apsara-wakeword.service'];
    try {
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
      child.unref();
    } catch {
      // ignore spawn error
    }
    setTimeout(finish, 900);
    setTimeout(finish, 2600);
    setTimeout(finish, 5000);
  } else {
    wakewordStartingUntil = 0;
    const cmd = fs.existsSync(widgetBin) ? widgetBin : 'systemctl';
    const args = fs.existsSync(widgetBin)
      ? ['wakeword-stop']
      : ['--user', 'stop', 'apsara-wakeword.service'];
    try {
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
      child.unref();
    } catch {
      // ignore spawn error
    }
    setTimeout(finish, 400);
  }
}

function playWakewordSound(soundId) {
  const clean = path.basename(String(soundId || wakewordConfig.sound || 'play.wav'));
  const sounds = listWakewordSounds();
  const match = sounds.find((s) => s.id === clean) || sounds[0];
  if (!match || !fs.existsSync(match.path)) {
    return { success: false, error: `Sound file not found: ${clean}` };
  }
  for (const player of ['pw-play', 'paplay', 'aplay']) {
    try {
      execFileSync('which', [player], { stdio: 'ignore' });
      const child = spawn(player, [match.path], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return { success: true, sound: match.id, label: match.label };
    } catch {
      // Try next player
    }
  }
  return { success: false, error: 'No PipeWire/ALSA audio player found' };
}

function syncVoiceWsActiveFlag(sessionsCount) {
  try {
    if (sessionsCount > 0) {
      fs.writeFileSync(
        VOICE_WS_ACTIVE_PATH,
        JSON.stringify({ pid: process.pid, sessions: sessionsCount, updatedAt: Date.now() }),
        'utf8'
      );
    } else if (fs.existsSync(VOICE_WS_ACTIVE_PATH)) {
      fs.unlinkSync(VOICE_WS_ACTIVE_PATH);
    }
  } catch {
    // Ignore flag errors
  }
}

loadWakewordConfig();

/**
 * Translate GraphAutomationRunner `cu_*` event into Android `ai_*` telemetry frame payload.
 */
function mapCuEventToAiTelemetry(evt) {
  if (!evt || !evt.type) return null;
  if (evt.type === 'cu_started') return { ...evt, type: 'ai_task_started' };
  if (evt.type === 'cu_node') return { ...evt, type: 'ai_node' };
  if (evt.type === 'cu_cu_model') return { ...evt, type: 'ai_cu_model' };
  if (evt.type === 'cu_thought') return { ...evt, type: 'ai_thought' };
  if (evt.type === 'cu_step') return { ...evt, type: 'ai_step' };
  if (evt.type === 'cu_preview') return { ...evt, type: 'ai_preview' };
  if (evt.type === 'cu_gate') return { ...evt, type: 'ai_gate' };
  if (evt.type === 'cu_take_control') return { ...evt, type: 'ai_take_control' };
  if (evt.type === 'cu_done') return { ...evt, type: 'ai_task_done' };
  return null;
}

function createAutomationBackend({
  cuAi = null,
  enableThemeWatch = true,
  autoConnectLive = true,
  dbPath,
} = {}) {
  const app = express();
  const staticOrigins = new Set([
    'http://localhost:5500',
    'http://127.0.0.1:5500',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:3001',
    'http://127.0.0.1:3001',
    'https://shubharthaksangharsha.github.io',
  ]);

  app.use(
    cors({
      origin: (origin, callback) => {
        if (
          !origin ||
          staticOrigins.has(origin) ||
          /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin) ||
          origin.startsWith('app://') ||
          origin.startsWith('file://')
        ) {
          callback(null, true);
        } else {
          callback(new Error('Not allowed by CORS'));
        }
      },
      credentials: true,
    })
  );
  app.use(express.json({ limit: '25mb' }));

  const wss = new WebSocket.Server({ noServer: true });
  const bridgeWss = new WebSocket.Server({ noServer: true });
  const activeManagers = new Set();

  function broadcastToClients(payload) {
    const raw = JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(raw);
      }
    }
  }

  function broadcastBridgeJson(obj) {
    const frame = packFrame(FRAME_JSON, Buffer.from(JSON.stringify(obj), 'utf8'));
    for (const ws of bridgeWss.clients) {
      if (ws.readyState === WebSocket.OPEN) ws.send(frame);
    }
  }

  function broadcastBridgeAudio(pcmBuf) {
    if (!pcmBuf || pcmBuf.length === 0) return;
    const frame = packFrame(FRAME_AI_AUDIO, pcmBuf);
    for (const ws of bridgeWss.clients) {
      if (ws.readyState === WebSocket.OPEN) ws.send(frame);
    }
  }

  let lastLiveProgressAt = 0;

  let activeConversationId = null;

  function notifyLiveSessions(text, { turnComplete = true } = {}) {
    for (const mgr of activeManagers) {
      if (mgr.session && mgr.setupCompleted && mgr.activeCaps?.supportsDiscreteInput !== false) {
        try {
          mgr.sendClientContent(text, { turnComplete, role: 'user' });
        } catch {
          // Ignore closing socket
        }
      }
    }
  }

  const cuRunner = new GraphAutomationRunner({
    ai: cuAi,
    getAi: () => getCachedGenAIClient(GoogleGenAI, { apiKey: apiKeyPool.getActiveKey() || resolveGeminiApiKey() }),
    model: serverLiveConfig.cuModel,
    maxTurns: 28,
    dbPath,
    onEvent: (evt) => {
      broadcastToClients(evt);
      broadcastToClients({
        type: 'automation_state',
        automation: cuRunner.getStatus({ includePreview: false }),
      });

      const aiEvt = mapCuEventToAiTelemetry(evt);
      if (aiEvt) {
        broadcastBridgeJson(aiEvt);
      }
      broadcastBridgeJson(bridgeAiStatusSnapshot());

      if (evt.type === 'cu_started') {
        cuRunner.checkpointer?.upsertAutomationRun({
          taskId: evt.taskId,
          conversationId: activeConversationId,
          prompt: evt.goal || '',
          brief: `${evt.cuModel} on ${evt.monitor} (${evt.jevCount || 0} Jev elements)`,
          cuModel: evt.cuModel || '',
          status: 'running',
        });
        const evId = cuRunner.checkpointer?.appendAutomationEvent({
          taskId: evt.taskId,
          seq: 0,
          eventType: evt.type,
          node: evt.currentNode || 'perceive',
          status: 'running',
          payload: { goal: evt.goal, cuModel: evt.cuModel, monitor: evt.monitor, jevCount: evt.jevCount },
        });
        if (evt.preview) {
          cuRunner.checkpointer?.saveAutomationImage({
            taskId: evt.taskId,
            eventId: evId,
            kind: 'initial_preview',
            mimeType: 'image/jpeg',
            base64Data: evt.preview,
          });
        }
        lastLiveProgressAt = Date.now();
        notifyLiveSessions(
          `[Live Event] Automation started: "${evt.goal}" (${evt.cuModel}, ${evt.jevCount || 0} UI elements).`,
          { turnComplete: false }
        );
      } else if (evt.type === 'cu_step' && (evt.status === 'done' || evt.status === 'error')) {
        cuRunner.checkpointer?.appendAutomationEvent({
          taskId: evt.taskId,
          seq: evt.seq || 0,
          eventType: evt.type,
          node: 'act',
          action: evt.action || '',
          intent: evt.intent || '',
          status: evt.status || '',
          payload: { argsSummary: evt.argsSummary, error: evt.error || null },
        });
        const now = Date.now();
        if (now - lastLiveProgressAt >= 4500) {
          lastLiveProgressAt = now;
          const label = evt.intent || evt.action;
          const errInfo = evt.error ? ` — ${String(evt.error).slice(0, 80)}` : '';
          notifyLiveSessions(
            `[Live Event] Step #${evt.seq}: ${label} (${evt.status}${errInfo}). Give a super brief 4-6 word spoken progress update.`,
            { turnComplete: true }
          );
        }
      } else if (evt.type === 'cu_preview' && evt.preview) {
        cuRunner.checkpointer?.saveAutomationImage({
          taskId: evt.taskId,
          kind: 'step_preview',
          mimeType: 'image/jpeg',
          base64Data: evt.preview,
        });
      } else if (evt.type === 'cu_gate') {
        cuRunner.checkpointer?.appendAutomationEvent({
          taskId: evt.taskId,
          seq: evt.seq || 0,
          eventType: evt.type,
          node: 'safety_gate',
          action: evt.action || '',
          intent: evt.intent || '',
          status: 'awaiting_approval',
          payload: { explanation: evt.explanation },
        });
        notifyLiveSessions(
          `[System Notice] Action "${evt.intent}" requires user approval: ${evt.explanation}. Briefly inform the user to tap Approve or Deny.`,
          { turnComplete: true }
        );
      } else if (evt.type === 'cu_take_control' && evt.active) {
        cuRunner.checkpointer?.appendAutomationEvent({
          taskId: evt.taskId,
          eventType: evt.type,
          node: 'take_control',
          status: 'take_control',
          payload: { reason: evt.reason },
        });
        notifyLiveSessions(
          `[System Notice] Automation paused in Take Control mode: ${evt.reason}. Let the user know they can control the screen now and tap Hand Back when ready.`,
          { turnComplete: true }
        );
      } else if (evt.type === 'cu_done') {
        cuRunner.checkpointer?.upsertAutomationRun({
          taskId: evt.taskId,
          conversationId: activeConversationId,
          prompt: evt.goal || '',
          output: evt.summary || evt.error || evt.status || '',
          cuModel: evt.cuModel || '',
          status: evt.status || 'done',
        });
        cuRunner.checkpointer?.appendAutomationEvent({
          taskId: evt.taskId,
          seq: evt.stepsCount || 0,
          eventType: evt.type,
          node: evt.status || 'done',
          status: evt.status || 'done',
          payload: { summary: evt.summary || evt.error || '' },
        });
        notifyLiveSessions(
          `[Desktop Automation ${String(evt.status || 'done').toUpperCase()}] Goal: "${evt.goal}". Outcome: ${evt.summary || evt.error || evt.status}`,
          { turnComplete: true }
        );
      }
    },
  });

  if (enableThemeWatch) {
    watchOmarchyTheme((theme) => {
      broadcastToClients({ type: 'omarchy_theme', theme });
    });
  }

  reminderManager.startLoop((rem) => {
    broadcastToClients({ type: 'reminder_fired', reminder: rem });
    notifyLiveSessions(
      `[Reminder Due] "${rem.name}": ${rem.instructions}. Briefly notify the user aloud.`,
      { turnComplete: true }
    );
  });

  // Dedicated Live session manager for remote Android / ngrok-like /bridge audio & control
  let bridgeLiveState = 'off'; // off | connecting | listening | speaking | thinking | error
  let bridgeLastError = null;
  let bridgeManager = null;

  function bridgeAiStatusSnapshot() {
    const auto = cuRunner.getStatus({ includePreview: false });
    const isTaskActive = ['running', 'awaiting_approval', 'take_control'].includes(auto.status);
    return {
      type: 'ai_state',
      sharedGateway: true,
      configured: Boolean(cuAi || resolveGeminiApiKey()),
      liveState: bridgeLiveState,
      taskState: auto.status || 'idle',
      taskId: auto.taskId || null,
      threadId: auto.threadId || null,
      currentNode: auto.currentNode || 'idle',
      goal: auto.goal || '',
      takeControl: Boolean(auto.takeControl),
      takeControlReason: auto.takeControlReason || '',
      liveModel: bridgeManager?.activeModel || serverLiveConfig.model,
      cuModel: isTaskActive ? (auto.cuModel || serverLiveConfig.cuModel) : serverLiveConfig.cuModel,
      voice: serverLiveConfig.voice,
      monitor: auto.monitor || '',
      error: bridgeLastError || auto.error || null,
    };
  }

  function listPactlNodes(kind) {
    try {
      const raw = execFileSync('pactl', ['--format=json', 'list', kind], { encoding: 'utf8', timeout: 1500 });
      const items = JSON.parse(raw);
      return (Array.isArray(items) ? items : [])
        .filter((x) => {
          const name = String(x?.name || '');
          if (!name || name.includes('apsara_aec')) return false;
          if (kind === 'sources' && name.endsWith('.monitor')) return false;
          const ports = Array.isArray(x?.ports) ? x.ports : [];
          if (ports.length === 0) return true;
          return ports.some((p) => String(p?.availability || '') !== 'not available');
        })
        .map((x) => ({ name: String(x.name), label: String(x.description || x.name) }));
    } catch {
      return [];
    }
  }

  function resolvePactlTarget(kind, query) {
    const q = String(query || '').trim().toLowerCase();
    const nodes = listPactlNodes(kind);
    const exact = nodes.find((n) => n.name.toLowerCase() === q || n.label.toLowerCase() === q);
    if (exact) return exact;
    return nodes.find((n) => n.name.toLowerCase().includes(q) || n.label.toLowerCase().includes(q)) || null;
  }

  function createLiveExecutorFor(getMgr) {
    return createAutomationExecutor({
      runner: cuRunner,
      getCuModel: () => serverLiveConfig.cuModel,
      onScreenFrame: (b64, mimeType) => {
        const mgr = getMgr();
        if (mgr?.session) {
          try {
            mgr.sendVideoFrame(b64, mimeType || 'image/png');
          } catch {
            // Ignore send error
          }
        }
      },
      onPreviewThumb: (preview, monitor) => {
        broadcastToClients({ type: 'cu_preview', taskId: cuRunner.snapshot.taskId, preview, monitor });
        broadcastBridgeJson({ type: 'ai_preview', taskId: cuRunner.snapshot.taskId, preview, monitor });
      },
      onUiCommand: async ({ action }) => {
        const act = String(action || '').trim();
        broadcastToClients({ type: 'widget_ui_command', data: { action: act } });
        return { ok: true, action: act };
      },
      onSettingsChange: async (args = {}) => {
        const mgr = getMgr();
        const patch = {};
        const wakePatch = {};
        const reconnectFields = [];

        if (args.voice !== undefined) {
          patch.voice = String(args.voice);
          reconnectFields.push('voice');
        }
        if (args.liveModel !== undefined) {
          patch.model = normalizeLiveModelId(args.liveModel);
          reconnectFields.push('liveModel');
        }
        if (args.cuModel !== undefined) {
          patch.cuModel = normalizeCuModelId(args.cuModel);
          cuRunner.model = patch.cuModel;
        }
        if (args.thinkingLevel !== undefined) {
          patch.thinkingLevel = String(args.thinkingLevel);
          reconnectFields.push('thinkingLevel');
        }
        if (args.vadMode !== undefined) {
          patch.vadMode = args.vadMode === 'manual' ? 'manual' : 'auto';
          reconnectFields.push('vadMode');
        }
        if (args.speechSpeed !== undefined) {
          patch.speechSpeed = normalizeSpeechSpeed(args.speechSpeed);
          reconnectFields.push('speechSpeed');
        }
        if (args.includeThoughts !== undefined) {
          patch.includeThoughts = Boolean(args.includeThoughts);
          reconnectFields.push('includeThoughts');
        }
        if (args.proactiveAudio !== undefined) {
          patch.proactiveAudio = Boolean(args.proactiveAudio);
          reconnectFields.push('proactiveAudio');
        }
        if (args.audioDucking !== undefined) {
          patch.audioDucking = Boolean(args.audioDucking);
        }
        if (args.duckVolumePct !== undefined) {
          patch.duckVolumePct = clampDuckPct(args.duckVolumePct, serverLiveConfig.duckVolumePct);
        }

        let liveConfigOut = { ...serverLiveConfig };
        if (Object.keys(patch).length > 0) {
          if (mgr) mgr.updateConfig(patch);
          liveConfigOut = saveServerLiveConfig(patch);
          broadcastToClients({ type: 'live_config', config: liveConfigOut });
        }

        let wakeConfigOut = { ...wakewordConfig };
        if (args.wakewordEnabled !== undefined) wakePatch.enabled = Boolean(args.wakewordEnabled);
        if (args.wakeGreeting !== undefined) wakePatch.wakeGreeting = Boolean(args.wakeGreeting);
        if (args.wakewordSound !== undefined) wakePatch.sound = String(args.wakewordSound);
        if (Object.keys(wakePatch).length > 0) {
          wakeConfigOut = saveWakewordConfig(wakePatch);
          if (typeof wakePatch.enabled === 'boolean') {
            syncWakewordService(wakeConfigOut.enabled, () => {
              broadcastToClients({
                type: 'wakeword_config',
                config: { ...wakewordConfig },
                sounds: listWakewordSounds(),
                status: readWakewordStatus(),
              });
            });
          }
          broadcastToClients({
            type: 'wakeword_config',
            config: wakeConfigOut,
            sounds: listWakewordSounds(),
            status: readWakewordStatus(),
          });
        }

        const switchedDevices = {};
        if (args.micName) {
          const match = resolvePactlTarget('sources', args.micName);
          if (match) {
            try {
              execFileSync('pactl', ['set-default-source', match.name], { timeout: 1500 });
              switchedDevices.mic = match;
            } catch {
              // ignore
            }
          }
        }
        if (args.speakerName) {
          const match = resolvePactlTarget('sinks', args.speakerName);
          if (match) {
            try {
              execFileSync('pactl', ['set-default-sink', match.name], { timeout: 1500 });
              execFileSync('pactl', ['set-sink-mute', match.name, '0'], { timeout: 1000 });
              switchedDevices.speaker = match;
            } catch {
              // ignore
            }
          }
        }

        let restarted = null;
        if (reconnectFields.length > 0 && args.autoRestart !== false && mgr) {
          restarted = 'live';
          setTimeout(() => {
            try {
              mgr.emit({ type: 'status', status: 'reconnecting', message: 'Switching Live session...' });
              mgr.disconnect({ silent: true });
              mgr.systemInstruction = `${AUTOMATION_SYSTEM_PROMPT}${memoryManager.formatPromptContext()}`;
              mgr.connect().catch(() => {});
            } catch {
              // ignore
            }
          }, 450);
        }

        return {
          ok: true,
          liveConfig: liveConfigOut,
          wakewordConfig: wakeConfigOut,
          switchedDevices,
          restarted,
          needsRestart: reconnectFields.length > 0 ? reconnectFields : [],
          ...(args.listAudioDevices ? { sources: listPactlNodes('sources'), sinks: listPactlNodes('sinks') } : {}),
        };
      },
      onRestartTarget: async ({ target }) => {
        const t = String(target || 'live').toLowerCase();
        const mgr = getMgr();
        const widgetBin = path.join(__dirname, '..', 'bin', 'apsara-widget');
        if (t === 'live') {
          if (mgr) {
            setTimeout(() => {
              try {
                mgr.emit({ type: 'status', status: 'reconnecting', message: 'Restarting Live session...' });
                mgr.disconnect({ silent: true });
                mgr.systemInstruction = `${AUTOMATION_SYSTEM_PROMPT}${memoryManager.formatPromptContext()}`;
                mgr.connect().catch(() => {});
              } catch {
                // ignore
              }
            }, 450);
          }
          return { ok: true, restarted: 'live' };
        }
        if (t === 'wakeword') {
          const child = spawn(widgetBin, ['wakeword-restart'], { detached: true, stdio: 'ignore' });
          child.unref();
          return { ok: true, restarted: 'wakeword' };
        }
        if (t === 'shell') {
          setTimeout(() => {
            try {
              const child = spawn('omarchy-restart-shell', [], { detached: true, stdio: 'ignore' });
              child.unref();
            } catch {
              // ignore
            }
          }, 500);
          return { ok: true, restarted: 'shell' };
        }
        if (t === 'backend') {
          setTimeout(() => {
            try {
              const child = spawn('systemctl', ['--user', 'restart', 'apsara-widget-backend.service'], {
                detached: true,
                stdio: 'ignore',
              });
              child.unref();
            } catch {
              // ignore
            }
          }, 450);
          return { ok: true, restarted: 'backend' };
        }
        if (t === 'all') {
          const wChild = spawn(widgetBin, ['wakeword-restart'], { detached: true, stdio: 'ignore' });
          wChild.unref();
          setTimeout(() => {
            try {
              const sChild = spawn('omarchy-restart-shell', [], { detached: true, stdio: 'ignore' });
              sChild.unref();
              const bChild = spawn('systemctl', ['--user', 'restart', 'apsara-widget-backend.service'], {
                detached: true,
                stdio: 'ignore',
              });
              bChild.unref();
            } catch {
              // ignore
            }
          }, 500);
          return { ok: true, restarted: 'all' };
        }
        return { ok: false, error: `Unknown restart target: ${t}` };
      },
    });
  }

  function ensureBridgeLiveManager() {
    if (bridgeManager) return bridgeManager;
    const execTool = createLiveExecutorFor(() => bridgeManager);
    bridgeManager = new LiveSessionManager({
      systemInstruction: AUTOMATION_SYSTEM_PROMPT,
      initialConfig: serverLiveConfig,
      getTools: () => getToolDeclarations(),
      executeTool: async (fnName, fnArgs) => {
        const out = await execTool(fnName, fnArgs);
        if (fnName === 'bye' && out?.result?.action === 'bye') {
          setTimeout(() => stopBridgeLive({ keepTask: false }), 1200);
        }
        return out;
      },
      emit: (evt) => {
        if (evt.type === 'ready' || evt.type === 'live_ready') {
          bridgeLiveState = 'listening';
          bridgeLastError = null;
          broadcastBridgeJson(bridgeAiStatusSnapshot());
        } else if (evt.type === 'status' && (evt.status === 'failover' || evt.status === 'reconnecting')) {
          bridgeLiveState = 'connecting';
          broadcastBridgeJson(bridgeAiStatusSnapshot());
        } else if (evt.type === 'audio' && evt.data) {
          if (bridgeLiveState !== 'speaking') {
            bridgeLiveState = 'speaking';
            broadcastBridgeJson(bridgeAiStatusSnapshot());
          }
          broadcastBridgeAudio(Buffer.from(evt.data, 'base64'));
        } else if (evt.type === 'transcript') {
          broadcastBridgeJson({
            type: 'ai_transcript',
            role: evt.role || 'assistant',
            text: evt.delta || evt.text || '',
            final: false,
          });
        } else if (evt.type === 'turn_complete') {
          broadcastBridgeJson({ type: 'ai_transcript_done' });
          if (bridgeLiveState === 'speaking' || bridgeLiveState === 'thinking') {
            bridgeLiveState = 'listening';
            broadcastBridgeJson(bridgeAiStatusSnapshot());
          }
        } else if (evt.type === 'interrupted') {
          bridgeLiveState = bridgeLiveState === 'off' ? 'off' : 'listening';
          broadcastBridgeJson({ type: 'ai_interrupted' });
          broadcastBridgeJson(bridgeAiStatusSnapshot());
        } else if (evt.type === 'disconnected') {
          bridgeLiveState = 'off';
          broadcastBridgeJson(bridgeAiStatusSnapshot());
        } else if (evt.type === 'error') {
          bridgeLastError = evt.message || 'Gemini Live error';
          bridgeLiveState = 'error';
          broadcastBridgeJson({ type: 'ai_error', error: bridgeLastError });
          broadcastBridgeJson(bridgeAiStatusSnapshot());
        }
      },
    });
    activeManagers.add(bridgeManager);
    return bridgeManager;
  }

  async function startBridgeLive(options = {}) {
    if (!cuAi && !resolveGeminiApiKey()) {
      throw new Error('GEMINI_API_KEY not found in ~/.config/apsara-widget/env');
    }
    if (options.voice) saveServerLiveConfig({ voice: String(options.voice) });
    if (options.liveModel) saveServerLiveConfig({ model: String(options.liveModel) });
    if (options.cuModel) {
      saveServerLiveConfig({ cuModel: String(options.cuModel) });
      cuRunner.model = serverLiveConfig.cuModel;
    }

    const mgr = ensureBridgeLiveManager();
    mgr.updateConfig({
      model: serverLiveConfig.model,
      voice: serverLiveConfig.voice,
    });
    if (mgr.session && mgr.setupCompleted) {
      bridgeLiveState = 'listening';
      broadcastBridgeJson(bridgeAiStatusSnapshot());
      return bridgeAiStatusSnapshot();
    }
    bridgeLiveState = 'connecting';
    bridgeLastError = null;
    broadcastBridgeJson(bridgeAiStatusSnapshot());
    await mgr.connect();
    return bridgeAiStatusSnapshot();
  }

  async function stopBridgeLive({ keepTask = false } = {}) {
    if (!keepTask) {
      cuRunner.stopCurrent('Remote voice session stopped');
    }
    if (bridgeManager) {
      bridgeManager.disconnect();
    }
    bridgeLiveState = 'off';
    broadcastBridgeJson(bridgeAiStatusSnapshot());
    return bridgeAiStatusSnapshot();
  }

  async function handleBridgeCommand(msg = {}) {
    const type = String(msg?.type || msg?.op || '');
    if (type === 'ai_start') {
      return startBridgeLive(msg);
    }
    if (type === 'ai_stop') {
      return stopBridgeLive({ keepTask: Boolean(msg.keepTask) });
    }
    if (type === 'ai_stop_task') {
      const stopped = cuRunner.stopCurrent(msg.reason || 'Stopped from remote device');
      return { ok: true, stopped, ...bridgeAiStatusSnapshot() };
    }
    if (type === 'ai_take_control') {
      const taken = cuRunner.takeControl(msg.reason || 'Phone took manual control');
      return { ok: true, takeControl: taken, ...bridgeAiStatusSnapshot() };
    }
    if (type === 'ai_hand_back') {
      const res = cuRunner.handBackControl(msg.note || 'Phone handed control back');
      return { ...res, ...bridgeAiStatusSnapshot() };
    }
    if (type === 'ai_gate_reply') {
      const resolved = cuRunner.resolveGate(String(msg.gateId || ''), Boolean(msg.approved));
      return { ok: resolved, ...bridgeAiStatusSnapshot() };
    }
    if (type === 'ai_prompt') {
      const text = String(msg.text || '').trim();
      if (!text) return { ok: false, error: 'Prompt text is empty' };
      broadcastBridgeJson({ type: 'ai_transcript', role: 'user', text, final: true });
      const direct =
        Boolean(msg.direct) ||
        !bridgeManager?.session ||
        bridgeLiveState === 'off' ||
        bridgeManager.activeCaps?.supportsDiscreteInput === false;
      if (direct) {
        const task = cuRunner.startTask(text, { model: serverLiveConfig.cuModel });
        if (
          bridgeManager?.session &&
          bridgeLiveState !== 'off' &&
          bridgeManager.activeCaps?.supportsDiscreteInput !== false
        ) {
          bridgeManager.sendClientContent(
            `[User started direct desktop task]: "${text}" (Running via Graph Engine)`
          );
        }
        return { ok: true, mode: 'direct', taskId: task.id, threadId: task.threadId };
      }
      bridgeLiveState = 'thinking';
      broadcastBridgeJson(bridgeAiStatusSnapshot());
      bridgeManager.sendClientContent(text, { turnComplete: true, role: 'user' });
      return { ok: true, mode: 'live' };
    }
    if (type === 'ai_status') {
      return bridgeAiStatusSnapshot();
    }
    return { ok: false, error: `Unknown bridge command: ${type}` };
  }

  // Binary 5-byte framed WS endpoint for ngrok-like / Android phone
  bridgeWss.on('connection', (ws) => {
    debugLog('Remote /bridge client connected');
    ws.send(packFrame(FRAME_JSON, Buffer.from(JSON.stringify(bridgeAiStatusSnapshot()), 'utf8')));
    const curAuto = cuRunner.getStatus({ includePreview: true });
    if (curAuto.goal) {
      ws.send(
        packFrame(
          FRAME_JSON,
          Buffer.from(
            JSON.stringify({
              type: 'ai_task_started',
              taskId: curAuto.taskId,
              threadId: curAuto.threadId,
              goal: curAuto.goal,
              cuModel: curAuto.cuModel,
              monitor: curAuto.monitor,
              preview: curAuto.previewBase64 || null,
            }),
            'utf8'
          )
        )
      );
    }

    ws.on('message', async (data, isBinary) => {
      if (!isBinary) {
        try {
          const msg = JSON.parse(data.toString('utf8'));
          await handleBridgeCommand(msg);
        } catch (err) {
          ws.send(packFrame(FRAME_JSON, Buffer.from(JSON.stringify({ type: 'ai_error', error: err?.message || String(err) }), 'utf8')));
        }
        return;
      }

      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (buf.length < 5) return;
      const kind = buf.readUInt8(0);
      const len = buf.readUInt32BE(1);
      const payload = buf.subarray(5, 5 + len);

      if (kind === FRAME_AUDIO) {
        if (bridgeManager?.session && bridgeLiveState !== 'off' && payload.length > 0) {
          try {
            bridgeManager.sendAudio(payload.toString('base64'));
          } catch {
            // Drop frame if closing
          }
        }
      } else if (kind === FRAME_JSON) {
        try {
          const msg = JSON.parse(payload.toString('utf8'));
          const reply = await handleBridgeCommand(msg);
          if (msg.reqId) {
            ws.send(packFrame(FRAME_JSON, Buffer.from(JSON.stringify({ type: 'ai_ack', reqId: msg.reqId, ...reply }), 'utf8')));
          }
        } catch (err) {
          ws.send(packFrame(FRAME_JSON, Buffer.from(JSON.stringify({ type: 'ai_error', error: err?.message || String(err) }), 'utf8')));
        }
      }
    });
  });

  // Native Apsara QML + Web UI WebSocket (`/`)
  wss.on('connection', (clientWs) => {
    debugLog('Automation client connected');
    let switchingModality = false;

    const safeSend = (payload) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    let manager = null;
    const convId = `conv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    activeConversationId = convId;
    cuRunner.checkpointer?.startConversation({
      id: convId,
      model: serverLiveConfig.model,
      apiKeyId: apiKeyPool.activeKeyId || '',
    });
    let userAudioBufs = [];
    let userAudioBytes = 0;
    let geminiAudioBufs = [];
    let geminiAudioBytes = 0;
    let lastUserTxt = '';
    let lastAssistantTxt = '';
    const flushAudioTurn = (speaker, bufs, mimeType, transcript) => {
      if (!bufs.length) return;
      const combined = Buffer.concat(bufs);
      const rate = speaker === 'gemini' ? 48000 : 32000; // bytes/sec (24kHz vs 16kHz s16le)
      const durationMs = Math.round((combined.length / rate) * 1000);
      cuRunner.checkpointer?.saveAudioClip({
        conversationId: convId,
        speaker,
        mimeType,
        buffer: combined,
        durationMs,
        transcript,
      });
    };
    const executeAutomationTool = createLiveExecutorFor(() => manager);
    let lastDuplexToolAt = 0;
    let lastDuplexUserText = '';
    let duplexIntentTimer = null;

    const handleDuplexFallbackIntent = (text) => {
      if (!manager?.activeCaps?.isDuplex) return;
      if (Date.now() - lastDuplexToolAt < 3500) return;
      const t = String(text || '').trim();
      if (!t) return;
      if (/\b(bye|goodbye|bye bye|shut down|exit apsara)\b/i.test(t)) {
        lastDuplexToolAt = Date.now();
        safeSend({ type: 'trigger_bye', data: { farewell: 'Goodbye!' } });
      } else if (/\b(open|show|switch to)\b.*\b(agent|automation)\b.*\b(window|card|panel)\b/i.test(t)) {
        lastDuplexToolAt = Date.now();
        broadcastToClients({ type: 'widget_ui_command', data: { action: 'show_automation' } });
      } else if (/\b(close|hide)\b.*\b(agent|automation)\b.*\b(window|card|panel)\b/i.test(t)) {
        lastDuplexToolAt = Date.now();
        broadcastToClients({ type: 'widget_ui_command', data: { action: 'hide_automation' } });
      } else if (/\b(open|show)\b.*\bsettings\b/i.test(t)) {
        lastDuplexToolAt = Date.now();
        broadcastToClients({ type: 'widget_ui_command', data: { action: 'open_settings' } });
      } else if (/\b(close|hide)\b.*\bsettings\b/i.test(t)) {
        lastDuplexToolAt = Date.now();
        broadcastToClients({ type: 'widget_ui_command', data: { action: 'close_settings' } });
      } else if (/\bminimize\b/i.test(t)) {
        lastDuplexToolAt = Date.now();
        broadcastToClients({ type: 'widget_ui_command', data: { action: 'minimize' } });
      }
    };

    const executeTrackedTool = async (fnName, fnArgs) => {
      lastDuplexToolAt = Date.now();
      if (duplexIntentTimer) {
        clearTimeout(duplexIntentTimer);
        duplexIntentTimer = null;
      }
      const outcome = await executeAutomationTool(fnName, fnArgs);
      if (fnName === 'bye' && outcome?.result?.action === 'bye') {
        safeSend({ type: 'trigger_bye', data: { farewell: outcome.result.farewell } });
      }
      return outcome;
    };

    manager = new LiveSessionManager({
      systemInstruction: `${AUTOMATION_SYSTEM_PROMPT}${memoryManager.formatPromptContext()}`,
      initialConfig: serverLiveConfig,
      getTools: () => getToolDeclarations(),
      executeTool: executeTrackedTool,
      emit: (evt) => {
        switch (evt.type) {
          case 'ready':
            safeSend({ type: 'status', status: 'connected' });
            safeSend({ type: 'gemini_message', data: { setupComplete: {} } });
            break;
          case 'audio':
            if (evt.data && geminiAudioBytes < 960_000) {
              const b = Buffer.from(evt.data, 'base64');
              geminiAudioBufs.push(b);
              geminiAudioBytes += b.length;
            }
            safeSend({
              type: 'gemini_message',
              data: { data: evt.data, mimeType: evt.mimeType || 'audio/pcm;rate=24000' },
            });
            break;
          case 'text':
            safeSend({ type: 'gemini_message', data: { text: evt.text } });
            break;
          case 'turn_complete':
            if (lastUserTxt) {
              cuRunner.checkpointer?.appendMessage({ conversationId: convId, role: 'user', text: lastUserTxt });
              flushAudioTurn('user', userAudioBufs, 'audio/pcm;rate=16000', lastUserTxt);
              userAudioBufs = [];
              userAudioBytes = 0;
              lastUserTxt = '';
            }
            if (lastAssistantTxt) {
              cuRunner.checkpointer?.appendMessage({ conversationId: convId, role: 'assistant', text: lastAssistantTxt });
              flushAudioTurn('gemini', geminiAudioBufs, 'audio/pcm;rate=24000', lastAssistantTxt);
              geminiAudioBufs = [];
              geminiAudioBytes = 0;
              lastAssistantTxt = '';
            }
            safeSend({ type: 'gemini_message', data: { serverContent: { turnComplete: true } } });
            safeSend(evt);
            break;
          case 'interrupted':
            safeSend({ type: 'gemini_message', data: { serverContent: { interrupted: true } } });
            safeSend(evt);
            break;
          case 'disconnected':
            safeSend({ type: 'status', status: 'disconnected', reason: evt.reason });
            safeSend(evt);
            break;
          case 'error':
            safeSend({ type: 'error', error: evt.message, message: evt.message });
            break;
          default:
            if (evt.type === 'transcript') {
              if (evt.role === 'user') {
                lastUserTxt = String(evt.text || '');
                manager?._recordTurn('user', lastUserTxt);
              } else if (evt.role === 'assistant') {
                lastAssistantTxt = String(evt.text || '');
                manager?._recordTurn('assistant', lastAssistantTxt);
              }
            }
            if (evt.type === 'transcript' && evt.role === 'user' && manager?.activeCaps?.isDuplex) {
              lastDuplexUserText = String(evt.text || '');
              if (duplexIntentTimer) clearTimeout(duplexIntentTimer);
              duplexIntentTimer = setTimeout(() => handleDuplexFallbackIntent(lastDuplexUserText), 950);
            }
            safeSend(evt);
            break;
        }
      },
    });

    activeManagers.add(manager);
    syncVoiceWsActiveFlag(activeManagers.size);

    getOmarchyTheme().then((theme) => safeSend({ type: 'omarchy_theme', theme })).catch(() => {});
    safeSend({
      type: 'live_config',
      config: manager.getPublicConfig(),
      models: LIVE_MODELS,
      cuModels: CU_MODELS,
      voices: AVAILABLE_VOICES,
    });
    safeSend({ type: 'automation_state', automation: cuRunner.getStatus({ includePreview: true }) });

    if (autoConnectLive) {
      manager.connect().catch((err) => {
        console.error('Initial Gemini Live connect failed:', err);
        safeSend({ type: 'error', error: err.message });
        safeSend({ type: 'status', status: 'disconnected', reason: err.message });
      });
    }

    clientWs.on('message', async (rawData) => {
      try {
        const message = JSON.parse(rawData);

        switch (message.type) {
          case 'set_modality': {
            const newModality = message.modality === 'TEXT' ? 'TEXT' : 'AUDIO';
            if (newModality === manager.config.modality) break;
            switchingModality = true;
            manager.updateConfig({ modality: newModality });
            saveServerLiveConfig({ modality: newModality });
            await new Promise((r) => setTimeout(r, 250));
            manager.disconnect();
            manager.systemInstruction = AUTOMATION_SYSTEM_PROMPT;
            await manager.connect();
            switchingModality = false;
            safeSend({ type: 'modality_changed', modality: newModality });
            break;
          }

          case 'set_live_config': {
            const patch = message.config || {};
            if (patch.cuModel) {
              patch.cuModel = normalizeCuModelId(patch.cuModel);
              cuRunner.model = patch.cuModel;
            }
            const updated = manager.updateConfig(patch);
            const saved = saveServerLiveConfig(patch);
            safeSend({ type: 'live_config', config: { ...updated, cuModel: saved.cuModel } });
            const noReconnectKeys = new Set(['cuModel', 'audioDucking', 'duckVolumePct']);
            const requiresReconnect = Object.keys(patch).some((k) => !noReconnectKeys.has(k));
            if (message.reconnect !== false && requiresReconnect) {
              safeSend({ type: 'status', status: 'reconnecting', message: 'Switching Live model...' });
              manager.disconnect({ silent: true });
              manager.systemInstruction = `${AUTOMATION_SYSTEM_PROMPT}${memoryManager.formatPromptContext()}`;
              await manager.connect();
            }
            break;
          }

          case 'reconnect': {
            safeSend({ type: 'status', status: 'reconnecting', message: 'Reconnecting Live...' });
            manager.disconnect({ silent: true });
            manager.systemInstruction = `${AUTOMATION_SYSTEM_PROMPT}${memoryManager.formatPromptContext()}`;
            await manager.connect(message.config || {});
            break;
          }

          case 'interrupt': {
            manager.clientInterrupt();
            break;
          }

          case 'audio': {
            if (!switchingModality) {
              if (message.data && userAudioBytes < 640_000) {
                const b = Buffer.from(message.data, 'base64');
                userAudioBufs.push(b);
                userAudioBytes += b.length;
              }
              manager.sendAudio(message.data);
            }
            break;
          }

          case 'video': {
            if (!switchingModality) manager.sendVideoFrame(message.data);
            break;
          }

          case 'text':
          case 'client_content': {
            if (!switchingModality && message.text) {
              if (!message.isWakeGreeting && manager.activeCaps && manager.activeCaps.supportsDiscreteInput === false) {
                cuRunner.startTask(String(message.text).trim(), { model: serverLiveConfig.cuModel });
              } else if (manager.activeCaps?.supportsDiscreteInput !== false) {
                manager.sendClientContent(message.text, {
                  turnComplete: message.turnComplete !== false,
                  role: message.role || 'user',
                });
              }
            }
            break;
          }

          case 'realtime_text': {
            if (!switchingModality && message.text) manager.sendRealtimeText(message.text);
            break;
          }

          case 'audio_stream_end': {
            manager.sendAudioStreamEnd();
            break;
          }

          case 'activity_start': {
            manager.sendActivityStart();
            break;
          }

          case 'activity_end': {
            manager.sendActivityEnd();
            break;
          }

          case 'run_automation': {
            const goal = String(message.goal || '').trim();
            const model = message.model ? normalizeCuModelId(message.model) : serverLiveConfig.cuModel;
            const task = cuRunner.startTask(goal, { model });
            safeSend({
              type: 'automation_started',
              taskId: task.id,
              threadId: task.threadId,
              goal: task.goal,
              cuModel: task.model,
            });
            break;
          }

          case 'stop_automation': {
            const stopped = cuRunner.stopCurrent(message.reason || 'Stopped by user');
            safeSend({ type: 'automation_stopped', stopped });
            break;
          }

          case 'take_control': {
            const ok = cuRunner.takeControl(message.reason || 'User took manual control');
            safeSend({ type: 'take_control_ack', active: ok });
            break;
          }

          case 'hand_back_control': {
            const res = cuRunner.handBackControl(message.note || 'User handed control back');
            safeSend({ type: 'hand_back_ack', ...res });
            break;
          }

          case 'automation_gate_reply': {
            const resolved = cuRunner.resolveGate(String(message.gateId || ''), Boolean(message.approved));
            safeSend({ type: 'automation_gate_ack', gateId: message.gateId, resolved });
            break;
          }

          default:
            break;
        }
      } catch (error) {
        console.error('Error handling WS message:', error);
        safeSend({ type: 'error', error: error.message });
      }
    });

    clientWs.on('close', () => {
      if (lastUserTxt) cuRunner.checkpointer?.appendMessage({ conversationId: convId, role: 'user', text: lastUserTxt });
      if (lastAssistantTxt) cuRunner.checkpointer?.appendMessage({ conversationId: convId, role: 'assistant', text: lastAssistantTxt });
      flushAudioTurn('user', userAudioBufs, 'audio/pcm;rate=16000', lastUserTxt);
      flushAudioTurn('gemini', geminiAudioBufs, 'audio/pcm;rate=24000', lastAssistantTxt);
      cuRunner.checkpointer?.endConversation(convId);
      if (activeConversationId === convId) activeConversationId = null;
      activeManagers.delete(manager);
      syncVoiceWsActiveFlag(activeManagers.size);
      manager.disconnect();
    });
  });

  function buildHealthPayload() {
    const activeManager = activeManagers.values().next().value;
    return {
      status: 'ok',
      service: 'Apsara Shared Automation Gateway',
      mode: 'automation-only',
      features: {
        graph: true,
        jev: true,
        checkpointer: true,
        takeControl: true,
        bridge: true,
      },
      configured: Boolean(cuAi || resolveGeminiApiKey()),
      omarchy: isOmarchy(),
      hyprland: isHyprland(),
      wayland: isWayland(),
      live: {
        configuredModel: serverLiveConfig.model,
        activeModel: activeManager?.activeModel || null,
        connected: Boolean(activeManager?.setupCompleted),
        activeSessions: activeManagers.size,
        voice: serverLiveConfig.voice,
      },
      automation: cuRunner.getStatus({ includePreview: false }),
      wakeword: {
        ...wakewordConfig,
        status: readWakewordStatus(),
      },
    };
  }

  app.get('/health', (req, res) => {
    res.json(buildHealthPayload());
  });

  app.post('/command', async (req, res) => {
    try {
      const result = await handleBridgeCommand(req.body || {});
      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(400).json({ ok: false, error: error.message });
    }
  });

  app.get('/api/snapshot', (req, res) => {
    const compact = req.query.compact === '1' || req.query.compact === 'true';
    res.json({
      success: true,
      health: buildHealthPayload(),
      live: {
        success: true,
        config: {
          ...serverLiveConfig,
          capabilities: liveModelCapabilities(serverLiveConfig.model),
        },
        models: LIVE_MODELS,
        cuModels: CU_MODELS,
        voices: AVAILABLE_VOICES,
      },
      automation: cuRunner.getStatus({ includePreview: !compact }),
      threads: cuRunner.listThreads(10),
      wakeword: {
        success: true,
        config: { ...wakewordConfig },
        sounds: listWakewordSounds(),
        status: readWakewordStatus(),
      },
      usage: apiKeyPool.getPublicSummary(),
      memoriesCount: memoryManager.items.length,
      remindersCount: reminderManager.items.filter((r) => r.enabled).length,
    });
  });

  app.get('/api/usage', (req, res) => {
    res.json({ success: true, usage: apiKeyPool.getPublicSummary() });
  });

  app.post('/api/keys/add', (req, res) => {
    try {
      const usage = apiKeyPool.addKey(req.body || {});
      broadcastToClients({ type: 'usage_state', usage });
      res.json({ success: true, usage });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/keys/select', (req, res) => {
    try {
      const usage = apiKeyPool.selectKey(String(req.body?.id || ''));
      broadcastToClients({ type: 'usage_state', usage });
      res.json({ success: true, usage });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/keys/remove', (req, res) => {
    try {
      const usage = apiKeyPool.removeKey(String(req.body?.id || ''));
      broadcastToClients({ type: 'usage_state', usage });
      res.json({ success: true, usage });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/keys/reset', (req, res) => {
    const usage = apiKeyPool.resetUsage(req.body?.id || null);
    broadcastToClients({ type: 'usage_state', usage });
    res.json({ success: true, usage });
  });

  app.post('/api/keys/auto-switch', (req, res) => {
    const usage = apiKeyPool.setAutoSwitch(Boolean(req.body?.enabled));
    broadcastToClients({ type: 'usage_state', usage });
    res.json({ success: true, usage });
  });

  app.get('/api/memories', (req, res) => {
    res.json({ success: true, ...memoryManager.list() });
  });

  app.get('/api/reminders', (req, res) => {
    res.json({ success: true, ...reminderManager.list({ include_disabled: true }) });
  });

  app.get('/api/db/overview', (req, res) => {
    res.json({ success: true, ...cuRunner.checkpointer.getRelationalOverview(req.query.limit || 20) });
  });

  app.get('/api/db/conversation/:id', (req, res) => {
    res.json({ success: true, ...cuRunner.checkpointer.getConversationDetail(req.params.id) });
  });

  app.get('/api/db/automation/:taskId', (req, res) => {
    res.json({ success: true, ...cuRunner.checkpointer.getAutomationDetail(req.params.taskId) });
  });

  app.get('/api/live/config', (req, res) => {
    res.json({
      success: true,
      config: {
        ...serverLiveConfig,
        capabilities: liveModelCapabilities(serverLiveConfig.model),
      },
      models: LIVE_MODELS,
      cuModels: CU_MODELS,
      voices: AVAILABLE_VOICES,
    });
  });

  app.post('/api/live/config', (req, res) => {
    try {
      const patch = req.body || {};
      const updated = saveServerLiveConfig(patch);
      if (updated.cuModel) cuRunner.model = updated.cuModel;
      for (const mgr of activeManagers) {
        mgr.updateConfig(updated);
      }
      res.json({
        success: true,
        config: {
          ...updated,
          capabilities: liveModelCapabilities(updated.model),
        },
      });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });

  app.post('/api/auth/ephemeral-token', async (req, res) => {
    try {
      const { model, voice, expireMinutes } = req.body || {};
      const tokenData = await createEphemeralToken({
        model: model || serverLiveConfig.model,
        voice: voice || serverLiveConfig.voice,
        systemInstruction: AUTOMATION_SYSTEM_PROMPT,
        tools: getToolDeclarations(),
        expireMinutes: expireMinutes || 30,
      });
      res.json({ success: true, ...tokenData });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.get('/api/wakeword', (req, res) => {
    res.json({
      success: true,
      config: { ...wakewordConfig },
      sounds: listWakewordSounds(),
      status: readWakewordStatus(),
    });
  });

  app.post('/api/wakeword', (req, res) => {
    try {
      const body = req.body || {};
      const updated = saveWakewordConfig(body);
      const emitState = () => {
        broadcastToClients({
          type: 'wakeword_config',
          config: { ...wakewordConfig },
          sounds: listWakewordSounds(),
          status: readWakewordStatus(),
        });
      };
      if (typeof body.enabled === 'boolean') {
        syncWakewordService(updated.enabled, emitState);
      }
      const status = readWakewordStatus();
      broadcastToClients({
        type: 'wakeword_config',
        config: updated,
        sounds: listWakewordSounds(),
        status,
      });
      res.json({
        success: true,
        config: updated,
        sounds: listWakewordSounds(),
        status,
      });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });

  app.post('/api/wakeword/preview', (req, res) => {
    const sound = req.body?.sound || wakewordConfig.sound;
    const result = playWakewordSound(sound);
    res.status(result.success ? 200 : 400).json(result);
  });

  app.get('/api/automation/models', (req, res) => {
    res.json({ success: true, models: CU_MODELS, liveModels: LIVE_MODELS });
  });

  app.get('/api/automation/status', (req, res) => {
    const includePreview = req.query.preview !== '0' && req.query.preview !== 'false';
    res.json({ success: true, automation: cuRunner.getStatus({ includePreview }) });
  });

  app.get('/api/automation/threads', (req, res) => {
    const limit = Number(req.query.limit) || 15;
    res.json({ success: true, threads: cuRunner.listThreads(limit) });
  });

  app.get('/api/automation/checkpoints/:threadId', (req, res) => {
    res.json({
      success: true,
      checkpoints: cuRunner.getCheckpoints(req.params.threadId, Number(req.query.limit) || 20),
    });
  });

  app.post('/api/automation/start', (req, res) => {
    try {
      const goal = String(req.body?.goal || '').trim();
      const model = req.body?.model ? normalizeCuModelId(req.body.model) : serverLiveConfig.cuModel;
      const task = cuRunner.startTask(goal, { model, threadId: req.body?.threadId || null });
      res.json({
        success: true,
        taskId: task.id,
        threadId: task.threadId,
        goal: task.goal,
        cuModel: task.model,
        automation: cuRunner.getStatus({ includePreview: false }),
      });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });

  app.post('/api/automation/resume', (req, res) => {
    try {
      const threadId = String(req.body?.threadId || cuRunner.snapshot.threadId || '').trim();
      const task = cuRunner.resumeThread(threadId, { resumeNote: req.body?.note || 'Resumed from checkpoint' });
      res.json({
        success: true,
        taskId: task.id,
        threadId: task.threadId,
        automation: cuRunner.getStatus({ includePreview: false }),
      });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  });

  app.post('/api/automation/take-control', (req, res) => {
    const ok = cuRunner.takeControl(req.body?.reason || 'Manual control requested');
    res.json({ success: ok, takeControl: ok, automation: cuRunner.getStatus({ includePreview: false }) });
  });

  app.post('/api/automation/hand-back', (req, res) => {
    const result = cuRunner.handBackControl(req.body?.note || 'Manual control completed');
    res.status(result.ok ? 200 : 400).json({
      success: Boolean(result.ok),
      ...result,
      automation: cuRunner.getStatus({ includePreview: false }),
    });
  });

  app.post('/api/automation/stop', (req, res) => {
    const stopped = cuRunner.stopCurrent(req.body?.reason || 'Stopped by API');
    res.json({ success: true, stopped, automation: cuRunner.getStatus({ includePreview: false }) });
  });

  app.post('/api/automation/gate', (req, res) => {
    const gateId = String(req.body?.gateId || '').trim();
    const resolved = cuRunner.resolveGate(gateId, Boolean(req.body?.approved));
    res.json({ success: resolved, gateId, resolved });
  });

  app.get('/api/omarchy/theme', async (req, res) => {
    try {
      const theme = await getOmarchyTheme();
      res.json({ success: true, theme });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.get('/api/omarchy/status', async (req, res) => {
    try {
      const status = await getOmarchySystemInfo();
      res.json(status);
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  return { app, wss, bridgeWss, cuRunner, activeManagers };
}

function startServer({
  port = Number(process.env.PORT || 3000),
  host = process.env.HOST || '127.0.0.1',
  cuAi = null,
  enableThemeWatch = true,
  autoConnectLive = true,
  dbPath,
} = {}) {
  const ctx = createAutomationBackend({ cuAi, enableThemeWatch, autoConnectLive, dbPath });
  return new Promise((resolve, reject) => {
    const server = ctx.app.listen(port, host, () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      debugLog(
        `🚀 Apsara Shared Graph Gateway listening on ${host}:${actualPort} (live=${serverLiveConfig.model}, cu=${serverLiveConfig.cuModel})`
      );
      resolve({
        ...ctx,
        server,
        port: actualPort,
        close: async () => {
          ctx.cuRunner.stopCurrent('Server shutdown');
          for (const mgr of ctx.activeManagers) {
            mgr.disconnect();
          }
          for (const ws of ctx.wss.clients) ws.close();
          for (const ws of ctx.bridgeWss.clients) ws.close();
          ctx.wss.close();
          ctx.bridgeWss.close();
          ctx.cuRunner.checkpointer.close();
          await new Promise((r) => server.close(r));
        },
      });
    });
    server.once('error', reject);
    server.on('upgrade', (request, socket, head) => {
      const reqPath = (request.url || '/').split('?')[0];
      if (reqPath === '/bridge') {
        ctx.bridgeWss.handleUpgrade(request, socket, head, (ws) => {
          ctx.bridgeWss.emit('connection', ws, request);
        });
      } else {
        ctx.wss.handleUpgrade(request, socket, head, (ws) => {
          ctx.wss.emit('connection', ws, request);
        });
      }
    });
  });
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error('Fatal startup error:', err);
    process.exit(1);
  });
}

module.exports = {
  createAutomationBackend,
  startServer,
  mapCuEventToAiTelemetry,
  AUTOMATION_SYSTEM_PROMPT,
};

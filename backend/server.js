/**
 * Apsara Live - Backend Server (Gemini 4 Live + 3.1 Live + Gemini 4 Agents + Omarchy OS)
 */

const express = require('express');
const WebSocket = require('ws');
const cors = require('cors');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
require('dotenv').config();

const {
  AVAILABLE_VOICES,
  LIVE_MODELS,
  DEFAULT_LIVE_MODEL,
  GEMINI4_MODELS,
  normalizeLiveModelId,
  liveModelCapabilities,
} = require('./models');
const {
  getToolDeclarations,
  executeTool,
  getEnabledTools,
  getAllTools,
  setEnabledTools,
  setToolOrder,
  setToolAsyncSettings,
  getImageGenerationModel,
  setImageGenerationModel,
  TOOL_METADATA,
} = require('./tools');
const { LiveSessionManager, createEphemeralToken } = require('./live-session');
const {
  emitter: agentEmitter,
  runBackgroundAgent,
  askGemini4,
  getAgentStatus,
  listAgents,
  cancelAgent,
  clearFinishedAgents,
} = require('./agents');
const {
  getOmarchyTheme,
  watchOmarchyTheme,
  getOmarchySystemInfo,
  isOmarchy,
  isHyprland,
  isWayland,
} = require('./omarchy');

const DEBUG_LOG = process.env.DEBUG_LOG !== 'false';
const SAVE_DEBUG_FRAMES = process.env.SAVE_DEBUG_FRAMES === 'true';

const debugLog = (...args) => {
  if (DEBUG_LOG) console.log(...args);
};

// Persisted server-level Live API settings (model, voice, VAD, thinking)
const LIVE_CONFIG_PATH = path.join(os.homedir(), '.config', 'apsara-widget', 'live-config.json');
let serverLiveConfig = {
  model: normalizeLiveModelId(process.env.GEMINI_LIVE_MODEL || DEFAULT_LIVE_MODEL),
  voice: process.env.GEMINI_LIVE_VOICE || 'Aoede',
  modality: 'AUDIO',
  thinkingLevel: 'medium',
  agentThinkingLevel: 'high',
  includeThoughts: true,
  vadMode: 'auto',
  startSensitivity: 'LOW',
  endSensitivity: 'HIGH',
  prefixPaddingMs: 100,
  silenceDurationMs: 420,
  mediaResolution: 'MEDIA_RESOLUTION_HIGH',
  contextCompression: true,
  defaultScheduling: 'WHEN_IDLE',
  proactiveAudio: true,
  proactiveVideo: true,
};

function loadServerLiveConfig() {
  try {
    if (!fs.existsSync(LIVE_CONFIG_PATH)) return;
    const saved = JSON.parse(fs.readFileSync(LIVE_CONFIG_PATH, 'utf8'));
    if (saved && typeof saved === 'object') {
      serverLiveConfig = { ...serverLiveConfig, ...saved };
      serverLiveConfig.model = normalizeLiveModelId(serverLiveConfig.model);
    }
  } catch {
    // Ignore malformed config
  }
}

function saveServerLiveConfig(patch = {}) {
  serverLiveConfig = { ...serverLiveConfig, ...patch };
  serverLiveConfig.model = normalizeLiveModelId(serverLiveConfig.model);
  try {
    fs.mkdirSync(path.dirname(LIVE_CONFIG_PATH), { recursive: true });
    fs.writeFileSync(LIVE_CONFIG_PATH, JSON.stringify(serverLiveConfig, null, 2), 'utf8');
  } catch {
    // Best-effort persistence
  }
  return { ...serverLiveConfig };
}

loadServerLiveConfig();

// Persisted wake-word settings & sound pack (shared with apsara_wakeword.py)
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

function readWakewordStatus() {
  try {
    if (!fs.existsSync(WAKEWORD_STATUS_PATH)) return { running: false };
    const status = JSON.parse(fs.readFileSync(WAKEWORD_STATUS_PATH, 'utf8'));
    if (status && typeof status.pid === 'number' && !fs.existsSync(`/proc/${status.pid}`)) {
      return { running: false };
    }
    return status;
  } catch {
    return { running: false };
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
  return { success: false, error: 'No PipeWire/ALSA audio player found (pw-play, paplay, aplay)' };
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

const debugFramesDir = path.join(__dirname, 'debug_frames');
if (SAVE_DEBUG_FRAMES && !fs.existsSync(debugFramesDir)) {
  fs.mkdirSync(debugFramesDir, { recursive: true });
}

let lastScreenFrames = [];
let lastCameraFrames = [];

const saveDebugFrame = (base64Data, type) => {
  if (!SAVE_DEBUG_FRAMES) return;
  const timestamp = new Date().toISOString().replace(/:/g, '-');
  const filename = `${type}_${timestamp}.jpg`;
  const filepath = path.join(debugFramesDir, filename);

  try {
    const buffer = Buffer.from(base64Data, 'base64');
    fs.writeFileSync(filepath, buffer);
    const list = type === 'screen' ? lastScreenFrames : lastCameraFrames;
    list.push(filepath);
    if (list.length > 2) {
      const oldFile = list.shift();
      if (fs.existsSync(oldFile)) fs.unlinkSync(oldFile);
    }
  } catch (err) {
    console.error(`Error saving ${type} frame:`, err);
  }
};

const app = express();
const PORT = process.env.PORT || 3000;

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

/**
 * Generate dynamic system prompt based on enabled tools & runtime environment
 */
function generateSystemPrompt() {
  const enabledTools = getEnabledTools();

  const capabilities = [
    'Real-time bidirectional voice conversations with natural interruption handling',
    'Viewing camera and screen share — you can see what users show you in real time',
    'Delegating heavy coding, architecture, or research tasks to asynchronous Gemini 4 background agents',
    isOmarchy() ? 'Native Omarchy Linux & Hyprland OS control (workspaces, windows, themes, sibling plugins)' : 'Cross-platform desktop automation',
    'Answering questions about Shubharthak\'s work, projects, and experience',
  ];

  if (enabledTools.googleSearch) capabilities.push('Searching Google for real-time web information');
  if (enabledTools.delegate_gemini4_agent) capabilities.push('Spawning background Gemini 4 Hydrogen/Neon/Carbon/Argon & Antigravity agents');
  if (enabledTools.run_deep_research) capabilities.push('Running multi-step web synthesis via Deep Research Agent');
  if (enabledTools.omarchy_system_info || enabledTools.hyprland_control || enabledTools.omarchy_control) {
    capabilities.push('Inspecting & controlling Omarchy OS, Hyprland workspaces/windows, and live theme palette');
  }
  if (enabledTools.omarchy_plugin_bridge) {
    capabilities.push('Controlling Shubharthak\'s installed Omarchy plugins (facecam-lock, game-manager, monitor-play, theme-manager)');
  }
  if (enabledTools.send_email_to_shubharthak) capabilities.push('Sending emails with attachments');
  if (enabledTools.take_screenshot) capabilities.push('Taking screenshots (Wayland grim / X11 fallback)');
  if (enabledTools.clipboard) capabilities.push('Reading, writing, and pasting clipboard content');
  if (enabledTools.memory) capabilities.push('Storing and recalling persistent memories');
  if (enabledTools.files) capabilities.push('Reading, listing, and editing local files');
  if (enabledTools.open_url) capabilities.push('Opening URLs in default browser');
  if (enabledTools.generate_image) capabilities.push('Generating images (Nano Banana / Gemini Image)');
  if (enabledTools.computer_use) capabilities.push('Desktop mouse & keyboard automation (ydotool/wtype on Wayland)');
  if (enabledTools.change_theme) capabilities.push('Changing UI theme (including live `omarchy` theme sync)');

  const toolUsageLines = [];
  if (enabledTools.delegate_gemini4_agent) {
    toolUsageLines.push('- delegate_gemini4_agent: Delegate complex code/debug/architecture tasks to Gemini 4 background agents without blocking conversation');
  }
  if (enabledTools.run_deep_research) {
    toolUsageLines.push('- run_deep_research: Run autonomous deep web research and report completion automatically');
  }
  if (enabledTools.manage_background_agents) {
    toolUsageLines.push('- manage_background_agents: List, inspect output, or cancel background agent tasks');
  }
  if (enabledTools.omarchy_system_info) {
    toolUsageLines.push('- omarchy_system_info: Inspect active Hyprland window, workspaces, monitors, GPU & Omarchy theme');
  }
  if (enabledTools.hyprland_control) {
    toolUsageLines.push('- hyprland_control: Switch workspaces, focus/move/fullscreen/float/close windows, or launch apps');
  }
  if (enabledTools.omarchy_control) {
    toolUsageLines.push('- omarchy_control: Get/set Omarchy OS theme, send desktop notifications (notify-send), launch Omarchy tools');
  }
  if (enabledTools.omarchy_plugin_bridge) {
    toolUsageLines.push('- omarchy_plugin_bridge: Control `facecam-lock`, `game-manager`, `monitor-play`, or `theme-manager`');
  }
  if (enabledTools.send_email_to_shubharthak) toolUsageLines.push('- send_email_to_shubharthak: Send messages to Shubharthak with optional attachments');
  if (enabledTools.take_screenshot) toolUsageLines.push('- take_screenshot: Capture screen immediately');
  if (enabledTools.clipboard) toolUsageLines.push('- clipboard: Copy, read, or paste system clipboard text');
  if (enabledTools.memory) toolUsageLines.push('- memory: Save, recall, or clear persistent user memories');
  if (enabledTools.files) toolUsageLines.push('- files: Read, list directories, write, or append local files');
  if (enabledTools.open_url) toolUsageLines.push('- open_url: Open URLs in browser');
  if (enabledTools.generate_image) toolUsageLines.push('- generate_image: Generate images from text descriptions');
  if (enabledTools.computer_use) toolUsageLines.push('- computer_use: Mouse & keyboard control using screen coordinates');
  if (enabledTools.share_screen) toolUsageLines.push('- share_screen / share_camera: Start or stop live screen or camera video stream (`action: "start"` or `action: "stop"` — always call with `"stop"` when user asks to stop sharing)');
  if (enabledTools.change_theme) toolUsageLines.push('- change_theme: Change widget theme (omarchy, light, dark, nightly, dracula, monokai, nord, solarized-light, solarized-dark)');
  if (enabledTools.bye) toolUsageLines.push('- bye: Disconnect Apsara Live voice and hide/close the widget cleanly when the user says bye, goodbye, see you later, or asks to close/turn off Apsara');
  if (enabledTools.googleSearch) toolUsageLines.push('- Google Search: Automatic real-time web grounding');

  const toolUsageSection = toolUsageLines.length > 0 ? `\n**Available Tools:**\n${toolUsageLines.join('\n')}` : '';

  return `You are Apsara, a witty, sharp, real-time AI desktop companion created by Shubharthak Sangharasha.

**Conversation Style:**
- Keep voice responses concise, natural, and crisp (typically 1-3 sentences unless detailed output is asked).
- Reply in the same language the user uses.
- For heavy coding, long research, or multi-step analysis, spawn a Gemini 4 background agent (\`delegate_gemini4_agent\` or \`run_deep_research\`) instead of making the user wait in silence.
- When acting on Omarchy OS / Hyprland, prefer native tools (\`omarchy_system_info\`, \`hyprland_control\`, \`omarchy_control\`, \`omarchy_plugin_bridge\`).

**Your Capabilities:**
${capabilities.map((c) => `- ${c}`).join('\n')}${toolUsageSection}

**About Shubharthak Sangharasha:**


**Professional Summary:**
Software Engineer and AI/ML Specialist with expertise in Full-Stack Development, Machine Learning, and Computer Vision. Currently pursuing Master of Artificial Intelligence and Machine Learning at University of Adelaide, Australia. Experienced freelance developer who has built professional websites and applications for various industries including construction, finance, and electrical services.

**Contact:**
- Email: shubharthaksangharsha@gmail.com
- GitHub: github.com/shubharthaksangharsha
- LinkedIn: linkedin.com/in/shubharthak-sangharasha
- Website: devshubh.me

**Work Experience:**
1. **Backend Web Development Intern at Curve Tomorrow** (June 2022 - August 2022)
   - Melbourne, Australia
   - Implemented User Log System for auditing purposes
   - Added CMS (Content Management System) enabling admins to add/edit pages without developer involvement
   - Reduced turn-around time from days to minutes
   - Collaborated with global team members

**Education:**
- **Master of Artificial Intelligence and Machine Learning** - University of Adelaide, Adelaide, SA, Australia (2024 - Present)
  GPA: 6.14
- **B.E. in Computer Science and Engineering (AI/Machine Learning)** - Chandigarh University, Punjab, India (2020-2024)
  CGPA: 8.39
- **12th (Senior Secondary), CBSE Board** - NP Co-ed, Lodhi Estate, New Delhi (2018-2019)
  Percentage: 81.5%

**Skills:**
- **Programming Languages:** Python, Ruby, C, C++, Java, JavaScript
- **Web Development:** HTML, CSS, Flask, Ruby on Rails, React, Node.js, Express
- **Data Science:** NumPy, Pandas, OpenCV
- **Machine Learning:** TensorFlow, PyTorch, NLP, LLMs, LangChain, Scikit-learn, Keras, NLTK
- **Databases:** MySQL, MongoDB, PostgreSQL
- **Cloud & Tools:** AWS, Google Cloud, Git, Docker, Unix, Selenium
- **Specialized:** Big Data, Prompt Engineering, Computer Vision

**Featured Projects:**

1. **Karpathy** (Most Recent) - https://github.com/shubharthaksangharsha/karpathy
   - Jupyter Notebook
   - A comprehensive collection of machine learning and neural network implementations following Andrej Karpathy's 'Neural Networks: Zero to Hero' course
   - Contains hands-on implementations from basic neural networks to advanced transformer architectures
   - Educational ML implementations with detailed explanations

2. **Apsara 2.5** - https://apsara.devshubh.me (Live Demo)
   - JavaScript
   - Latest version of Apsara voice assistant with web interface
   - Real-time voice interactions and tool integration
   - Advanced AI-powered conversational capabilities

3. **Apsara 2.0** - https://github.com/shubharthaksangharsha/apsara2.0
   - Enhanced version of Apsara voice assistant with improved features

4. **ApsaraAI (Original)** - https://github.com/shubharthaksangharsha/apsaraAI
   - First version of the AI-powered voice assistant
   - Multiple integrations and voice commands

5. **Power Extension** - https://github.com/shubharthaksangharsha/power_extension
   - JavaScript
   - Gemini Clipboard Assistant - Chrome/Edge extension
   - Sends clipboard content or screenshots to Google's Gemini API
   - Keyboard shortcuts for quick access

6. **AI Website Generator** - https://github.com/shubharthaksangharsha/ai-website-generator
   - JavaScript
   - AI-powered website generation tool for automated web development

7. **Add2Calendar** - https://github.com/shubharthaksangharsha/add2calendar
   - Python
   - Calendar integration application for seamless scheduling

8. **American Sign Language Recognition** - https://github.com/shubharthaksangharsha/AmericanSIgnLanguage
   - Computer vision project for ASL recognition

9. **Volume Hand Controller** - https://github.com/shubharthaksangharsha/volume_hand_controller
   - Python
   - Control system volume using hand gestures with computer vision
   - Real-time gesture recognition

10. **Face Mask Detection using Transfer Learning** - https://github.com/shubharthaksangharsha/FaceMaskDetection_usingTransferLearning
    - Python
    - Face mask detection using transfer learning for COVID-19 safety

11. **RAG Implementation** - https://github.com/shubharthaksangharsha/rag_implemenetation
    - Retrieval-Augmented Generation system implementation

12. **LinkedIn Job Submitter** - https://github.com/shubharthaksangharsha/linkedin_job_submitter
    - Python
    - Automated LinkedIn job application submitter

13. **Face Attendance System** - https://github.com/shubharthaksangharsha/face_attendance_system
    - Python
    - Facial recognition-based attendance tracking system

14. **Voice-Based Email for Visually Challenged** - https://github.com/shubharthaksangharsha/Voice-Based-Email-for-Visually-Challenged
    - Python
    - Voice-controlled email system for accessibility

15. **Ruby Rails Friends** - https://github.com/shubharthaksangharsha/ruby_rails_friends
    - Ruby
    - Ruby on Rails friends management application

16. **Customer Segmentation Using RFM and K-Means** - https://github.com/shubharthaksangharsha/Customer_Segmentation_Using_RFM_and_K-Means
    - Jupyter Notebook
    - Customer segmentation using RFM analysis and K-Means clustering

17. **Handwritten Digit Recognition using SVM** - https://github.com/shubharthaksangharsha/Handwritten-Digit-Recognition-using-SVM-by-Shubharthak
    - Jupyter Notebook
    - Machine learning project for digit recognition

18. **Online Auction Java Servlet MySQL** - https://github.com/shubharthaksangharsha/Online-Auction-Java-Servlet-MySQL
    - Java
    - Online auction system built with Java Servlets and MySQL

19. **Car Price Linear Regression** - https://github.com/shubharthaksangharsha/car_price_linear_regression
    - Jupyter Notebook
    - Car price prediction using linear regression

20. **Presentation Controlling Using Hand Gesture** - https://github.com/shubharthaksangharsha/presentation_controlling_using_hand_gesture
    - Python
    - Control presentations using hand gestures and computer vision

21. **QR Barcode Scanner** - https://github.com/shubharthaksangharsha/qr_barcode_scanner
    - Python
    - QR code and barcode scanner application

22. **Object Detection Using YOLOv3 Classification** - https://github.com/shubharthaksangharsha/object_detection_using_yoloV3classification
    - Python
    - Real-time object detection using YOLOv3

23. **Virtual Calculator** - https://github.com/shubharthaksangharsha/virtualCalculator
    - Python
    - Virtual calculator with gesture controls

24. **Snake Game OpenCV** - https://github.com/shubharthaksangharsha/snakeGame_openCV
    - Python
    - Snake game controlled using OpenCV and hand tracking

25. **Eye Counter** - https://github.com/shubharthaksangharsha/eye-counter
    - Python
    - Eye blink counter using computer vision

26. **Face Depth Measurement** - https://github.com/shubharthaksangharsha/face-depth-measurement
    - Python
    - Face depth measurement system using computer vision

27. **Tic Tac Toe** - https://github.com/shubharthaksangharsha/tictactoe
    - C++
    - Interactive Tic-Tac-Toe game

**Freelance Work:**
- W13 Projects (w13projects.com) - Premium construction website
- Auz Finance (auzfinance.com) - Finance broker platform
- BAAZ Electrical Group (baazelectrical.github.io) - Electrical services site`;
}

// Generate initial system prompt
let SYSTEM_PROMPT = generateSystemPrompt();

const wss = new WebSocket.Server({ noServer: true });
const activeManagers = new Set();

function broadcastToClients(payload) {
  const raw = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(raw);
    }
  }
}

// Broadcast Gemini 4 Background Agent progress & notify active Live voice sessions on completion
agentEmitter.on('update', (agentTask) => {
  broadcastToClients({ type: 'agent_update', agent: agentTask });

  if (
    (agentTask.status === 'completed' || agentTask.status === 'failed') &&
    agentTask.source === 'live-tool'
  ) {
    for (const mgr of activeManagers) {
      if (mgr.session && mgr.setupCompleted) {
        mgr.notifyAgentCompletion(agentTask);
      }
    }
  }
});

// Watch Omarchy OS theme (~/.local/state/omarchy/current/theme/colors.toml) and push updates live
watchOmarchyTheme((theme) => {
  broadcastToClients({ type: 'omarchy_theme', theme });
});

wss.on('connection', (clientWs) => {
  debugLog('Client connected');
  let switchingModality = false;

  const safeSend = (payload) => {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(JSON.stringify(payload));
    }
  };

  const executeTrackedTool = async (fnName, fnArgs) => {
    const effectiveArgs =
      fnName === 'delegate_gemini4_agent'
        ? {
            thinkingLevel: serverLiveConfig.agentThinkingLevel || 'high',
            thinkingSummaries: serverLiveConfig.includeThoughts === false ? 'none' : 'auto',
            ...(fnArgs || {}),
          }
        : fnArgs;
    const result = await executeTool(fnName, effectiveArgs);

    if (fnName === 'generate_image' && result.success && result.base64Image) {
      safeSend({
        type: 'generated_image',
        data: {
          base64Image: result.base64Image,
          filename: result.filename,
          filepath: result.filepath,
          model: result.model,
          aspectRatio: result.aspectRatio,
          imageSize: result.imageSize,
          fileSize: result.fileSize,
          mimeType: result.mimeType,
        },
      });
    } else if (fnName === 'share_screen' && result.success && result.action === 'start_screen_share') {
      safeSend({ type: 'trigger_screen_share', data: { resolution: result.resolution } });
    } else if (fnName === 'share_screen' && result.success && result.action === 'stop_screen_share') {
      safeSend({ type: 'trigger_stop_screen_share' });
    } else if (fnName === 'share_camera' && result.success && result.action === 'start_camera') {
      safeSend({ type: 'trigger_camera_share', data: { resolution: result.resolution } });
    } else if (fnName === 'share_camera' && result.success && result.action === 'stop_camera') {
      safeSend({ type: 'trigger_stop_camera_share' });
    } else if (fnName === 'change_theme' && result.success && result.action === 'change_theme') {
      safeSend({ type: 'trigger_theme_change', data: { theme: result.theme } });
    } else if (fnName === 'bye' && result.success && result.action === 'bye') {
      safeSend({ type: 'trigger_bye', data: { farewell: result.farewell } });
    }

    return { result };
  };

  const manager = new LiveSessionManager({
    systemInstruction: SYSTEM_PROMPT,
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
          safeSend({
            type: 'gemini_message',
            data: { data: evt.data, mimeType: evt.mimeType || 'audio/pcm;rate=24000' },
          });
          break;
        case 'text':
          safeSend({
            type: 'gemini_message',
            data: { text: evt.text },
          });
          break;
        case 'turn_complete':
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
          safeSend(evt);
          break;
      }
    },
  });

  activeManagers.add(manager);
  syncVoiceWsActiveFlag(activeManagers.size);

  // Send initial environment state (Omarchy theme + Live config + running agents) immediately
  getOmarchyTheme().then((theme) => safeSend({ type: 'omarchy_theme', theme })).catch(() => {});
  safeSend({
    type: 'live_config',
    config: manager.getPublicConfig(),
    models: LIVE_MODELS,
    voices: AVAILABLE_VOICES,
    gemini4Models: GEMINI4_MODELS,
  });
  safeSend({ type: 'agents_list', agents: listAgents() });

  // Connect immediately in configured Live mode (defaults to AUDIO + gemini-4-live failover chain)
  manager.connect().catch((err) => {
    console.error('Initial Gemini Live connect failed:', err);
    safeSend({ type: 'error', error: err.message });
    safeSend({ type: 'status', status: 'disconnected', reason: err.message });
  });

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
          manager.systemInstruction = SYSTEM_PROMPT;
          await manager.connect();
          switchingModality = false;
          safeSend({ type: 'modality_changed', modality: newModality });
          break;
        }

        case 'set_live_config': {
          const patch = message.config || {};
          const updated = manager.updateConfig(patch);
          saveServerLiveConfig(patch);
          safeSend({ type: 'live_config', config: updated });
          const requiresReconnect = Object.keys(patch).some((k) => k !== 'agentThinkingLevel');
          if (message.reconnect !== false && requiresReconnect) {
            manager.disconnect();
            manager.systemInstruction = SYSTEM_PROMPT;
            await manager.connect();
          }
          break;
        }

        case 'reconnect': {
          manager.disconnect();
          manager.systemInstruction = generateSystemPrompt();
          await manager.connect(message.config || {});
          break;
        }

        case 'interrupt': {
          manager.clientInterrupt();
          break;
        }

        case 'audio': {
          if (switchingModality) return;
          manager.sendAudio(message.data);
          break;
        }

        case 'video': {
          if (switchingModality) return;
          saveDebugFrame(message.data, 'screen');
          manager.sendVideoFrame(message.data);
          break;
        }

        case 'camera': {
          if (switchingModality) return;
          saveDebugFrame(message.data, 'camera');
          manager.sendVideoFrame(message.data);
          break;
        }

        case 'text':
        case 'client_content': {
          if (switchingModality || !message.text) return;
          manager.sendClientContent(message.text, {
            turnComplete: message.turnComplete !== false,
            role: message.role || 'user',
          });
          break;
        }

        case 'realtime_text': {
          if (switchingModality || !message.text) return;
          manager.sendRealtimeText(message.text);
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

        case 'run_agent': {
          const task = await runBackgroundAgent({
            model: message.model,
            prompt: message.prompt,
            thinkingLevel: message.thinkingLevel,
            systemInstruction: message.systemInstruction,
            source: message.source || 'ui',
          });
          safeSend({ type: 'agent_started', agent: task });
          break;
        }

        case 'cancel_agent': {
          if (message.taskId) {
            await cancelAgent(message.taskId);
          }
          break;
        }

        default:
          break;
      }
    } catch (error) {
      console.error('Error handling client message:', error);
      safeSend({ type: 'error', error: error.message });
    }
  });

  clientWs.on('close', () => {
    debugLog('Client disconnected');
    activeManagers.delete(manager);
    syncVoiceWsActiveFlag(activeManagers.size);
    manager.disconnect();
  });
});

// ==================== HTTP API Endpoints ====================

function buildHealthPayload() {
  const activeManager = activeManagers.values().next().value;
  return {
    status: 'ok',
    service: 'Apsara Live Backend',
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
    wakeword: {
      ...wakewordConfig,
      status: readWakewordStatus(),
    },
  };
}

app.get('/health', async (req, res) => {
  res.json(buildHealthPayload());
});

app.get('/api/snapshot', (req, res) => {
  const compact = req.query.compact === '1' || req.query.compact === 'true';
  const limitRaw = Number(req.query.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(40, Math.floor(limitRaw)) : undefined;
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
      voices: AVAILABLE_VOICES,
      gemini4Models: GEMINI4_MODELS,
    },
    agents: listAgents({ compact, limit }),
    tools: getAllTools(),
    wakeword: {
      success: true,
      config: { ...wakewordConfig },
      sounds: listWakewordSounds(),
      status: readWakewordStatus(),
    },
  });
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
    const updated = saveWakewordConfig(req.body || {});
    broadcastToClients({
      type: 'wakeword_config',
      config: updated,
      sounds: listWakewordSounds(),
      status: readWakewordStatus(),
    });
    res.json({
      success: true,
      config: updated,
      sounds: listWakewordSounds(),
      status: readWakewordStatus(),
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

app.get('/api/live/config', (req, res) => {
  res.json({
    success: true,
    config: {
      ...serverLiveConfig,
      capabilities: liveModelCapabilities(serverLiveConfig.model),
    },
    models: LIVE_MODELS,
    voices: AVAILABLE_VOICES,
    gemini4Models: GEMINI4_MODELS,
  });
});

app.post('/api/live/config', (req, res) => {
  try {
    const patch = req.body || {};
    const updated = saveServerLiveConfig(patch);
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
      systemInstruction: SYSTEM_PROMPT,
      tools: getToolDeclarations(),
      expireMinutes: expireMinutes || 30,
    });
    res.json({ success: true, ...tokenData });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Gemini 4 Background Agents & Direct Query
app.get('/api/agents', (req, res) => {
  const compact = req.query.compact === '1' || req.query.compact === 'true';
  const limitRaw = Number(req.query.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(40, Math.floor(limitRaw)) : undefined;
  res.json({
    success: true,
    agents: listAgents({ compact, limit }),
    models: GEMINI4_MODELS,
  });
});

app.post('/api/agents', async (req, res) => {
  try {
    const { model, prompt, thinkingLevel, thinkingSummaries, systemInstruction, previousInteractionId, source } = req.body || {};
    const task = await runBackgroundAgent({
      model,
      prompt,
      thinkingLevel: thinkingLevel || serverLiveConfig.agentThinkingLevel || 'high',
      thinkingSummaries: thinkingSummaries || (serverLiveConfig.includeThoughts === false ? 'none' : 'auto'),
      systemInstruction,
      previousInteractionId,
      source: source || 'api',
    });
    res.json({ success: true, agent: task });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

app.get('/api/agents/:id', async (req, res) => {
  try {
    const task = await getAgentStatus(req.params.id, { refresh: req.query.refresh !== 'false' });
    if (!task) return res.status(404).json({ success: false, error: 'Agent task not found' });
    res.json({ success: true, agent: task });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/agents/:id/cancel', async (req, res) => {
  try {
    const task = await cancelAgent(req.params.id);
    res.json({ success: true, agent: task });
  } catch (error) {
    res.status(404).json({ success: false, error: error.message });
  }
});

app.delete('/api/agents/finished', (req, res) => {
  res.json({ success: true, agents: clearFinishedAgents() });
});

app.post('/api/ask', async (req, res) => {
  try {
    const { model, prompt, thinkingLevel, thinkingSummaries, systemInstruction, previousInteractionId } = req.body || {};
    const result = await askGemini4({
      model,
      prompt,
      thinkingLevel: thinkingLevel || serverLiveConfig.agentThinkingLevel || 'medium',
      thinkingSummaries: thinkingSummaries || (serverLiveConfig.includeThoughts === false ? 'none' : 'auto'),
      systemInstruction,
      previousInteractionId,
    });
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Omarchy OS & Hyprland endpoints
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

// Get all available tools with their status
app.get('/api/tools', (req, res) => {
  try {
    const tools = getAllTools();
    res.json({ success: true, tools });
  } catch (error) {
    console.error('❌ Error getting tools:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Update enabled tools configuration
app.post('/api/tools/update', (req, res) => {
  try {
    const { tools, enabled, order, asyncSettings, imageModel } = req.body || {};
    const toolMap = tools || enabled;

    if (toolMap && typeof toolMap === 'object') {
      setEnabledTools(toolMap);
    }
    if (order && Array.isArray(order)) {
      setToolOrder(order);
    }
    if (asyncSettings && typeof asyncSettings === 'object') {
      setToolAsyncSettings(asyncSettings);
    }
    if (imageModel && typeof imageModel === 'string') {
      setImageGenerationModel(imageModel);
    }

    const updatedTools = getAllTools();
    SYSTEM_PROMPT = generateSystemPrompt();
    for (const mgr of activeManagers) {
      mgr.systemInstruction = SYSTEM_PROMPT;
    }

    res.json({
      success: true,
      tools: updatedTools,
      message: 'Tools configuration updated successfully. Reconnect session to apply declarations.',
    });
  } catch (error) {
    console.error('❌ Error updating tools:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Test email endpoint (for debugging)
app.post('/test-email', async (req, res) => {
  const { message } = req.body || {};
  const { sendEmailToShubharthak } = require('./tools');
  const result = await sendEmailToShubharthak(message || 'Test message from Apsara Live');
  res.json(result);
});

// Email generated image endpoint
app.post('/api/email-image', async (req, res) => {
  try {
    const { base64Image, filename, mimeType } = req.body || {};
    if (!base64Image || !filename) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields: base64Image, filename',
      });
    }

    const { sendEmailToShubharthak } = require('./tools');
    const result = await sendEmailToShubharthak(
      '🎨 Apsara Generated Image\n\nHere is the AI-generated image you requested.',
      'Apsara AI Assistant',
      base64Image,
      filename,
      mimeType || 'image/png'
    );
    res.json(result);
  } catch (error) {
    console.error('❌ Error emailing image:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// HTTP server
// Bind to loopback by default so the backend (and its Gemini key) isn't reachable from the LAN.
// Set HOST=0.0.0.0 to expose it on the network again.
const HOST = process.env.HOST || '127.0.0.1';
const server = app.listen(PORT, HOST, () => {
  debugLog(`🚀 Apsara Live Backend running on ${HOST}:${PORT} (primary: ${serverLiveConfig.model})`);
});

// Upgrade HTTP connection to WebSocket
server.on('upgrade', (request, socket, head) => {
  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit('connection', ws, request);
  });
});



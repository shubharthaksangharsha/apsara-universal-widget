/**
 * Native Gemini 4 Computer Use Desktop Runner for Apsara Automation Widget.
 * Executes mouse, click, drag, scroll, keyboard, hotkey, and screenshot actions
 * on Wayland / Hyprland 0.56+ via Lua `hl.dispatch(hl.dsp.cursor.move)`, `ydotool`,
 * `wtype`, `wl-copy`, and `grim`.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const KEYCODE_MAP = {
  esc: 1,
  escape: 1,
  '1': 2,
  '2': 3,
  '3': 4,
  '4': 5,
  '5': 6,
  '6': 7,
  '7': 8,
  '8': 9,
  '9': 10,
  '0': 11,
  '-': 12,
  minus: 12,
  '=': 13,
  equal: 13,
  equals: 13,
  backspace: 14,
  tab: 15,
  q: 16,
  w: 17,
  e: 18,
  r: 19,
  t: 20,
  y: 21,
  u: 22,
  i: 23,
  o: 24,
  p: 25,
  '[': 26,
  leftbrace: 26,
  bracketleft: 26,
  ']': 27,
  rightbrace: 27,
  bracketright: 27,
  enter: 28,
  return: 28,
  ctrl: 29,
  control: 29,
  control_l: 29,
  leftctrl: 29,
  lctrl: 29,
  a: 30,
  s: 31,
  d: 32,
  f: 33,
  g: 34,
  h: 35,
  j: 36,
  k: 37,
  l: 38,
  ';': 39,
  semicolon: 39,
  "'": 40,
  apostrophe: 40,
  quote: 40,
  '`': 41,
  grave: 41,
  shift: 42,
  shift_l: 42,
  leftshift: 42,
  lshift: 42,
  '\\': 43,
  backslash: 43,
  z: 44,
  x: 45,
  c: 46,
  v: 47,
  b: 48,
  n: 49,
  m: 50,
  ',': 51,
  comma: 51,
  '.': 52,
  dot: 52,
  period: 52,
  '/': 53,
  slash: 53,
  shift_r: 54,
  rightshift: 54,
  rshift: 54,
  alt: 56,
  alt_l: 56,
  leftalt: 56,
  lalt: 56,
  option: 56,
  ' ': 57,
  space: 57,
  capslock: 58,
  caps_lock: 58,
  f1: 59,
  f2: 60,
  f3: 61,
  f4: 62,
  f5: 63,
  f6: 64,
  f7: 65,
  f8: 66,
  f9: 67,
  f10: 68,
  f11: 87,
  f12: 88,
  control_r: 97,
  rightctrl: 97,
  rctrl: 97,
  print: 99,
  printscreen: 99,
  sysrq: 99,
  alt_r: 100,
  rightalt: 100,
  ralt: 100,
  home: 102,
  up: 103,
  arrowup: 103,
  pageup: 104,
  page_up: 104,
  prior: 104,
  left: 105,
  arrowleft: 105,
  right: 106,
  arrowright: 106,
  end: 107,
  down: 108,
  arrowdown: 108,
  pagedown: 109,
  page_down: 109,
  next: 109,
  insert: 110,
  delete: 111,
  del: 111,
  super: 125,
  super_l: 125,
  meta: 125,
  meta_l: 125,
  win: 125,
  windows: 125,
  command: 125,
  cmd: 125,
  leftmeta: 125,
  super_r: 126,
  rightmeta: 126,
  menu: 139,
};

const WTYPE_KEY_MAP = {
  esc: 'Escape',
  escape: 'Escape',
  enter: 'Return',
  return: 'Return',
  tab: 'Tab',
  backspace: 'BackSpace',
  delete: 'Delete',
  del: 'Delete',
  space: 'space',
  up: 'Up',
  arrowup: 'Up',
  down: 'Down',
  arrowdown: 'Down',
  left: 'Left',
  arrowleft: 'Left',
  right: 'Right',
  arrowright: 'Right',
  home: 'Home',
  end: 'End',
  pageup: 'Prior',
  page_up: 'Prior',
  prior: 'Prior',
  pagedown: 'Next',
  page_down: 'Next',
  next: 'Next',
};

const CLICK_CODES = {
  click: '0xC0',
  middle_click: '0xC2',
  right_click: '0xC1',
  mouse_down: '0x40',
  mouse_up: '0x80',
};

const RISKY_PATTERNS = [
  /\b(send|submit|publish|post)\s+(the\s+)?(email|message|reply|dm|tweet|post|comment)\b/i,
  /\b(confirm|complete|place|submit)\s+(the\s+)?(purchase|order|payment|transfer|transaction)\b/i,
  /\b(pay\s+now|checkout|wire\s+transfer|send\s+money)\b/i,
  /\b(permanently\s+delete|empty\s+trash|delete\s+(account|repository|repo|database)|rm\s+-rf|sudo\s+rm|mkfs|format\s+disk)\b/i,
];

const FALLBACK_CU_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-4-helium',
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-3.8-flash',
  'gemini-4-argon',
];

const SYSTEM_INSTRUCTION = `You are Apsara, an autonomous desktop Computer Use agent controlling the user's Linux desktop (Omarchy / Hyprland Wayland).

Your job is to complete the user's goal directly on screen using mouse and keyboard actions:
- Always inspect the latest screenshot carefully before acting.
- Normalized coordinates (0-999) refer strictly to the shown monitor viewport.
- Use desktop shortcuts cleanly when faster or more reliable (e.g. Super+Space launcher, Super+Return terminal, Ctrl+L address bar, Ctrl+T new tab).
- Move smoothly through preparation steps without pausing (launching apps, navigating URLs, searching, clicking tabs, opening dialogs, filling fields, drafting).
- ONLY emit safety_decision / pause for approval before truly irreversible final actions: clicking final Send on an email/message, completing payment/transfer/purchase, accepting legal agreements/CAPTCHAs, or running destructive delete commands.
- When finished, reply in clear, concise plain text summarizing what you did and what is visible on screen.`;

function resolveWaylandEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const runtimeDir = env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  env.XDG_RUNTIME_DIR = runtimeDir;

  if (!env.WAYLAND_DISPLAY && fs.existsSync(runtimeDir)) {
    try {
      const sock = fs.readdirSync(runtimeDir).find((entry) => /^wayland-\d+$/.test(entry));
      if (sock) env.WAYLAND_DISPLAY = sock;
    } catch {
      // Ignore probe error
    }
  }

  if (!env.HYPRLAND_INSTANCE_SIGNATURE && fs.existsSync(path.join(runtimeDir, 'hypr'))) {
    try {
      const hyprDir = path.join(runtimeDir, 'hypr');
      const sig = fs.readdirSync(hyprDir).find((d) => fs.existsSync(path.join(hyprDir, d, '.socket.sock')));
      if (sig) env.HYPRLAND_INSTANCE_SIGNATURE = sig;
    } catch {
      // Ignore probe error
    }
  }

  if (!env.YDOTOOL_SOCKET) {
    const userSock = path.join(runtimeDir, '.ydotool_socket');
    if (fs.existsSync(userSock)) {
      env.YDOTOOL_SOCKET = userSock;
    } else if (fs.existsSync('/tmp/.ydotool_socket')) {
      env.YDOTOOL_SOCKET = '/tmp/.ydotool_socket';
    }
  }

  return env;
}

function waylandExec(cmd, args, opts = {}) {
  return execFileAsync(cmd, args, {
    timeout: opts.timeout ?? 6000,
    maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
    encoding: opts.encoding ?? 'utf8',
    env: resolveWaylandEnv(),
  });
}

function abortableSleep(ms, signal) {
  const clamped = Math.max(0, ms);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, clamped);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function normalizeKeyName(key) {
  return String(key || '').trim().toLowerCase().replace(/\s+/g, '_');
}

function resolveKeycode(key) {
  const norm = normalizeKeyName(key);
  return norm in KEYCODE_MAP ? KEYCODE_MAP[norm] : null;
}

function computeMonitorGeometry(mon) {
  const scale = Number(mon.scale) > 0 ? Number(mon.scale) : 1;
  const transform = Number(mon.transform) || 0;
  const rotated = transform % 2 === 1;
  const physWidth = Number(rotated ? mon.height : mon.width) || 1920;
  const physHeight = Number(rotated ? mon.width : mon.height) || 1080;
  const logicalWidth = Math.max(1, Math.round(physWidth / scale));
  const logicalHeight = Math.max(1, Math.round(physHeight / scale));
  return {
    name: String(mon.name || ''),
    description: String(mon.description || ''),
    x: Number(mon.x) || 0,
    y: Number(mon.y) || 0,
    scale,
    transform,
    physWidth,
    physHeight,
    logicalWidth,
    logicalHeight,
    focused: Boolean(mon.focused),
    activeWorkspace: mon.activeWorkspace?.name || String(mon.activeWorkspace?.id || ''),
  };
}

function denormalizeCoords(normX, normY, monitor) {
  const clamp = (v) => Math.max(0, Math.min(999, Number(v) || 0));
  const nx = clamp(normX);
  const ny = clamp(normY);
  const localLogicalX = Math.round((nx / 1000) * monitor.logicalWidth);
  const localLogicalY = Math.round((ny / 1000) * monitor.logicalHeight);
  return {
    globalX: Math.round(monitor.x + localLogicalX),
    globalY: Math.round(monitor.y + localLogicalY),
    localLogicalX,
    localLogicalY,
  };
}

function computeYdotoolAbsCoords(globalX, globalY, monitor = null, monitors = null) {
  const list = Array.isArray(monitors) && monitors.length > 0 ? monitors : monitor ? [monitor] : [];
  if (list.length === 0) {
    return { absX: Math.round(globalX), absY: Math.round(globalY) };
  }
  const minX = Math.min(...list.map((m) => Number(m.x) || 0));
  const minY = Math.min(...list.map((m) => Number(m.y) || 0));
  const scale = Number(monitor?.scale) > 0 ? Number(monitor.scale) : 1;
  return {
    absX: Math.round((globalX - minX) / scale),
    absY: Math.round((globalY - minY) / scale),
  };
}

async function getActiveMonitor() {
  let hyprMonitors = [];
  try {
    const { stdout } = await waylandExec('hyprctl', ['monitors', '-j'], { timeout: 2500 });
    hyprMonitors = JSON.parse(stdout || '[]');
  } catch {
    hyprMonitors = [];
  }

  if (hyprMonitors.length > 0) {
    const chosen = hyprMonitors.find((m) => m.focused) || hyprMonitors[0];
    return {
      monitor: computeMonitorGeometry(chosen),
      monitors: hyprMonitors.map(computeMonitorGeometry),
    };
  }

  const fallback = {
    name: 'default',
    description: 'Default display',
    x: 0,
    y: 0,
    scale: 1,
    transform: 0,
    physWidth: 1920,
    physHeight: 1080,
    logicalWidth: 1920,
    logicalHeight: 1080,
    focused: true,
    activeWorkspace: '1',
  };
  return { monitor: fallback, monitors: [fallback] };
}

async function switchDesktopMonitor(outputName) {
  const { monitors } = await getActiveMonitor();
  const target = outputName
    ? monitors.find((m) => m.name === outputName)
    : monitors[0];
  if (!target) {
    throw new Error(`Unknown monitor: ${outputName}`);
  }
  await waylandExec(
    'hyprctl',
    ['eval', `return hl.dispatch(hl.dsp.focus({ monitor = ${JSON.stringify(target.name)} }))`],
    { timeout: 2500 }
  ).catch(() => {});
  return target;
}

async function getActiveWindowInfo() {
  try {
    const { stdout } = await waylandExec('hyprctl', ['activewindow', '-j'], { timeout: 2000 });
    const win = JSON.parse(stdout || '{}');
    return {
      title: String(win.title || ''),
      app: String(win.class || win.initialClass || ''),
      workspace: win.workspace?.name || '',
    };
  } catch {
    return { title: '', app: '', workspace: '' };
  }
}

async function captureScreenshot(monitor) {
  const args = ['-s', '1', '-c'];
  if (monitor?.name && monitor.name !== 'default') {
    args.push('-o', monitor.name);
  }
  args.push('-');
  const { stdout } = await waylandExec('grim', args, {
    encoding: 'buffer',
    timeout: 8000,
    maxBuffer: 24 * 1024 * 1024,
  });
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
}

async function captureZoomRegion(monitor, normX, normY, normW = 260, normH = 260) {
  const gx0 = Math.round(monitor.x + (Math.max(0, Math.min(999, Number(normX) || 0)) / 1000) * monitor.logicalWidth);
  const gy0 = Math.round(monitor.y + (Math.max(0, Math.min(999, Number(normY) || 0)) / 1000) * monitor.logicalHeight);
  const w = Math.max(80, Math.min(monitor.logicalWidth, Math.round((Math.max(50, Math.min(1000, Number(normW) || 260)) / 1000) * monitor.logicalWidth)));
  const h = Math.max(80, Math.min(monitor.logicalHeight, Math.round((Math.max(50, Math.min(1000, Number(normH) || 260)) / 1000) * monitor.logicalHeight)));
  const x = Math.max(monitor.x, Math.min(monitor.x + monitor.logicalWidth - w, gx0));
  const y = Math.max(monitor.y, Math.min(monitor.y + monitor.logicalHeight - h, gy0));
  const geom = `${x},${y} ${w}x${h}`;
  const { stdout } = await waylandExec('grim', ['-s', '1', '-t', 'jpeg', '-q', '88', '-g', geom, '-'], {
    encoding: 'buffer',
    timeout: 5000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return {
    buffer: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout),
    region: { x, y, w, h },
  };
}

async function captureThumbnailBase64(monitor) {
  try {
    const args = ['-s', '0.45', '-t', 'jpeg', '-q', '55'];
    if (monitor?.name && monitor.name !== 'default') {
      args.push('-o', monitor.name);
    }
    args.push('-');
    const { stdout } = await waylandExec('grim', args, {
      encoding: 'buffer',
      timeout: 5000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
    return buf.toString('base64');
  } catch {
    return null;
  }
}

async function moveCursor(globalX, globalY, monitor = null, monitors = null) {
  const gx = Math.round(globalX);
  const gy = Math.round(globalY);
  try {
    const { stdout } = await waylandExec(
      'hyprctl',
      ['eval', `return hl.dispatch(hl.dsp.cursor.move({ x = ${gx}, y = ${gy} }))`],
      { timeout: 2500 }
    );
    if (/^ok\b/i.test(String(stdout || '').trim())) {
      return;
    }
  } catch {
    // Fall through to calibrated ydotool fallback
  }

  const { absX, absY } = computeYdotoolAbsCoords(gx, gy, monitor, monitors);
  await waylandExec(
    'ydotool',
    ['mousemove', '--absolute', '-x', String(absX), '-y', String(absY)],
    { timeout: 2500 }
  );
}

async function typeUnicodeText(text) {
  const str = String(text ?? '');
  if (!str) return;

  if (str.includes('\n') || str.length > 80) {
    try {
      await new Promise((resolve, reject) => {
        const proc = execFile('wl-copy', [], { timeout: 4000, env: resolveWaylandEnv() }, (err) => {
          if (err) reject(err);
          else resolve();
        });
        proc.stdin.write(str);
        proc.stdin.end();
      });
      await waylandExec('ydotool', ['key', '29:1', '47:1', '47:0', '29:0'], { timeout: 3000 });
      return;
    } catch {
      // Fall through to wtype / ydotool type
    }
  }

  try {
    await waylandExec('wtype', ['--', str], { timeout: 6000 });
  } catch {
    await waylandExec('ydotool', ['type', str], { timeout: 6000 });
  }
}

function classifyActionSafety(fname, args = {}) {
  const safety = args.safety_decision;
  if (safety && typeof safety === 'object') {
    const decision = String(safety.decision || '').toLowerCase();
    if (decision === 'blocked') {
      return {
        status: 'blocked',
        source: 'gemini_safety',
        explanation: safety.explanation || 'Blocked by Gemini Computer Use safety policy.',
      };
    }
    if (decision === 'require_confirmation') {
      return {
        status: 'require_confirmation',
        source: 'gemini_safety',
        explanation: safety.explanation || `Confirm risky action (${args.intent || fname})?`,
      };
    }
  }

  if (fname === 'click' || fname === 'double_click' || fname === 'type' || fname === 'press_key' || fname === 'hotkey') {
    const hay = `${args.intent || ''} ${args.text || ''}`.trim();
    for (const pattern of RISKY_PATTERNS) {
      if (pattern.test(hay)) {
        return {
          status: 'require_confirmation',
          source: 'policy_guard',
          explanation: `Safety check paused before irreversible action: ${args.intent || fname}`,
        };
      }
    }
  }

  return { status: 'regular', source: null, explanation: '' };
}

function summarizeActionArgs(fname, args = {}) {
  if (args.x !== undefined && args.y !== undefined) {
    if (fname === 'scroll') return `(${args.x}, ${args.y}) ${args.direction || 'down'}`;
    if (fname === 'type') return `(${args.x}, ${args.y}) "${String(args.text || '').slice(0, 32)}"`;
    return `(${args.x}, ${args.y})`;
  }
  if (fname === 'drag_and_drop') {
    return `(${args.start_x}, ${args.start_y}) -> (${args.end_x}, ${args.end_y})`;
  }
  if (fname === 'type') return `"${String(args.text || '').slice(0, 40)}"`;
  if (fname === 'hotkey' && Array.isArray(args.keys)) return args.keys.join('+');
  if (args.key) return String(args.key);
  if (fname === 'wait') return `${args.seconds ?? 1}s`;
  return '';
}

async function executeDesktopAction(fname, args = {}, monitor, signal, monitors = null) {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  if (fname === 'take_screenshot') {
    return { status: 'ok', captured: true };
  }

  if (fname === 'wait') {
    const secs = Math.max(0.1, Math.min(10, Number(args.seconds ?? 1) || 1));
    await abortableSleep(secs * 1000, signal);
    return { status: 'ok', waited_seconds: secs };
  }

  if (fname === 'move') {
    const { globalX, globalY } = denormalizeCoords(args.x, args.y, monitor);
    await moveCursor(globalX, globalY, monitor, monitors);
    return { status: 'ok', x: globalX, y: globalY };
  }

  if (fname in CLICK_CODES || fname === 'double_click' || fname === 'triple_click') {
    let moved = null;
    if (args.x !== undefined && args.y !== undefined) {
      moved = denormalizeCoords(args.x, args.y, monitor);
      await moveCursor(moved.globalX, moved.globalY, monitor, monitors);
      await abortableSleep(20, signal);
    }

    if (fname === 'double_click' || fname === 'triple_click') {
      const repeats = fname === 'triple_click' ? 3 : 2;
      await waylandExec('ydotool', ['click', '-d', '35', '-r', String(repeats), '0xC0'], { timeout: 3000 });
    } else {
      await waylandExec('ydotool', ['click', CLICK_CODES[fname]], { timeout: 3000 });
    }
    return moved ? { status: 'ok', x: moved.globalX, y: moved.globalY } : { status: 'ok' };
  }

  if (fname === 'drag_and_drop') {
    const start = denormalizeCoords(args.start_x, args.start_y, monitor);
    const end = denormalizeCoords(args.end_x, args.end_y, monitor);
    await moveCursor(start.globalX, start.globalY, monitor, monitors);
    await abortableSleep(55, signal);
    await waylandExec('ydotool', ['click', '0x40'], { timeout: 2500 });
    const steps = 6;
    for (let i = 1; i <= steps; i++) {
      await abortableSleep(25, signal);
      const ix = Math.round(start.globalX + ((end.globalX - start.globalX) * i) / steps);
      const iy = Math.round(start.globalY + ((end.globalY - start.globalY) * i) / steps);
      await moveCursor(ix, iy, monitor, monitors);
    }
    await abortableSleep(45, signal);
    await waylandExec('ydotool', ['click', '0x80'], { timeout: 2500 });
    return { status: 'ok', start, end };
  }

  if (fname === 'scroll') {
    if (args.x !== undefined && args.y !== undefined) {
      const { globalX, globalY } = denormalizeCoords(args.x, args.y, monitor);
      await moveCursor(globalX, globalY, monitor, monitors);
      await abortableSleep(50, signal);
    }
    const px = Math.max(30, Math.min(999, Number(args.magnitude_in_pixels ?? 300) || 300));
    const ticks = Math.max(1, Math.min(25, Math.round(px / 50)));
    const dir = String(args.direction || 'down').toLowerCase();
    let dx = 0;
    let dy = 0;
    if (dir === 'up') dy = ticks;
    else if (dir === 'down') dy = -ticks;
    else if (dir === 'left') dx = -ticks;
    else if (dir === 'right') dx = ticks;
    await waylandExec('ydotool', ['mousemove', '--wheel', '-x', String(dx), '-y', String(dy)], { timeout: 3000 });
    return { status: 'ok', direction: dir, ticks };
  }

  if (fname === 'type') {
    if (args.x !== undefined && args.y !== undefined) {
      const { globalX, globalY } = denormalizeCoords(args.x, args.y, monitor);
      await moveCursor(globalX, globalY, monitor, monitors);
      await abortableSleep(55, signal);
      await waylandExec('ydotool', ['click', '0xC0'], { timeout: 2500 });
      await abortableSleep(70, signal);
    }
    await typeUnicodeText(args.text ?? '');
    if (args.press_enter) {
      await abortableSleep(40, signal);
      await waylandExec('ydotool', ['key', '28:1', '28:0'], { timeout: 2500 });
    }
    return { status: 'ok', length: String(args.text ?? '').length };
  }

  if (fname === 'press_key' || fname === 'key_down' || fname === 'key_up') {
    const rawKey = String(args.key || '');
    const code = resolveKeycode(rawKey);
    if (code !== null) {
      const seq =
        fname === 'key_down'
          ? [`${code}:1`]
          : fname === 'key_up'
            ? [`${code}:0`]
            : [`${code}:1`, `${code}:0`];
      await waylandExec('ydotool', ['key', ...seq], { timeout: 2500 });
      return { status: 'ok', key: rawKey, code };
    }
    if (fname === 'press_key') {
      const wtypeKey = WTYPE_KEY_MAP[normalizeKeyName(rawKey)] || rawKey;
      await waylandExec('wtype', ['-k', wtypeKey], { timeout: 2500 });
      return { status: 'ok', key: rawKey };
    }
    throw new Error(`Unsupported key for ${fname}: ${rawKey}`);
  }

  if (fname === 'hotkey') {
    const keys = Array.isArray(args.keys) ? args.keys : String(args.keys || '').split('+');
    const codes = keys.map((k) => ({ key: k, code: resolveKeycode(k) }));
    const missing = codes.filter((c) => c.code === null);
    if (missing.length > 0) {
      throw new Error(`Unsupported hotkey key(s): ${missing.map((m) => m.key).join(', ')}`);
    }
    const seq = [
      ...codes.map((c) => `${c.code}:1`),
      ...[...codes].reverse().map((c) => `${c.code}:0`),
    ];
    await waylandExec('ydotool', ['key', ...seq], { timeout: 3000 });
    return { status: 'ok', keys };
  }

  throw new Error(`Unsupported desktop action: ${fname}`);
}

function extractModelText(interaction) {
  const parts = [];
  for (const step of interaction?.steps || []) {
    if (step.type === 'model_output') {
      for (const block of step.content || []) {
        if (block.type === 'text' && block.text) parts.push(block.text.trim());
      }
    } else if (step.type === 'text' && step.text) {
      parts.push(String(step.text).trim());
    }
  }
  return parts.join(' ').trim();
}

function isTransientApiError(err) {
  const status = Number(err?.status || err?.statusCode || 0);
  if ([404, 429, 500, 502, 503, 504].includes(status)) return true;
  const msg = String(err?.message || '').toLowerCase();
  return (
    msg.includes('high demand') ||
    msg.includes('service_unavailable') ||
    msg.includes('rate limit') ||
    msg.includes('timeout') ||
    msg.includes('no longer available')
  );
}

class ComputerUseRunner {
  constructor({ ai = null, getAi = null, model = 'gemini-3.5-flash-lite', maxTurns = 28, onEvent }) {
    this.ai = ai;
    this.getAi = getAi;
    this.model = model;
    this.lastUsedModel = model;
    this.maxTurns = maxTurns;
    this.onEvent = onEvent || (() => {});
    this.activeTask = null;
    this.pendingGates = new Map();
    this._taskSeq = 0;
    this.snapshot = {
      taskId: null,
      goal: '',
      status: 'idle',
      cuModel: model,
      monitor: '',
      width: 0,
      height: 0,
      thought: '',
      summary: '',
      error: null,
      steps: [],
      pendingGate: null,
      previewBase64: null,
    };
  }

  _emit(evt) {
    this._updateSnapshot(evt);
    this.onEvent(evt);
  }

  _updateSnapshot(evt) {
    const s = this.snapshot;
    if (evt.type === 'cu_started') {
      this.snapshot = {
        taskId: evt.taskId,
        goal: evt.goal,
        status: 'running',
        cuModel: evt.cuModel || this.lastUsedModel || this.model,
        monitor: evt.monitor || '',
        width: evt.width || 0,
        height: evt.height || 0,
        thought: '',
        summary: '',
        error: null,
        steps: [],
        pendingGate: null,
        previewBase64: evt.preview || s.previewBase64,
      };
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
        intent: evt.intent,
        argsSummary: evt.argsSummary || '',
        status: evt.status,
        error: evt.error || null,
      };
      if (idx >= 0) s.steps[idx] = item;
      else s.steps = [...s.steps.slice(-39), item];
      if (evt.status === 'running') {
        s.status = 'running';
        s.pendingGate = null;
      }
    } else if (evt.type === 'cu_gate') {
      s.status = 'awaiting_approval';
      s.pendingGate = {
        gateId: evt.gateId,
        taskId: evt.taskId,
        action: evt.action,
        intent: evt.intent,
        argsSummary: evt.argsSummary || '',
        explanation: evt.explanation || '',
        source: evt.source || 'gemini_safety',
      };
    } else if (evt.type === 'cu_preview') {
      s.previewBase64 = evt.preview || s.previewBase64;
      s.monitor = evt.monitor || s.monitor;
    } else if (evt.type === 'cu_done') {
      s.status = evt.status || 'done';
      s.summary = evt.summary || evt.error || s.summary;
      s.error = evt.error || null;
      s.pendingGate = null;
      if (evt.preview) s.previewBase64 = evt.preview;
    }
  }

  getStatus({ includePreview = true } = {}) {
    if (includePreview) {
      return { ...this.snapshot, steps: [...this.snapshot.steps] };
    }
    const { previewBase64, ...rest } = this.snapshot;
    return { ...rest, hasPreview: Boolean(previewBase64), steps: [...this.snapshot.steps] };
  }

  _client() {
    if (this.ai) return this.ai;
    if (typeof this.getAi === 'function') return this.getAi();
    throw new Error('Gemini API client not configured');
  }

  async _createInteractionWithRetry(params, { allowFallbackModels = false, activeModel, signal }) {
    const ai = this._client();
    const candidates = allowFallbackModels
      ? [activeModel, ...FALLBACK_CU_MODELS.filter((m) => m !== activeModel)]
      : [activeModel];

    let lastErr = null;
    for (const candidateModel of candidates) {
      const maxAttempts = allowFallbackModels ? 1 : 2;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        try {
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
          return { interaction, usedModel: candidateModel };
        } catch (err) {
          lastErr = err;
          if (err?.name === 'AbortError' || signal?.aborted) throw err;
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

  stopCurrent(reason = 'Stopped by user') {
    if (!this.activeTask) return false;
    const task = this.activeTask;
    task.stopReason = reason;
    task.controller.abort(new DOMException(reason, 'AbortError'));
    for (const [gateId, entry] of this.pendingGates.entries()) {
      if (entry.taskId === task.id) {
        this.pendingGates.delete(gateId);
        entry.reject(new DOMException(reason, 'AbortError'));
      }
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

  startTask(goal, { model } = {}) {
    const trimmed = String(goal || '').trim();
    if (!trimmed) throw new Error('Empty automation goal');
    if (this.activeTask) {
      this.stopCurrent('Superseded by new automation task');
    }

    const requestedModel = String(model || this.model || 'gemini-4-hydrogen').trim();
    const taskId = `cu_${++this._taskSeq}_${Date.now()}`;
    const controller = new AbortController();
    const task = {
      id: taskId,
      goal: trimmed,
      model: requestedModel,
      status: 'running',
      stepsCount: 0,
      controller,
      stopReason: null,
      promise: null,
    };
    this.activeTask = task;
    task.promise = this._runLoop(task).finally(() => {
      if (this.activeTask?.id === taskId) {
        this.activeTask = null;
      }
    });
    return task;
  }

  async _runLoop(task) {
    const { id: taskId, goal, controller } = task;
    const signal = controller.signal;
    let stepSeq = 0;

    try {
      const { monitor } = await getActiveMonitor();
      const activeWin = await getActiveWindowInfo();
      const initialPng = await captureScreenshot(monitor);
      const thumb = await captureThumbnailBase64(monitor);

      this._emit({
        type: 'cu_started',
        taskId,
        goal,
        cuModel: task.model,
        monitor: monitor.name,
        width: monitor.logicalWidth,
        height: monitor.logicalHeight,
        preview: thumb,
      });

      const contextText = [
        `Goal: ${goal}`,
        `Active monitor: ${monitor.name} (${monitor.logicalWidth}x${monitor.logicalHeight}, workspace ${monitor.activeWorkspace || '1'})`,
        activeWin.app || activeWin.title
          ? `Focused window: ${activeWin.app} — ${activeWin.title}`
          : '',
      ]
        .filter(Boolean)
        .join('\n');

      let activeModel = task.model;
      let { interaction, usedModel } = await this._createInteractionWithRetry(
        {
          system_instruction: SYSTEM_INSTRUCTION,
          generation_config: { thinking_level: 'low' },
          input: [
            { type: 'text', text: contextText },
            { type: 'image', data: initialPng.toString('base64'), mime_type: 'image/png' },
          ],
          tools: [
            {
              type: 'computer_use',
              environment: 'desktop',
              enable_prompt_injection_detection: true,
            },
          ],
        },
        { allowFallbackModels: true, activeModel, signal }
      );
      activeModel = usedModel;
      this._emit({ type: 'cu_cu_model', taskId, cuModel: usedModel });

      for (let turn = 1; turn <= this.maxTurns; turn++) {
        if (signal.aborted) throw new DOMException(task.stopReason || 'Aborted', 'AbortError');

        const steps = interaction?.steps || [];
        const functionCalls = steps.filter((s) => s.type === 'function_call');
        const interimThought = extractModelText(interaction);
        if (interimThought && functionCalls.length > 0) {
          this._emit({ type: 'cu_thought', taskId, turn, text: interimThought });
        }

        if (functionCalls.length === 0) {
          const summary = interimThought || 'Completed.';
          task.status = 'done';
          const finalThumb = await captureThumbnailBase64(monitor);
          this._emit({
            type: 'cu_done',
            taskId,
            goal,
            cuModel: activeModel,
            status: 'done',
            summary,
            stepsCount: stepSeq,
            preview: finalThumb,
          });
          return { status: 'done', summary, stepsCount: stepSeq };
        }

        const results = [];
        for (const call of functionCalls) {
          if (signal.aborted) throw new DOMException(task.stopReason || 'Aborted', 'AbortError');
          const fname = call.name;
          const args = call.arguments || {};
          const seq = ++stepSeq;
          task.stepsCount = seq;
          const intent = String(args.intent || fname);
          const argsSummary = summarizeActionArgs(fname, args);
          const safety = classifyActionSafety(fname, args);

          if (safety.status === 'blocked') {
            this._emit({
              type: 'cu_step',
              taskId,
              turn,
              seq,
              action: fname,
              intent,
              argsSummary,
              status: 'blocked',
              error: safety.explanation,
            });
            task.status = 'blocked';
            this._emit({
              type: 'cu_done',
              taskId,
              goal,
              cuModel: activeModel,
              status: 'blocked',
              summary: safety.explanation,
              stepsCount: seq,
            });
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
            const approved = await promise;
            if (!approved) {
              this._emit({
                type: 'cu_step',
                taskId,
                turn,
                seq,
                action: fname,
                intent,
                argsSummary,
                status: 'denied',
                error: 'Declined by user',
              });
              task.status = 'stopped';
              this._emit({
                type: 'cu_done',
                taskId,
                goal,
                cuModel: activeModel,
                status: 'stopped',
                summary: `Cancelled before ${intent}`,
                stepsCount: seq,
              });
              return { status: 'stopped', summary: `Cancelled before ${intent}`, stepsCount: seq };
            }
            safetyAcknowledged = true;
            task.status = 'running';
          }

          this._emit({
            type: 'cu_step',
            taskId,
            turn,
            seq,
            action: fname,
            intent,
            argsSummary,
            status: 'running',
          });

          const { monitor: curMonitor, monitors: curMonitors } = await getActiveMonitor();
          const actionResult = {};
          try {
            const execRes = await executeDesktopAction(fname, args, curMonitor, signal, curMonitors);
            Object.assign(actionResult, execRes);
            if (safetyAcknowledged) {
              actionResult.safety_acknowledgement = true;
            }
            this._emit({
              type: 'cu_step',
              taskId,
              turn,
              seq,
              action: fname,
              intent,
              argsSummary,
              status: 'done',
            });
          } catch (err) {
            if (err?.name === 'AbortError') throw err;
            actionResult.error = err?.message || String(err);
            if (safetyAcknowledged) {
              actionResult.safety_acknowledgement = true;
            }
            this._emit({
              type: 'cu_step',
              taskId,
              turn,
              seq,
              action: fname,
              intent,
              argsSummary,
              status: 'error',
              error: actionResult.error,
            });
          }

          results.push({ name: fname, callId: call.id, result: actionResult });

          if (fname !== 'wait' && fname !== 'take_screenshot') {
            await abortableSleep(220, signal);
          }
        }

        const { monitor: snapMonitor } = await getActiveMonitor();
        const win = await getActiveWindowInfo();
        const pngBuf = await captureScreenshot(snapMonitor);
        const stepThumb = await captureThumbnailBase64(snapMonitor);
        if (stepThumb) {
          this._emit({ type: 'cu_preview', taskId, preview: stepThumb, monitor: snapMonitor.name });
        }

        const b64 = pngBuf.toString('base64');
        const functionResponses = results.map(({ name, callId, result }) => ({
          type: 'function_result',
          name,
          call_id: callId,
          result: [
            {
              type: 'text',
              text: JSON.stringify({
                monitor: snapMonitor.name,
                window_app: win.app,
                window_title: win.title,
                ...result,
              }),
            },
            {
              type: 'image',
              data: b64,
              mime_type: 'image/png',
            },
          ],
        }));

        ({ interaction } = await this._createInteractionWithRetry(
          {
            previous_interaction_id: interaction.id,
            generation_config: { thinking_level: 'low' },
            input: functionResponses,
            tools: [
              {
                type: 'computer_use',
                environment: 'desktop',
                enable_prompt_injection_detection: true,
              },
            ],
          },
          { allowFallbackModels: false, activeModel, signal }
        ));
      }

      task.status = 'limit';
      const msg = `Reached step turn limit (${this.maxTurns}) cleanly.`;
      this._emit({
        type: 'cu_done',
        taskId,
        goal,
        cuModel: activeModel,
        status: 'limit',
        summary: msg,
        stepsCount: stepSeq,
      });
      return { status: 'limit', summary: msg, stepsCount: stepSeq };
    } catch (err) {
      if (err?.name === 'AbortError') {
        task.status = 'stopped';
        this._emit({
          type: 'cu_done',
          taskId,
          goal,
          cuModel: task.model,
          status: 'stopped',
          summary: task.stopReason || 'Stopped by user',
          stepsCount: stepSeq,
        });
        return { status: 'stopped', summary: task.stopReason || 'Stopped', stepsCount: stepSeq };
      }
      task.status = 'error';
      const msg = err?.message || String(err);
      this._emit({
        type: 'cu_done',
        taskId,
        goal,
        cuModel: task.model,
        status: 'error',
        summary: msg,
        error: msg,
        stepsCount: stepSeq,
      });
      return { status: 'error', error: msg, stepsCount: stepSeq };
    }
  }
}

module.exports = {
  ComputerUseRunner,
  FALLBACK_CU_MODELS,
  resolveWaylandEnv,
  waylandExec,
  abortableSleep,
  moveCursor,
  typeUnicodeText,
  extractModelText,
  isTransientApiError,
  classifyActionSafety,
  computeMonitorGeometry,
  computeYdotoolAbsCoords,
  denormalizeCoords,
  resolveKeycode,
  summarizeActionArgs,
  executeDesktopAction,
  getActiveMonitor,
  switchDesktopMonitor,
  getActiveWindowInfo,
  captureScreenshot,
  captureZoomRegion,
  captureThumbnailBase64,
};

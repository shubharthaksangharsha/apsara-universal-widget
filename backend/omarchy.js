/**
 * Omarchy OS & Wayland/Hyprland Native Integration
 *
 * Provides:
 *  - Live Omarchy theme parsing (~/.local/state/omarchy/current/theme/colors.toml)
 *    and Hyprland decoration:rounding lookup
 *  - Wayland-native screenshot (grim/slurp), clipboard (wl-copy/wl-paste),
 *    and input automation (ydotool/wtype/hyprctl) with X11 fallbacks
 *  - Hyprland window/workspace/monitor controls and Omarchy CLI controls
 *  - Safe sibling Omarchy plugin bridges (facecam-lock, game-manager, monitor-play, theme-manager)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { exec, execFile } = require('child_process');
const { promisify } = require('util');

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const HOME = os.homedir();
const OMARCHY_STATE_DIR = path.join(HOME, '.local', 'state', 'omarchy', 'current');
const OMARCHY_COLORS_PATH = path.join(OMARCHY_STATE_DIR, 'theme', 'colors.toml');
const OMARCHY_THEME_NAME_PATH = path.join(OMARCHY_STATE_DIR, 'theme.name');
const BIN_DIR = path.join(HOME, '.local', 'bin');

function isWayland() {
  return process.platform === 'linux' && Boolean(process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland');
}

function isHyprland() {
  return process.platform === 'linux' && Boolean(process.env.HYPRLAND_INSTANCE_SIGNATURE);
}

function isOmarchy() {
  return process.platform === 'linux' && (fs.existsSync('/usr/share/omarchy') || fs.existsSync(OMARCHY_STATE_DIR));
}

function commandExists(cmd) {
  const pathDirs = (process.env.PATH || '').split(':').concat([BIN_DIR, '/usr/share/omarchy/bin']);
  for (const dir of pathDirs) {
    if (!dir) continue;
    const full = path.join(dir, cmd);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {
      // continue
    }
  }
  return null;
}

/**
 * Parse flat TOML key = "value" pairs from Omarchy theme colors.toml.
 */
function parseSimpleToml(text) {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line || line.startsWith('[')) continue;
    const idx = line.indexOf('=');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    val = val.replace(/^["']|["']$/g, '').trim();
    if (key) out[key] = val;
  }
  return out;
}

function hexToRgba(hex, alpha = 1) {
  const clean = String(hex || '').replace('#', '').trim();
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return `rgba(255, 214, 10, ${alpha})`;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

async function getHyprlandRounding() {
  if (!isHyprland() && !commandExists('hyprctl')) return 12;
  try {
    const { stdout } = await execFileAsync('hyprctl', ['getoption', 'decoration:rounding', '-j'], { timeout: 1500 });
    const parsed = JSON.parse(stdout);
    if (typeof parsed.int === 'number') return parsed.int;
  } catch {
    // Fallback
  }
  return 12;
}

/**
 * Read current Omarchy OS theme palette, name, and Hyprland corner radius.
 */
async function getOmarchyTheme() {
  const fallback = {
    available: isOmarchy(),
    name: 'omarchy-default',
    background: '#111318',
    foreground: '#f3f4f6',
    accent: '#FFD60A',
    accentGlow: 'rgba(255, 214, 10, 0.35)',
    border: 'rgba(255, 255, 255, 0.14)',
    surface: 'rgba(20, 23, 30, 0.90)',
    color1: '#ef4444',
    color2: '#10b981',
    color3: '#f59e0b',
    color4: '#38bdf8',
    color5: '#a855f7',
    color6: '#22d3ee',
    rounding: await getHyprlandRounding(),
    wayland: isWayland(),
    hyprland: isHyprland(),
  };

  try {
    if (fs.existsSync(OMARCHY_THEME_NAME_PATH)) {
      const tname = fs.readFileSync(OMARCHY_THEME_NAME_PATH, 'utf8').trim();
      if (tname) fallback.name = tname;
    }
    if (fs.existsSync(OMARCHY_COLORS_PATH)) {
      const colors = parseSimpleToml(fs.readFileSync(OMARCHY_COLORS_PATH, 'utf8'));
      const accent = colors.accent || colors.color4 || colors.color6 || fallback.accent;
      const bg = colors.background || fallback.background;
      const fg = colors.foreground || fallback.foreground;
      return {
        ...fallback,
        available: true,
        background: bg,
        foreground: fg,
        accent,
        accentGlow: hexToRgba(accent, 0.38),
        border: hexToRgba(fg, 0.16),
        surface: hexToRgba(bg, 0.90),
        cursor: colors.cursor || fg,
        selectionBackground: colors.selection_background || accent,
        color0: colors.color0 || bg,
        color1: colors.color1 || fallback.color1,
        color2: colors.color2 || fallback.color2,
        color3: colors.color3 || fallback.color3,
        color4: colors.color4 || fallback.color4,
        color5: colors.color5 || fallback.color5,
        color6: colors.color6 || fallback.color6,
        color7: colors.color7 || fg,
      };
    }
  } catch {
    // Use fallback cleanly
  }
  return fallback;
}

/**
 * Watch Omarchy theme file changes (re-arming watcher on symlink/file swaps).
 */
function watchOmarchyTheme(onChange) {
  let debounceTimer = null;
  let watcher = null;
  const trigger = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(async () => {
      try {
        const theme = await getOmarchyTheme();
        onChange(theme);
      } catch {
        // Ignore transient swap errors
      }
      arm();
    }, 180);
  };

  const arm = () => {
    if (watcher) {
      try { watcher.close(); } catch {}
      watcher = null;
    }
    const targetDir = path.join(OMARCHY_STATE_DIR);
    if (!fs.existsSync(targetDir)) return;
    try {
      watcher = fs.watch(targetDir, { persistent: false }, () => trigger());
    } catch {
      // Ignore if fs.watch unsupported
    }
  };

  arm();
  return () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    if (watcher) {
      try { watcher.close(); } catch {}
    }
  };
}

/**
 * Capture screenshot on Wayland/Hyprland using grim (+ focused monitor or slurp region),
 * falling back to X11 tools when not on Wayland.
 */
async function captureScreenshotLinux(targetPath, region = false) {
  if (isWayland() && commandExists('grim')) {
    const args = [];
    if (region && commandExists('slurp')) {
      const { stdout } = await execFileAsync('slurp', [], { timeout: 15000 });
      const geom = stdout.trim();
      if (geom) args.push('-g', geom);
    } else if (commandExists('hyprctl')) {
      try {
        const { stdout } = await execFileAsync('hyprctl', ['monitors', '-j'], { timeout: 2000 });
        const mons = JSON.parse(stdout);
        const focused = mons.find((m) => m.focused) || mons[0];
        if (focused && focused.name) args.push('-o', String(focused.name));
      } catch {
        // Full output fallback
      }
    }
    args.push(targetPath);
    await execFileAsync('grim', args, { timeout: 10000 });
    return { method: 'grim' };
  }

  if (commandExists('gnome-screenshot')) {
    await execFileAsync('gnome-screenshot', ['-f', targetPath], { timeout: 10000 });
    return { method: 'gnome-screenshot' };
  }
  if (commandExists('scrot')) {
    await execFileAsync('scrot', [targetPath], { timeout: 10000 });
    return { method: 'scrot' };
  }
  throw new Error('No screenshot binary available (install grim on Wayland or scrot on X11)');
}

async function copyClipboardLinux(text) {
  if (isWayland() && commandExists('wl-copy')) {
    return new Promise((resolve, reject) => {
      const child = execFile('wl-copy', [], { timeout: 5000 }, (err) => {
        if (err) reject(err);
        else resolve({ method: 'wl-copy' });
      });
      child.stdin.write(String(text || ''));
      child.stdin.end();
    });
  }
  const escaped = String(text || '').replace(/"/g, '\\"');
  await execAsync(`printf '%s' "${escaped}" | xclip -selection clipboard 2>/dev/null || printf '%s' "${escaped}" | xsel --clipboard`, { timeout: 5000 });
  return { method: 'xclip' };
}

async function getClipboardLinux() {
  if (isWayland() && commandExists('wl-paste')) {
    const { stdout } = await execFileAsync('wl-paste', ['--no-newline'], { timeout: 5000 });
    return stdout.trim();
  }
  const { stdout } = await execAsync('xclip -selection clipboard -o 2>/dev/null || xsel --clipboard -o', { timeout: 5000 });
  return stdout.trim();
}

async function pasteClipboardLinux() {
  if (isWayland()) {
    if (commandExists('hyprctl')) {
      try {
        await execFileAsync('hyprctl', ['eval', 'return hl.dispatch(hl.dsp.send_shortcut({ mods = "CTRL", key = "V" }))'], { timeout: 4000 });
        return { method: 'hyprctl-sendshortcut' };
      } catch {
        // Fallback to wtype/ydotool
      }
    }
    if (commandExists('wtype')) {
      await execFileAsync('wtype', ['-M', 'ctrl', 'v', '-m', 'ctrl'], { timeout: 4000 });
      return { method: 'wtype' };
    }
    if (commandExists('ydotool')) {
      await execFileAsync('ydotool', ['key', '29:1', '47:1', '47:0', '29:0'], { timeout: 4000 });
      return { method: 'ydotool' };
    }
  }
  await execAsync('xdotool key ctrl+v', { timeout: 4000 });
  return { method: 'xdotool' };
}

/**
 * Wayland/Hyprland mouse & keyboard automation for Computer Use.
 */
async function computerUseLinux(action, x, y, text, key, direction, amount = 100) {
  if (!isWayland()) {
    return null; // Let caller use xdotool on X11
  }

  const hasYdotool = Boolean(commandExists('ydotool'));
  const hasWtype = Boolean(commandExists('wtype'));
  const hasHyprctl = Boolean(commandExists('hyprctl'));

  const moveTo = async (tx, ty) => {
    const gx = Math.round(tx);
    const gy = Math.round(ty);
    if (hasHyprctl) {
      try {
        const { stdout } = await execFileAsync(
          'hyprctl',
          ['eval', `return hl.dispatch(hl.dsp.cursor.move({ x = ${gx}, y = ${gy} }))`],
          { timeout: 3000 }
        );
        if (/^ok\b/i.test(String(stdout || '').trim())) {
          return 'hyprctl-eval';
        }
      } catch {
        // Fall through to ydotool fallback
      }
    }
    if (hasYdotool) {
      await execFileAsync('ydotool', ['mousemove', '--absolute', '-x', String(gx), '-y', String(gy)], { timeout: 3000 });
      return 'ydotool';
    }
    throw new Error('Wayland cursor move requires hyprctl or ydotool');
  };

  if (action === 'move') {
    const via = await moveTo(x, y);
    return { success: true, backend: via };
  }

  if (action === 'click' || action === 'double_click' || action === 'right_click') {
    await moveTo(x, y);
    await new Promise((r) => setTimeout(r, 55));
    if (!hasYdotool) {
      throw new Error('Wayland mouse clicking requires ydotool (run `omarchy pkg add ydotool` and enable ydotoold)');
    }
    // ydotool click codes: 0xC0 = left click, 0xC1 = right click
    const code = action === 'right_click' ? '0xC1' : '0xC0';
    const repeats = action === 'double_click' ? 2 : 1;
    for (let i = 0; i < repeats; i++) {
      await execFileAsync('ydotool', ['click', code], { timeout: 3000 });
    }
    return { success: true, backend: 'ydotool' };
  }

  if (action === 'type') {
    if (!text) throw new Error('Text is required for type action');
    if (hasWtype) {
      await execFileAsync('wtype', ['--', String(text)], { timeout: 6000 });
      return { success: true, backend: 'wtype' };
    }
    if (hasYdotool) {
      await execFileAsync('ydotool', ['type', String(text)], { timeout: 6000 });
      return { success: true, backend: 'ydotool' };
    }
    throw new Error('Wayland typing requires wtype or ydotool');
  }

  if (action === 'key') {
    if (!key) throw new Error('Key is required for key action');
    if (hasWtype) {
      const wtypeMap = {
        Return: 'Return',
        Escape: 'Escape',
        Tab: 'Tab',
        Delete: 'Delete',
        Up: 'Up',
        Down: 'Down',
        Left: 'Left',
        Right: 'Right',
      };
      await execFileAsync('wtype', ['-k', wtypeMap[key] || key], { timeout: 3000 });
      return { success: true, backend: 'wtype' };
    }
    if (hasYdotool) {
      const ydotoolMap = {
        Return: '28:1 28:0',
        Escape: '1:1 1:0',
        Tab: '15:1 15:0',
        Delete: '111:1 111:0',
        Up: '103:1 103:0',
        Down: '108:1 108:0',
        Left: '105:1 105:0',
        Right: '106:1 106:0',
      };
      const seq = ydotoolMap[key];
      if (!seq) throw new Error(`Unsupported key for ydotool: ${key}`);
      await execFileAsync('ydotool', ['key', ...seq.split(' ')], { timeout: 3000 });
      return { success: true, backend: 'ydotool' };
    }
    throw new Error('Wayland key press requires wtype or ydotool');
  }

  if (action === 'scroll') {
    if (!hasYdotool) throw new Error('Wayland scroll requires ydotool');
    const clicks = Math.max(1, Math.floor((Number(amount) || 100) / 30));
    const delta = direction === 'up' ? String(clicks) : String(-clicks);
    await execFileAsync('ydotool', ['mousemove', '--wheel', '-y', delta], { timeout: 3000 });
    return { success: true, backend: 'ydotool' };
  }

  return null;
}

/**
 * Inspect current Omarchy + Hyprland desktop state.
 */
async function getOmarchySystemInfo() {
  const info = {
    success: true,
    omarchy: isOmarchy(),
    wayland: isWayland(),
    hyprland: isHyprland(),
    theme: await getOmarchyTheme(),
    monitors: [],
    activeWindow: null,
    workspaces: [],
    installedPlugins: [],
    toolsAvailable: {
      grim: Boolean(commandExists('grim')),
      slurp: Boolean(commandExists('slurp')),
      wlCopy: Boolean(commandExists('wl-copy')),
      wtype: Boolean(commandExists('wtype')),
      ydotool: Boolean(commandExists('ydotool')),
      hyprctl: Boolean(commandExists('hyprctl')),
      omarchy: Boolean(commandExists('omarchy')),
      notifySend: Boolean(commandExists('notify-send')),
    },
  };

  if (commandExists('hyprctl')) {
    const safeHypr = async (sub) => {
      try {
        const { stdout } = await execFileAsync('hyprctl', [sub, '-j'], { timeout: 2500 });
        return JSON.parse(stdout);
      } catch {
        return null;
      }
    };
    const [mons, active, ws] = await Promise.all([
      safeHypr('monitors'),
      safeHypr('activewindow'),
      safeHypr('workspaces'),
    ]);
    if (Array.isArray(mons)) {
      info.monitors = mons.map((m) => ({
        name: m.name,
        width: m.width,
        height: m.height,
        refreshRate: m.refreshRate,
        scale: m.scale,
        focused: Boolean(m.focused),
        activeWorkspace: m.activeWorkspace?.name || m.activeWorkspace?.id,
      }));
    }
    if (active && active.address) {
      info.activeWindow = {
        title: active.title,
        class: active.class,
        workspace: active.workspace?.name || active.workspace?.id,
        floating: Boolean(active.floating),
        fullscreen: Boolean(active.fullscreen),
      };
    }
    if (Array.isArray(ws)) {
      info.workspaces = ws.map((w) => ({ id: w.id, name: w.name, windows: w.windows, monitor: w.monitor }));
    }
  }

  for (const cmd of ['facecam-lock', 'game-manager', 'monitor-play', 'theme-manager', 'apsara-widget']) {
    if (commandExists(cmd)) info.installedPlugins.push(cmd);
  }

  return info;
}

/**
 * Execute safe Hyprland compositor dispatches.
 */
async function hyprlandControl(action, value = '') {
  if (!commandExists('hyprctl')) {
    return { success: false, error: 'hyprctl not found (not running Hyprland)' };
  }
  try {
    const val = String(value || '').trim();
    switch (action) {
      case 'workspace':
        if (!val) return { success: false, error: 'Workspace number or name is required' };
        await execFileAsync('hyprctl', ['dispatch', 'workspace', val], { timeout: 3000 });
        return { success: true, message: `Switched to workspace ${val}` };
      case 'move_to_workspace':
        if (!val) return { success: false, error: 'Workspace number or name is required' };
        await execFileAsync('hyprctl', ['dispatch', 'movetoworkspace', val], { timeout: 3000 });
        return { success: true, message: `Moved active window to workspace ${val}` };
      case 'focus_monitor':
        if (!val) return { success: false, error: 'Monitor name or direction is required' };
        await execFileAsync('hyprctl', ['dispatch', 'focusmonitor', val], { timeout: 3000 });
        return { success: true, message: `Focused monitor ${val}` };
      case 'toggle_floating':
        await execFileAsync('hyprctl', ['dispatch', 'togglefloating'], { timeout: 3000 });
        return { success: true, message: 'Toggled floating mode on active window' };
      case 'toggle_fullscreen':
        await execFileAsync('hyprctl', ['dispatch', 'fullscreen', val || '0'], { timeout: 3000 });
        return { success: true, message: 'Toggled fullscreen on active window' };
      case 'close_active':
        await execFileAsync('hyprctl', ['dispatch', 'killactive'], { timeout: 3000 });
        return { success: true, message: 'Closed active window' };
      case 'launch_app':
        if (!val) return { success: false, error: 'App command is required' };
        await execFileAsync('hyprctl', ['dispatch', 'exec', val], { timeout: 3000 });
        return { success: true, message: `Launched ${val}` };
      case 'reload':
        await execFileAsync('hyprctl', ['reload'], { timeout: 3000 });
        return { success: true, message: 'Hyprland reloaded' };
      default:
        return { success: false, error: `Unsupported Hyprland action: ${action}` };
    }
  } catch (err) {
    return { success: false, error: err.message };
  }
}

/**
 * Execute Omarchy OS desktop actions (theme, toggles, reminders, notifications, app launch).
 */
async function omarchyControl(action, args = {}) {
  const omarchyBin = commandExists('omarchy');
  try {
    switch (action) {
      case 'set_theme': {
        if (!args.theme) return { success: false, error: 'Theme name is required' };
        if (!omarchyBin) return { success: false, error: 'omarchy CLI not available' };
        await execFileAsync(omarchyBin, ['theme', 'set', String(args.theme)], { timeout: 10000 });
        const theme = await getOmarchyTheme();
        return { success: true, message: `Omarchy theme set to ${args.theme}`, theme };
      }
      case 'list_themes': {
        if (!omarchyBin) return { success: false, error: 'omarchy CLI not available' };
        const { stdout } = await execFileAsync(omarchyBin, ['theme', 'list'], { timeout: 5000 });
        return { success: true, themes: stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) };
      }
      case 'toggle_nightlight': {
        if (!omarchyBin) return { success: false, error: 'omarchy CLI not available' };
        await execFileAsync(omarchyBin, ['toggle', 'nightlight'], { timeout: 5000 });
        return { success: true, message: 'Toggled Omarchy night light' };
      }
      case 'toggle_animations': {
        if (!omarchyBin) return { success: false, error: 'omarchy CLI not available' };
        await execFileAsync(omarchyBin, ['toggle', 'animations'], { timeout: 5000 });
        return { success: true, message: 'Toggled Omarchy animations' };
      }
      case 'set_reminder': {
        if (!omarchyBin) return { success: false, error: 'omarchy CLI not available' };
        const minutes = String(args.minutes || 5);
        const message = String(args.message || 'Apsara Reminder');
        await execFileAsync(omarchyBin, ['reminder', minutes, message], { timeout: 5000 });
        return { success: true, message: `Reminder set for ${minutes} min: ${message}` };
      }
      case 'lock_screen': {
        if (!omarchyBin) return { success: false, error: 'omarchy CLI not available' };
        await execFileAsync(omarchyBin, ['system', 'lock'], { timeout: 5000 });
        return { success: true, message: 'Screen locked' };
      }
      case 'notify': {
        const title = String(args.title || 'Apsara AI');
        const body = String(args.message || '');
        if (commandExists('notify-send')) {
          await execFileAsync('notify-send', ['-a', 'Apsara Widget', title, body], { timeout: 3000 });
          return { success: true, message: 'Notification sent' };
        }
        return { success: false, error: 'notify-send not installed' };
      }
      case 'launch': {
        if (!omarchyBin) return { success: false, error: 'omarchy CLI not available' };
        if (!args.target) return { success: false, error: 'Target is required' };
        await execFileAsync(omarchyBin, ['launch', String(args.target)], { timeout: 5000 });
        return { success: true, message: `Launched ${args.target}` };
      }
      default:
        return { success: false, error: `Unsupported Omarchy action: ${action}` };
    }
  } catch (err) {
    return { success: false, error: err.message };
  }
}

/**
 * Bridge into sibling Omarchy plugins installed by Shubharthak via their JSON APIs.
 */
async function omarchyPluginBridge(plugin, command, payload = null) {
  const allowedPlugins = {
    'facecam-lock': 'facecam-lock',
    'game-manager': 'game-manager',
    'monitor-play': 'monitor-play',
    'theme-manager': 'theme-manager',
  };
  const binName = allowedPlugins[String(plugin || '').toLowerCase()];
  if (!binName) {
    return { success: false, error: `Unknown plugin "${plugin}". Supported: ${Object.keys(allowedPlugins).join(', ')}` };
  }
  const binPath = commandExists(binName);
  if (!binPath) {
    return { success: false, error: `${binName} is not installed in PATH or ~/.local/bin` };
  }
  const cmd = String(command || 'get').trim();
  const argv = ['api', cmd];
  if (payload && typeof payload === 'object' && Object.keys(payload).length > 0) {
    argv.push(JSON.stringify(payload));
  } else if (typeof payload === 'string' && payload.trim()) {
    argv.push(payload.trim());
  }

  try {
    const { stdout, stderr } = await execFileAsync(binPath, argv, { timeout: 15000 });
    try {
      const parsed = JSON.parse(stdout);
      return { success: parsed.ok !== false, plugin: binName, command: cmd, result: parsed };
    } catch {
      return { success: true, plugin: binName, command: cmd, output: stdout.trim(), stderr: stderr.trim() };
    }
  } catch (err) {
    return { success: false, error: err.message };
  }
}

module.exports = {
  isWayland,
  isHyprland,
  isOmarchy,
  commandExists,
  getOmarchyTheme,
  watchOmarchyTheme,
  captureScreenshotLinux,
  copyClipboardLinux,
  getClipboardLinux,
  pasteClipboardLinux,
  computerUseLinux,
  getOmarchySystemInfo,
  hyprlandControl,
  omarchyControl,
  omarchyPluginBridge,
};

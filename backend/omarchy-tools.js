/**
 * Omarchy device tools for Apsara's Gemini Live voice session.
 * Thin wrappers around Shubh's own plugin agent APIs and Omarchy's Bluetooth CLI:
 *  - Bluetooth: bluetoothctl (listing) + `omarchy bluetooth device|power` (actions)
 *  - Monitors:  monitor-play api  (plugin monitor.play)
 *  - Games:     game-manager api  (plugin game.manager)
 *  - FaceCam:   facecam-lock api  (plugin facecam.lock)
 * Every call uses execFile with argument arrays (no shell) and returns compact JSON.
 */

const { execFile } = require('child_process');

const MAC_RE = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/;

function run(cmd, args = [], { timeout = 20000, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      { timeout, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, NO_COLOR: '1' } },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? (typeof err.code === 'number' ? err.code : null) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: err ? err.message : null,
        });
      },
    );
    if (input !== undefined && child.stdin) {
      child.stdin.end(input);
    }
  });
}

function parseJson(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(s.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/** Run a plugin's `api <command> [json]` and return its parsed JSON. */
async function pluginApi(bin, command, payload, timeout = 30000) {
  const argv = ['api', command];
  if (payload && typeof payload === 'object' && Object.keys(payload).length > 0) {
    argv.push(JSON.stringify(payload));
  }
  const res = await run(bin, argv, { timeout });
  const parsed = parseJson(res.stdout);
  if (parsed) {
    return { ok: parsed.ok !== false, ...parsed };
  }
  const msg = (res.stderr || res.stdout || res.error || 'no output').trim().slice(0, 600);
  return { ok: false, error: `${bin} api ${command} failed: ${msg}` };
}

function clip(value, max = 6000) {
  const s = JSON.stringify(value);
  if (s.length <= max) return value;
  return { truncated: true, preview: s.slice(0, max) };
}

// ---------------------------------------------------------------- Bluetooth

function parseDeviceLines(text) {
  return String(text || '')
    .split('\n')
    .map((line) => line.match(/^Device\s+([0-9A-Fa-f:]{17})\s*(.*)$/))
    .filter(Boolean)
    .map((m) => ({ address: m[1].toUpperCase(), name: (m[2] || '').trim() }));
}

async function btInfo(address) {
  const res = await run('bluetoothctl', ['info', address], { timeout: 5000 });
  const t = res.stdout;
  const field = (k) => {
    const m = t.match(new RegExp(`^\\s*${k}:\\s*(.+)$`, 'm'));
    return m ? m[1].trim() : null;
  };
  const battery = field('Battery Percentage');
  return {
    address: address.toUpperCase(),
    name: field('Alias') || field('Name') || null,
    type: field('Icon'),
    paired: field('Paired') === 'yes',
    trusted: field('Trusted') === 'yes',
    connected: field('Connected') === 'yes',
    ...(battery ? { battery } : {}),
  };
}

async function bluetoothPowered() {
  const res = await run('bluetoothctl', ['show'], { timeout: 5000 });
  return /Powered:\s*yes/.test(res.stdout);
}

async function bluetoothList({ scanSeconds = 0 } = {}) {
  const powered = await bluetoothPowered();
  if (!powered) {
    return { ok: true, powered: false, connected: [], paired: [], note: 'Bluetooth is turned off.' };
  }
  let nearby = [];
  if (scanSeconds > 0) {
    const secs = Math.max(3, Math.min(Number(scanSeconds) || 8, 20));
    await run('bluetoothctl', ['--timeout', String(secs), 'scan', 'on'], { timeout: (secs + 5) * 1000 });
  }
  const all = parseDeviceLines((await run('bluetoothctl', ['devices'], { timeout: 5000 })).stdout);
  const pairedAddrs = new Set(
    parseDeviceLines((await run('bluetoothctl', ['devices', 'Paired'], { timeout: 5000 })).stdout).map((d) => d.address),
  );
  const devices = [];
  for (const d of all) {
    const info = await btInfo(d.address);
    devices.push({ ...info, name: info.name || d.name });
  }
  const paired = devices.filter((d) => d.paired || pairedAddrs.has(d.address));
  nearby = devices.filter((d) => !d.paired && !pairedAddrs.has(d.address));
  const connected = devices.filter((d) => d.connected);
  return {
    ok: true,
    powered: true,
    connected: connected.map((d) => ({ name: d.name, address: d.address })),
    paired,
    ...(scanSeconds > 0 ? { nearby } : {}),
    summary: connected.length
      ? `Connected: ${connected.map((d) => d.name).join(', ')}`
      : 'No Bluetooth device is connected right now.',
  };
}

async function resolveBluetoothDevice(device, { includeUnpaired = true } = {}) {
  const q = String(device || '').trim();
  if (!q) return { error: 'Say which Bluetooth device (name or address).' };
  if (MAC_RE.test(q)) return { address: q.toUpperCase() };
  const list = await bluetoothList({ scanSeconds: 0 });
  let pool = [...(list.paired || [])];
  if (includeUnpaired) {
    const all = parseDeviceLines((await run('bluetoothctl', ['devices'], { timeout: 5000 })).stdout);
    for (const d of all) if (!pool.some((p) => p.address === d.address)) pool.push(d);
  }
  const norm = (s) => String(s || '').toLowerCase();
  const exact = pool.filter((d) => norm(d.name) === norm(q));
  const partial = pool.filter((d) => norm(d.name).includes(norm(q)));
  const hits = exact.length ? exact : partial;
  if (hits.length === 1) return { address: hits[0].address, name: hits[0].name };
  if (hits.length > 1) {
    return { error: `Several devices match "${q}".`, matches: hits.map((d) => ({ name: d.name, address: d.address })) };
  }
  return { error: `No known Bluetooth device matches "${q}".`, known: pool.map((d) => ({ name: d.name, address: d.address })) };
}

async function bluetoothControl(args = {}) {
  const action = String(args.action || 'list').toLowerCase();
  switch (action) {
    case 'list':
    case 'status':
      return bluetoothList({ scanSeconds: 0 });
    case 'scan':
      return bluetoothList({ scanSeconds: args.seconds || 8 });
    case 'power_on':
    case 'power_off': {
      const want = action === 'power_on' ? 'on' : 'off';
      await run('omarchy', ['bluetooth', 'power', want], { timeout: 15000 });
      const powered = await bluetoothPowered();
      return { ok: powered === (want === 'on'), powered, action };
    }
    case 'connect':
    case 'disconnect':
    case 'pair': {
      const dev = await resolveBluetoothDevice(args.device, { includeUnpaired: action !== 'disconnect' });
      if (dev.error) return { ok: false, ...dev };
      await run('omarchy', ['bluetooth', 'device', action, dev.address], { timeout: 50000 });
      const info = await btInfo(dev.address);
      const success = action === 'disconnect' ? !info.connected : info.connected;
      return {
        ok: success,
        action,
        device: info,
        message: success
          ? `${info.name || dev.address} is now ${action === 'disconnect' ? 'disconnected' : 'connected'}.`
          : `Could not ${action} ${info.name || dev.address}. Make sure it is switched on and in range.`,
      };
    }
    default:
      return { ok: false, error: `Unknown Bluetooth action "${action}". Use list, scan, connect, disconnect, pair, power_on or power_off.` };
  }
}

// ---------------------------------------------------------------- Monitors

function compactScreen(s) {
  return {
    name: s.name,
    label: s.label,
    mode: s.mode,
    refresh: s.confirmedHz ? Math.round(s.confirmedHz) : s.refresh,
    scale: s.scale,
    x: s.x,
    y: s.y,
    transform: s.transform,
    vrr: s.vrr,
    brightness: s.brightness,
    resolutions: s.resolutions,
  };
}

const SCREEN_FIELDS = ['name', 'mode', 'resolution', 'refresh', 'scale', 'x', 'y', 'transform', 'vrr', 'bitdepth', 'brightness'];

function sanitizeScreens(screens) {
  if (!Array.isArray(screens)) return undefined;
  return screens
    .filter((s) => s && typeof s === 'object' && s.name)
    .map((s) => {
      const out = {};
      for (const k of SCREEN_FIELDS) if (s[k] !== undefined && s[k] !== null) out[k] = s[k];
      return out;
    });
}

async function monitorControl(args = {}) {
  const action = String(args.action || 'list').toLowerCase();
  if (action === 'list' || action === 'get') {
    const r = await pluginApi('monitor-play', 'get');
    if (!r.ok) return r;
    return {
      ok: true,
      screens: (r.screens || []).map(compactScreen),
      recommendation: r.recommendation || null,
    };
  }
  if (action === 'defaults') return pluginApi('monitor-play', 'defaults');
  if (action === 'open') {
    const r = await run('omarchy-shell', ['shell', 'summon', 'monitor.play', '{}'], { timeout: 8000 });
    return { ok: r.ok, message: r.ok ? 'Opened Monitor Play.' : r.stderr.trim() };
  }
  if (['set', 'try', 'save', 'brightness'].includes(action)) {
    const payload = {};
    const screens = sanitizeScreens(args.screens);
    if (screens && screens.length) payload.screens = screens;
    if (args.preset) payload.preset = String(args.preset);
    if (args.dry_run) payload.dryRun = true;
    if (action === 'try' && args.seconds) payload.seconds = Number(args.seconds);
    if (action !== 'save' && !payload.screens && !payload.preset) {
      return { ok: false, error: 'Give screens (with name) or a preset to change.' };
    }
    const r = await pluginApi('monitor-play', action, payload, action === 'try' ? 60000 : 30000);
    if (r && typeof r === 'object') {
      delete r.lua; // large generated Hyprland config; not useful to speak
      if (Array.isArray(r.screens)) r.screens = r.screens.map((x) => (x && x.name ? compactScreen(x) : x));
    }
    return clip(r);
  }
  return { ok: false, error: `Unknown monitor action "${action}". Use list, defaults, set, try, save, brightness or open.` };
}

// ---------------------------------------------------------------- Games

async function gameLibrary() {
  const r = await pluginApi('game-manager', 'get');
  if (!r.ok) return { ok: false, error: r.error || 'game-manager api get failed', games: [] };
  const games = (r.games || []).map((g) => ({
    id: g.id,
    name: g.name,
    installed: g.exists !== false,
    running: !!g.running,
    installing: !!g.installing,
  }));
  return { ok: true, games, protonReady: r.protonReady };
}

async function resolveGame(game) {
  const q = String(game || '').trim().toLowerCase();
  const lib = await gameLibrary();
  if (!lib.ok) return { error: lib.error };
  if (!q) {
    if (lib.games.length === 1) return { id: lib.games[0].id, name: lib.games[0].name };
    return { error: 'Which game?', games: lib.games };
  }
  const exact = lib.games.filter((g) => g.id.toLowerCase() === q || g.name.toLowerCase() === q);
  const partial = lib.games.filter((g) => g.id.toLowerCase().includes(q) || g.name.toLowerCase().includes(q));
  const hits = exact.length ? exact : partial;
  if (hits.length === 1) return { id: hits[0].id, name: hits[0].name };
  if (hits.length > 1) return { error: `Several games match "${game}".`, matches: hits };
  return { error: `No game matches "${game}".`, games: lib.games };
}

async function gameControl(args = {}) {
  const action = String(args.action || 'list').toLowerCase();
  if (action === 'list') return gameLibrary();
  if (action === 'status') {
    const r = await pluginApi('game-manager', 'status');
    return { ok: r.ok, running: r.running || [], jobs: r.jobs || [], protonReady: r.protonReady, ...(r.error ? { error: r.error } : {}) };
  }
  if (action === 'open') {
    const r = await pluginApi('game-manager', 'open', { what: 'games' });
    return clip(r);
  }
  if (['play', 'stop', 'pause', 'resume', 'restart', 'doctor'].includes(action)) {
    if ((action === 'pause' || action === 'resume') && !args.game) {
      return clip(await pluginApi('game-manager', action, {}));
    }
    const g = await resolveGame(args.game);
    if (g.error) return { ok: false, ...g };
    const payload = { id: g.id };
    if (action === 'doctor' && args.fix) payload.fix = true;
    const r = await pluginApi('game-manager', action, payload, 45000);
    const out = { ok: r.ok, action, game: g.name };
    for (const k of ['message', 'error', 'running', 'problems', 'issues', 'fixes']) if (r[k] !== undefined) out[k] = r[k];
    return clip(out);
  }
  return { ok: false, error: `Unknown game action "${action}". Use list, status, play, stop, pause, resume, restart, doctor or open.` };
}

// ---------------------------------------------------------------- FaceCam Lock

async function facecamControl(args = {}) {
  const action = String(args.action || 'status').toLowerCase();
  if (action === 'status' || action === 'get') {
    const r = await pluginApi('facecam-lock', 'get');
    if (!r.ok) return r;
    return {
      ok: true,
      enrolled: r.enrolled,
      owner: r.displayName,
      daemon: r.daemon,
      camera: r.camera,
      pam: r.pam,
      startupLock: r.startupLock,
      people: (r.people || []).map((p) => ({ id: p.id, name: p.name })),
      guard: r.guard ? { enabled: r.guard.enabled, lockdown: r.guard.lockdown } : null,
    };
  }
  if (action === 'guard_status') return clip(await pluginApi('facecam-lock', 'guard', { action: 'status' }));
  if (action === 'open_settings' || action === 'setup') {
    const r = await run('facecam-lock', ['setup'], { timeout: 10000 });
    return { ok: r.ok, message: r.ok ? 'Opened FaceCam Lock settings.' : (r.stderr || r.error || '').trim() };
  }
  if (action === 'studio') {
    const r = await run('facecam-lock', ['studio'], { timeout: 10000 });
    return { ok: r.ok, message: r.ok ? 'Opened FaceCam studio.' : (r.stderr || r.error || '').trim() };
  }
  if (action === 'preview') {
    const r = await run('facecam-lock', ['preview'], { timeout: 10000 });
    return { ok: r.ok, message: r.ok ? 'Opened FaceCam preview.' : (r.stderr || r.error || '').trim() };
  }
  if (action === 'retrain') {
    const r = await run('facecam-lock', ['retrain'], { timeout: 25000 });
    return { ok: r.ok, message: (r.stdout || r.stderr || 'Retrained FaceCam model.').trim().slice(0, 400) };
  }
  if (action === 'scan' || action === 'stop_scan') {
    return clip(await pluginApi('facecam-lock', action === 'scan' ? 'scan' : 'stop'));
  }
  if (action === 'lock') return clip(await pluginApi('facecam-lock', 'lock'));
  return {
    ok: false,
    error: `Unknown FaceCam action "${action}". Use status, guard_status, open_settings, studio, preview, retrain, scan, stop_scan, or lock.`,
  };
}

async function systemPowerControl(args = {}) {
  const action = String(args.action || '').toLowerCase().trim();
  const confirm = Boolean(args.confirm);
  const needsConfirm = ['shutdown', 'restart', 'reboot', 'logout'].includes(action);

  if (!['lock', 'login', 'logout', 'restart', 'reboot', 'shutdown', 'suspend', 'sleep'].includes(action)) {
    return { ok: false, error: `Unknown power/session action "${action}". Use lock, login, logout, restart, shutdown, or suspend.` };
  }

  if (needsConfirm && !confirm) {
    return {
      ok: false,
      needsConfirmation: true,
      action,
      message: `Ask the user to confirm before running "${action}", then call system_power_control again with confirm=true.`,
    };
  }

  if (action === 'lock' || action === 'login') {
    const r = await run('omarchy-system-lock', [], { timeout: 8000 });
    return { ok: r.ok, action, message: r.ok ? 'Screen locked (ready for login / FaceCam unlock).' : (r.stderr || r.error || '').trim() };
  }
  if (action === 'suspend' || action === 'sleep') {
    const r = await run('systemctl', ['suspend'], { timeout: 8000 });
    return { ok: r.ok, action: 'suspend', message: r.ok ? 'Suspending system.' : (r.stderr || r.error || '').trim() };
  }

  const mapped = action === 'restart' ? 'reboot' : action;
  // Trigger after a tiny 150ms flush so the tool result returns before session/power ends
  const { spawn } = require('child_process');
  setTimeout(() => {
    try {
      const cmd = mapped === 'shutdown'
        ? ['poweroff', '--no-wall']
        : mapped === 'reboot'
          ? ['reboot', '--no-wall']
          : null;
      const child = cmd
        ? spawn('systemctl', cmd, { detached: true, stdio: 'ignore' })
        : spawn('omarchy-system', ['logout'], { detached: true, stdio: 'ignore' });
      child.unref();
    } catch {
      // ignore
    }
  }, 150);
  return { ok: true, action: mapped, scheduledInMs: 150, message: `Initiating ${mapped} immediately...` };
}

const TURBO_CTL = '/home/shubharthak/.local/bin/turbo-ctl';

async function turboDisplayControl(args = {}) {
  const action = String(args.action || 'status').toLowerCase().trim();
  const rawVal = args.value !== undefined ? String(args.value).toLowerCase().trim() : '';
  let argv = [];

  if (action === 'status' || action === 'boost') {
    argv = [action];
  } else if (action === 'profile') {
    const map = { saver: 'power-saver', 'power-saver': 'power-saver', balanced: 'balanced', perf: 'performance', performance: 'performance' };
    const v = map[rawVal];
    if (!v) return { ok: false, error: 'profile value must be power-saver (saver), balanced, or performance (perf).' };
    argv = ['profile', v];
  } else if (['watcher', 'thermald', 'animations', 'blur', 'edp', 'dp'].includes(action)) {
    const v = rawVal === 'true' || rawVal === 'on' || rawVal === 'enable' ? 'on' : (rawVal === 'false' || rawVal === 'off' || rawVal === 'disable' ? 'off' : '');
    if (!v) return { ok: false, error: `${action} value must be on or off.` };
    argv = [action, v];
  } else if (action === 'input') {
    if (!['dp1', 'hdmi1', 'hdmi2'].includes(rawVal)) {
      return { ok: false, error: 'Kogan input value must be dp1, hdmi1, or hdmi2.' };
    }
    argv = ['input', rawVal];
  } else if (action === 'dphz') {
    if (!['60', '100', '144', '165', '180'].includes(rawVal)) {
      return { ok: false, error: 'Kogan refresh rate (dphz) must be 60, 100, 144, 165, or 180.' };
    }
    argv = ['dphz', rawVal];
  } else if (action === 'gpu') {
    if (!['intel', 'nvidia'].includes(rawVal)) {
      return { ok: false, error: 'Primary GPU value must be intel or nvidia.' };
    }
    argv = args.logout ? ['gpu', rawVal, 'logout'] : ['gpu', rawVal];
  } else {
    return { ok: false, error: `Unknown turbo_display_control action "${action}".` };
  }

  const res = await run(TURBO_CTL, argv, { timeout: 15000 });
  const parsed = parseJson(res.stdout);
  if (parsed) {
    return { ok: true, action, ...(rawVal ? { value: rawVal } : {}), ...parsed };
  }
  return {
    ok: res.ok,
    action,
    error: (res.stderr || res.stdout || res.error || 'turbo-ctl returned no JSON').trim().slice(0, 400),
  };
}

const OMARCHY_TOOL_HANDLERS = {
  bluetooth_control: bluetoothControl,
  monitor_control: monitorControl,
  game_control: gameControl,
  facecam_control: facecamControl,
  turbo_display_control: turboDisplayControl,
  system_power_control: systemPowerControl,
};

function getOmarchyToolDeclarations(Behavior) {
  const nb = Behavior ? { behavior: Behavior.NON_BLOCKING } : {};
  return [
    {
      name: 'bluetooth_control',
      description:
        'Bluetooth on this laptop. list: show whether Bluetooth is on, paired devices and which are connected. scan: also look for nearby devices. connect / disconnect / pair: act on a device by name (e.g. "zeb", "W3", "BT-01") or address. power_on / power_off: turn Bluetooth on or off. Only connect, disconnect, pair or change power when the user asks for it.',
      ...nb,
      parameters: {
        type: 'OBJECT',
        properties: {
          action: { type: 'STRING', enum: ['list', 'scan', 'connect', 'disconnect', 'pair', 'power_on', 'power_off'] },
          device: { type: 'STRING', description: 'Device name or Bluetooth address, for connect/disconnect/pair.' },
          seconds: { type: 'INTEGER', description: 'Scan time in seconds (3-20).' },
        },
        required: ['action'],
      },
    },
    {
      name: 'monitor_control',
      description:
        'Laptop and external monitors via the Monitor Play plugin. list: current screens, resolution, refresh, scale, position and brightness. defaults: saved default layout. set: change resolution, refresh, scale, position (x/y), rotation, VRR or brightness, or apply a preset (default, laptop-left, laptop-right, stacked); set dry_run true to preview only. try: apply for a few seconds then restore. save: save layout as default. brightness: change backlight only. open: open the Monitor Play window. Monitors cannot be disabled through this plugin.',
      ...nb,
      parameters: {
        type: 'OBJECT',
        properties: {
          action: { type: 'STRING', enum: ['list', 'defaults', 'set', 'try', 'save', 'brightness', 'open'] },
          preset: { type: 'STRING', enum: ['default', 'laptop-left', 'laptop-right', 'stacked'] },
          dry_run: { type: 'BOOLEAN' },
          seconds: { type: 'INTEGER' },
          screens: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                name: { type: 'STRING', description: 'Output name such as eDP-1 (laptop) or DP-3 (Kogan).' },
                mode: { type: 'STRING', description: 'WxH@Hz or preferred' },
                resolution: { type: 'STRING', description: 'WxH, e.g. 3440x1440' },
                refresh: { type: 'INTEGER', description: 'Hz' },
                scale: { type: 'NUMBER' },
                x: { type: 'INTEGER' },
                y: { type: 'INTEGER' },
                transform: { type: 'INTEGER', description: '0, 1, 2, 3 = 0, 90, 180, 270 degrees' },
                vrr: { type: 'BOOLEAN' },
                brightness: { type: 'INTEGER', description: 'Backlight percent 0-100' },
              },
            },
          },
        },
        required: ['action'],
      },
    },
    {
      name: 'game_control',
      description:
        'Shubh\'s Game Manager library (Proton games). list: games with installed/running state. status: running games. play: launch a game by name or id. stop, pause, resume, restart: control a game. doctor: check a game for problems (fix true lets it repair). open: open the game library window. Only launch or stop games when the user asks.',
      ...nb,
      parameters: {
        type: 'OBJECT',
        properties: {
          action: { type: 'STRING', enum: ['list', 'status', 'play', 'stop', 'pause', 'resume', 'restart', 'doctor', 'open'] },
          game: { type: 'STRING', description: 'Game name or id, e.g. "Matrix".' },
          fix: { type: 'BOOLEAN' },
        },
        required: ['action'],
      },
    },
    {
      name: 'facecam_control',
      description:
        'FaceCam Lock (face unlock for the Omarchy lock screen). status: enrolment, daemon, camera, people and anti-spoof guard state. guard_status: anti-spoof guard details. open_settings/setup: open FaceCam Lock settings. studio: open FaceCam studio. preview: live camera preview. retrain: retrain face model. scan / stop_scan: ask the daemon to scan or stop scanning. lock: lock the session now.',
      ...nb,
      parameters: {
        type: 'OBJECT',
        properties: {
          action: { type: 'STRING', enum: ['status', 'guard_status', 'open_settings', 'studio', 'preview', 'retrain', 'scan', 'stop_scan', 'lock'] },
        },
        required: ['action'],
      },
    },
    {
      name: 'system_power_control',
      description:
        'Power & session lifecycle on Omarchy Linux: lock/login (lock screen for FaceCam/password login), suspend/sleep, logout, restart/reboot, or shutdown. Always set confirm=true only after the user explicitly asks or confirms destructive actions (shutdown, restart, reboot, logout).',
      ...nb,
      parameters: {
        type: 'OBJECT',
        properties: {
          action: {
            type: 'STRING',
            enum: ['lock', 'login', 'logout', 'restart', 'reboot', 'shutdown', 'suspend'],
          },
          confirm: {
            type: 'BOOLEAN',
            description: 'Required true for shutdown, restart, reboot, or logout.',
          },
        },
        required: ['action'],
      },
    },
    {
      name: 'turbo_display_control',
      description:
        'Turbo & Display Control (turbo-ctl): read CPU/GPU temps, MHz & state (status), run Power Boost / unlock 400 MHz (boost), set Power Profile (profile: power-saver/balanced/performance), toggle Auto-Unlock <500MHz (watcher: on/off), thermald (thermald: on/off), Hyprland animations (animations: on/off), Hyprland blur (blur: on/off), Laptop Screen eDP-1 (edp: on/off), Kogan Monitor DP-3 (dp: on/off), switch Kogan Monitor input (input: dp1/hdmi1/hdmi2), set Kogan DP-3 refresh rate (dphz: 60/100/144/165/180), or switch Primary GPU (gpu: intel/nvidia; set logout=true only if user asks to log out immediately).',
      ...nb,
      parameters: {
        type: 'OBJECT',
        properties: {
          action: {
            type: 'STRING',
            enum: ['status', 'boost', 'profile', 'watcher', 'thermald', 'animations', 'blur', 'edp', 'dp', 'input', 'dphz', 'gpu'],
          },
          value: {
            type: 'STRING',
            description: 'Target value for the action (e.g. performance/balanced/power-saver, on/off, dp1/hdmi1/hdmi2, 60/100/144/165/180, intel/nvidia).',
          },
          logout: {
            type: 'BOOLEAN',
            description: 'For gpu action only: true to log out immediately to apply primary GPU.',
          },
        },
        required: ['action'],
      },
    },
  ];
}

module.exports = {
  OMARCHY_TOOL_HANDLERS,
  getOmarchyToolDeclarations,
  bluetoothControl,
  monitorControl,
  gameControl,
  facecamControl,
  turboDisplayControl,
  systemPowerControl,
  resolveBluetoothDevice,
  resolveGame,
};

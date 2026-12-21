/**
 * Jev-Style Structured GUI Perception & Fast OS Dispatch
 * Combines:
 *  1. Hyprland open window tree (`hyprctl clients -j` + `activewindow -j`)
 *  2. AT-SPI 2.0 accessibility element tree (`atspi_probe.py`)
 *  3. Optional Chromium CDP interactive DOM elements (loopback `:9222`)
 *  4. Deterministic Jev ID click/type & safe fast OS actions (app launch, focus, workspace, URL, clipboard)
 */

const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { WebSocket } = require('ws');
const {
  abortableSleep,
  getActiveMonitor,
  moveCursor,
  resolveWaylandEnv,
  typeUnicodeText,
  waylandExec,
} = require('./computer-use');

const execFileAsync = promisify(execFile);
const ATSPI_SCRIPT = path.join(__dirname, 'atspi_probe.py');

async function getWindowContext() {
  let active = { app: '', title: '', workspace: '', pid: null, at: null, size: null };
  let clients = [];
  try {
    const { stdout } = await waylandExec('hyprctl', ['activewindow', '-j'], { timeout: 1500 });
    const win = JSON.parse(stdout || '{}');
    active = {
      title: String(win.title || ''),
      app: String(win.class || win.initialClass || ''),
      workspace: win.workspace?.name || String(win.workspace?.id || ''),
      pid: typeof win.pid === 'number' ? win.pid : null,
      at: Array.isArray(win.at) ? win.at : null,
      size: Array.isArray(win.size) ? win.size : null,
    };
  } catch {
    // Ignore non-Hyprland
  }

  try {
    const { stdout } = await waylandExec('hyprctl', ['clients', '-j'], { timeout: 1800 });
    const list = JSON.parse(stdout || '[]');
    if (Array.isArray(list)) {
      clients = list
        .filter((c) => c.mapped && !c.hidden)
        .slice(0, 14)
        .map((c) => ({
          address: String(c.address || ''),
          app: String(c.class || c.initialClass || ''),
          title: String(c.title || '').slice(0, 70),
          workspace: c.workspace?.name || String(c.workspace?.id || ''),
          pid: c.pid || null,
          focused: Boolean(c.focusHistoryID === 0),
        }));
    }
  } catch {
    // Ignore
  }

  return { active, clients };
}

async function discoverAtspiElements(targetPid = null) {
  try {
    const args = [ATSPI_SCRIPT];
    if (targetPid) args.push(String(targetPid));
    const { stdout } = await execFileAsync('python3', args, {
      timeout: 900,
      maxBuffer: 2 * 1024 * 1024,
      env: resolveWaylandEnv(),
    });
    const parsed = JSON.parse(stdout || '{}');
    if (!parsed.ok || !Array.isArray(parsed.elements)) return [];
    return parsed.elements.map((el) => ({
      source: 'atspi',
      role: String(el.role || 'widget'),
      name: String(el.name || ''),
      gx: Number(el.gx),
      gy: Number(el.gy),
      w: Number(el.w || 0),
      h: Number(el.h || 0),
      focused: Boolean(el.focused),
    }));
  } catch {
    return [];
  }
}

async function discoverCdpElements(activeWin = null, port = 9222) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(260),
    });
    if (!res.ok) return [];
    const tabs = await res.json();
    const pageTab = Array.isArray(tabs)
      ? tabs.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      : null;
    if (!pageTab) return [];

    const expr = `(() => {
      const sel = 'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="menuitem"],[role="tab"],[contenteditable="true"]';
      const nodes = Array.from(document.querySelectorAll(sel));
      const out = [];
      for (const el of nodes) {
        if (out.length >= 45) break;
        const r = el.getBoundingClientRect();
        if (r.width < 6 || r.height < 6 || r.bottom < 0 || r.top > window.innerHeight) continue;
        const style = getComputedStyle(el);
        if (style.visibility === 'hidden' || style.display === 'none') continue;
        const label = (el.getAttribute('aria-label') || el.innerText || el.placeholder || el.value || el.title || '').trim().replace(/\\s+/g, ' ').slice(0, 75);
        if (!label) continue;
        out.push({
          role: (el.getAttribute('role') || el.tagName || 'element').toLowerCase(),
          name: label,
          vx: Math.round(r.left + r.width / 2),
          vy: Math.round(r.top + r.height / 2),
          w: Math.round(r.width),
          h: Math.round(r.height)
        });
      }
      return out;
    })()`;

    const domItems = await new Promise((resolve) => {
      const ws = new WebSocket(pageTab.webSocketDebuggerUrl);
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        resolve([]);
      }, 450);
      ws.on('error', () => {
        clearTimeout(timer);
        resolve([]);
      });
      ws.on('open', () => {
        ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } }));
      });
      ws.on('message', (data) => {
        try {
          const msg = JSON.parse(data.toString());
          if (msg.id === 1) {
            clearTimeout(timer);
            try { ws.close(); } catch {}
            resolve(Array.isArray(msg.result?.result?.value) ? msg.result.result.value : []);
          }
        } catch {
          clearTimeout(timer);
          resolve([]);
        }
      });
    });

    const offsetX = Array.isArray(activeWin?.at) ? Number(activeWin.at[0]) || 0 : 0;
    const offsetY = Array.isArray(activeWin?.at) ? Number(activeWin.at[1]) || 0 : 0;
    return domItems.map((d) => ({
      source: 'cdp',
      role: String(d.role || 'dom'),
      name: String(d.name || ''),
      gx: offsetX + Number(d.vx),
      gy: offsetY + Number(d.vy) + 72, // rough browser chrome offset only when activeWin top matches
      w: Number(d.w || 0),
      h: Number(d.h || 0),
      focused: false,
    }));
  } catch {
    return [];
  }
}

/**
 * Collect Jev-style structured perception snapshot (monitor, open windows, AX/CDP element table).
 */
async function captureJevPerception(monitorOverride = null) {
  const { monitor, monitors } = monitorOverride
    ? { monitor: monitorOverride, monitors: [monitorOverride] }
    : await getActiveMonitor();

  const winCtx = await getWindowContext();
  const isBrowser = /chrom|brave|firefox|zen|vivaldi|edge|librewolf/i.test(winCtx.active.app || '');

  const [atspiList, cdpList] = await Promise.all([
    discoverAtspiElements(winCtx.active.pid),
    isBrowser ? discoverCdpElements(winCtx.active) : Promise.resolve([]),
  ]);

  const rawMerged = [...atspiList, ...cdpList];
  const deduped = [];
  const seen = new Set();
  for (const el of rawMerged) {
    if (!Number.isFinite(el.gx) || !Number.isFinite(el.gy)) continue;
    const key = `${el.role}:${el.name}:${Math.round(el.gx / 12)}:${Math.round(el.gy / 12)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const normX = Math.max(0, Math.min(999, Math.round(((el.gx - monitor.x) / Math.max(1, monitor.logicalWidth)) * 1000)));
    const normY = Math.max(0, Math.min(999, Math.round(((el.gy - monitor.y) / Math.max(1, monitor.logicalHeight)) * 1000)));
    deduped.push({
      id: `J${deduped.length + 1}`,
      ...el,
      normX,
      normY,
    });
    if (deduped.length >= 45) break;
  }

  const elementsMap = new Map();
  for (const el of deduped) {
    elementsMap.set(el.id, el);
  }

  return {
    monitor,
    monitors,
    activeWindow: winCtx.active,
    windows: winCtx.clients,
    elements: deduped,
    elementsMap,
  };
}

function formatJevPromptContext(goal, perception, note = '') {
  const { monitor, activeWindow, windows, elements } = perception;
  const lines = [
    `Goal: ${goal}`,
    `Monitor: ${monitor.name} (${monitor.logicalWidth}x${monitor.logicalHeight}, workspace ${monitor.activeWorkspace || '1'})`,
  ];
  if (activeWindow.app || activeWindow.title) {
    lines.push(`Focused Window: ${activeWindow.app} — ${activeWindow.title}`);
  }
  if (windows.length > 0) {
    const summary = windows
      .slice(0, 8)
      .map((w) => `[ws ${w.workspace}] ${w.app}: "${w.title}"`)
      .join(' | ');
    lines.push(`Open Windows: ${summary}`);
  }
  if (elements.length > 0) {
    lines.push('Jev Interactive Elements (prefer jev_click / jev_type by ID when an item matches cleanly):');
    for (const el of elements.slice(0, 35)) {
      lines.push(`  ${el.id} [${el.source}/${el.role}] "${el.name}" @(${el.normX},${el.normY})`);
    }
  }
  if (note) {
    lines.push(`Resume Note: ${note}`);
  }
  return lines.join('\n');
}

async function executeJevAction(fname, args = {}, elementsMap, monitor, monitors, signal) {
  const eid = String(args.element_id || '').trim().toUpperCase();
  const target = elementsMap?.get(eid);
  if (!target) {
    throw new Error(`Unknown Jev element_id "${eid}" in current frame; inspect screenshot or pick an active J# ID.`);
  }

  await moveCursor(target.gx, target.gy, monitor, monitors);
  await abortableSleep(55, signal);

  if (fname === 'jev_click') {
    const btn = String(args.button || 'left').toLowerCase();
    const code = btn === 'right' ? '0xC1' : btn === 'middle' ? '0xC2' : '0xC0';
    if (args.double_click) {
      await waylandExec('ydotool', ['click', '-d', '35', '-r', '2', '0xC0'], { timeout: 3000 });
    } else {
      await waylandExec('ydotool', ['click', code], { timeout: 3000 });
    }
    return {
      status: 'ok',
      element_id: eid,
      target: target.name,
      source: target.source,
      x: target.gx,
      y: target.gy,
    };
  }

  if (fname === 'jev_type') {
    await waylandExec('ydotool', ['click', '0xC0'], { timeout: 2500 });
    await abortableSleep(70, signal);
    await typeUnicodeText(args.text ?? '');
    if (args.press_enter) {
      await abortableSleep(40, signal);
      await waylandExec('ydotool', ['key', '28:1', '28:0'], { timeout: 2500 });
    }
    return {
      status: 'ok',
      element_id: eid,
      target: target.name,
      length: String(args.text ?? '').length,
    };
  }

  throw new Error(`Unsupported Jev action: ${fname}`);
}

async function hyprLuaDispatch(luaExpr, legacyArgs = null) {
  try {
    const { stdout } = await waylandExec('hyprctl', ['eval', luaExpr], { timeout: 3000 });
    const out = String(stdout || '').trim();
    if (!out || out === 'ok' || out.startsWith('ok')) return;
    throw new Error(out);
  } catch (err) {
    if (legacyArgs) {
      await waylandExec('hyprctl', ['dispatch', ...legacyArgs], { timeout: 3000 });
      return;
    }
    throw err;
  }
}

async function executeOsFastAction(args = {}, signal) {
  const action = String(args.action || '').trim().toLowerCase();
  const target = String(args.target || '').trim();
  if (!target && action !== 'clipboard_read') {
    throw new Error(`Missing target for os_fast_action(${action})`);
  }

  if (action === 'launch_app') {
    await hyprLuaDispatch(
      `return hl.dispatch(hl.dsp.exec_cmd(${JSON.stringify(target)}))`,
      ['exec', target]
    );
    await abortableSleep(650, signal);
    return { status: 'ok', action, launched: target };
  }

  if (action === 'focus_window') {
    const { clients } = await getWindowContext();
    const q = target.toLowerCase();
    const match = clients.find(
      (c) =>
        c.address.toLowerCase() === q ||
        c.app.toLowerCase().includes(q) ||
        c.title.toLowerCase().includes(q)
    );
    if (!match) {
      throw new Error(`No open window matching "${target}"`);
    }
    await hyprLuaDispatch(
      `return hl.dispatch(hl.dsp.focus({ window = ${JSON.stringify(`address:${match.address}`)} }))`,
      ['focuswindow', `address:${match.address}`]
    );
    await abortableSleep(250, signal);
    return { status: 'ok', action, focused: `${match.app} (${match.title})` };
  }

  if (action === 'switch_workspace') {
    await hyprLuaDispatch(
      `return hl.dispatch(hl.dsp.focus({ workspace = ${JSON.stringify(target)} }))`,
      ['workspace', target]
    );
    await abortableSleep(250, signal);
    return { status: 'ok', action, workspace: target };
  }

  if (action === 'open_url') {
    const cleanUrl = /^https?:\/\//i.test(target) ? target : `https://${target}`;
    await waylandExec('xdg-open', [cleanUrl], { timeout: 4000 });
    await abortableSleep(850, signal);
    return { status: 'ok', action, url: cleanUrl };
  }

  if (action === 'set_clipboard') {
    await new Promise((resolve, reject) => {
      const proc = execFile('wl-copy', [], { timeout: 3000, env: resolveWaylandEnv() }, (err) => {
        if (err) reject(err);
        else resolve();
      });
      proc.stdin.write(target);
      proc.stdin.end();
    });
    return { status: 'ok', action, length: target.length };
  }

  throw new Error(`Unsupported os_fast_action: ${action}`);
}

module.exports = {
  captureJevPerception,
  formatJevPromptContext,
  executeJevAction,
  executeOsFastAction,
  getWindowContext,
  discoverAtspiElements,
  discoverCdpElements,
};

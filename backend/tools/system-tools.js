/**
 * System Telemetry & Python 3 Interpreter Tools
 * - get_system_status: battery, CPU, RAM, disk, audio devices, active window
 * - run_python: bounded local python3 execution
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { getActiveMonitor, getActiveWindowInfo } = require('../computer-use');

const execFileAsync = promisify(execFile);

function readTrimmed(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return null;
  }
}

function readBatteryInfo() {
  const base = '/sys/class/power_supply';
  const batteries = [];
  let acOnline = null;
  try {
    const entries = fs.readdirSync(base);
    for (const name of entries) {
      const dir = path.join(base, name);
      const type = readTrimmed(path.join(dir, 'type'));
      if (type === 'Battery' || name.startsWith('BAT')) {
        const capacity = Number(readTrimmed(path.join(dir, 'capacity')));
        const status = readTrimmed(path.join(dir, 'status')) || 'Unknown';
        const powerUw = Number(readTrimmed(path.join(dir, 'power_now')));
        const energyNowUwh = Number(readTrimmed(path.join(dir, 'energy_now')));
        const energyFullUwh = Number(readTrimmed(path.join(dir, 'energy_full')));
        const item = {
          name,
          capacityPct: Number.isFinite(capacity) ? capacity : null,
          status,
        };
        if (Number.isFinite(powerUw) && powerUw > 0) {
          item.powerWatts = Number((powerUw / 1e6).toFixed(2));
        }
        if (Number.isFinite(energyNowUwh) && Number.isFinite(energyFullUwh) && energyFullUwh > 0) {
          item.healthPct = Number(
            ((energyFullUwh / Number(readTrimmed(path.join(dir, 'energy_full_design')) || energyFullUwh)) * 100).toFixed(1)
          );
        }
        batteries.push(item);
      } else if (type === 'Mains' || name.startsWith('AC') || name.startsWith('ADP')) {
        const online = readTrimmed(path.join(dir, 'online'));
        if (online !== null) acOnline = online === '1';
      }
    }
  } catch {
    // No sysfs power_supply
  }
  return { batteries, acOnline };
}

function readMemAvailableGb() {
  const meminfo = readTrimmed('/proc/meminfo');
  if (meminfo) {
    const m = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m);
    if (m) return Number((Number(m[1]) / (1024 * 1024)).toFixed(2));
  }
  return Number((os.freemem() / (1024 * 1024 * 1024)).toFixed(2));
}

async function readSystemStatus(section = 'all') {
  const want = String(section || 'all').toLowerCase();
  const out = { ok: true, section: want };

  if (want === 'all' || want === 'battery') {
    out.battery = readBatteryInfo();
  }
  if (want === 'all' || want === 'cpu' || want === 'memory') {
    const totalGb = Number((os.totalmem() / (1024 * 1024 * 1024)).toFixed(2));
    const availGb = readMemAvailableGb();
    out.cpu = {
      cores: os.cpus().length,
      loadAvg1m: Number(os.loadavg()[0].toFixed(2)),
      loadAvg5m: Number(os.loadavg()[1].toFixed(2)),
    };
    out.memory = {
      totalGb,
      availableGb: availGb,
      usedGb: Number((totalGb - availGb).toFixed(2)),
      usedPct: Number((((totalGb - availGb) / totalGb) * 100).toFixed(1)),
    };
  }
  if (want === 'all' || want === 'disk') {
    try {
      const { stdout } = await execFileAsync('df', ['-h', '/'], { timeout: 2500 });
      const line = stdout.trim().split('\n')[1] || '';
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 5) {
        out.diskRoot = { size: parts[1], used: parts[2], available: parts[3], usedPct: parts[4] };
      }
    } catch {}
  }
  if (want === 'all' || want === 'audio') {
    try {
      const [sinkRes, srcRes, volRes] = await Promise.all([
        execFileAsync('pactl', ['get-default-sink'], { timeout: 2000 }).catch(() => ({ stdout: '' })),
        execFileAsync('pactl', ['get-default-source'], { timeout: 2000 }).catch(() => ({ stdout: '' })),
        execFileAsync('wpctl', ['get-volume', '@DEFAULT_AUDIO_SINK@'], { timeout: 2000 }).catch(() => ({ stdout: '' })),
      ]);
      out.audio = {
        defaultSink: sinkRes.stdout.trim() || null,
        defaultSource: srcRes.stdout.trim() || null,
        volume: volRes.stdout.trim() || null,
      };
    } catch {}
  }
  if (want === 'all' || want === 'window') {
    try {
      const [win, mon] = await Promise.all([getActiveWindowInfo(), getActiveMonitor()]);
      out.window = win || null;
      out.monitor = mon?.monitor?.name || null;
    } catch {}
  }
  return out;
}

async function executePython(code, timeoutMs = 10000) {
  const script = String(code || '');
  if (!script.trim()) {
    return { ok: false, exitCode: 1, stdout: '', stderr: 'No Python code provided', durationMs: 0 };
  }
  const timeout = Math.min(25000, Math.max(500, Number(timeoutMs) || 10000));
  const started = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync('python3', ['-c', script], {
      timeout,
      maxBuffer: 256 * 1024,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
    return {
      ok: true,
      exitCode: 0,
      stdout: String(stdout || '').slice(0, 4000),
      stderr: String(stderr || '').slice(0, 2000),
      durationMs: Date.now() - started,
    };
  } catch (err) {
    return {
      ok: false,
      exitCode: typeof err.code === 'number' ? err.code : 1,
      stdout: String(err.stdout || '').slice(0, 4000),
      stderr: String(err.stderr || err.message || 'Python execution failed').slice(0, 2000),
      timedOut: Boolean(err.killed),
      durationMs: Date.now() - started,
    };
  }
}

function getSystemToolDeclarations(Behavior) {
  return [
    {
      name: 'get_system_status',
      description:
        'Fast local system status check: battery percentage/charging/AC status, CPU load, RAM usage, root disk space, default audio devices/volume, and active window/monitor.',
      behavior: Behavior.NON_BLOCKING,
      parameters: {
        type: 'OBJECT',
        properties: {
          section: {
            type: 'STRING',
            enum: ['all', 'battery', 'cpu', 'memory', 'disk', 'audio', 'window'],
            description: 'Which telemetry section to read (defaults to all).',
          },
        },
      },
    },
    {
      name: 'run_python',
      description:
        'Execute Python 3 code locally and return stdout, stderr, and exitCode. Use for math, calculations, date/time, conversions, file/JSON/text inspection, or quick scripts instead of GUI automation.',
      behavior: Behavior.NON_BLOCKING,
      parameters: {
        type: 'OBJECT',
        properties: {
          code: { type: 'STRING', description: 'Python 3 code to run via python3 -c.' },
          timeoutMs: { type: 'NUMBER', description: 'Optional timeout in milliseconds (500 to 25000, default 10000).' },
        },
        required: ['code'],
      },
    },
  ];
}

module.exports = {
  getSystemToolDeclarations,
  readSystemStatus,
  executePython,
};

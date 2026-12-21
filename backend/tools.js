/**
 * Apsara Automation-Only Toolkit
 * Exposes ONLY desktop Graph/Computer Use automation, Take Control handoff,
 * and screen/monitor inspection to Gemini Live voice sessions.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { Behavior } = require('@google/genai');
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
          item.healthPct = Number(((energyFullUwh / Number(readTrimmed(path.join(dir, 'energy_full_design')) || energyFullUwh)) * 100).toFixed(1));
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
const {
  captureScreenshot,
  captureThumbnailBase64,
  getActiveMonitor,
  getActiveWindowInfo,
  switchDesktopMonitor,
} = require('./computer-use');
const { OMARCHY_TOOL_HANDLERS, getOmarchyToolDeclarations } = require('./omarchy-tools');
const { memoryManager, reminderManager } = require('./memory-reminders');

function getToolDeclarations() {
  return [
    {
      functionDeclarations: [
        {
          name: 'run_computer_task',
          description:
            'Launch the autonomous Gemini 4 Stateful Graph automation agent (OS shortcuts + Jev AX/DOM + Computer Use) on the desktop in the background.',
          behavior: Behavior.NON_BLOCKING,
          parameters: {
            type: 'OBJECT',
            properties: {
              goal: {
                type: 'STRING',
                description: 'Clear, explicit description of what to accomplish on the desktop.',
              },
            },
            required: ['goal'],
          },
        },
        {
          name: 'stop_computer_task',
          description: 'Stop the currently running desktop automation task immediately.',
          behavior: Behavior.NON_BLOCKING,
          parameters: {
            type: 'OBJECT',
            properties: {
              reason: { type: 'STRING' },
            },
          },
        },
        {
          name: 'get_automation_status',
          description:
            'Read the live progress, current graph node, working model, and recent steps of the running or last desktop automation task.',
          behavior: Behavior.NON_BLOCKING,
          parameters: {
            type: 'OBJECT',
            properties: {},
          },
        },
        {
          name: 'take_control',
          description:
            'Pause automation in Take Control mode so the user can manually click, type, log in, or solve a CAPTCHA, while keeping the task checkpointed for Hand Back.',
          behavior: Behavior.NON_BLOCKING,
          parameters: {
            type: 'OBJECT',
            properties: {
              reason: { type: 'STRING' },
            },
          },
        },
        {
          name: 'hand_back_control',
          description: 'Resume a paused Take Control automation task from the updated screen state.',
          behavior: Behavior.NON_BLOCKING,
          parameters: {
            type: 'OBJECT',
            properties: {
              note: { type: 'STRING' },
            },
          },
        },
        {
          name: 'inspect_screen',
          description: 'Capture and inspect the current desktop screen without clicking or modifying anything.',
          behavior: Behavior.NON_BLOCKING,
          parameters: {
            type: 'OBJECT',
            properties: {
              question: { type: 'STRING' },
            },
          },
        },
        {
          name: 'switch_monitor',
          description: 'List active monitors or switch focus to another monitor output.',
          behavior: Behavior.NON_BLOCKING,
          parameters: {
            type: 'OBJECT',
            properties: {
              output: { type: 'STRING', description: 'Optional monitor name such as eDP-1 or DP-1.' },
            },
          },
        },
        {
          name: 'bye',
          description:
            'End the voice session and hide the Apsara overlay cleanly when the user says goodbye, stop listening, or close.',
          behavior: Behavior.NON_BLOCKING,
          parameters: {
            type: 'OBJECT',
            properties: {
              farewell: { type: 'STRING' },
            },
          },
        },
        {
          name: 'control_widget_ui',
          description:
            'Control Apsara own widget UI/UX overlay: minimize to a tiny corner orb (so the user sees the screen unobstructed while tasks run), restore from minimized, open/close settings drawer, show/hide automation card, show/hide/clear transcript, show/hide text bar, mute/unmute mic, or close the widget.',
          behavior: Behavior.NON_BLOCKING,
          parameters: {
            type: 'OBJECT',
            properties: {
              action: {
                type: 'STRING',
                enum: [
                  'minimize',
                  'restore',
                  'normal_mode',
                  'open_settings',
                  'close_settings',
                  'toggle_settings',
                  'show_automation',
                  'hide_automation',
                  'switch_to_agent_window',
                  'close_agent_window',
                  'show_preview',
                  'hide_preview',
                  'show_transcript',
                  'hide_transcript',
                  'expand_transcript',
                  'compact_transcript',
                  'clear_transcript',
                  'show_text_bar',
                  'hide_text_bar',
                  'mute_mic',
                  'unmute_mic',
                  'close',
                ],
              },
            },
            required: ['action'],
          },
        },
        {
          name: 'control_apsara_settings',
          description:
            'Read or change Apsara own settings: voice, liveModel, cuModel (working model), thinkingLevel, vadMode, speechSpeed (0.75, 1.0, 1.25, 1.5, 1.75, 2.0; supported on gemini-live-1, gemini-live-duplex-1, and gemini-3.1-flash-live-preview), includeThoughts, proactiveAudio, audioDucking, duckVolumePct, wakewordEnabled, wakeGreeting, wakewordSound, or audio devices (listAudioDevices, micName, speakerName). Automatically restarts/reconnects Live or wakeword if a changed setting requires it (unless autoRestart is false).',
          behavior: Behavior.NON_BLOCKING,
          parameters: {
            type: 'OBJECT',
            properties: {
              voice: { type: 'STRING', description: 'Aoede, Kore, Puck, Charon, Fenrir, Leda, Orus, or Zephyr' },
              liveModel: { type: 'STRING' },
              cuModel: { type: 'STRING' },
              thinkingLevel: { type: 'STRING', enum: ['minimal', 'low', 'medium', 'high', 'off'] },
              vadMode: { type: 'STRING', enum: ['auto', 'manual'] },
              speechSpeed: { type: 'STRING', enum: ['0.75', '1.0', '1.25', '1.5', '1.75', '2.0'], description: 'Speaking speed multiplier (0.75x to 2.0x)' },
              includeThoughts: { type: 'BOOLEAN' },
              proactiveAudio: { type: 'BOOLEAN' },
              audioDucking: { type: 'BOOLEAN' },
              duckVolumePct: { type: 'NUMBER', description: '5 to 90 percent' },
              wakewordEnabled: { type: 'BOOLEAN' },
              wakeGreeting: { type: 'BOOLEAN' },
              wakewordSound: { type: 'STRING' },
              micName: { type: 'STRING', description: 'PipeWire source name or partial label' },
              speakerName: { type: 'STRING', description: 'PipeWire sink name or partial label' },
              listAudioDevices: { type: 'BOOLEAN' },
              autoRestart: { type: 'BOOLEAN', description: 'Default true: reconnect Live if a setting needs restart' },
            },
          },
        },
        {
          name: 'restart_apsara',
          description:
            'Restart an Apsara component when requested or after configuration changes: live (reconnect Gemini Live voice), wakeword (restart local Apsara detector), shell (reload Omarchy widget UI), backend (restart gateway service), or all.',
          behavior: Behavior.NON_BLOCKING,
          parameters: {
            type: 'OBJECT',
            properties: {
              target: {
                type: 'STRING',
                enum: ['live', 'wakeword', 'shell', 'backend', 'all'],
              },
            },
            required: ['target'],
          },
        },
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
              code: {
                type: 'STRING',
                description: 'Python 3 code to run via python3 -c.',
              },
              timeoutMs: {
                type: 'NUMBER',
                description: 'Optional timeout in milliseconds (500 to 25000, default 10000).',
              },
            },
            required: ['code'],
          },
        },
        {
          name: 'save_memory',
          description: 'Save a persistent fact, user preference, or feedback across sessions.',
          behavior: Behavior.NON_BLOCKING,
          parameters: {
            type: 'OBJECT',
            properties: {
              name: { type: 'STRING', description: 'Short snake_case memory key' },
              content: { type: 'STRING', description: 'Concise 1-2 sentence fact to remember' },
              type: { type: 'STRING', enum: ['user', 'feedback', 'preference', 'context', 'reference'] },
              pinned: { type: 'BOOLEAN' },
            },
            required: ['name', 'content'],
          },
        },
        {
          name: 'recall_memory',
          description: 'Search persistent memories by query, or list all memories if query is omitted.',
          behavior: Behavior.NON_BLOCKING,
          parameters: {
            type: 'OBJECT',
            properties: {
              query: { type: 'STRING' },
            },
          },
        },
        {
          name: 'forget_memory',
          description: 'Delete a saved memory by name.',
          behavior: Behavior.NON_BLOCKING,
          parameters: {
            type: 'OBJECT',
            properties: {
              name: { type: 'STRING' },
            },
            required: ['name'],
          },
        },
        {
          name: 'create_reminder',
          description: 'Create a scheduled reminder or recurring action (fires desktop notification & voice notice).',
          behavior: Behavior.NON_BLOCKING,
          parameters: {
            type: 'OBJECT',
            properties: {
              name: { type: 'STRING' },
              instructions: { type: 'STRING' },
              recurrence: { type: 'STRING', enum: ['ONCE', 'DAILY', 'WEEKLY', 'MONTHLY'] },
              trigger_in_minutes: { type: 'INTEGER' },
              trigger_at_iso: { type: 'STRING' },
              hour: { type: 'INTEGER' },
              minute: { type: 'INTEGER' },
            },
            required: ['name'],
          },
        },
        {
          name: 'list_reminders',
          description: 'List active scheduled reminders.',
          behavior: Behavior.NON_BLOCKING,
          parameters: {
            type: 'OBJECT',
            properties: {
              include_disabled: { type: 'BOOLEAN' },
            },
          },
        },
        {
          name: 'delete_reminder',
          description: 'Delete a scheduled reminder by id or name.',
          behavior: Behavior.NON_BLOCKING,
          parameters: {
            type: 'OBJECT',
            properties: {
              id: { type: 'STRING' },
              name: { type: 'STRING' },
            },
          },
        },
        ...getOmarchyToolDeclarations(Behavior),
      ],
    },
  ];
}

function createAutomationExecutor({
  runner,
  getCuModel,
  onScreenFrame,
  onPreviewThumb,
  onUiCommand,
  onSettingsChange,
  onRestartTarget,
}) {
  return async function executeTool(fnName, fnArgs = {}) {
    if (fnName === 'run_computer_task') {
      const task = runner.startTask(fnArgs.goal || '', {
        model: typeof getCuModel === 'function' ? getCuModel() : undefined,
      });
      return {
        scheduling: 'WHEN_IDLE',
        result: {
          started: true,
          task_id: task.id,
          thread_id: task.threadId || task.id,
          goal: task.goal,
          cu_model: task.model,
        },
      };
    }

    if (fnName === 'stop_computer_task') {
      const stopped = runner.stopCurrent(fnArgs.reason || 'Stopped by voice command');
      return {
        scheduling: 'INTERRUPT',
        result: { stopped },
      };
    }

    if (fnName === 'get_automation_status') {
      const st = runner.getStatus({ includePreview: false });
      return {
        scheduling: 'WHEN_IDLE',
        result: {
          status: st.status,
          current_node: st.currentNode,
          cu_model: st.cuModel,
          goal: st.goal,
          jev_count: st.jevCount,
          take_control: st.takeControl,
          pending_gate: st.pendingGate ? st.pendingGate.intent : null,
          recent_steps: (st.steps || []).slice(-4).map((s) => ({
            seq: s.seq,
            source: s.source,
            intent: s.intent,
            status: s.status,
          })),
          summary: st.summary || '',
        },
      };
    }

    if (fnName === 'take_control') {
      const ok = runner.takeControl(fnArgs.reason || 'User took manual control by voice');
      return {
        scheduling: 'INTERRUPT',
        result: { take_control: ok },
      };
    }

    if (fnName === 'hand_back_control') {
      const res = runner.handBackControl(fnArgs.note || 'User handed control back by voice');
      return {
        scheduling: 'WHEN_IDLE',
        result: res,
      };
    }

    if (fnName === 'inspect_screen') {
      const { monitor } = await getActiveMonitor();
      const win = await getActiveWindowInfo();
      const png = await captureScreenshot(monitor);
      if (typeof onScreenFrame === 'function') {
        onScreenFrame(png.toString('base64'), 'image/png');
      }
      const thumb = await captureThumbnailBase64(monitor);
      if (thumb && typeof onPreviewThumb === 'function') {
        onPreviewThumb(thumb, monitor.name);
      }
      return {
        scheduling: 'WHEN_IDLE',
        result: {
          monitor: monitor.name,
          size: `${monitor.logicalWidth}x${monitor.logicalHeight}`,
          window: win,
          question: fnArgs.question || '',
        },
      };
    }

    if (fnName === 'switch_monitor') {
      const { monitors } = await getActiveMonitor();
      if (!fnArgs.output) {
        return {
          scheduling: 'WHEN_IDLE',
          result: { monitors: monitors.map((m) => m.name) },
        };
      }
      const target = await switchDesktopMonitor(fnArgs.output);
      return {
        scheduling: 'WHEN_IDLE',
        result: { active_monitor: target.name },
      };
    }

    if (fnName === 'bye') {
      return {
        scheduling: 'WHEN_IDLE',
        result: {
          success: true,
          action: 'bye',
          farewell: fnArgs.farewell || 'Goodbye!',
        },
      };
    }

    if (fnName === 'control_widget_ui') {
      if (typeof onUiCommand === 'function') {
        const res = await onUiCommand(fnArgs || {});
        return { scheduling: 'WHEN_IDLE', result: res };
      }
      return { scheduling: 'WHEN_IDLE', result: { ok: false, error: 'UI control handler unavailable' } };
    }

    if (fnName === 'control_apsara_settings') {
      if (typeof onSettingsChange === 'function') {
        const res = await onSettingsChange(fnArgs || {});
        return { scheduling: 'WHEN_IDLE', result: res };
      }
      return { scheduling: 'WHEN_IDLE', result: { ok: false, error: 'Settings handler unavailable' } };
    }

    if (fnName === 'restart_apsara') {
      if (typeof onRestartTarget === 'function') {
        const res = await onRestartTarget(fnArgs || {});
        return { scheduling: 'WHEN_IDLE', result: res };
      }
      return { scheduling: 'WHEN_IDLE', result: { ok: false, error: 'Restart handler unavailable' } };
    }

    if (fnName === 'get_system_status') {
      const res = await readSystemStatus(fnArgs.section || 'all');
      return { scheduling: 'WHEN_IDLE', result: res };
    }

    if (fnName === 'run_python') {
      const res = await executePython(fnArgs.code, fnArgs.timeoutMs);
      return { scheduling: 'WHEN_IDLE', result: res };
    }

    if (fnName === 'save_memory') {
      return { scheduling: 'WHEN_IDLE', result: memoryManager.save(fnArgs || {}) };
    }
    if (fnName === 'recall_memory') {
      return { scheduling: 'WHEN_IDLE', result: memoryManager.recall(fnArgs || {}) };
    }
    if (fnName === 'forget_memory') {
      return { scheduling: 'WHEN_IDLE', result: memoryManager.forget(fnArgs || {}) };
    }
    if (fnName === 'create_reminder') {
      return { scheduling: 'WHEN_IDLE', result: reminderManager.create(fnArgs || {}) };
    }
    if (fnName === 'list_reminders') {
      return { scheduling: 'WHEN_IDLE', result: reminderManager.list(fnArgs || {}) };
    }
    if (fnName === 'delete_reminder') {
      return { scheduling: 'WHEN_IDLE', result: reminderManager.remove(fnArgs || {}) };
    }

    if (Object.prototype.hasOwnProperty.call(OMARCHY_TOOL_HANDLERS, fnName)) {
      let result;
      try {
        result = await OMARCHY_TOOL_HANDLERS[fnName](fnArgs || {});
      } catch (err) {
        result = { ok: false, error: err.message };
      }
      return { scheduling: 'WHEN_IDLE', result };
    }

    return {
      result: { error: `Unknown automation tool: ${fnName}` },
    };
  };
}

module.exports = {
  getToolDeclarations,
  createAutomationExecutor,
};

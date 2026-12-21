/**
 * Apsara Automation-Only Toolkit
 * Exposes ONLY desktop Graph/Computer Use automation, Take Control handoff,
 * and screen/monitor inspection to Gemini Live voice sessions.
 */

const { Behavior } = require('@google/genai');
const {
  captureScreenshot,
  captureThumbnailBase64,
  getActiveMonitor,
  getActiveWindowInfo,
  switchDesktopMonitor,
} = require('./computer-use');
const { OMARCHY_TOOL_HANDLERS, getOmarchyToolDeclarations } = require('./omarchy-tools');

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
                  'open_settings',
                  'close_settings',
                  'show_automation',
                  'hide_automation',
                  'show_transcript',
                  'hide_transcript',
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
            'Read or change Apsara own settings: voice, liveModel, cuModel (working model), thinkingLevel, vadMode, includeThoughts, proactiveAudio, audioDucking, duckVolumePct, wakewordEnabled, wakeGreeting, wakewordSound, or audio devices (listAudioDevices, micName, speakerName). Automatically restarts/reconnects Live or wakeword if a changed setting requires it (unless autoRestart is false).',
          behavior: Behavior.NON_BLOCKING,
          parameters: {
            type: 'OBJECT',
            properties: {
              voice: { type: 'STRING', description: 'Aoede, Kore, Puck, Charon, Fenrir, Leda, Orus, or Zephyr' },
              liveModel: { type: 'STRING' },
              cuModel: { type: 'STRING' },
              thinkingLevel: { type: 'STRING', enum: ['minimal', 'low', 'medium', 'high', 'off'] },
              vadMode: { type: 'STRING', enum: ['auto', 'manual'] },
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

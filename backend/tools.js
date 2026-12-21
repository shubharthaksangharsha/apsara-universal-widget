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
        ...getOmarchyToolDeclarations(Behavior),
      ],
    },
  ];
}

function createAutomationExecutor({ runner, getCuModel, onScreenFrame, onPreviewThumb }) {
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

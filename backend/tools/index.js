/**
 * Unified Tool Registry & Executor for Apsara Gemini Live Sessions
 * Organized by domain:
 *  - automation-tools.js      (Graph Computer Use, Take Control, Screen/Monitor)
 *  - widget-tools.js          (UI/UX, Settings, Restarts, Bye)
 *  - system-tools.js          (get_system_status, run_python)
 *  - memory-reminder-tools.js (Memory & Reminders)
 *  - ../omarchy-tools.js      (Bluetooth, Monitor Play, Game Manager, FaceCam, Turbo & Display Control)
 */

const { Behavior } = require('@google/genai');
const {
  captureScreenshot,
  captureThumbnailBase64,
  getActiveMonitor,
  getActiveWindowInfo,
  switchDesktopMonitor,
} = require('../computer-use');
const { OMARCHY_TOOL_HANDLERS, getOmarchyToolDeclarations } = require('../omarchy-tools');
const { memoryManager, reminderManager } = require('../memory-reminders');
const { getAutomationToolDeclarations } = require('./automation-tools');
const { getWidgetToolDeclarations } = require('./widget-tools');
const { getSystemToolDeclarations, readSystemStatus, executePython } = require('./system-tools');
const { getMemoryReminderToolDeclarations } = require('./memory-reminder-tools');

function getToolDeclarations() {
  return [
    {
      functionDeclarations: [
        ...getAutomationToolDeclarations(Behavior),
        ...getWidgetToolDeclarations(Behavior),
        ...getSystemToolDeclarations(Behavior),
        ...getMemoryReminderToolDeclarations(Behavior),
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
      return { scheduling: 'INTERRUPT', result: { stopped } };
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
      return { scheduling: 'INTERRUPT', result: { take_control: ok } };
    }

    if (fnName === 'hand_back_control') {
      const res = runner.handBackControl(fnArgs.note || 'User handed control back by voice');
      return { scheduling: 'WHEN_IDLE', result: res };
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
        return { scheduling: 'WHEN_IDLE', result: { monitors: monitors.map((m) => m.name) } };
      }
      const target = await switchDesktopMonitor(fnArgs.output);
      return { scheduling: 'WHEN_IDLE', result: { active_monitor: target.name } };
    }

    if (fnName === 'bye') {
      return {
        scheduling: 'WHEN_IDLE',
        result: { success: true, action: 'bye', farewell: fnArgs.farewell || 'Goodbye!' },
      };
    }

    if (fnName === 'control_widget_ui') {
      if (typeof onUiCommand === 'function') {
        return { scheduling: 'WHEN_IDLE', result: await onUiCommand(fnArgs || {}) };
      }
      return { scheduling: 'WHEN_IDLE', result: { ok: false, error: 'UI control handler unavailable' } };
    }

    if (fnName === 'control_apsara_settings') {
      if (typeof onSettingsChange === 'function') {
        return { scheduling: 'WHEN_IDLE', result: await onSettingsChange(fnArgs || {}) };
      }
      return { scheduling: 'WHEN_IDLE', result: { ok: false, error: 'Settings handler unavailable' } };
    }

    if (fnName === 'restart_apsara') {
      if (typeof onRestartTarget === 'function') {
        return { scheduling: 'WHEN_IDLE', result: await onRestartTarget(fnArgs || {}) };
      }
      return { scheduling: 'WHEN_IDLE', result: { ok: false, error: 'Restart handler unavailable' } };
    }

    if (fnName === 'get_system_status') {
      return { scheduling: 'WHEN_IDLE', result: await readSystemStatus(fnArgs.section || 'all') };
    }

    if (fnName === 'run_python') {
      return { scheduling: 'WHEN_IDLE', result: await executePython(fnArgs.code, fnArgs.timeoutMs) };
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

    return { result: { error: `Unknown automation tool: ${fnName}` } };
  };
}

module.exports = {
  getToolDeclarations,
  createAutomationExecutor,
};

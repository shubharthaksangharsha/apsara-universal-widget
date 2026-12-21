/**
 * Desktop Automation, Screen Inspection & Monitor Tools
 * - run_computer_task, stop_computer_task, get_automation_status
 * - take_control, hand_back_control, inspect_screen, switch_monitor
 */

function getAutomationToolDeclarations(Behavior) {
  return [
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
            description: 'Complete natural-language task goal for the desktop automation agent.',
          },
        },
        required: ['goal'],
      },
    },
    {
      name: 'stop_computer_task',
      description: 'Immediately abort the active desktop automation task.',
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
        'Get the current status, graph node, active model (e.g. 3.5 Flash Lite or escalated Gen-4), and recent steps of the running or latest desktop task.',
      behavior: Behavior.NON_BLOCKING,
      parameters: {
        type: 'OBJECT',
        properties: {},
      },
    },
    {
      name: 'take_control',
      description:
        'Pause the desktop automation agent mid-thread in Take Control mode so the user can manually type, log in, or solve a step.',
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
      description:
        'Resume the paused desktop automation thread from the exact Take Control checkpoint after the user finishes manual actions.',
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
      description:
        'Capture a fresh screenshot of the active Wayland monitor and send it into the Live session so you can describe or inspect what is currently on screen without clicking.',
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
      description: 'List available Hyprland monitors or switch the active target monitor by output name (e.g. DP-3, eDP-1).',
      behavior: Behavior.NON_BLOCKING,
      parameters: {
        type: 'OBJECT',
        properties: {
          output: { type: 'STRING' },
        },
      },
    },
  ];
}

module.exports = {
  getAutomationToolDeclarations,
};

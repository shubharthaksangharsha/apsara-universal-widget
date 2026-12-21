/**
 * Widget UI, Settings, Session Lifecycle & Restart Tools
 * - bye, control_widget_ui, control_apsara_settings, restart_apsara
 */

function getWidgetToolDeclarations(Behavior) {
  return [
    {
      name: 'bye',
      description:
        'End the current Apsara voice session, disconnect the microphone, and dismiss the widget when the user says goodbye, stop listening, or close.',
      behavior: Behavior.NON_BLOCKING,
      parameters: {
        type: 'OBJECT',
        properties: {
          farewell: {
            type: 'STRING',
            description: 'Short natural farewell phrase spoken before disconnecting.',
          },
        },
      },
    },
    {
      name: 'control_widget_ui',
      description:
        'Control Apsara own widget UI/UX overlay: minimize to small corner orb, restore to full pill, open/close settings, show/hide automation card, show/hide transcript, show/hide text bar, mute/unmute mic, or close widget.',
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
        'Read or change Apsara own settings: voice, liveModel, cuModel (working model), thinkingLevel, vadMode, speechSpeed (0.75, 1.0, 1.25, 1.5, 1.75, 2.0; supported on gemini-live-1, gemini-live-duplex-1, and gemini-3.1-flash-live-preview), widgetTheme (omarchy, vegeta, auz, swiss, stripe, linear), includeThoughts, proactiveAudio, audioDucking, duckVolumePct, wakewordEnabled, wakeGreeting, wakewordSound, or audio devices (listAudioDevices, micName, speakerName). Automatically restarts/reconnects Live or wakeword if a changed setting requires it (unless autoRestart is false).',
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
          widgetTheme: { type: 'STRING', enum: ['omarchy', 'vegeta', 'auz', 'swiss', 'stripe', 'linear'], description: 'Widget UI theme' },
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
  ];
}

module.exports = {
  getWidgetToolDeclarations,
};

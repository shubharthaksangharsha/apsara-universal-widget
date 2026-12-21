# Apsara Universal Widget — Architecture & File Tree

## Directory Layout

```
apsara-universal-widget/
├── ApsaraWidget.qml              # Native Omarchy Shell floating widget + Settings / Usage / Automation UI
├── ApsaraSiriCore.qml            # Vegeta Ultra Ego / Ki Charging voice-reactive energy orb
├── ApsaraBarWidget.qml           # Omarchy top-bar toggle icon
├── apsara_ctl.py                 # PipeWire audio, WebRTC AEC, ducking & WebSocket bridge daemon
├── apsara_wakeword.py            # CPU Silero VAD + PhonemeKWS ("Apsara") wake-word daemon
├── install.sh / uninstall.sh     # Omarchy Linux installer & systemd service setup
├── windows/install.ps1           # Windows 10/11 installer (Electron + Node backend + shortcuts)
├── apsara-widget-app/            # Cross-platform React + Electron floating widget
└── backend/
    ├── server.js                 # Express + WS gateway, Live Event Manager, REST APIs
    ├── live-session.js           # Gemini Live (Bidi & Interactions) session manager + history preservation
    ├── graph-runner.js           # Hybrid Stateful Graph Engine (perceive -> reason -> safety_gate -> act)
    ├── computer-use.js           # Wayland/Hyprland input, grim screenshots & zoom_region
    ├── jev-perception.js         # Semantic CDP + AT-SPI + Hyprland element perception & direct execution
    ├── atspi_probe.py            # Python AT-SPI 2.0 extractor & semantic DoAction executor
    ├── checkpointer.js           # SQLite durable checkpointer + relational tables (conversations, runs, events, images, audio)
    ├── api-key-pool.js           # Multi-key pool, RPD/TPM tracking, Green/Yellow/Red bars & auto-switch
    ├── memory-reminders.js       # Persistent memory & scheduled reminders daemon
    ├── models.js                 # Gemini Live & Computer Use model registry & fallback chains
    ├── omarchy.js                # Omarchy theme & Hyprland state helpers
    ├── omarchy-tools.js          # Bluetooth, Monitor Play, Game Manager, FaceCam Lock, Turbo & Display Control
    ├── prompts/
    │   └── system-prompts.js     # Centralized Live & Automation system prompts
    ├── tools.js                  # Backwards-compatible re-export to ./tools/index.js
    └── tools/
        ├── index.js              # Unified tool declarations & executor router
        ├── automation-tools.js   # run_computer_task, stop, status, take_control, hand_back, inspect_screen, switch_monitor
        ├── widget-tools.js       # control_widget_ui, control_apsara_settings, restart_apsara, bye
        ├── system-tools.js       # get_system_status, run_python
        └── memory-reminder-tools.js # save_memory, recall_memory, forget_memory, create/list/delete_reminder
```

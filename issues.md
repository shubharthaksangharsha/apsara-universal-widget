# Apsara Assistant — Resolved Issues Log

Chronological log of issues diagnosed and resolved in `apsara-universal-widget`, with dates, root causes, and implemented solutions. See [README.md](README.md) for architecture and setup details.

---

## 2026-12-21

### 1. Wake-word service showing `Wake: Inactive` & unnecessary idle CPU/battery usage
- **Date Solved**: 2026-12-21 (`3417c86`)
- **Issue**: `apsara-wakeword.service` showed `Wake: Inactive (Tap)` in the widget even when enabled, and when running it evaluated Silero VAD ONNX and polled `pactl` frequently during silent rooms.
- **Root Cause**:
  1. `install.sh` unconditionally ran `systemctl --user disable --now apsara-wakeword.service` on every deploy, stopping the daemon regardless of `~/.config/apsara-widget/wakeword-config.json`.
  2. `WakeDetector.feed()` in `apsara_wakeword.py` pushed every 32 ms chunk through Silero ONNX even during dead silence, and `run_daemon()` probed `pactl` every `4s` and wrote status every `1s`.
- **Solution**:
  - Updated `install.sh` to check `wakeword-config.json` and automatically keep/restart `apsara-wakeword.service` when `"enabled": true`.
  - Added a zero-cost RMS silence pre-gate in `WakeDetector.feed()` (`hop_rms < floor * 0.6` and `rms < floor * 0.75`) to skip Silero ONNX inference during dead silence while waking immediately on sound.
  - Increased idle `pactl` device polling to `15s` and idle status writes to `2.5s`.

### 2. Speaking Speed pills overlapping in Settings drawer
- **Date Solved**: 2026-12-21 (`3417c86`)
- **Issue**: The `0.8x / 1.0x / 1.2x / 1.4x` buttons under `SPEAKING SPEED` stacked on top of each other.
- **Root Cause**: The `RowLayout` used `Layout.fillWidth: true` inside a `Column` parent instead of `width: parent.width`, collapsing the row width to `0`.
- **Solution**: Changed `Layout.fillWidth: true` to `width: parent.width` in `ApsaraWidget.qml`.

### 3. Agent window not closing on voice command & QML changes not taking effect
- **Date Solved**: 2026-12-21 (`4309e2e`)
- **Issue**: Saying *"Can you close the agent window?"* made Apsara call `control_widget_ui`, but the agent card stayed open.
- **Root Cause**: `omarchy-shell restart` is an IPC command rather than a process restart, so `quickshell` remained running on the older in-memory `ApsaraWidget.qml`.
- **Solution**: Restarted the shell via `omarchy-restart-shell` (spawning a fresh `quickshell` process) and ensured `backend/server.js` `restart_apsara` uses `omarchy-restart-shell`.

### 4. No audio output from Apsara or system voice
- **Date Solved**: 2026-12-21 (`4309e2e`)
- **Issue**: Neither Apsara nor system voice output could be heard.
- **Root Cause**: PipeWire's default audio sink (`wpctl status`) had switched to `GA106 High Definition Audio Controller Digital Stereo (HDMI)` (NVIDIA HDMI output with no audible speakers).
- **Solution**: Switched the default PipeWire sink back to `alsa_output.pci-0000_00_1f.3-platform-skl_hda_dsp_generic.HiFi__Speaker__sink` (`Laptop Speaker`, `Volume: 1.00`) and verified playback with `paplay`.

### 5. Gemini Live 1 vs Duplex Live 1 & Speaking Speed Control
- **Date Solved**: 2026-12-21 (`4309e2e`)
- **Issue**: Needed clarity on `gemini-live-1` vs `gemini-live-duplex-1`, plus UI and voice controls for speaking speed.
- **Root Cause**: Gemini Live `SpeechConfig` only supports `voice`, `language`, and `speaker` (no numeric `speakingRate` field), and `gemini-live-1` Free Tier hits a `20 requests/day` `429` quota limit (falling back to `gemini-3.1-flash-live-preview`).
- **Solution**:
  - Added `speechSpeed` (`0.8`, `1.0`, `1.2`, `1.4`) to `serverLiveConfig`, `LiveSessionManager` (`[Speaking Pace]` system-instruction directive for both `bidi` and `interactions`), `control_apsara_settings` in `backend/tools.js`, and **SPEAKING SPEED** pills in `ApsaraWidget.qml`.

### 6. Agent window reverting to minimized & persisting across startup / wake word
- **Date Solved**: 2026-12-21 (`992f559`)
- **Issue**: Closing the agent/automation window left the widget minimized, and wake-word / startup could re-open in minimized or agent-window state.
- **Root Cause**: Because `manifest.json` has `"keepLoaded": true`, `root.showAutomationCard` and `root.minimized` persisted across `close()` and `open()`.
- **Solution**:
  - Reset `minimized`, `showDrawer`, `showAutomationCard`, and `showTextBar` to `false` in both `open()` and `close()` in `ApsaraWidget.qml`.
  - Updated `hide_automation`, `close_agent_window`, and the automation card close button to set both `showAutomationCard = false` and `minimized = false`.
  - Expanded `control_widget_ui` and QML `ui_command` with `normal_mode`, `toggle_settings`, `show_preview`, `hide_preview`, `expand_transcript`, `compact_transcript`, `switch_to_agent_window`, `close_agent_window`, `mute_mic`, and `unmute_mic`.

### 7. Slow GUI automation used for simple system queries & math
- **Date Solved**: 2026-12-21 (`992f559`)
- **Issue**: Simple questions like battery status or quick calculations triggered full desktop automation (`run_computer_task`).
- **Root Cause**: No direct local telemetry or Python execution tools were exposed to the Live voice session.
- **Solution**: Added `get_system_status` (battery %, AC status, CPU, RAM, disk, audio, active window/monitor) and `run_python` (`python3 -c` with bounded timeout) in `backend/tools.js`, and updated `AUTOMATION_SYSTEM_PROMPT` in `backend/server.js` to prefer direct tools and reserve `run_computer_task` for complex GUI tasks.

### 8. PipeWire audio ducking, Bluetooth `W3` echo/silence, and low `paplay` volume
- **Date Solved**: 2026-12-21 (`e56afde`, `67f2071`, `43e1a86`, `d252446`)
- **Issue**: Apsara's own `echo-cancel-playback` stream was ducked during speech, Bluetooth `W3` speaker caused self-echo or silence during voice sessions, and `paplay` wake chimes played quietly.
- **Solution**:
  - Excluded `apsara` / `echo-cancel` streams from PipeWire ducking and reset their volume to `100%`.
  - Added BT speaker-gate + direct playback on `bluez_output` devices, rebound active streams on mic/sink switch, and forced `100%` (`65536`) stream volume on `paplay`.
  - Filtered unplugged PipeWire ports and limited the UI switcher to `Logitech Camera` / `Laptop Mic` and `W3 Speaker` / `Laptop Speaker` / `Monitor Speaker (HDMI)`.

### 9. Wake-word service toggle, low-RAM CPU gate, and audio routing visibility
- **Date Solved**: 2026-12-21 (`878e78f`, `83e2e4b`, `0fe2c54`, `1e1636a`)
- **Issue**: Wake-word toggle did not reliably start/stop `apsara-wakeword.service`, GPU mode used ~1.7 GB VRAM/RAM, and the UI did not show which mic/speaker wake word and voice were using.
- **Solution**: Switched `apsara-wakeword.service` to CPU `vad_plus_rms` (`~650 MB` RSS), wired `systemctl --user start/stop` to the UI toggle, surfaced active Wake Mic / Voice Mic / Speaker + PipeWire audio ducking controls in Settings, and clarified `Wake: Paused (Voice)` during active Live calls.

<p align="center"><img src="docs/icon.svg" width="96" alt="Apsara Assistant icon"></p>

<h1 align="center">Apsara Assistant</h1>

<p align="center">
  A floating <b>Siri-Robot</b> voice &amp; desktop AI companion powered by <b>Gemini Live</b> and <b>Gemini 4 Background Agents</b>, built natively for <a href="https://omarchy.org">Omarchy</a> and cross-platform Web / Electron.<br>
  Press <b>Super + Alt + A</b> anywhere to talk to Apsara, share your screen, control Hyprland &amp; Omarchy plugins, or delegate long tasks to Gemini 4 agents.
</p>

<p align="center">
  <a href="https://ko-fi.com/devshubh"><img src="docs/donate.svg" alt="Buy me a coffee on Ko-fi"></a>
</p>

![Apsara Assistant Main Widget](assets/widget-main.png)

Apsara Assistant combines a hardware-accelerated native **Omarchy Shell overlay + top-bar widget** with an upgraded **Node.js + React / Electron** desktop stack. Click the animated **Siri-Robot Core** to stream bidirectional audio (`16 kHz` WebRTC AEC mic capture &rarr; `24 kHz` PCM playback) over WebSockets, switch between Live models on the fly, share your monitor or webcam, or spawn background **Gemini 4** and **Deep Research** agents without pausing your conversation.

## Features

**Siri-Robot Core.** Blends Apple Siri's spinning iridescent plasma ring and live audio-reactive sine-wave canvas ribbons (`SiriRobotCore.js` / `ApsaraSiriCore.qml`) with Shubharthak's animated Pixel Robot (`mysecondwebsite/robot-sprites`): pulsing antenna, blinking visor eyes, 3-bar amplitude-reactive mouth, tilting head, ear-cupping `listen` pose, finger-to-lips `shh` mute pose, `thinking` chin pose, and speaking gestures.

**Gemini Live Engine (`gemini-4-live` + `gemini-3.1-flash-live-preview`).** Uses `gemini-4-live` as the primary Live model with automatic failover to `gemini-3.1-flash-live-preview`. Supports **Proactive Video & Proactive Audio** (streams live 1 FPS video so Gemini Live observes screen/camera changes natively and speaks proactively when something meaningful happens), instant voice barge-in interruption (`START_OF_ACTIVITY_INTERRUPTS` + 30ms paced PipeWire playback + adaptive software mic gain & echo cancellation), `contextWindowCompression` for unlimited audio/video length, 2-hour `sessionResumption`, graceful `goAway` reconnects, accumulated full-turn input/output audio transcription, Auto & Manual Push-to-Talk (`activityStart` / `activityEnd`) VAD, `NON_BLOCKING` / `BLOCKING` tool scheduling, and ephemeral token minting.

**Gemini 4 Background Agents.** Launch asynchronous tasks via the Interactions API (`gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`, `deep-research-preview-04-2026`, and `antigravity-preview-09-2026`) right from voice or the **Gemini 4 Agents** drawer. Runs stream with `last_event_id` SSE recovery, persist across restarts, support cancellation, and automatically report results back into active voice sessions.

![Apsara Live Response](assets/apsara-response.png)

**Auto-Scrolling Transcript Card, Chips & Upward Drawers.** Displays full multi-turn streamed transcripts in an expandable card above the bar with automatic bottom-pinning (**`Auto` / `↓ Live`** jump chip, **`Expand / Compact`** toggle, **`Clear`**, and live streaming caret), pausing auto-scroll automatically when you scroll up to read earlier messages. Toggle inline **Text / Hold PTT** input or open the upward **Live**, **Agents**, **Tools**, and **Themes** panels (including live **`Omarchy OS`** palette sync from `~/.local/state/omarchy/current/theme/colors.toml`).

![Tools Drawer](assets/tools1.png)

**Omarchy OS & Wayland Automation.** Replaces legacy X11 tools on Wayland with `grim` / `slurp` screenshots, `wl-copy` / `wl-paste` clipboard control, `ydotool` / `wtype` input automation, plus dedicated tools for inspecting and driving Hyprland (`hyprland_control`), Omarchy (`omarchy_control`), and sibling Omarchy plugins (`facecam-lock`, `game-manager`, `monitor-play`, `theme-manager`). Also runs cross-platform in **React Web** and **Electron** (`--ozone-platform-hint=auto`, `WebRTCPipeWireCapturer`).

The native overlay and Web `omarchy` theme follow your active Omarchy palette automatically.

## Install

### Omarchy OS (Native Shell Plugin + Systemd Backend)

Add the plugin via `omarchy` or clone locally and run `install.sh` once:

```bash
omarchy plugin add https://github.com/shubharthaksangharsha/apsara-universal-widget --enable
~/.config/omarchy/plugins/apsara.widget/install.sh
```

Or from a local checkout:

```bash
git clone https://github.com/shubharthaksangharsha/apsara-universal-widget.git ~/apsara-universal-widget
cd ~/apsara-universal-widget && ./install.sh
```

`install.sh` sets up:
- the `apsara-widget` command in `~/.local/bin/apsara-widget`;
- the native shell plugin (`overlay` + `bar-widget`) in `~/.config/omarchy/plugins/apsara.widget/`;
- the `apsara-widget-backend.service` systemd user unit (Node.js port `3000`);
- the **Super + Alt + A** Hyprland hotkey and `^apsara-widget$` floating window rule;
- the desktop entry and **Omarchy Menu** entry (`Trigger -> Apsara Assistant`).

Add your `GEMINI_API_KEY` inside `~/.config/apsara-widget/env` (or `backend/.env`) if not already configured.

### Update & Uninstall

```bash
omarchy plugin update apsara.widget
~/apsara-universal-widget/install.sh
omarchy restart shell
```

`./uninstall.sh` cleanly disables the plugin, stops/removes the systemd service, and removes the launcher, Hyprland rule/hotkey, and menu entry while keeping your repository checkout intact.

### Cross-Platform Web & Electron

```bash
./run-all.sh                # Starts Node backend (:3000) + React frontend (:3001)
apsara-widget electron      # Launches borderless floating Electron widget
```

## Wake word ("Apsara")

`apsara-wakeword.service` runs `apsara_wakeword.py`: a lean GPU daemon (`~/apsara-kws` PhonemeKWS on CUDA, `torch.inference_mode`, 1 CPU thread) fronted by **Silero VAD** (ONNX, 1 thread) as the primary speech gate. The adaptive RMS `NoiseGate` is the fallback if Silero cannot be loaded (gate mode `vad_rms_fallback`, override with `APSARA_GATE_MODE=vad_plus_rms|vad_only|rms_only`); a tiny absolute RMS floor (`APSARA_MIN_RMS_FLOOR=0.003`) applies in every mode. On detection it plays the wake sound and runs `apsara-widget open` (voice + greeting).

**On/Off toggle:** the **Wake Word: ON/OFF** chip in the widget's wake-word settings (native overlay and React/Electron UI), or from a shell:

```bash
apsara-widget api wakeword set '{"enabled": false}'   # stops mic capture immediately (parecord released)
apsara-widget api wakeword set '{"enabled": true}'    # resumes listening within ~1 s
apsara-widget wakeword-stop | wakeword-start          # stop / start the whole service
apsara-widget wakeword-logs                           # journalctl --user -u apsara-wakeword -f
```

Offline check through the exact daemon path: `apsara_wakeword.py --stream-wav clip.wav [--threshold 0.65 --patience 2 --gate-mode vad_rms_fallback]`.

## Keyboard & Controls

| Keys / Control | Action |
| --- | --- |
| `Super + Alt + A` | Toggle the native Apsara Omarchy overlay anywhere |
| Bar Widget Icon (`󰚩`) | Toggle Apsara directly from the Omarchy top bar |
| Click Siri-Robot Orb | Connect/disconnect Gemini Live voice session |
| `Esc` | Close open drawers/text bar, or dismiss the overlay |

## Where things go

| What | Where |
| --- | --- |
| Omarchy plugin files | `~/.config/omarchy/plugins/apsara.widget/` |
| Launcher & Agent CLI | `~/.local/bin/apsara-widget` |
| API key & runtime env | `~/.config/apsara-widget/env` |
| Live & tool preferences | `~/.config/apsara-widget/live-config.json`, `tools-config.json` |
| Background agent history | `~/.config/apsara-widget/agents.json` |
| Systemd user service | `~/.config/systemd/user/apsara-widget-backend.service` |
| Hyprland hotkey & rules | `~/.config/hypr/apsara-widget.lua` (sourced from `bindings.lua`) |

## Essential Tools

Only a lean set of non-overlapping tools is active by default so Live sessions remain fast, with optional utilities toggleable in the **Tools** drawer:

| Tool | Default | Purpose |
| --- | --- | --- |
| `delegate_gemini4_agent` | ON | Offload coding, architecture, or sandbox work to Gemini 4 Hydrogen/Neon/Carbon/Argon or Antigravity |
| `run_deep_research` | ON | Autonomous web search & cited reports (`deep-research-preview-04-2026`) |
| `manage_background_agents` | ON | List, inspect output, or cancel background agent runs |
| `omarchy_system_info` | ON | Inspect Hyprland active window, workspaces, monitors, GPU & Omarchy palette |
| `hyprland_control` | ON | Switch workspaces, focus/move/fullscreen/float/close windows, or launch apps |
| `omarchy_control` | ON | Switch Omarchy OS themes, send `notify-send` alerts, or launch utilities |
| `omarchy_plugin_bridge` | ON | Control `facecam-lock`, `game-manager`, `monitor-play`, and `theme-manager` |
| `share_screen` / `share_camera` | ON | Live screen capture (`grim` / WebRTC) and camera streaming |
| `change_theme` | ON | Switch widget UI theme (including live `omarchy` palette) |
| `take_screenshot`, `clipboard`, `memory`, `files`, `open_url`, `generate_image`, `computer_use`, `send_email_to_shubharthak`, `googleSearch` | OFF (Toggleable) | On-demand Wayland screenshot, clipboard (`wl-copy`/`wl-paste`), memory, files, browser, image generation, mouse/keyboard control (`ydotool`/`wtype`), email, and paid search grounding |

## Agent API

`apsara-widget` with no arguments toggles the overlay. Everything under `api` outputs structured JSON (`"ok": true` or `"ok": false` with error details) so scripts and AI agents can invoke Apsara programmatically:

```bash
# Health, tools schema & live session configuration
apsara-widget api tools
apsara-widget api status
apsara-widget api live get
apsara-widget api live set '{"model":"gemini-3.1-flash-live-preview","thinkingLevel":"low"}'

# Direct Gemini 4 ask & background agent delegation
apsara-widget api ask "Summarize Hyprland workspace rules" gemini-4-hydrogen
apsara-widget api agent start "Research Wayland PipeWire AEC tuning" deep-research-preview-04-2026
apsara-widget api agent list
apsara-widget api agent get <taskId>
apsara-widget api agent cancel <taskId>

# Omarchy theme & Hyprland state
apsara-widget api omarchy theme
apsara-widget api omarchy status
```

You can also open the overlay directly on a specific tab or send an initial prompt:

```bash
omarchy-shell shell summon apsara.widget '{"tab":"agents"}'
omarchy-shell shell summon apsara.widget '{"text":"What workspace am I on?"}'
```

## Donate

If Apsara Assistant saves you time or inspires your desktop workflow, you can
[buy me a coffee on Ko-fi](https://ko-fi.com/devshubh).

Bugs, errors, or anything else: open **Contact** on [freepte.devshubh.me](https://freepte.devshubh.me). The message comes straight to me. You can also open an issue on this repo.

Made with ❤️ by **Shubharthak Sangharsha** ([GitHub](https://github.com/shubharthaksangharsha) · [Ko-fi](https://ko-fi.com/devshubh) · [freepte.devshubh.me](https://freepte.devshubh.me))

## License

MIT. See [LICENSE](LICENSE).

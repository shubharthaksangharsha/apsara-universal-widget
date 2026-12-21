#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
PLUGIN_ID="apsara.widget"
PLUGIN_DIR="$HOME/.config/omarchy/plugins/$PLUGIN_ID"
STATE_DIR="$HOME/.config/apsara-widget"
BIN_DIR="$HOME/.local/bin"
SYSTEMD_DIR="$HOME/.config/systemd/user"
HYPR_DIR="$HOME/.config/hypr"
EXT_MENU="$HOME/.config/omarchy/extensions/omarchy-menu.jsonc"
DESKTOP_DIR="$HOME/.local/share/applications"

echo "==> Installing Apsara Assistant (Omarchy Native Plugin + Gemini 4 Stack)"

# 1. Check / install lightweight Wayland & PipeWire system dependencies on Arch/Omarchy
if command -v pacman >/dev/null 2>&1 && [[ "${APSARA_SKIP_PACMAN:-0}" != "1" ]]; then
  MISSING_PKGS=()
  command -v grim >/dev/null 2>&1 || MISSING_PKGS+=(grim)
  command -v slurp >/dev/null 2>&1 || MISSING_PKGS+=(slurp)
  command -v wl-copy >/dev/null 2>&1 || MISSING_PKGS+=(wl-clipboard)
  command -v wtype >/dev/null 2>&1 || MISSING_PKGS+=(wtype)
  command -v notify-send >/dev/null 2>&1 || MISSING_PKGS+=(libnotify)
  command -v parecord >/dev/null 2>&1 || MISSING_PKGS+=(pipewire-pulse)
  if (( ${#MISSING_PKGS[@]} > 0 )); then
    echo "--> Installing missing Wayland/PipeWire packages: ${MISSING_PKGS[*]}"
    sudo pacman -S --needed --noconfirm "${MISSING_PKGS[@]}" || true
  fi
fi

# 2. Install Node backend dependencies
if command -v npm >/dev/null 2>&1; then
  if [[ ! -d "$REPO_DIR/backend/node_modules/@google/genai" ]]; then
    echo "--> Installing backend Node dependencies..."
    (cd "$REPO_DIR/backend" && npm install --omit=dev)
  fi
else
  echo "WARNING: npm not found; install Node.js before running the backend." >&2
fi

# 3. Persist repo path & env template (~/.config/apsara-widget/)
mkdir -p "$STATE_DIR"
printf '%s\n' "$REPO_DIR" >"$STATE_DIR/repo-path"

if [[ ! -f "$STATE_DIR/env" ]]; then
  if [[ -f "$REPO_DIR/backend/.env" ]]; then
    cp "$REPO_DIR/backend/.env" "$STATE_DIR/env"
  else
    cp "$REPO_DIR/backend/.env.example" "$STATE_DIR/env"
  fi
  chmod 600 "$STATE_DIR/env"
  echo "--> Created $STATE_DIR/env (add GEMINI_API_KEY if not already set)"
fi

# 4. Install ~/.local/bin/apsara-widget
mkdir -p "$BIN_DIR"
chmod +x "$REPO_DIR/bin/apsara-widget" "$REPO_DIR/apsara_ctl.py"
ln -sf "$REPO_DIR/bin/apsara-widget" "$BIN_DIR/apsara-widget"

# 5. Copy native Omarchy plugin (NEVER symlink inside plugin directory)
echo "--> Installing Omarchy plugin to $PLUGIN_DIR"
rm -rf "$PLUGIN_DIR"
mkdir -p "$PLUGIN_DIR/docs"
cp "$REPO_DIR/manifest.json" "$PLUGIN_DIR/"
cp "$REPO_DIR/ApsaraWidget.qml" "$PLUGIN_DIR/"
cp "$REPO_DIR/ApsaraSiriCore.qml" "$PLUGIN_DIR/"
cp "$REPO_DIR/ApsaraBarWidget.qml" "$PLUGIN_DIR/"
cp "$REPO_DIR/apsara_ctl.py" "$PLUGIN_DIR/"
cp "$REPO_DIR/docs/icon.svg" "$PLUGIN_DIR/docs/"
chmod +x "$PLUGIN_DIR/apsara_ctl.py"

if command -v omarchy >/dev/null 2>&1; then
  omarchy plugin validate "$PLUGIN_DIR" || true
  if command -v omarchy-shell >/dev/null 2>&1; then
    omarchy-shell shell rescanPlugins >/dev/null 2>&1 || true
  fi
  omarchy plugin enable "$PLUGIN_ID" || true
fi

# 6. Install systemd user service for backend
mkdir -p "$SYSTEMD_DIR"
NODE_BIN="$(command -v node || echo /usr/bin/node)"
cat >"$SYSTEMD_DIR/apsara-widget-backend.service" <<EOF
[Unit]
Description=Apsara Universal Widget Backend (Gemini Live + Gemini 4 Agents)
After=network-online.target pipewire.service
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$REPO_DIR/backend
EnvironmentFile=-$STATE_DIR/env
EnvironmentFile=-$REPO_DIR/backend/.env
ExecStart=$NODE_BIN --max-old-space-size=128 $REPO_DIR/backend/server.js
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF

# 6b. Install systemd user service for local "Apsara" wake-word listener
KWS_DIR="${APSARA_KWS_DIR:-$HOME/apsara-kws}"
KWS_PY="${APSARA_KWS_PYTHON:-$KWS_DIR/.venv/bin/python}"
if [[ ! -x "$KWS_PY" ]]; then
  KWS_PY="$(command -v python3 || echo /usr/bin/python3)"
fi
chmod +x "$REPO_DIR/apsara_wakeword.py"

cat >"$SYSTEMD_DIR/apsara-wakeword.service" <<EOF
[Unit]
Description=Apsara Local Wake-Word Detector ("Apsara") - Silero VAD + Adaptive RMS, Low-RAM PhonemeKWS
After=pipewire.service pipewire-pulse.service apsara-widget-backend.service
Wants=apsara-widget-backend.service

[Service]
Type=simple
WorkingDirectory=$REPO_DIR
Environment=PATH=/usr/share/omarchy/bin:$BIN_DIR:/usr/local/bin:/usr/bin:/bin
Environment=OMARCHY_PATH=/usr/share/omarchy
Environment=APSARA_KWS_DIR=$KWS_DIR
Environment=APSARA_WAKEWORD_DEVICE=cpu
Environment=APSARA_ALLOW_CPU=1
Environment=APSARA_CPU_THREADS=1
Environment=OMP_NUM_THREADS=1
Environment=MKL_NUM_THREADS=1
Environment=OPENBLAS_NUM_THREADS=1
Environment=MALLOC_ARENA_MAX=2
Environment=PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:32
Environment=PYTHONUNBUFFERED=1
Environment=APSARA_GATE_MODE=vad_plus_rms
Environment=APSARA_VAD_THRESHOLD=0.5
Environment=APSARA_MIN_RMS_FLOOR=0.003
Environment=APSARA_SNR_RATIO=3.0
ExecStart=$KWS_PY $REPO_DIR/apsara_wakeword.py --cpu
Nice=5
MemoryHigh=1000M
MemoryMax=1400M
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF

if command -v systemctl >/dev/null 2>&1; then
  systemctl --user daemon-reload >/dev/null 2>&1 || true
  # Keep backend opt-in (started on demand by widget), but keep wakeword active if enabled in config
  systemctl --user disable --now apsara-widget-backend.service >/dev/null 2>&1 || true
  if [[ -f "$KWS_DIR/kws.py" ]]; then
    WAKE_CFG="$HOME/.config/apsara-widget/wakeword-config.json"
    WAKE_ENABLED="true"
    if [[ -f "$WAKE_CFG" ]] && grep -q '"enabled"[[:space:]]*:[[:space:]]*false' "$WAKE_CFG"; then
      WAKE_ENABLED="false"
    fi
    if [[ "$WAKE_ENABLED" == "true" ]]; then
      systemctl --user restart apsara-wakeword.service >/dev/null 2>&1 || true
    else
      systemctl --user disable --now apsara-wakeword.service >/dev/null 2>&1 || true
    fi
  fi
fi

# 7. Configure Hyprland keybinding & window rules (backing up files first)
mkdir -p "$HYPR_DIR"
TS="$(date +%Y%m%d%H%M%S)"
cat >"$HYPR_DIR/apsara-widget.lua" <<'EOF'
-- Apsara Assistant (Omarchy Plugin + Floating Electron Widget)
o.bind("SUPER + ALT + A", "Apsara Assistant", "apsara-widget toggle")

o.window("^apsara-widget$", {
  float = true,
  pin = true,
  border_size = 0,
  no_shadow = true,
  no_anim = true,
  focus_on_activate = false,
})
EOF

if [[ -f "$HYPR_DIR/bindings.lua" ]] && ! grep -q "apsara-widget" "$HYPR_DIR/bindings.lua"; then
  cp "$HYPR_DIR/bindings.lua" "$HYPR_DIR/bindings.lua.bak.$TS"
  cat >>"$HYPR_DIR/bindings.lua" <<'EOF'

-- Apsara Assistant keybinding
pcall(function() dofile(os.getenv("HOME") .. "/.config/hypr/apsara-widget.lua") end)
EOF
fi

if command -v hyprctl >/dev/null 2>&1; then
  hyprctl reload >/dev/null 2>&1 || true
  hyprctl configerrors >/dev/null 2>&1 || true
fi

# 8. Desktop entry & optional Omarchy Menu extension
mkdir -p "$DESKTOP_DIR"
cat >"$DESKTOP_DIR/apsara-widget.desktop" <<EOF
[Desktop Entry]
Name=Apsara Assistant
Comment=Siri-Robot Gemini Live & Gemini 4 Background Agents Overlay
Exec=$BIN_DIR/apsara-widget toggle
Icon=$PLUGIN_DIR/docs/icon.svg
Terminal=false
Type=Application
Categories=Utility;AudioVideo;
EOF

if [[ -f "$EXT_MENU" ]] && ! grep -q "apsara.widget" "$EXT_MENU"; then
  python3 - "$EXT_MENU" <<'PY' || true
import sys, shutil, re
p = sys.argv[1]
shutil.copy2(p, p + ".bak")
raw = open(p, "r", encoding="utf-8").read()
entry = '  "trigger.apsara.widget": {"icon":"󰚩","label":"Apsara Assistant","action":"omarchy-shell shell toggle apsara.widget \'{}\'","description":"Siri-Robot Gemini Live & Gemini 4 Background Agents"},\n'
idx = raw.rfind("}")
if idx != -1:
    before = raw[:idx].rstrip()
    if before and not before.endswith(",") and not before.endswith("{"):
        before += ","
    updated = before + "\n" + entry + "}\n"
    with open(p, "w", encoding="utf-8") as f:
        f.write(updated)
PY
fi

echo "✅ Apsara Assistant installed!"
echo "   - Toggle overlay: Super+Alt+A  OR  apsara-widget toggle"
echo "   - JSON Agent API: apsara-widget api tools"
echo "   - Configure key : $STATE_DIR/env"

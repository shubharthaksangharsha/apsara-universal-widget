#!/usr/bin/env bash
set -euo pipefail

PLUGIN_ID="apsara.widget"
PLUGIN_DIR="$HOME/.config/omarchy/plugins/$PLUGIN_ID"
BIN_FILE="$HOME/.local/bin/apsara-widget"
SYSTEMD_FILE="$HOME/.config/systemd/user/apsara-widget-backend.service"
HYPR_FILE="$HOME/.config/hypr/apsara-widget.lua"
BINDINGS_LUA="$HOME/.config/hypr/bindings.lua"
DESKTOP_FILE="$HOME/.local/share/applications/apsara-widget.desktop"

echo "==> Uninstalling Apsara Assistant Omarchy integration..."

if command -v omarchy >/dev/null 2>&1; then
  omarchy plugin disable "$PLUGIN_ID" >/dev/null 2>&1 || true
fi

if command -v systemctl >/dev/null 2>&1; then
  systemctl --user disable --now apsara-widget-backend.service >/dev/null 2>&1 || true
fi

rm -rf "$PLUGIN_DIR"
rm -f "$BIN_FILE" "$SYSTEMD_FILE" "$HYPR_FILE" "$DESKTOP_FILE"

if [[ -f "$BINDINGS_LUA" ]] && grep -q "apsara-widget" "$BINDINGS_LUA"; then
  cp "$BINDINGS_LUA" "$BINDINGS_LUA.bak.$(date +%Y%m%d%H%M%S)"
  grep -v "apsara-widget" "$BINDINGS_LUA" >"$BINDINGS_LUA.tmp" && mv "$BINDINGS_LUA.tmp" "$BINDINGS_LUA"
fi

EXT_MENU="$HOME/.config/omarchy/extensions/omarchy-menu.jsonc"
if [[ -f "$EXT_MENU" ]] && grep -q "apsara.widget" "$EXT_MENU"; then
  cp "$EXT_MENU" "$EXT_MENU.bak.$(date +%Y%m%d%H%M%S)"
  grep -v "apsara.widget" "$EXT_MENU" >"$EXT_MENU.tmp" && mv "$EXT_MENU.tmp" "$EXT_MENU"
fi

if command -v hyprctl >/dev/null 2>&1; then
  hyprctl reload >/dev/null 2>&1 || true
fi

echo "✅ Apsara Omarchy plugin & service removed (source repo preserved)."

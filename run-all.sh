#!/usr/bin/env bash
set -euo pipefail

# Apsara Universal Widget — Local Development Runner (Omarchy / Wayland + Cross-Platform)

SCRIPT_DIR="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
BACKEND_DIR="$SCRIPT_DIR/backend"
FRONTEND_DIR="$SCRIPT_DIR/apsara-widget-app"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

echo -e "${BLUE}╔══════════════════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║    🤖 Apsara Universal Widget — Full Stack Runner    ║${NC}"
echo -e "${BLUE}╚══════════════════════════════════════════════════════╝${NC}"

# Check Node.js
if ! command -v node >/dev/null 2>&1; then
  echo -e "${RED}❌ Node.js not found. Install Node.js 18+ first.${NC}"
  exit 1
fi

# Check platform desktop tools on Linux
if [[ "$(uname -s)" == "Linux" ]]; then
  if [[ -n "${WAYLAND_DISPLAY:-}" || "${XDG_SESSION_TYPE:-}" == "wayland" ]]; then
    echo -e "${GREEN}✅ Wayland session detected (${XDG_CURRENT_DESKTOP:-Hyprland/Omarchy})${NC}"
    for bin in grim wl-copy wl-paste wtype pactl parecord paplay; do
      command -v "$bin" >/dev/null 2>&1 || echo -e "${YELLOW}⚠️  Optional Wayland/Audio tool missing: $bin${NC}"
    done
  else
    echo -e "${YELLOW}ℹ️  X11 session detected${NC}"
  fi
fi

# Ensure dependencies
if [[ ! -d "$BACKEND_DIR/node_modules" ]]; then
  echo -e "${BLUE}📦 Installing backend dependencies...${NC}"
  (cd "$BACKEND_DIR" && npm install)
fi

if [[ ! -d "$FRONTEND_DIR/node_modules" ]]; then
  echo -e "${BLUE}📦 Installing frontend dependencies...${NC}"
  (cd "$FRONTEND_DIR" && npm install)
fi

# Load local env if ~/.config/apsara-widget/env exists and backend/.env doesn't
if [[ ! -f "$BACKEND_DIR/.env" && -f "$HOME/.config/apsara-widget/env" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$HOME/.config/apsara-widget/env" || true
  set +a
fi

if [[ ! -f "$BACKEND_DIR/.env" && -z "${GEMINI_API_KEY:-}" ]]; then
  cp "$BACKEND_DIR/.env.example" "$BACKEND_DIR/.env"
  echo -e "${YELLOW}⚠️  Created backend/.env from template — set GEMINI_API_KEY there or in ~/.config/apsara-widget/env${NC}"
fi

# Free ports 3000 / 3001 if already bound by old dev instances
for p in 3000 3001; do
  if command -v fuser >/dev/null 2>&1; then
    fuser -k "${p}/tcp" >/dev/null 2>&1 || true
  fi
done

echo -e "${GREEN}🚀 Starting Apsara Backend (port 3000)...${NC}"
(cd "$BACKEND_DIR" && PORT=3000 node server.js) &
BACKEND_PID=$!

cleanup() {
  echo -e "\n${YELLOW}🛑 Shutting down backend & frontend...${NC}"
  kill "$BACKEND_PID" 2>/dev/null || true
  exit 0
}
trap cleanup INT TERM EXIT

# Wait briefly for health endpoint
for _ in $(seq 1 20); do
  if curl -sf http://127.0.0.1:3000/health >/dev/null 2>&1; then
    break
  fi
  sleep 0.3
done

echo -e "${GREEN}🌐 Starting React Frontend (port 3001)...${NC}"
cd "$FRONTEND_DIR"
PORT=3001 npm start

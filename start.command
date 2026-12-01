#!/bin/bash
cd "$(dirname "$0")"

# Ensure Homebrew / NVM Node paths are available when double-clicked from Finder
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.nvm/versions/node/$(ls "$HOME/.nvm/versions/node" 2>/dev/null | tail -n 1)/bin:$PATH"

if ! command -v node >/dev/null 2>&1; then
  echo "============================================================"
  echo "  Node.js is not installed yet!"
  echo "  Install Node.js LTS from: https://nodejs.org/"
  echo "  (or run: brew install node)"
  echo "============================================================"
  read -p "Press Enter to close..."
  exit 1
fi

if [ ! -d "node_modules" ]; then
  echo "============================================================"
  echo "  First-time setup: Installing dependencies..."
  echo "============================================================"
  npm install --no-audit --no-fund
  echo ""
fi

echo "============================================================"
echo "  Starting AudioRead on http://localhost:9090"
echo "  Keep this window open while listening."
echo "============================================================"
echo ""

(sleep 2 && open "http://localhost:9090") &
node server.js

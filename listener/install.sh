#!/bin/bash
# Installs the Claude relay listener on this Mac and starts it at login.
# Usage: PUBLIC_BASE_URL=https://relay.example.com LISTENER_TOKEN=... ./install.sh
# Optional: WORK_DIR (default ~/ClaudeWork). Variables may also live in ../.env
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
# Read ../.env if present (your own file; keep it out of git).
if [[ -f "$HERE/../.env" ]]; then set -a; . "$HERE/../.env"; set +a; fi
RELAY_URL="${PUBLIC_BASE_URL:-}"
LISTENER_TOKEN="${LISTENER_TOKEN:-}"
WORK_DIR="${WORK_DIR:-$HOME/ClaudeWork}"
if [[ -z "$RELAY_URL" || -z "$LISTENER_TOKEN" ]]; then
  echo "Set PUBLIC_BASE_URL and LISTENER_TOKEN (environment or ../.env), then run ./install.sh"
  exit 1
fi

NODE_BIN="$(command -v node || true)"
CLAUDE_BIN="$(command -v claude || true)"
[[ -z "$NODE_BIN" ]] && { echo "Node.js 18+ is required (brew install node)."; exit 1; }
[[ -z "$CLAUDE_BIN" ]] && { echo "Claude Code CLI not found on PATH. Install it and run 'claude' once to sign in."; exit 1; }

APP_DIR="$HOME/.claude-relay"
LABEL="com.claude-relay.listener"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/claude-relay-listener.log"

mkdir -p "$APP_DIR" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
for f in listener.mjs claude-stream.mjs config.mjs approval-hook.mjs notify.mjs; do cp "$HERE/$f" "$APP_DIR/$f"; done

if [[ ! -f "$APP_DIR/config.json" ]]; then
  (umask 077; cat > "$APP_DIR/config.json" <<JSON
{
  "relay_url": "$RELAY_URL",
  "listener_token": "$LISTENER_TOKEN",
  "claude_bin": "$CLAUDE_BIN",
  "work_dir": "$WORK_DIR",
  "poll_seconds": 5,
  "max_task_minutes": 30,
  "default_agent": "dispatcher",
  "allowed_agents": ["dispatcher"],
  "allowed_tools": "Read,Write,Edit,Glob,Grep,WebSearch,WebFetch",
  "permission_mode": "acceptEdits"
}
JSON
  )
  chmod 600 "$APP_DIR/config.json"
  echo "Wrote $APP_DIR/config.json"
else
  echo "Kept existing $APP_DIR/config.json"
fi

cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$APP_DIR/listener.mjs</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$(dirname "$CLAUDE_BIN"):$(dirname "$NODE_BIN"):/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
PLIST

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
# launchd unloads asynchronously; retry until the old copy is gone.
for i in 1 2 3 4 5 6 7 8 9 10; do launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null && break; sleep 1; done
launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || { echo "Could not start the listener; run: launchctl bootstrap gui/$(id -u) $PLIST"; exit 1; }
echo "Listener running. Log: $LOG"
echo "Stop it:  launchctl bootout gui/$(id -u)/$LABEL"

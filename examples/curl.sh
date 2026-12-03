#!/bin/bash
# Generic client: any agent can make these same HTTPS calls. Needs PUBLIC_BASE_URL and RELAY_TOKEN.
# Usage: ./curl.sh health | send "<text>" | follow <task_id> "<text>" | get <task_id> | list
#        | approvals | approve <code> | deny <code>
set -euo pipefail
: "${PUBLIC_BASE_URL:?set PUBLIC_BASE_URL}" "${RELAY_TOKEN:?set RELAY_TOKEN}"
BASE="${PUBLIC_BASE_URL%/}"
# The token goes through a config on stdin so it does not show up in the process list.
req() { printf 'header = "authorization: Bearer %s"\n' "$RELAY_TOKEN" | curl -sS -K - "$@"; echo; }
post() { req -H "content-type: application/json" --data-binary "$2" "$BASE$1"; }
task_json() { node -e 'const [text, f] = process.argv.slice(1); console.log(JSON.stringify({ text, agent: "auto", follow_up_of: f || undefined }))' "$@"; }

case "${1:-}" in
  health)    req "$BASE/health" ;;
  send)      post /tasks "$(task_json "$2")" ;;
  follow)    post /tasks "$(task_json "$3" "$2")" ;;
  get)       req "$BASE/tasks/$2" ;;
  list)      req "$BASE/tasks" ;;
  approvals) req "$BASE/approvals" ;;
  approve)   post "/approvals/$2" '{"decision":"approve"}' ;;
  deny)      post "/approvals/$2" '{"decision":"deny"}' ;;
  *) sed -n '2,5p' "$0"; exit 1 ;;
esac

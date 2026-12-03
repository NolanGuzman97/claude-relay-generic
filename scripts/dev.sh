#!/bin/bash
# Runs the relay locally with Wrangler, using the values in ../.env
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
[[ -f "$ROOT/.env" ]] || { echo "Copy .env.example to .env and fill it in first."; exit 1; }
set -a; . "$ROOT/.env"; set +a
cd "$ROOT/relay"
exec npx wrangler dev --ip "${RELAY_HOST:-127.0.0.1}" --port "${RELAY_PORT:-8787}" --env-file "$ROOT/.env"

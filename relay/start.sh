#!/usr/bin/env bash
# Start (or restart) the Agnes relay poller (required) and local HTTP server.
# Usage: bash /workspace/cf-tgagnes/relay/start.sh
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"
if [[ -z "${AGNES_API_KEY:-}" ]]; then
  echo "missing env: AGNES_API_KEY" >&2
  exit 1
fi
export WORKER_URL="${WORKER_URL:-https://cf-tgagnes.jiadiliu101.workers.dev}"
if [[ -z "${RELAY_SECRET:-}" && -f "$DIR/RELAY_SECRET" ]]; then
  export RELAY_SECRET="$(python3 -c 'import pathlib; print(pathlib.Path("RELAY_SECRET").read_text().strip(), end="")')"
fi
if [[ -z "${RELAY_SECRET:-}" ]]; then
  echo "missing RELAY_SECRET (file or env)" >&2
  exit 1
fi
export RELAY_SECRET_FILE="$DIR/RELAY_SECRET"
export RELAY_PORT="${RELAY_PORT:-8788}"
mkdir -p "$DIR/logs" "$DIR/pids"
bash "$DIR/stop.sh" || true
nohup bash "$DIR/supervise_server.sh" >>"$DIR/logs/supervise-server.log" 2>&1 &
echo $! > "$DIR/pids/supervise-server.pid"
nohup bash "$DIR/supervise_poller.sh" >>"$DIR/logs/supervise-poller.log" 2>&1 &
echo $! > "$DIR/pids/supervise-poller.pid"
echo "relay started (poller + local server)"
echo "logs: $DIR/logs/"
echo "to stop: bash $DIR/stop.sh"
echo "to restart: bash $DIR/start.sh"

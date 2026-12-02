#!/usr/bin/env bash
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"
mkdir -p logs pids
export RELAY_SECRET_FILE="${RELAY_SECRET_FILE:-$DIR/RELAY_SECRET}"
export WORKER_URL="${WORKER_URL:-https://cf-tgagnes.jiadiliu101.workers.dev}"
if [[ -z "${RELAY_SECRET:-}" && -f "$RELAY_SECRET_FILE" ]]; then
  export RELAY_SECRET="$(python3 -c 'import os,pathlib; print(pathlib.Path(os.environ["RELAY_SECRET_FILE"]).read_text().strip(), end="")')"
fi
while true; do
  echo "$(date '+%F %T') starting relay poller" >>logs/poller.log
  python3 "$DIR/poller.py" >>logs/poller.log 2>&1 &
  echo $! > pids/poller.pid
  wait $! || true
  echo "$(date '+%F %T') poller exited, restart in 2s" >>logs/poller.log
  sleep 2
done

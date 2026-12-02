#!/usr/bin/env bash
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"
mkdir -p logs pids
export RELAY_SECRET_FILE="${RELAY_SECRET_FILE:-$DIR/RELAY_SECRET}"
if [[ -z "${RELAY_SECRET:-}" && -f "$RELAY_SECRET_FILE" ]]; then
  export RELAY_SECRET="$(python3 -c 'import os,pathlib; print(pathlib.Path(os.environ["RELAY_SECRET_FILE"]).read_text().strip(), end="")')"
fi
while true; do
  echo "$(date '+%F %T') starting relay server" >>logs/server.log
  python3 "$DIR/server.py" >>logs/server.log 2>&1 &
  echo $! > pids/server.pid
  wait $! || true
  echo "$(date '+%F %T') relay server exited, restart in 2s" >>logs/server.log
  sleep 2
done

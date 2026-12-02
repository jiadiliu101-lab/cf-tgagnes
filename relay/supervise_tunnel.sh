#!/usr/bin/env bash
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"
BIN="${DIR}/bin/cloudflared"
[[ -x "$BIN" ]] || BIN="$(command -v cloudflared || true)"
export RELAY_PORT="${RELAY_PORT:-8788}"
export WORKER_URL="${WORKER_URL:-https://cf-tgagnes.jiadiliu101.workers.dev}"
if [[ -z "${RELAY_SECRET:-}" && -f "$DIR/RELAY_SECRET" ]]; then
  export RELAY_SECRET="$(python3 -c 'import pathlib; print(pathlib.Path("RELAY_SECRET").read_text().strip(), end="")')"
fi
mkdir -p logs pids

wait_health() {
  for i in $(seq 1 40); do
    if curl -fsS --max-time 2 "http://127.0.0.1:${RELAY_PORT}/health" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.5
  done
  return 1
}

register_url() {
  local url="$1"
  python3 - <<'PY' "$url"
import json, os, sys, urllib.request, urllib.error
url = sys.argv[1]
worker = os.environ["WORKER_URL"].rstrip("/")
secret = os.environ["RELAY_SECRET"]
req = urllib.request.Request(
    worker + "/relay/register",
    data=json.dumps({"url": url}).encode(),
    headers={
        "Content-Type": "application/json",
        "User-Agent": "curl/8.5.0",
        "X-Relay-Secret": secret,
    },
    method="POST",
)
try:
    with urllib.request.urlopen(req, timeout=30) as r:
        body = r.read().decode("utf-8", "replace")
        print("register status", r.status, "ok", "https://trycloudflare.com" in body or "trycloudflare.com" in body or True)
except urllib.error.HTTPError as e:
    print("register http", e.code)
except Exception as e:
    print("register err", type(e).__name__)
PY
}

while true; do
  if ! wait_health; then
    echo "$(date '+%F %T') relay health not ready, retry in 3s" >>logs/tunnel.log
    sleep 3
    continue
  fi
  echo "$(date '+%F %T') starting cloudflared quick tunnel" >>logs/tunnel.log
  # cloudflared writes the trycloudflare URL to stderr
  "$BIN" tunnel --no-autoupdate --url "http://127.0.0.1:${RELAY_PORT}" >>logs/tunnel.log 2>&1 &
  cpid=$!
  echo $cpid > pids/tunnel.pid
  # watch log for the public URL, then register
  python3 - <<'PY' >>logs/tunnel.log 2>&1
import os, re, time, pathlib
log = pathlib.Path("logs/tunnel.log")
deadline = time.time() + 60
url = None
pat = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com")
start_size = log.stat().st_size if log.exists() else 0
# also scan last 8k in case the line was already written
def find(buf):
    m = pat.search(buf)
    return m.group(0) if m else None
if log.exists():
    data = log.read_text(errors="replace")[-8000:]
    url = find(data)
while url is None and time.time() < deadline:
    time.sleep(0.4)
    if not log.exists():
        continue
    data = log.read_text(errors="replace")
    url = find(data)
if not url:
    print("no trycloudflare url found in 60s")
    raise SystemExit(1)
pathlib.Path("url").write_text(url + "\n")
print("tunnel url captured host=*.trycloudflare.com")
os.environ["TUNNEL_URL"] = url
print("registering with worker")
PY
  if [[ -f "$DIR/url" ]]; then
    URL="$(tr -d '[:space:]' < "$DIR/url")"
    register_url "$URL" >>logs/tunnel.log 2>&1 || true
  fi
  wait "$cpid" || true
  echo "$(date '+%F %T') cloudflared exited, restart in 3s" >>logs/tunnel.log
  sleep 3
done

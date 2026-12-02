#!/usr/bin/env bash
DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"
mkdir -p pids
stop_pid() {
  local f="$1"
  if [[ -f "$f" ]]; then
    local p
    p="$(cat "$f" 2>/dev/null || true)"
    if [[ -n "${p:-}" ]] && kill -0 "$p" 2>/dev/null; then
      kill "$p" 2>/dev/null || true
      sleep 0.2
      kill -9 "$p" 2>/dev/null || true
    fi
    rm -f "$f"
  fi
}
stop_pid pids/supervise-server.pid
stop_pid pids/supervise-poller.pid
stop_pid pids/supervise-tunnel.pid
stop_pid pids/server.pid
stop_pid pids/poller.pid
stop_pid pids/tunnel.pid
stop_pid pids/localtunnel.pid
pkill -f "/workspace/cf-tgagnes/relay/supervise_server.sh" 2>/dev/null || true
pkill -f "/workspace/cf-tgagnes/relay/supervise_poller.sh" 2>/dev/null || true
pkill -f "/workspace/cf-tgagnes/relay/supervise_tunnel.sh" 2>/dev/null || true
pkill -f "/workspace/cf-tgagnes/relay/server.py" 2>/dev/null || true
pkill -f "/workspace/cf-tgagnes/relay/poller.py" 2>/dev/null || true
pkill -f "cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8788" 2>/dev/null || true
pkill -f "localtunnel --port 8788" 2>/dev/null || true
echo "relay stopped"

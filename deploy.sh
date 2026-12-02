#!/usr/bin/env bash
# Deploy cf-tgagnes and attach Telegram webhooks for Agnes, Gemini, Host, Nemotron.
# Required env: CLOUDFLARE_API_TOKEN, AGNES_API_KEY, TELEGRAM_BOT_TOKEN,
#               GEMINI_API_KEY, GEMINI_TG_BOT_TOKEN, HOST_TG_BOT_TOKEN,
#               NVIDIA_API_KEY, NVIDIA_TG_BOT_TOKEN
# Optional: CLOUDFLARE_ACCOUNT_ID, WEBHOOK_SECRET, WEBHOOK_SECRET_GEMINI,
#            WEBHOOK_SECRET_HOST, WEBHOOK_SECRET_NVIDIA
# Never prints secret values. Reuses existing WEBHOOK_SECRET if already set.
set -euo pipefail
cd "$(dirname "$0")"
export CLOUDFLARE_ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:-7561b56d30e5676bcb41c4ac059bcd55}"

for v in CLOUDFLARE_API_TOKEN AGNES_API_KEY TELEGRAM_BOT_TOKEN GEMINI_API_KEY GEMINI_TG_BOT_TOKEN HOST_TG_BOT_TOKEN NVIDIA_API_KEY NVIDIA_TG_BOT_TOKEN; do
  if [ -z "${!v:-}" ]; then
    echo "missing env: $v" >&2
    exit 1
  fi
done

if [ -z "${WEBHOOK_SECRET:-}" ]; then
  export WEBHOOK_SECRET="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
  echo "generated WEBHOOK_SECRET"
fi
if [ -z "${WEBHOOK_SECRET_GEMINI:-}" ]; then
  export WEBHOOK_SECRET_GEMINI="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
  echo "generated WEBHOOK_SECRET_GEMINI"
fi
if [ -z "${WEBHOOK_SECRET_HOST:-}" ]; then
  export WEBHOOK_SECRET_HOST="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
  echo "generated WEBHOOK_SECRET_HOST"
fi
if [ -z "${WEBHOOK_SECRET_NVIDIA:-}" ]; then
  export WEBHOOK_SECRET_NVIDIA="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
  echo "generated WEBHOOK_SECRET_NVIDIA"
fi

echo "deploying worker..."
npx wrangler deploy

echo "uploading secrets..."
printenv AGNES_API_KEY | npx wrangler secret put AGNES_API_KEY >/dev/null
printenv TELEGRAM_BOT_TOKEN | npx wrangler secret put TELEGRAM_BOT_TOKEN >/dev/null
printenv WEBHOOK_SECRET | npx wrangler secret put WEBHOOK_SECRET >/dev/null
printenv GEMINI_API_KEY | npx wrangler secret put GEMINI_API_KEY >/dev/null
printenv GEMINI_TG_BOT_TOKEN | npx wrangler secret put GEMINI_TG_BOT_TOKEN >/dev/null
printenv WEBHOOK_SECRET_GEMINI | npx wrangler secret put WEBHOOK_SECRET_GEMINI >/dev/null
printenv HOST_TG_BOT_TOKEN | npx wrangler secret put HOST_TG_BOT_TOKEN >/dev/null
printenv WEBHOOK_SECRET_HOST | npx wrangler secret put WEBHOOK_SECRET_HOST >/dev/null
printenv NVIDIA_API_KEY | npx wrangler secret put NVIDIA_API_KEY >/dev/null
printenv NVIDIA_TG_BOT_TOKEN | npx wrangler secret put NVIDIA_TG_BOT_TOKEN >/dev/null
printenv WEBHOOK_SECRET_NVIDIA | npx wrangler secret put WEBHOOK_SECRET_NVIDIA >/dev/null
echo "secrets uploaded"

echo "redeploying so the Worker picks up secrets..."
npx wrangler deploy

WORKER_URL="$(npx wrangler deployments status --json 2>/dev/null | python3 -c '
import sys,json
try:
    d=json.load(sys.stdin)
except Exception:
    d={}
urls=[]
def walk(x):
    if isinstance(x, dict):
        for v in x.values(): walk(v)
    elif isinstance(x, list):
        for v in x: walk(v)
    elif isinstance(x, str) and x.startswith("https://") and "workers.dev" in x:
        urls.append(x.rstrip("/"))
walk(d)
print(urls[0] if urls else "")
' || true)"

if [ -z "$WORKER_URL" ]; then
  WORKER_URL="https://cf-tgagnes.jiadiliu101.workers.dev"
fi

export WORKER_URL
echo "setting telegram webhooks on ${WORKER_URL}"
python3 - <<'PY'
import os, json, urllib.request, re

def api(token, method, body=None):
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{token}/{method}",
        data=None if body is None else json.dumps(body).encode(),
        headers={"content-type": "application/json"} if body else {},
        method="GET" if body is None else "POST",
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)

def set_hook(label, token, secret, path):
    base = os.environ["WORKER_URL"].rstrip("/")
    url = base + path
    info = api(token, "getWebhookInfo").get("result") or {}
    old = re.sub(r"\d{8,12}:[A-Za-z0-9_-]+", "[TOKEN]", info.get("url") or "")
    print(label, "previous webhook:", old or "(none)")
    res = api(token, "setWebhook", {
        "url": url,
        "secret_token": secret,
        "allowed_updates": ["message", "my_chat_member"],
        "drop_pending_updates": False,
    })
    print(label, "setWebhook ok:", bool(res.get("ok")), res.get("description") or "")
    info = api(token, "getWebhookInfo").get("result") or {}
    new = re.sub(r"\d{8,12}:[A-Za-z0-9_-]+", "[TOKEN]", info.get("url") or "")
    print(label, "current webhook:", new or "(none)")
    print(label, "pending:", info.get("pending_update_count"), "last_error:", info.get("last_error_message"))

set_hook("agnes", os.environ["TELEGRAM_BOT_TOKEN"], os.environ["WEBHOOK_SECRET"], "/webhook")
set_hook("gemini", os.environ["GEMINI_TG_BOT_TOKEN"], os.environ["WEBHOOK_SECRET_GEMINI"], "/webhook/gemini")
set_hook("host", os.environ["HOST_TG_BOT_TOKEN"], os.environ["WEBHOOK_SECRET_HOST"], "/webhook/host")
set_hook("nvidia", os.environ["NVIDIA_TG_BOT_TOKEN"], os.environ["WEBHOOK_SECRET_NVIDIA"], "/webhook/nvidia")
PY

echo "done"
echo "worker: $WORKER_URL"
echo "bots: https://t.me/TT996_bot  https://t.me/Gm077bot  https://t.me/Nvidia_0bot  https://t.me/Chat_061bot"
echo "to disable webhooks: Telegram deleteWebhook on each bot token"
echo "to delete the worker: npx wrangler delete cf-tgagnes"

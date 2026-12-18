#!/usr/bin/env bash
# @TT996_bot 查业绩机器人在正式 / 备用 Worker 之间切换（2026-12-18 加）。不打印任何令牌或密钥的值。
#   bootstrap   只更新备用 Worker 的代码并带上服务器一次性安装包（/srv/bootstrap）；不动 webhook、不动密钥
#   deploy      部署备用 Worker（备用账户，wrangler.backup.toml），设好密钥，把 @TT996_bot 的 webhook 指过去
#   status      只读：看 @TT996_bot 的 webhook 现在指向哪边、排队几条、最近的报错
#   to-primary  旧账户恢复后切回正式 Worker cf-tgagnes：给它设一个新的 WEBHOOK_SECRET，再把 webhook 指回去
#   auto        定时用：webhook 正指着备用、且正式 Worker 已恢复时才切回；否则什么都不做
# 需要的 GitHub Secrets：TT996_BOT_TOKEN；deploy 另需 CLOUDFLARE_API_TOKEN_DASH、TP_NOTES_TOKEN；to-primary 另需 CLOUDFLARE_API_TOKEN。
set -euo pipefail
ACTION="${1:-status}"
API=https://api.cloudflare.com/client/v4
PRIMARY_ACCOUNT=7561b56d30e5676bcb41c4ac059bcd55
WR="npx --yes wrangler@4"

need() { for v in "$@"; do [ -n "${!v:-}" ] || { echo "::error::缺少 GitHub Secret：$v"; exit 1; }; done; }
tgapi() { curl -sS -m 30 "https://api.telegram.org/bot${TT996_BOT_TOKEN}/$1" "${@:2}"; }

check_bot() {
  local u; u=$(tgapi getMe | jq -r '.result.username // ""')
  if [ "$u" != "TT996_bot" ]; then echo "::error::TT996_BOT_TOKEN 不是 @TT996_bot 的 Token（getMe 返回：${u:-无}）"; exit 1; fi
  echo "Token 是 @TT996_bot 的"
}

webhook_status() {
  tgapi getWebhookInfo | jq -r '.result | "webhook 指向：" + ((.url // "") | sub("^https://"; "") | split("/")[0]) +
    "\n排队未送达：" + ((.pending_update_count // 0) | tostring) +
    "\n最近报错：" + ((.last_error_message // "无") | .[0:120]) +
    (if .last_error_date then "（" + ((.last_error_date + 8*3600) | strftime("%m-%d %H:%M")) + " 北京）" else "" end)'
}

set_webhook() { # $1 = url, $2 = secret
  local r; r=$(tgapi setWebhook --form-string "url=$1" --form-string "secret_token=$2" --form-string "max_connections=40")
  echo "$r" | jq -c '{ok, description}'
  [ "$(echo "$r" | jq -r .ok)" = "true" ] || exit 1
}

wait_secret() { # $1 = base url, $2 = secret。密钥刚设好要几秒到一两分钟才在各地生效。
  for i in $(seq 1 24); do
    code=$(curl -s -o /dev/null -w '%{http_code}' -m 15 -X POST -H "X-Telegram-Bot-Api-Secret-Token: $2" -H 'content-type: application/json' --data '{}' "$1/webhook" || true)
    echo "带新密钥的空 webhook 请求 $i：HTTP $code"; [ "$code" = "200" ] && return 0; sleep 5
  done
  return 1
}

wait_health() { # $1 = base url
  for i in $(seq 1 20); do
    code=$(curl -s -o /dev/null -w '%{http_code}' -m 15 "$1/health" || true)
    echo "健康检查 $i：HTTP $code"; [ "$code" = "200" ] && return 0; sleep 6
  done
  return 1
}


case "$ACTION" in
  status)
    need TT996_BOT_TOKEN; check_bot; webhook_status ;;

  deploy)
    need TT996_BOT_TOKEN CLOUDFLARE_API_TOKEN_DASH TP_NOTES_TOKEN; check_bot
    export CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN_DASH"
    ids=$(curl -sS -m 30 -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$API/accounts" | jq -r '[.result[]?.id] | join(" ")')
    n=$(echo "$ids" | wc -w)
    [ "$n" = "1" ] || { echo "::error::备用令牌能看到 $n 个账户，应当只有 1 个"; exit 1; }
    [ "$ids" != "$PRIMARY_ACCOUNT" ] || { echo "::error::这是旧账户的令牌，不是备用账户的"; exit 1; }
    export CLOUDFLARE_ACCOUNT_ID="$ids"; echo "备用账户 ID 前缀：${ids:0:6}"
    sub=$(curl -sS -m 30 -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$API/accounts/$ids/workers/subdomain" | jq -r '.result.subdomain // ""')
    if [ -z "$sub" ]; then
      want="tpbk$(openssl rand -hex 3)"
      r=$(curl -sS -m 30 -X PUT -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'content-type: application/json' \
        --data "{\"subdomain\":\"$want\"}" "$API/accounts/$ids/workers/subdomain")
      echo "建 workers.dev 子域名：$(echo "$r" | jq -c '{success, errors}')"
      sub=$(echo "$r" | jq -r '.result.subdomain // ""')
      [ -n "$sub" ] || { echo "::error::建不了 workers.dev 子域名：请在备用账户里打开一次 Workers & Pages 页面（会自动建好），再重跑"; exit 1; }
    fi
    echo "workers.dev 子域名：$sub"
    $WR deploy --config wrangler.backup.toml
    WS=$(openssl rand -hex 32); echo "::add-mask::$WS"
    umask 077; f=$(mktemp)
    jq -n --arg a "$TT996_BOT_TOKEN" --arg b "$TP_NOTES_TOKEN" --arg c "$WS" \
      '{TELEGRAM_BOT_TOKEN:$a, TP_NOTES_TOKEN:$b, WEBHOOK_SECRET:$c}' > "$f"
    $WR secret bulk "$f" --config wrangler.backup.toml; rm -f "$f"
    BASE="https://cf-tgagnes-backup.$sub.workers.dev"
    wait_health "$BASE" || { echo "::error::备用 Worker 健康检查不通过，webhook 没切"; exit 1; }
    wait_secret "$BASE" "$WS" || { echo "::error::新密钥一直没生效，webhook 没切"; exit 1; }
    echo "切换前："; webhook_status
    set_webhook "$BASE/webhook" "$WS"
    sleep 5; echo "切换后："; webhook_status ;;

  bootstrap)
    need TT996_BOT_TOKEN CLOUDFLARE_API_TOKEN_DASH; check_bot
    export CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN_DASH"
    ids=$(curl -sS -m 30 -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$API/accounts" | jq -r '[.result[]?.id] | join(" ")')
    [ "$(echo "$ids" | wc -w)" = "1" ] && [ "$ids" != "$PRIMARY_ACCOUNT" ] || { echo "::error::备用令牌应当只看到备用账户"; exit 1; }
    export CLOUDFLARE_ACCOUNT_ID="$ids"
    node scripts/srv-ctl.mjs bootstrap src/srv-bootstrap.js
    $WR deploy --config wrangler.backup.toml --var SRV_BOOTSTRAP:1
    sub=$(curl -sS -m 30 -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$API/accounts/$ids/workers/subdomain" | jq -r '.result.subdomain // ""')
    echo "安装包地址：https://cf-tgagnes-backup.$sub.workers.dev/srv/bootstrap"
    node scripts/srv-ctl.mjs pubkey
    webhook_status ;;

  auto)
    need TT996_BOT_TOKEN; check_bot
    host=$(tgapi getWebhookInfo | jq -r '.result.url // ""' | sed -E 's#^https://##; s#/.*##')
    case "$host" in
      cf-tgagnes-backup.*) ;;
      *) echo "webhook 没指着备用（${host%%.*}），不用切"; exit 0 ;;
    esac
    need CLOUDFLARE_API_TOKEN
    sub=$(curl -sS -m 30 -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$API/accounts/$PRIMARY_ACCOUNT/workers/subdomain" | jq -r '.result.subdomain // ""')
    code=$(curl -s -o /dev/null -w '%{http_code}' -m 15 "https://cf-tgagnes.$sub.workers.dev/health" || true)
    if [ -z "$sub" ] || [ "$code" != "200" ]; then echo "正式 Worker 还没恢复（HTTP $code），这次先不切"; exit 0; fi
    exec bash "$0" to-primary ;;

  to-primary)
    need TT996_BOT_TOKEN CLOUDFLARE_API_TOKEN; check_bot
    export CLOUDFLARE_ACCOUNT_ID="$PRIMARY_ACCOUNT"
    sub=$(curl -sS -m 30 -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$API/accounts/$PRIMARY_ACCOUNT/workers/subdomain" | jq -r '.result.subdomain // ""')
    [ -n "$sub" ] || { echo "::error::读不到旧账户的 workers.dev 子域名"; exit 1; }
    BASE="https://cf-tgagnes.$sub.workers.dev"
    code=$(curl -s -o /dev/null -w '%{http_code}' -m 15 "$BASE/health" || true)
    echo "正式 Worker 健康检查：HTTP $code"
    [ "$code" = "200" ] || { echo "::error::正式 Worker 还没恢复（额度可能还没重置），先不切回"; exit 1; }
    WS=$(openssl rand -hex 32); echo "::add-mask::$WS"
    printf '%s' "$WS" | $WR secret put WEBHOOK_SECRET --name cf-tgagnes
    wait_secret "$BASE" "$WS" || { echo "::error::新密钥一直没生效，webhook 没切"; exit 1; }
    echo "切换前："; webhook_status
    set_webhook "$BASE/webhook" "$WS"
    sleep 5; echo "切换后："; webhook_status ;;

  groups|grant)
    need TT996_BOT_TOKEN CLOUDFLARE_API_TOKEN_DASH TP_NOTES_TOKEN; check_bot
    sub=$(curl -sS -m 30 -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN_DASH" "$API/accounts" | jq -r '.result[0].id' | xargs -I{} curl -sS -m 30 -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN_DASH" "$API/accounts/{}/workers/subdomain" | jq -r '.result.subdomain // ""')
    [ -n "$sub" ] || { echo "::error::读不到备用账户的 workers.dev 子域名"; exit 1; }
    export BACKUP_BASE="https://cf-tgagnes-backup.$sub.workers.dev" DASH_BASE="https://tp-dashboard-383.pages.dev"
    if [ "$ACTION" = groups ]; then node scripts/tt996-groups.mjs list; else node scripts/tt996-groups.mjs apply; fi ;;

  *) echo "::error::未知操作 $ACTION"; exit 1 ;;
esac

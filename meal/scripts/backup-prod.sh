#!/usr/bin/env bash
# 从生产导出整本账本（只读），校验后发到 Telegram 备份群。部署流程和每日备份流程共用。
# 需要环境变量：MEAL_TOKEN（机器人 Token，来自 GitHub 密钥），BACKUP_CHAT（发备份的群 ID）。
# 可选：CLOUDFLARE_API_TOKEN（老版本机器人还没认派生密钥时，用它把派生密钥写进 Worker 的 ADMIN_KEY），REASON。
# 不打印 Token、管理密钥和账本内容；日志里只有条数、金额合计和 SHA-256。
set -euo pipefail
cd "$(dirname "$0")/.."
: "${MEAL_TOKEN:?缺少 MEAL_TOKEN}"
: "${BACKUP_CHAT:?缺少 BACKUP_CHAT}"
BASE="${MEAL_BASE:-https://tp-meal-bot.jiadiliu101.workers.dev}"
OUT="${OUT:-$RUNNER_TEMP/meal-backup.json}"
KEY=$(printf 'tp-meal-admin-v1:%s' "$MEAL_TOKEN" | sha256sum | cut -c1-64)
echo "::add-mask::$KEY"
get() { curl -s -o "$OUT" -w '%{http_code}' -H "x-admin-key: $KEY" -H "x-admin-actor: github-${GITHUB_ACTOR:-ci}" "$BASE/admin/backup"; }
code=$(get)
if [ "$code" = "403" ] && [ -n "${CLOUDFLARE_API_TOKEN:-}" ] && [ "${ALLOW_SET_KEY:-0}" = "1" ]; then
  # 线上还是 12-12 之前的代码：它只认 Worker 密钥 ADMIN_KEY。把同一个派生密钥写进去（不需要任何人知道它），再导出一次。
  echo "线上版本还不认派生密钥，写入 Worker 密钥 ADMIN_KEY 后重试"
  printf %s "$KEY" | npx --yes wrangler@4 secret put ADMIN_KEY >/dev/null
  sleep 15
  code=$(get)
fi
if [ "$code" != "200" ]; then echo "::error::导出备份失败（HTTP $code）"; exit 1; fi
node scripts/verify-backup.mjs "$OUT" | tee "$RUNNER_TEMP/backup-summary.txt"
SHA=$(sha256sum "$OUT" | cut -c1-64)
NAME="tp-meal-backup-$(date -u +%Y%m%d-%H%M%S)-${SHA:0:12}.json"
cp "$OUT" "$RUNNER_TEMP/$NAME"
CAPTION="餐补账本备份（${REASON:-手动}）
$(sed -n '1p;3,5p' "$RUNNER_TEMP/backup-summary.txt")
文件 SHA-256：$SHA"
resp=$(curl -s -F "chat_id=$BACKUP_CHAT" --form-string "caption=${CAPTION:0:1000}" -F "document=@$RUNNER_TEMP/$NAME;type=application/json" "https://api.telegram.org/bot${MEAL_TOKEN}/sendDocument")
if [ "$(printf %s "$resp" | jq -r .ok)" != "true" ]; then echo "::error::备份文件发到 Telegram 失败：$(printf %s "$resp" | jq -r .description)"; exit 1; fi
echo "备份已发到 Telegram 备份群：$NAME（SHA-256 $SHA）"
{ echo "### 账本备份（$NAME）"; echo '```'; cat "$RUNNER_TEMP/backup-summary.txt"; echo '```'; } >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
echo "file=$OUT" >> "${GITHUB_OUTPUT:-/dev/null}"

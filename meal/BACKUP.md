# 餐补机器人：生产数据备份、恢复演练与上线顺序

适用于 `tp-meal-bot` 的唯一 Durable Object（类 `MealStore`，对象名 `main`，SQLite 存储，数据用 KV 接口存成 `tag:<地址>`、`pay:<地址>`）。

**代码回滚和数据恢复是两件事。** Git 回滚、`wrangler rollback` 只换代码，不会把数据还原；数据只能靠下面的备份文件或时间点恢复（PITR）。

## 线上核对（2026-12-11，通过 Cloudflare 只读查看）

- 餐补机器人跑在 Worker `tp-meal-bot`；线上代码和 main（c0c0807）一致，**没有** `/admin/*` 接口。
- `MealStore` 由 `new_sqlite_classes` 创建，是 SQLite 型 Durable Object，支持 PITR；只有一个对象，名字 `main`。
- 线上读取的数据地址 `MEAL_DATA_URL = https://tp-dashboard-aeg.pages.dev/all/meal.json`。

## 先说清楚 Cloudflare 能做什么（以官方文档为准，2026-12 核对）

| 能力 | 现在的生产代码能不能用 | 说明 |
|---|---|---|
| 时间点恢复 PITR | 已自动开启，但要代码调用 | SQLite 型 Durable Object 自动保留过去 30 天的变更，SQL 和 KV 数据都包含。只能在 DO 代码里用 `getBookmarkForTime` / `onNextSessionRestoreBookmark` 调用，控制台和 wrangler 没有按钮或命令。见 developers.cloudflare.com/durable-objects/api/sqlite-storage-api/ 的 PITR 一节 |
| 导出成文件 | **不能** | 官方没有 Durable Object 的导出 / 下载命令（D1 有 `wrangler d1 backup download`，Durable Object 没有）。要拿到一份独立的备份文件，必须先部署带导出接口的代码 |
| 控制台 Data Studio | 可以看，但不一定看得到这份数据 | 控制台 Durable Objects → 命名空间 → Data Studio，对象名填 `main`。官方说明目前只能读写用 SQL 接口存的数据；机器人用的是 KV 接口，可能看不到，可以打开确认一下 |

所以：**今天之前的数据已经有 30 天的时间点保护**，部署出问题也能回到部署前的时刻；但要得到一份可以离线保存的备份文件，需要先上线「只加备份工具、不改计算」的版本（PR #41），再上线新计算（PR #40）。

## 上线顺序

每一步做完再进行下一步。第 2、5 步都是生产部署，需要你批准。

### 第 0 步：记下时间（现在就做，不用部署）
记下当前北京时间，例如 `2026-12-12 05:00`。之后任何时候都可以把数据恢复到这个时刻（30 天内有效）。

### 第 1 步：设置管理密钥（你自己在本机做，密钥不要发给任何人，也不要写进 GitHub）
```sh
cd cf-tgagnes/meal
openssl rand -hex 32 > ~/meal-admin-key.txt     # 64 位随机串，只存在你电脑上
chmod 600 ~/meal-admin-key.txt
npx wrangler@4 secret put ADMIN_KEY < ~/meal-admin-key.txt
```
或者在控制台：Workers & Pages → tp-meal-bot → 设置 → 变量和机密 → 添加机密，名字 `ADMIN_KEY`。
**不要设置 `ALLOW_RESTORE`。** 生产环境一直不设它，恢复写入接口就一直关着。
（现在的生产代码没有管理接口，设了密钥也没有任何效果，只是提前准备好。）

### 第 2 步：上线备份工具（PR #41，需你批准合并）
- 合并前建备份分支 `backup/main-YYYYMMDD-HHMM`，记下时间 T1。
- 这一版只加 `/admin/*` 接口和部署时不丢消息，额度计算、群命令、存储格式都不变。

### 第 3 步：导出并校验生产备份（你自己在本机做）
```sh
KEY=$(cat ~/meal-admin-key.txt)
F=meal-backup-$(date +%Y%m%d-%H%M).json
curl -sf -H "x-admin-key: $KEY" https://tp-meal-bot.jiadiliu101.workers.dev/admin/backup -o "$F"
jq '{exportedAt, bookmark, checksum, summary}' "$F"
curl -sf -X POST -H "x-admin-key: $KEY" -H 'content-type: application/json' \
  --data-binary @"$F" https://tp-meal-bot.jiadiliu101.workers.dev/admin/verify | jq
```
- `verify` 要返回 `"ok": true`。
- 对照群里 `/yiji`：`summary.tagCount` 是备注数，`summary.payCount` / `summary.payTotal` 是报销笔数和总额，`summary.historyCount` 是历史记录条数。
- 记下文件里的 `bookmark`（这一刻的 PITR 书签）。
- 备份文件存两个地方（本机 + 你的网盘），不要放进 GitHub。

### 第 4 步：恢复演练（只在独立的测试 Worker 上做，不碰生产）
```sh
cd cf-tgagnes/meal
git checkout meal/backup-tools-20261211          # 或已合并后的 main
npx wrangler@4 deploy --name tp-meal-drill       # 新名字 = 新的、空的 Durable Object
openssl rand -hex 32 > ~/meal-drill-key.txt
npx wrangler@4 secret put ADMIN_KEY --name tp-meal-drill < ~/meal-drill-key.txt
echo 1 | npx wrangler@4 secret put ALLOW_RESTORE --name tp-meal-drill   # 只在测试 Worker 上开
DK=$(cat ~/meal-drill-key.txt); D=https://tp-meal-drill.jiadiliu101.workers.dev
curl -sf -X POST -H "x-admin-key: $DK" -H 'content-type: application/json' --data-binary @"$F" "$D/admin/restore" | jq '{missing: (.missing|length), changed: (.changed|length), extra: (.extra|length)}'
curl -sf -X POST -H "x-admin-key: $DK" -H 'content-type: application/json' --data-binary @"$F" "$D/admin/restore?apply=1" | jq '{ok, matches, afterSummary}'
curl -sf -H "x-admin-key: $DK" "$D/admin/backup" | jq -r .checksum     # 要和第 3 步文件里的 checksum 一样
npx wrangler@4 delete --name tp-meal-drill        # 演练完删掉测试 Worker
```
测试 Worker 不设置 Telegram webhook，不会收到群消息。

### 第 5 步：上线前阻断条件，全部满足才合并 PR #40
1. 真实数据核验通过：`cd meal && node scripts/check-data.mjs`（或 `node scripts/check-data.mjs 下载好的meal.json`），没有成环 / 推荐人冲突，或者每一条都已解释清楚。
2. 第 3 步的备份文件已保存两份，`verify` 为 ok。
3. 第 4 步演练的 checksum 一致。
4. 合并 PR #40 前，再按第 3 步导出一次最新备份，记下时间 T2。

## 出问题怎么回退

- **只是计算或显示不对：** 回退代码就够了（`npx wrangler@4 rollback` 或把 main 恢复到备份分支），数据没有被改写。
- **数据被改坏：** 先按第 3 步再导出一份「当前状态」备份留底，然后临时在生产设置 `ALLOW_RESTORE=1`，二选一：
  - 时间点恢复：`curl -X POST -H "x-admin-key: $KEY" "https://tp-meal-bot.jiadiliu101.workers.dev/admin/bookmark?at=2026-12-12T05:00:00+08:00"` 取得书签，再 `POST /admin/pitr?bookmark=<书签>`。返回里有一个「撤销书签」，恢复错了可以用它再恢复回来。
  - 按文件恢复：`POST /admin/restore`（先不带 apply 看差异），确认后 `?apply=1`。
  - 做完立刻删除 `ALLOW_RESTORE`。
- **生产环境绝对不要用 `deleteExtra=1`：** 它会删除备份文件里没有的键，也就是备份之后新增的备注和报销。

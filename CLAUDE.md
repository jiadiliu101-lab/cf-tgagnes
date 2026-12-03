# cf-tgagnes · Claude 工作约定

Telegram 机器人 Worker（TP 看板日报 / 结算推送等）。用户说中文；看板的完整约定在 `jiadiliu101-lab/TP_dashboard` 的 CLAUDE.md。

## 时间
- 用户说的时间都是 **北京时间（UTC+8）**，用户电脑在 UTC+7。
- cron：UTC 16:00 / 16:10 / 16:20 = 北京 00:00 / 00:10 / 00:20。

## 日报规则（2026-12-04 修复后）
- 日报统计北京当天 00:00:00–23:59:59，必须用看板 **定格后的日结快照**。00:00 / 00:10 只用快照；00:20 才用实时数据兜底（`isDailyReportCron`、`isFinalAttempt`）。有已发送锁，防重复发。
- 起因：12-03 日报在快照定格前发出，漏了 23:55 的 1000U（发了 21,000，正确 22,000）。

## 发布流程
1. 改动走分支 + PR；合并前把 `main` 推成备份分支 `backup/main-YYYYMMDD-HHMM`（北京时间，代理不能推 tag）。用户说「上线」后再合并。
2. main 上 `src/**`、`wrangler.toml` 有改动会由 `.github/workflows/deploy-worker.yml` 自动 `wrangler deploy`（仓库密钥 `CLOUDFLARE_API_TOKEN`，只更新代码，不动机器人密钥）。
3. 回滚：Cloudflare 后台 → Workers → `cf-tgagnes` → Deployments 选旧版本，或 `npx wrangler rollback <版本号>`；同时把 `main` 恢复成备份分支内容。

## 重新生成某天日报（只读，不发送）
- 推一个临时分支，带 `scripts/render-report.mjs` 和只在该分支 push 时触发的 workflow，从 Actions 日志取文本。代理删不掉分支，用完请用户在 GitHub 删（`tmp/render-report-1203` 还没删）。

## 后端
- relay 在 AWS Lightsail `agnes-relay-2gb`（新加坡 18.140.17.186，端口 8788）；服务器上的 `deploy.sh` 只在改密钥 / 重设 webhook 时用。

## 安全
- 不要让用户把密钥贴到聊天里；Claude 不替用户输入密码 / Token。

## 结算推送
- 只推一级：二级 / 三级（按当前备注判断）的独立业绩、应结算并入推荐关系上最近的一级（同团队），根地址不算一级；合计不变（`rollupToL1`）。

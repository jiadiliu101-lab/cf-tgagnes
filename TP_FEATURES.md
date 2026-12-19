# TP 看板功能（@Chat_061bot，仅主人私聊）

代码：`src/tp.js`；接入点：`src/index.js` 的 `handleHostUpdate` 开头 7 行。其余机器人行为不变。

## 路由规则（什么消息会进 TP 逻辑）
只有同时满足：私聊、chat.id == from.id == `ALLOWED_CHAT_ID`（值在 wrangler.toml vars，不在此重复）。群聊、别人、其他机器人的消息一律不进 TP。
满足后，按下面的顺序判断（命中即处理，不再走原逻辑）：
1. 命令 `/tp`、`/tp_addr 0x…`、`/tp_ask 问题`、`/tp_help`（可带 @Chat_061bot）。
2. 消息文本里含 42 位 `0x…` 地址：写备注（“给 0x… 备注 张三”、“0x… 是李四的号”，多行批量）或查询（只发地址 / “0x… 业绩多少”）。
3. 以 `TP`/`tp`（后面不是字母数字，所以 TPES 不算）、`查`、`备注` 开头。
4. 弱规则：含 业绩/备注/伞下/直推/新增注册/注册人数/提现/到账/定格/大区/排行/团队/独立词 TP 的普通句子；如果私聊里正有辩论在跑（插话场景），弱规则不触发，仍当插话。
其他一律走原逻辑：`/讨论 …`（即使里面有 0x 地址）、`/help`、`/agents`、`/停止`、未知命令、`你好` 等行为不变。

## 数据来源（只读）
Cloudflare Pages `https://tp-dashboard-aeg.pages.dev`：`summary.json`（含北京今日）、`bot/daily.json`、`bot/snap-YYYY-MM-DD.json`（定格）、`bot/a/<地址>.json`、`bot/top.json`、`bot/recent.json`、`snapshots/index.json`、`/api/notes`。这些小文件由盒子上的 `publish.mjs` 每 10 分钟随看板一起发布（Worker 免费套餐 CPU 很小，不去解析 2.5MB 的 data.json）。

## 写备注
Gemini 函数调用提取（地址, 备注）→ Worker 对 `PUT /api/notes` 带 `X-Edit-Token: TP_NOTES_TOKEN`。护栏：地址必须出现在你这条消息里（防止被数据/备注里的文字诱导写入）；单次最多 60 条；备注限 200 字；备注为空=删除；Gemini 不可用时，含“备注”关键字的行会按固定格式直接写入。

## Gemini 模型
默认 `gemini-3.5-flash-lite`（环境变量 `TP_GEMINI_MODEL`，可逗号分隔多个），失败依次回退 `gemini-3.8-flash`、`gemini-flash-latest`、`gemini-3-flash-preview`。`gemini-2.5-flash` 已被 Google 标记弃用（2026-12-01 起自动改路由），所以不再使用。

## 需要的 Secrets / 变量
- 已有：`GEMINI_API_KEY`、`HOST_TG_BOT_TOKEN`、`WEBHOOK_SECRET_HOST`
- 新增 secret：`TP_NOTES_TOKEN`（值 = 看板的备注编辑密码）
- 新增 var（已写在 wrangler.toml）：`TP_DASHBOARD_URL`、`TP_GEMINI_MODEL`
- 仅测试用（生产不设）：`TG_API_BASE`、`GEMINI_API_BASE`

## 测试
`npm test`（21 项，Telegram/Gemini/看板全 mock）；`npm run test:live`（真实 Gemini + 真实看板读取，Telegram 与备注写入被拦截）。

## Gemini config + full edit tools (deployed 2026-11-29 12:21 UTC+7, version 2da69f46; rollback: c042d2a6)
- Deploy with CLOUDFLARE_API_TOKEN=$CLOUDFLARE_API_TOKEN_2 (the default CLOUDFLARE_API_TOKEN gets "No access" on workers/scripts/versions).
- Needs Worker secret `TP_ADMIN_TOKEN` (= tp-dashboard Pages secret `ADMIN_EDIT_TOKEN`, file `/workspace/tp-dashboard/data/admin_token`).
- Tools appear only for the owner and only per the Pages KV kill switch `admin:access` (full/config/off);
  see `/workspace/tp-dashboard/admin/README.md`.
- Tests: `npm test` (unit) and `DASH=http://localhost:8811 node --test test/admin.test.mjs` (against `wrangler pages dev`).


## 日报 cron（已写代码，尚未部署）

`wrangler.toml`：`crons = ["0 16 * * *"]`（16:00 UTC = 北京 00:00；分钟粒度，做不到 00:00:01）。

`scheduled` 仍先跑原有 `/sweep`（辩论/relay 清理），再跑日报。不改动 `/webhook`、`/webhook/host`、`/webhook/gemini`、`/webhook/nvidia`、`/dev`。

流程：报告日 = 北京刚结束的那天。若 KV/DO 锁 `report:sent:YYYY-MM-DD` 已有记录则跳过；否则拉取 `https://tp-dashboard-aeg.pages.dev` 的 `snapshots/日期.json` + `snapshots/日期.regions.json`（没有则在 `todayBeijing.date` 仍为该日时用 `summary.json` + `regions.json`），按锁定纯文本版式渲染（与 `tp-dashboard/daily-report/locked-layout.mjs` 同一份），`sendMessage` 到 chat `6911005579`（`HOST_TG_BOT_TOKEN`）。发送成功后再盖锁。cron 不走主人-only 逻辑。不打 token 日志。

**上线后必须关掉盒子调度**（`echo 1 > /workspace/tp-dashboard/daily-report/dry_run && /workspace/tp-dashboard/daily-report/restart.sh` 或 `stop.sh`）。部署前盒子 `dry_run=0` 是兜底，两边不可同时跑。

不要运行 `deploy.sh`（会重设 webhook）。部署：

```bash
cd /workspace/cf-tgagnes
CLOUDFLARE_API_TOKEN=$CLOUDFLARE_API_TOKEN_2 npx wrangler deploy
```

回滚到当前线上版本（部署前记录）：

```bash
cd /workspace/cf-tgagnes
CLOUDFLARE_API_TOKEN=$CLOUDFLARE_API_TOKEN_2 npx wrangler rollback 2da69f46-20d0-4d66-8dc1-b4bdc04ddc01
```

测试：`npm test`（含 `test/daily-report.test.mjs`：版式与已发送锁）。

# cf-tgagnes

在 Cloudflare Workers 免费套餐上运行的一组 Telegram 机器人。

- [@TT996_bot](https://t.me/TT996_bot)：Agnes，2026-12-01 起为 TP 只读查询机器人（src/tpquery.js：授权群按根地址伞下查询，主人私聊查任意地址；无开发/对话/生图功能）
- [@Gm077bot](https://t.me/Gm077bot)：Gemini，私聊可对话
- [@Nvidia_0bot](https://t.me/Nvidia_0bot)：Nemotron（英伟达），私聊可对话；协作讨论里负责方案审查与落地细化
- [@Chat_061bot](https://t.me/Chat_061bot)：主持人，负责群组协作讨论（迭代方案并汇总最终方案）

## 私聊用法

### Agnes（@TT996_bot）

- 私聊（仅主人 @aadd114）：直接发 0x 地址查询任意地址；用 `/groups` `/grant` `/bind` `/unbind` `/rebind` `/revoke` `/grants` 管理群授权（必须带群ID）。一个群可绑多个根地址（最多 20 个）
- 授权群：任何成员直接发送一个 0x 地址即可查询（群里不处理任何命令）；只返回该群已绑定的任一根地址自身或其伞下、直到下一个一级标签为止的数据（二级、三级标签可查）。若多个根都覆盖该地址，按最近的根计算切断和小区
- 把机器人拉进群后会私信主人群名和群ID；`/groups` 可查看已知群
- 无开发、对话、生图功能；这些请用 @Nvidia_0bot
- `/help` 查看帮助

### Gemini（@Gm077bot）

- 直接发文字：对话
- `/reset`、`/help`

### Nemotron（@Nvidia_0bot）

- 直接发文字：对话
- `/reset`、`/help`

### 主持人（@Chat_061bot）

- `/讨论 任务` 或 `/讨论 任务 3轮`（1–6 轮，默认 3）
- `/插话 补充`（会并入下一次修订）、`/停止`、`/成员`（或 `/agents`）、`/help`
- 在私聊里发起的协作讨论会标明【测试】，成员的修订会发到各自的私聊里

## 群组协作讨论

这不是辩论。主持人组织各位成员一起迭代同一份可执行方案，最后汇总成「最终方案」（目标 / 步骤与时间线 / 分工资源 / 风险与应对 / 衡量指标 / 下一步行动）。

Telegram 机器人互相看不到对方的消息，所以由 Worker 担任编排器，主持人负责点名。

### 建群步骤

1. 新建一个群，把 [@Chat_061bot](https://t.me/Chat_061bot)、[@TT996_bot](https://t.me/TT996_bot)、[@Gm077bot](https://t.me/Gm077bot)、[@Nvidia_0bot](https://t.me/Nvidia_0bot) 都拉进去。
2. 建议把三个机器人都设为管理员，尤其是主持人；这样即使隐私模式开着，主持人也更容易读到你的插话。
3. 或者到 @BotFather 对主持人执行 `/setprivacy` → Disable（成员机器人也可以同样关闭，方便你 @他们 单独提问）。
4. 在群里发送：`/讨论@Chat_061bot 你的任务`，可加 `3轮`。
5. 只有你的消息能发起和控制讨论；别人说话会被忽略。
6. 主持人会说明任务和产出格式：第一位成员起草初稿，之后每位成员在最新一版上修订完善（说明改了什么、为什么），最后由主持人给出最终方案。
7. `/插话 补充` 或直接发言（需主持人能读到普通消息）会并入下一次修订；`/停止` 结束。

隐私模式开着时，请使用带 @ 的命令，例如 `/讨论@Chat_061bot 任务`。

## 添加新成员

代码登记表在 `src/agents.js` 的 `AGENTS` 数组。添加一名新成员：

1. 用 @BotFather 建一个新机器人，把 token 写成 Worker Secret，例如：
   `printenv NEW_TG_BOT_TOKEN | npx wrangler secret put NEW_TG_BOT_TOKEN`
   如果要用新的 LLM 密钥，同样用 `wrangler secret put` 写入，不要写进代码。
2. 在 `AGENTS` 里追加一项：`id`、`username`、`displayName`、`role`、`persona`、`provider`（`agnes` / `gemini` / `openai-compatible`）、`model`、`botTokenSecretName`。openai-compatible 还可加 `baseUrl`、`apiKeySecretName`。
3. 部署 Worker，并把新机器人拉进同一个讨论群。

## 模型与价格

- 对话：`agnes-3.0-flash`（目前 Angel 试用价免费）
- 图片：`agnes-image-2.5-flash`（目前限时免费；原价 1K 约 $0.010/张）
- 视频：`agnes-video-2.5-flash` 720P（目前限时免费；原价 $0.025/秒，队列有时会满）
- Gemini：默认 `gemini-flash-lite-latest`，忙碌或额度不足时自动换备用模型（`gemini-2.5-flash` 已不对新用户开放）
- 主持人「最终方案」优先用 Gemini，失败则回退到 Agnes
- Nemotron：默认 `nvidia/nemotron-3.5-lightning-30b-a3b`，不可用时回退 `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`、`deepseek-ai/deepseek-v4.1-flash`（via NVIDIA Integrate API）

## 安全

- 只响应绑定的 Telegram 账号
- 密钥存在 Workers Secrets
- 图生视频时，Telegram 文件由 Worker 代取，不会把 bot token 暴露给 Agnes

## 部署与停用

代码在 `/workspace/cf-tgagnes/`。Cloudflare 账号 ID：`7561b56d30e5676bcb41c4ac059bcd55`，地址：`https://cf-tgagnes.jiadiliu101.workers.dev`。

```bash
export CLOUDFLARE_ACCOUNT_ID=7561b56d30e5676bcb41c4ac059bcd55
bash /workspace/cf-tgagnes/deploy.sh
```

停用：

- 只停推送：对三个 bot token 分别调用 Telegram `deleteWebhook`
- 删除 Worker：`npx wrangler delete cf-tgagnes`

## Agnes 中转（自动故障转移）

Worker 默认直连 `apihub.agnes-ai.com`。若遇到 Cloudflare 1015 / 429 限流（常见于 Workers 共用出口 IP），会自动改走盒子上的中转；约 10 分钟后再尝试直连，恢复后切回直连。

中转只处理白名单路径，用共享密钥校验，并由盒子环境注入 Agnes 密钥（密钥只留在盒子本地，不会经 Worker 再传一遍）。

本盒子出网到 Cloudflare Tunnel 边缘（7844/QUIC）不可用，因此中转采用「盒子主动向 Worker 拉任务 → 用本机出口访问 Agnes → 回写结果」，不依赖入站隧道。需要本盒子保持运行。

启动 / 重启：

```bash
bash /workspace/cf-tgagnes/relay/start.sh

中转结果在 `/relay/result` 到达时由 Worker 异步发到 Telegram，不再依赖原始 webhook 的 waitUntil 一直活着。若中转超时或失败，会给用户发一条友好说明，避免静默。

```

停止：

```bash
bash /workspace/cf-tgagnes/relay/stop.sh
```

## 2026-11-17 搬回 Cloudflare（webhook 模式）

- 不再有 cron（`crons = []`），没有轮询；只在 Telegram 推送消息时调用 Worker。视频/讨论仍用 Durable Object alarm，仅在有任务时触发。
- Agnes 对话/生图/生视频经服务器 `POST /agproxy` 中转（避免 Cloudflare IP 被 Agnes 返回 1015）。`AGPROXY_URL` 在 wrangler vars，`AGPROXY_KEY` 为 Worker secret。
- 交易快照：Worker 在消息与交易相关时请求 `SNAPSHOT_URL`（Lightsail sniper-dash 的 `/tgsnap`，`X-Snapshot-Key` = Worker secret `SNAPSHOT_SECRET` = 服务器 `/etc/sniper/tgsnap.secret`，经 systemd LoadCredential 传给 dash），3.5s 超时，失败则提示模型“看不到实时数据”。
- 自检：`POST /selftest`，头 `X-Selftest-Key` = WEBHOOK_SECRET_HOST，只测快照/Agnes/Gemini/Nemotron，不发 TG 消息。
- 服务器上 tg-bots 已 stop+disable（文件和 unit 保留）；tg-nightly.timer 独立运行。
- 回滚：四个 bot 分别 `deleteWebhook`，然后 `sudo systemctl enable --now tg-bots`。

## 环境变量 / 配置（只列名称，不含值）

真实值只在 Cloudflare Worker secrets 里，**不在仓库**。非敏感 vars 见 `wrangler.toml`。

Worker secrets: `AGNES_API_KEY` `AGPROXY_KEY` `TELEGRAM_BOT_TOKEN`（Agnes） `GEMINI_API_KEY` `GEMINI_TG_BOT_TOKEN` `HOST_TG_BOT_TOKEN` `NVIDIA_API_KEY` `NVIDIA_TG_BOT_TOKEN` `WEBHOOK_SECRET` `WEBHOOK_SECRET_GEMINI` `WEBHOOK_SECRET_HOST` `WEBHOOK_SECRET_NVIDIA` `SNAPSHOT_SECRET` `TP_ADMIN_TOKEN` `TP_NOTES_TOKEN` `RELAY_SECRET`。

wrangler.toml vars: `ALLOWED_CHAT_ID` `AGPROXY_URL` `SNAPSHOT_URL` `TP_DASHBOARD_URL` `TP_GEMINI_MODEL`；Durable Object 绑定 `STORE`（BotStore）；cron 3 条（见 wrangler.toml）。

测试: `node --test test/csrelay.test.mjs test/tpquery*.test.mjs test/subreq.test.mjs`（admin.test.mjs 有已知的历史失败项）。

**未入库**: `relay/` 下的 `RELAY_SECRET`、`lightsail_key.pem`、`known_hosts*`、`LIGHTSAIL.md`、`bin/`（cloudflared 二进制）、日志/pid。`deploy.sh` 仅作参考，**不要使用**。

## ⚠️ 部署规则 / Deployment rule

**Do not deploy from local; deployment goes through Grok Bot after testing and owner confirmation; the live trading server is production.**

本仓库是源码镜像，供本地阅读/改代码/跑测试。不要在本地直接 `wrangler deploy` / `wrangler pages deploy`、不要 SSH 到生产服务器改东西。改完推分支 → 测试 → 主人确认 → 由 Grok Bot 部署。

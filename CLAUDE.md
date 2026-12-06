# cf-tgagnes · Claude 工作约定

Telegram 机器人 Worker（TP 看板日报 / 结算推送等）。用户说中文；看板的完整约定在 `jiadiliu101-lab/TP_dashboard` 的 CLAUDE.md。

## 时间
- 用户说的时间都是 **北京时间（UTC+8）**，用户电脑在 UTC+7。
- cron：只有一个 `*/10 * * * *`（2026-12-04 起）。日报 / 结算推送 / store 清理只在 UTC 16:00 / 16:10 / 16:20 = 北京 00:00 / 00:10 / 00:20 跑（`isDailyReportCron`、`isSettleCron` 按 scheduledTime 判断）；账号免费套餐总共 5 个 cron。

## 日报规则（2026-12-04 修复后）
- 日报统计北京当天 00:00:00–23:59:59，必须用看板 **定格后的日结快照**。00:00 / 00:10 只用快照；00:20 才用实时数据兜底（`isDailyReportCron`、`isFinalAttempt`）。有已发送锁，防重复发。
- 起因：12-03 日报在快照定格前发出，漏了 23:55 的 1000U（发了 21,000，正确 22,000）。

## 发布流程
1. 改动走分支 + PR；合并前把 `main` 推成备份分支 `backup/main-YYYYMMDD-HHMM`（北京时间，代理不能推 tag）。用户说「上线」后再合并。
2. **发布前完整检查（用户要求，每次必做，有问题不上线）**：PR 上的 `full-check` workflow（全部测试，含 11-30 日报模板，数据固定在 `test/fixtures/2026-11-30.json`）看结果；用真实地址文件核对查询卡片数字（和看板一致）；把检查结果（含失败项及原因）告诉用户。`admin.test.mjs` 要看板本地服务，看板仓库的 full-check 覆盖同类接口。
3. main 上 `src/**`、`wrangler.toml` 有改动会由 `.github/workflows/deploy-worker.yml` 自动 `wrangler deploy`（仓库密钥 `CLOUDFLARE_API_TOKEN`，只更新代码，不动机器人密钥）。
4. 回滚：Cloudflare 后台 → Workers → `cf-tgagnes` → Deployments 选旧版本，或 `npx wrangler rollback <版本号>`；同时把 `main` 恢复成备份分支内容。

## 重新生成某天日报（只读，不发送）
- 推一个临时分支，带 `scripts/render-report.mjs` 和只在该分支 push 时触发的 workflow，从 Actions 日志取文本。代理删不掉分支，用完请用户在 GitHub 删（`tmp/render-report-1203` 还没删）。

## 后端
- relay 在 AWS Lightsail `agnes-relay-2gb`（新加坡 18.140.17.186，端口 8788）；服务器上的 `deploy.sh` 只在改密钥 / 重设 webhook 时用。

## 安全
- 不要让用户把密钥贴到聊天里；Claude 不替用户输入密码 / Token。

## 结算推送
- 只推一级：二级 / 三级（按当前备注判断）的独立业绩、应结算并入推荐关系上最近的一级（同团队），根地址不算一级；合计不变（`rollupToL1`）。

## 查询服务器（tpq-query，2026-12-04 起，A 方案）
- 免费套餐每次请求最多 50 个子请求，查高位地址（大区/小区要拉很多文件）会超限导致不回复。重计算放到 Lightsail `agnes-relay-2gb` 上的独立服务 `tpq-query`（`server/tpq-server.mjs`，复用 `src/tpquery.js`），HTTPS 端口 8790，证书共用 `/etc/sniper/dash-tls/`，访问密钥共用 `/etc/sniper/agproxy.secret`（= Worker 的 `AGPROXY_KEY`）。
- Worker：设置了 `TPQ_SERVER_URL` 时，群查询和主人私聊查询先调服务器（`src/tpq-remote.js`，15 秒超时），失败退回本地计算。授权、限流、日报、结算推送仍在 Worker。
- 服务器资源上限：内存 200M、CPU 50%、Nice 10（同机有 sniper-dash / sniper-night / openmausbot，不能影响它们）。
- 更新服务器代码：main 合并后 Worker 自动部署时会把代码包打进 Worker（`server/build-bundle.sh` → `/tpq/bundle`，需 `x-tpq-key`），服务器上按 `server/install.sh` 顶部的第 1 条命令重新下载安装即可。
- 服务器上不放看板备注密钥：备注经 Worker 的 `/tpq/notes`（需 `x-tpq-key`，Worker 用自己的 `TP_NOTES_TOKEN` 代读）读取。可选：`install.sh set-notes-token` 后服务器直接读。

## 求购补单提醒（2026-12-04 起，`src/tp-buy-watch.mjs`）
- 每 10 分钟查一次：新合约里出价 ≥ 指导价（链上 `market(TP)`，buy_order `0xcbb4…9Ef5`）、仍在挂的 TP 求购单，剩余合计 < 100 TP（`BUY_WATCH_MIN_TP` 可改）时给主人发一条提醒。
- 只提醒一次：状态存在 store 的 `buywatch:state`；补回门槛以上后，下次再低于才再提醒。订单来自看板 `/v2/data-core.json`。

## 地址余额监控（2026-12-06 起，`src/bal-watch.mjs`）
- 每 10 分钟查 BSC 上 `0x0100Fd03B9adF535F04a8fE95A8fFd4bE8584873`：USDT（`0x55d3…7955`）< 100 或 BNB < 0.005 时，由 @Chat_061bot（`HOST_TG_BOT_TOKEN`）私聊主人。
- 每项只提醒一次：状态存 `balwatch:state`；充回门槛以上后，下次再低于才再提醒。要加地址 / 改门槛改 `WATCHES`。

## 查询卡片的大区 / 小区（2026-12-05 起，用户定的规则）
- 大区 = 业绩最大的一条直推线（直推本人 + 其伞下），随业绩自动切换；小区 = 伞下 − 大区（其余直推线之和）。
- 只有 1 个直推（一条线下去）：整个伞下都是大区，小区 0（小区 0 = 没有分支）；没有直推：大区 0、小区 0。
- 只用地址文件的 `directs`（看板按 个人+伞下 降序，最多 50 条）和 `directsTotal`，不再按备注团队计算、不需要额外请求（`bigLegSplit`）。
- 大区、小区都拆「1000U股东 + 认购」（大区 = 该直推线的股东 / 认购；小区 = 伞下 − 大区）；对不上时只显示合计。
- 群查询范围的「一级切断」仍按备注，与大区 / 小区无关。

## AI 业绩问答（2026-12-06 起，Agnes agnes-3.0-flash，`src/ai-qa.js`、`src/tpq-period.js`）
- 开关 `wrangler.toml` 的 `AI_QA`：off / owner（只对主人生效，先试用）/ all（所有群成员）。
- AI 只做分类和日期理解，**数字一律由查询服务器按定格快照算**：某天 / 某几天新增 = 结束那天 24:00 累计 − 开始前一天 24:00 累计；今天 = 最新地址文件 − 昨天 24:00。每日新增最早 2026-11-28 起，一次最多 31 天。常见时间说法（昨天、12月3日、最近7天、本周…）代码先解析，认不出才问 AI。
- **@TT996_bot 或回复机器人的消息才走 AI**（都不是的：只发地址照旧回卡片，其余沉默）。
- 群里：只能问 0x 地址（不能按备注名）；沿用群范围（根地址伞下 + 一级切断）和限流；**不在本群范围的地址只回「领导，这个地址不在本群的查询范围内哦。」，不给任何数字**（服务器回 scope:false）。只发地址照旧回查询卡片。
- @TT996_bot / 回复机器人，不带地址：业绩问题 → 请对方补地址；项目问题 → 现有知识库 /kb；**无关话题 → 回「这个问题我需要思考一下！」并转给主人**（主人自己发的不转）。
- 发布前 full-check 跑 `scripts/check-period-live.mjs`：根地址某天（伞下+个人）新增必须等于看板日结全站当天总业绩。
- 改了 `src/tpq-period.js` / `src/tpquery.js`，上线后要更新查询服务器（同上）。

## 主人私聊改设置（2026-12-06 起，`src/bot-settings.js`，存在 store 的 `cfg:settings`，改完立即生效）
- 可改：AI 问答开关（所有成员 / 只对我 / 关闭，优先于 `AI_QA`）、群里回复话术（不在范围 / 补地址 / 查询失败 / 太频繁 / 无关话题，外语自动翻译并缓存）、查地址限流（每人每分钟 / 每人每小时 / 每群每分钟）。
- 改法：直接说人话 → AI 理解 → 机器人列出改动 → 主人回「确认」才生效（10 分钟内）；命令 `/设置` `/ai` `/话术 名称 内容`（内容写「默认」恢复） `/限流 名称 次数` 立即生效；「撤销」恢复上一次。
- 不能改（写死）：数字只来自看板数据；群查询范围（根地址伞下 + 一级切断）；只有主人能改。话术不能带网址、最多 200 字。
- 称呼统一用「领导」（用户 12-06 定）：默认话术见 `DEFAULT_TEXTS`。
- **开场白**（12-06 起）：群里机器人发的每条回复前加「领导，我是Tokenplus AI官方客服小狸，很高兴为您服务！」（官方名 Tokenplus AI），正文开头的「领导，」去掉避免叫两次；发给主人的私聊 / 转接、日报、结算推送不加。按本群最近一次提问的语言翻译并缓存。私聊「/话术 开场白 关闭」可关掉，也可改成别的。

## 知识库「小狸」话术（2026-12-06 起，`src/kb-default.js`）
- 按用户提供的项目介绍图（01 项目介绍 / 02 战略伙伴 / 03 三大盈收 / 04 双代币经济 / 05 TP 公募认购 / 06 股东招募 / 07 理财模式）整理，和看板名称、数字对过。
- 主人私聊「/kb 推荐」预览、「/kb 推荐 确认」启用（原知识库备份到 `kb:prev`），「/kb 恢复」还原。
- 理财模式写成「规划」（机器人口径：理财板块暂未上线）；TPES 只介绍经济模型，不给合约地址。答疑提示词改成小狸人设：称呼「领导」、不重复自我介绍（开场白已加）。
- **旧合约 / 合约升级 / 迁移一律不提**（用户 12-06 要求）：知识库里没有；答疑提示词禁止；`answerOk` 用 `OLD_CONTRACT_RE` 拦下提到的回答（转「反馈中」）。
- 项目规则变了：改 `src/kb-default.js` 走 PR，或主人直接 /kb set / /kb add。

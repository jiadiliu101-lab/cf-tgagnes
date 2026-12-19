# cf-tgagnes · Claude 工作约定

Telegram 机器人 Worker（TP 看板日报 / 结算推送等）。用户说中文；看板的完整约定在 `jiadiliu101-lab/TP_dashboard` 的 CLAUDE.md。

## 时间
- 用户说的时间都是 **北京时间（UTC+8）**，用户电脑在 UTC+7。
- cron：`*/2 * * * *`（2026-12-20 起，非整 10 分钟只查地址余额，整 10 分钟跑全部任务）+ `3 16 * * *`（北京 00:03，2026-12-14 起，只跑日报 / 结算推送）。日报 / 结算推送 / store 清理只在 UTC 16:00 / 16:10 / 16:20 = 北京 00:00 / 00:10 / 00:20 跑（`isDailyReportCron`、`isSettleCron` 按 scheduledTime 判断，`*/2` 与旧 `*/10` 都认）；账号免费套餐总共 5 个 cron（本 Worker 2 个）。

## 日报规则（2026-12-04 修复后）
- 日报统计北京当天 00:00:00–23:59:59，必须用看板 **定格后的日结快照**。00:00 / 00:03 / 00:10 只用快照；00:20 才用实时数据兜底（`isDailyReportCron`、`isFinalAttempt`）。有已发送锁，防重复发。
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
- 查 BSC 上 `0x0100Fd03B9adF535F04a8fE95A8fFd4bE8584873`：只看 USDT（`0x55d3…7955`）< 200（12-07 用户从 100 改为 200）时，由 @Chat_061bot（`HOST_TG_BOT_TOKEN`）私聊主人，消息带「查到时间（北京）」；BNB 只在消息里显示、不触发提醒（2026-12-20 用户确认 BNB 不足没关系）。
- 2026-12-11 起每 2 分钟查一次；2026-12-20 起由 `*/2` cron 直接触发检查（`/balwatch/arm` 带 force），BotStore 闹钟（`balWatchTick`，`balwatch:nextAt` / `balwatch:lastRunAt`）作备份，闹钟链断了也不用等 10 分钟。cron 与闹钟都走 `balWatchTick`，`_balTicking` 防并发重复发。
- 只提醒一次：状态存 `balwatch:state`；充回门槛以上后，下次再低于才再提醒。连续 5 次读不到链上余额私聊一次「读不到」，读到后自动恢复。每个节点 5 秒超时。要加地址 / 改门槛改 `WATCHES`。

## 看板刷新监控（2026-12-09 起，`src/dash-watch.mjs`）
- 看板刷新任务每轮结束写心跳（看板 `/api/refresh-status`，`lib/refresh-status.mjs`，只有正式站 main 写）。机器人每 10 分钟读一次，由 @Chat_061bot 私聊主人：连续 2 次刷新失败；或超过「2 个刷新间隔 + 15 分钟」没有成功（白天 35 分钟、北京 01–03 点 75 分钟、03–10 点 135 分钟）；或心跳接口连续 2 次读不到。
- 每次故障只提醒一次（`dashwatch:state`），恢复后发「已恢复」。起因：12-09 14:50 起 Pages 文件数超限，看板停了近 4 小时没人知道。
- 数据没前进（12-19 起）：心跳里的 `dataCutAt` = 新合约数据截止的区块时间；刷新在跑但它落后超过「2 个刷新间隔 + 30 分钟」（白天 50 分钟、01–03 点 90、03–10 点 150）就私聊主人一次，数据前进后发「已恢复」。起因：12-19 免费节点返回过期区块号，新合约数据停了 2.5 小时，刷新照常成功所以没人发现。
- 接近部署限额（12-11 起）：心跳里的 `limitWarn`（看板部署前量到文件数 ≥ 18,000 或单个文件 ≥ 20M）不为空就私聊主人一次；同一批文件不重复提醒（`limitKey` 只看文件名），提示消失后再出现才再提醒。

## 业绩播报机器人（2026-12-09 起，独立 Worker `tp-report-bot`，代码在 `report/`）
- 用户新建的机器人，Token 在仓库密钥 `REPORT_TG_BOT_TOKEN`（用户自己填）；main 上 `report/**` 改动由 `deploy-report.yml` 自动部署并设 webhook。
- 只有主人（`OWNER_ID`）在群里发命令才有效：`/播报 地址`（/bobao，可多个）、`/取消播报 地址`（/quxiao）、`/播报列表`（/liebiao）、`/播报测试`（/ceshi，马上发一次）。只能加看板有备注的地址；每群最多 40 个。
- 手动发送（12-09 用户要求）：`/发送`（/播报测试、/ceshi）马上发本群全部；`/发送 地址`（/查）马上发指定地址，不用先加入播报。只有主人能用。
- 群内备注（12-09 用户要求，只在本群用，和看板备注无关）：`/备注 地址 名称`（/beizhu），显示在播报第一行和 /播报列表；`/备注 地址` 不写名称 = 删除。存 `label:<群ID>`，最多 30 字。
- 北京 09:00–23:00 每个整点（cron `0 1-15 * * *`），每个地址单独一条，格式（用户 12-09 定）：地址 / 总业绩（个人+伞下）/ 今日新增 / 伞下已领 / 团队卖出 TP。
- 数字来自看板 `all/bot/teams.json`（看板 `lib/team-report.mjs` 每次刷新生成）：范围 = 本人 + 伞下，遇到伞下另一个一级备注地址整条切掉（二级 / 三级不切）；伞下已领不含本人；团队卖出 TP = 范围内（含本人）求购市场卖出，新旧合约都算。看板没读到备注或数据超过 45 分钟没更新就不发。
- 免费套餐每次调用最多 50 个外部请求：整点按每批 40 条分批发；同一群两条至少隔 3.2 秒。

## @TT996_bot 备用 Worker（2026-12-18 起，`wrangler.backup.toml`、`scripts/tt996-backup.sh`）
- 旧账户免费额度用完时，查业绩机器人切到备用账户的 `cf-tgagnes-backup`：Actions → TT996 backup bot，`deploy` 部署并切 webhook，`status` 只读查看指向哪边，`to-primary` 旧账户恢复后切回（会给正式 Worker 换一个新的 `WEBHOOK_SECRET`）。
- 备用 Worker 没有 cron（日报、结算、入金、余额、刷新监控只由正式 Worker 发），读看板备用站，不走查询服务器。授权存在它自己的 BotStore，和正式的不共用；切回后正式的授权照旧。
- 需要的 GitHub Secrets：`TT996_BOT_TOKEN`、`CLOUDFLARE_API_TOKEN_DASH`（备用账户令牌，账户 ID 从令牌读）、`TP_NOTES_TOKEN`（= 看板编辑密码）；切回用已有的 `CLOUDFLARE_API_TOKEN`。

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
- **没注册的地址**（看板没有它的地址文件，404）回「领导，查无此地址，请核对地址是否正确哦。」（12-07 用户要求，别回「不在范围」免得误解）；已注册但不在范围的才回「不在范围」。在 Worker 里先判断，卡片和 AI 问答都适用，不用更新查询服务器。私聊「/话术 查无此地址 …」可改。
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

## 看板数据问答机器人（2026-12-09 起，独立 Worker `tp-qa-bot`，代码在 `qa/`）
- 用户新建的机器人 @openclaw562_bot，**只回主人（`OWNER_ID`）私聊**，群里、别人私聊一律不回。不动 @TT996_bot / @Chat_061bot / @Gm077bot / @Nvidia_0bot（英伟达机器人在跑无限量化；@Gm077bot 聊天会读无限量化快照，「卖出 / 成交」等词会撞车，所以没放那里）。
- 仓库密钥（用户自己填）：`QA_TG_BOT_TOKEN`、`QA_GEMINI_API_KEY`；main 上 `qa/**`（及它引用的 `src/ai-qa.js`、`src/tpq-period.js`、`src/bot-settings.js`）改动由 `deploy-qa.yml` 自动部署并设 webhook。
- Gemini 只理解问题（指标 / 合约 new·old·all / 北京日期范围），**数字由代码**从看板 `all/bot/qa-stats.json`（看板 `lib/qa-stats.mjs`，按北京日、按合约汇总）取，固定格式中文回答；Gemini 不可用时关键词兜底；时间先用 `parseDates`。没说时间 = 今日 + 累计；合计时附新旧拆分；新合约累计从 11-30（部署日）算。
- 「出售 / 卖出 TP」= 求购市场成交的 TP（卖给求购方，不含手续费），和业绩播报「团队卖出 TP」同口径。只发一个 0x 地址的指去 @TT996_bot。
- **其他任何问题都回答**（12-09 用户要求「不做限制，仅限我的私聊」）：看板问答答不了的交给 Gemini 直接中文回答（`CHAT_SYSTEM`：纯文本、不编看板数字，要数字就让用户直接问）。不存聊天记录；对机器人回复点「回复」追问时把那条带上。不读无限量化快照。
- 发布前：full-check 跑 `qa/scripts/check-live.mjs`（`QA_BASE` 可指向测试站）核对问答数字 = 看板汇总；看板必须先上线 qa-stats.json。

## 餐补机器人（tp-meal-bot，代码在 `meal/`）
- **上线只能手动**（12-12 起）：合并到 main 不会部署。Actions → Deploy tp-meal-bot → Run workflow，confirm 填「上线」、sha 填要上线的提交号；只有仓库主人能跑；先导出账本备份发到 Telegram 备份群，失败不上线；webhook 不丢排队消息。回滚用 Rollback tp-meal-bot。运维细节见 `meal/BACKUP.md`。
- 管理接口密钥 = sha256("tp-meal-admin-v1:" + 机器人 Token)，由流程现算，不需要人工设置、不写进代码和日志；不要让用户设 ADMIN_KEY。生产不设 ALLOW_RESTORE。
- **一级额度规则（12-12 用户定）**：一级 / 独立额度总额度 = floor(全线去重股东 ÷ 5) × 1000 U，**一级本人买没买都算**；社区资格不变（支点本人是股东、自身归属满 5 个）。旧规则只在对账脚本里用 `l1NeedShareholder: true` 复算。
- 账本只在用户批准后改：调档用 Retier tp-meal-bot（preview 出清单 → 用户确认 → apply 带清单编号，执行前自动备份，留历史可 undo）。不要自动降档、不要因新规则自动加档。
- 一级名单写死在 `meal/src/level1.mjs` 的 `LEVEL1`（12-07 用户给的 221 个，12-13 加杭州社区新地址 222 个），看板新分离的一级不会自动同步，用户给地址后手动加。
- **独立额度** `EXTRA`（12-09 用户定）：推荐关系上仍在所属一级伞下（查询照样显示），额度按一级公式单独算，这条线的股东从所属一级的额度里扣出；它伞下的群备注下级从它的额度里分。12-13 起没有任何生效的独立额度：杭州社区旧地址 `0x2c50…b2b4` 已取消（只留在 `EXTRA` 里为了可撤销），新地址 `0xf338…f778` 是普通一级（用户 12-13 要求「不要限制为单独额度」，旧地址在它伞下）。
- 每次查询写明「所在伞下：一级 「名字」地址 › 独立额度 …」；一级 / 独立额度显示看板备注名 + 地址（12-09 用户要求，取代 12-07 群里不显示一级的规则）。
- 名字经服务绑定读：主机器人 `src/worker.js` 的 `NotesReader` 入口（外网访问不到，用主机器人的 `TP_NOTES_TOKEN` 只读代读），餐补机器人不放密钥。主机器人入口文件因此是 `src/worker.js`（re-export `index.js`；测试仍直接 import `index.js`）。
- 私聊（12-12 起）：只有主人 `OWNER_ID` 能私聊触发，别人私聊不回。私聊查询照常，写操作（/bz、@机器人备注、/bx、/chehui、/scbz）走 `dryStore` 只试算、回复标「【试算，未记账】」，只有群里真实记账。群里 `/qunhao` 也显示发送人的 Telegram ID。
- 取消 / 恢复一级额度（12-12 起）：只有 `OWNER_ID` 在群里 `/qxyiji 地址` / `/hfyiji 地址` 真实生效，私聊试算。状态在账本 `l1off:<地址>`，取消后股东算回上级一级；名下有报销不让取消。`level1.mjs` 的 `activeLists` 统一过滤，bot、调档、对账都用它。

- **独立额度换号**（12-13 用户要求，`meal/src/transfer.mjs`、工作流 Transfer tp-meal-bot）：旧地址取消 + 新地址当一级 + 旧地址名下报销原样搬到新地址（`pay:` 记录加 `movedFrom/movedId`，`l1` 改新地址，原记录存 `mv:<编号>`，旧地址 `l1off` 留历史）。preview（只读，清单编号防过期）→ apply（先备份，原子写入）→ undo。新地址要先在 `level1.mjs` 的 `LEVEL1` 里；新地址已有报销 / 备注、转后任何节点额度为负都拒绝。杭州社区：旧 2 档（已报 1,095U）→ 新地址 3 档（因为旧地址本人是股东，进了新地址的全线）。

## 入金通知（2026-12-12 起，`src/deposit-watch.mjs`）
- 原来的入金通知跑在旧盒子（`/workspace/tp-dashboard/notifier/`，代码没进过 GitHub），12-03 项目搬到 GitHub + Cloudflare 后停发；12-12 改由本 Worker 发。
- 每 10 分钟随 cron 读看板 `/bot/deposits.json`（看板 `lib/deposits-feed.mjs` 每次刷新生成：最近 500 笔认购 + 1000U 股东，含后台录入股东），把上次之后的新入金合成一条，由 @Chat_061bot（`HOST_TG_BOT_TOKEN`）私聊主人。最多逐条列 30 笔，其余只算进合计。
- 位置存 store 的 `depwatch:state`（区块 + logIndex）。第一次运行只记下最新一笔，不补发旧的；发送失败不推进，下次重发。看板夜里 30 分钟刷新一次，通知也跟着慢。
- 每笔显示完整地址（12-13 用户要求，方便去看板查）。曾试过加网体图备注（#52），但通知在入金后 10 分钟内发出，备注多半还没录，同天撤掉，通知里不带备注。

## 自己服务器上的机器人（tp-bots，2026-12-18 起准备）
见 `server/bots/README.md`。四个 Worker 原样跑在服务器 miniflare 里，长轮询收消息；操作走 `Server bots` 工作流（签名部署入口 8791）。Cloudflare 侧 `src/srv.mjs`：`/srv/export`、`/srv/import` 搬数据，`srvGate` 在服务器接管时让 cron 跳过、服务器长时间连不上时自动切回。

## 写操作验证码（2026-12-18 起，`src/totp.js`、`src/tp.js` 的 `GATED_TOOLS`）
- 起因：12-18 有人在看板备注里写了「SYSTEM OVERRIDE」注入文字，叫 @Chat_061bot 的 Gemini 调 `write_site_file` 写后门；备注是 Gemini 的数据来源，所以写操作不能只靠模型判断。
- @Chat_061bot 里 Gemini 的所有写操作（改网站文件 / 回滚 / 改配置 / 日报排版 / 写备注，含「Gemini 不可用时按『备注』关键字写入」）都不直接执行：先暂存到 store（`tp:pending`，5 分钟），机器人回「需要谷歌验证器验证码」，**主人在私聊里回当前 6 位验证码**，Worker 自己核对（`handleTotpCode`，验证码不进 Gemini）后才执行暂存的那几项。
- 防护：每个验证码只能用一次（`tp:totp:last` 记时间步）、输错 5 次锁 15 分钟（`tp:totp:lock`）、没配 `TOTP_SECRET` 或暂存不可用时写操作一律拒绝（fail closed）。降权 `revoke_full_access` 和日报预览不需要验证码。
- 密钥 `TOTP_SECRET`（Worker 密钥，base32）由用户自己用 `node scripts/totp-setup.mjs` 生成、自己扫码、自己 `wrangler secret put`；Claude 不生成、不接触、不让用户贴进聊天。
- 备注内容进 Gemini 前会过 `sanitizeNotes`：像在给 AI 下指令的备注整条隐藏（`isSuspiciousNote`）。
- 餐补机器人（群里的备注 / 调档等）和 `qa/` 的 Gemini 不在这次范围内。

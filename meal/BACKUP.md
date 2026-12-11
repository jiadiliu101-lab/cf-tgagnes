# 餐补机器人：备份、恢复、上线、调档和回滚（2026-12-12 起）

适用于 Worker `tp-meal-bot` 的唯一 Durable Object（类 `MealStore`，对象名 `main`，SQLite 型）。
账本键：`tag:<地址>` 社区备注（含升档历史）、`pay:<地址>` 有效报销、`rev:<地址>` 撤回事件、`deltag:<地址>` 删除备注存档、`adj:<编号>` 调档记录。`sys:*` 是系统键（去重、数据源状态、恢复检查点），不进业务校验值。

**代码回滚和数据恢复是两件事。** 回滚代码不会还原数据；数据只能靠备份文件或 30 天时间点恢复（PITR）。

## 不需要人工设置任何密钥

管理接口的密钥 = `sha256("tp-meal-admin-v1:" + 机器人 Token)`。GitHub 流程用仓库密钥 `MEAL_TG_BOT_TOKEN` 现算，用 `::add-mask::` 屏蔽，不打印、不写文件、不进提交。
线上代码同时认派生密钥和（如果有）≥32 位的 Worker 密钥 `ADMIN_KEY`。第一次从旧版本升级时，部署流程会把派生密钥写进 `ADMIN_KEY`，让旧代码也能先导出备份。
生产**不设** `ALLOW_RESTORE`，所以恢复写入接口一直关着。

## 备份（只读）

- 每天北京时间 04:20：Actions「Backup tp-meal-bot」导出整本账本，校验后作为文件发到 Telegram 备份群（默认客服群 -1005679561445，可用仓库变量 `MEAL_BACKUP_CHAT_ID` 换成单独的备份群）。说明里有条数、档数合计、报销笔数和金额、文件 SHA-256。
- 每次上线、每次调档执行前都会先做一次同样的备份，备份失败就不继续。
- 群里 `/beifen` 显示当前账本条数、金额和校验值。
- 本机核对一份备份文件：`cd meal && node scripts/verify-backup.mjs 文件.json`（只打印条数、金额、SHA-256）。
- 本机对账（不连生产）：`node scripts/audit.mjs --data meal.json --backup 文件.json --out report.txt`。

## 上线（只能手动）

1. 合并 PR 到 main 不会部署。
2. Actions →「Deploy tp-meal-bot」→ Run workflow：`confirm` 填「上线」，`sha` 填 main 上要上线的提交号（前几位即可）。只有仓库主人能跑，绑定 `production-meal` 环境（可以在仓库设置里给它加必需审批人）。
3. 流程依次：跑全部测试 → 配置检查 → 上线前备份发到 Telegram → 部署（带提交号）→ 设 webhook（`drop_pending_updates=false`，不丢排队消息）→ 设群命令菜单 → 检查 `/health` 的版本号、webhook 地址和命令菜单。任何一步失败都在群里提醒。

## 回滚

- **代码**：Actions →「Rollback tp-meal-bot」，`confirm` 填「回滚」，`version` 可空（回到上一个版本）或填 Cloudflare 版本号。也可以 revert 提交后重新手动上线。
- **数据**：先找备份群里最近的备份文件。需要写回生产时必须你明确批准，步骤是：临时设 `ALLOW_RESTORE=1` → `POST /admin/restore`（先演练看差异）→ `?apply=1&confirm=<当前校验值>`（写入前自动再备份一次）→ 删掉 `ALLOW_RESTORE`。默认不删多出来的键（`deleteExtra=1` 要单独指定）。测试环境的备份不能写进生产。
- **时间点恢复**：`GET /admin/bookmark?at=ISO时间` 取书签，`POST /admin/pitr?bookmark=…`（同样需要 `ALLOW_RESTORE=1`），返回撤销这次恢复用的书签。30 天内有效。
- 恢复写到一半失败会留下恢复检查点，机器人自动停止写账本（查询照常），核对后用 `/admin/restore-clear?id=…` 解除。

## 按新规则调档（要你确认清单后才执行）

群里 `/tiaodang` 看清单（只看，不改账本）：每个社区当前锁定档数、新规则应得档数、差值、已报销、调整前后可用余额，负余额标 ❗。
正式执行用 Actions「Retier tp-meal-bot」：
1. `action=preview`：生成清单，CSV 发到 Telegram 备份群，页面显示清单编号和汇总。要排除个别地址就填 `skip`。
2. 你看过清单确认后：`action=apply`，`plan_id` 填清单编号，`confirm` 填「调档」，`skip` 和 preview 时一样。流程先备份，再执行；清单在这期间有任何变化（账本或链上数据）编号就会变，执行会被拒绝。
3. 每条改动写进该备注的历史（原档数、新档数、原因、清单编号），另存 `adj:<编号>` 记录；报销记录不动。
4. 撤销：`action=undo`，`plan_id` 填同一个编号，`confirm` 填「调档」。之后又被改过的地址会跳过并列出来。

## 数据源保护

看板数据超过 150 分钟没更新、格式不对、股东数比上次突降 20% 以上，机器人进入只读：查询照常并提示，新增备注、升档、报销一律拒绝。群里 `/shuju` 看状态。


## 私聊（2026-12-12 起）

- 只有主人（`wrangler.toml` 的 `OWNER_ID`）能私聊机器人，别人私聊没有反应；群里权限不变。
- 私聊里查询和群里一样；`/bz`、`@机器人 地址 名称`、`/bx`、`/chehui`、`/scbz` 只试算，回复开头标「【试算，未记账】」，真实账本不变。只有群里真实记账。
- 群里 `/qunhao` 会同时显示发送人的 Telegram ID。

## 取消 / 恢复一级额度（2026-12-12 起）

- 只有主人（`OWNER_ID`）在群里发 `/qxyiji 地址` 才真实生效，别人发会被拒绝；主人私聊只试算。
- 取消后这个地址不再单独算额度，它的股东算回上级一级，下面的社区备注改由上级划拨（备注和档数不变）。名下有报销时不让取消。
- 记录在账本 `l1off:<地址>`（进备份和校验值），每次取消 / 恢复都写历史，并记下改动前的数据恢复点（PITR 书签）。`/hfyiji 地址` 改回去。调档清单、对账脚本都按取消状态算。

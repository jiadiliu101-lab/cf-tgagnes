# tp-bots：在自己服务器上原样运行四个机器人 Worker

Cloudflare 免费额度两次被外部扫描用完（2026-12-18），用户要求把机器人搬到自己的服务器（Lightsail agnes-relay-2gb），
**功能、命令、回复、群授权、餐补规则全部照原样**，只换运行的地方。

- 运行方式：同一份 Worker 代码（`wrangler deploy --dry-run` 打包，和 Cloudflare 上的一致）跑在 miniflare（Cloudflare 官方的本地运行时，workerd）里。
  机器人改用 getUpdates 长轮询，不需要对外开 webhook 端口；cron 由 host.mjs 每分钟按原表达式触发；Durable Object 数据存在 /var/lib/tp-bots/data。
- 进程：`tp-bots`（host.mjs，用户 tpbots，内存上限 600M，崩了 systemd 自动拉起）；`tp-bots-agent`（agent.mjs，root，HTTPS 8791，部署入口）。
- 接管开关：/var/lib/tp-bots/state.json 的 `active`。没接管的 Worker 只是装着，不收消息、不跑 cron。
- 部署入口只认 GitHub 工作流的 Ed25519 签名（私钥由 TT996_BOT_TOKEN 现算，服务器只存公钥；换了这个 Token 要重跑一次安装）。
- Cloudflare 那边：设了 `SRV_HEALTH_URL`（以密钥形式）的 Worker 在服务器接管时 cron 跳过；服务器连续约 30 分钟连不上，自动把 webhook 指回 Cloudflare 并私信主人（src/srv.mjs）。

## 操作（GitHub Actions → Server bots）
health / status / logs 只读；deploy 推代码（起不来自动退回上一版）；rollback 回到某版本；restart。

## 一次性安装
TT996 backup bot 工作流选 `bootstrap`：备用 Worker 带上安装包，日志里给出安装包地址、校验值和部署公钥（都是 a–p 字母写法）。
用户在 Lightsail 网页 SSH 里粘一行命令（下载、核对校验值、`sudo bash install.sh <公钥>`）。安装只新增自己的文件和服务，不碰 tpq-query、sniper-*、openmausbot。

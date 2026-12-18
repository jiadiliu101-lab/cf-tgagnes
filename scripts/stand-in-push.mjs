// 旧 Cloudflare 账户额度用完的那一晚，由 GitHub Actions 代发北京 00:00 的「结算推送」（2026-12-18 加）。
// 日报只读看板静态文件、旧账户定时任务不受额度影响，照旧由旧机器人发；结算要读 /api/settle，被额度挡住才需要代发。
// 用的是机器人原来的代码（src/tp-settle-push.mjs）、原来的机器人 @Chat_061bot、原来的私聊对象，
// 只是换个地方跑：结算的 /api/settle 在主看板上被额度挡住，改读备用看板（数据是同一份复制）。
// 不打印任何令牌，也不打印推送正文（只打印是否发出、字数）。
//   node scripts/stand-in-push.mjs check   只读：核对令牌、两边看板数据、旧账户今天的运行情况
//   node scripts/stand-in-push.mjs run     只代发结算推送：北京 00:03 / 00:10 / 00:20 依次尝试（和原来同时），发出一次就停；主看板接口没被挡住就不发
import { runSettlePushCron } from "../src/tp-settle-push.mjs";

const MODE = process.argv[2] || "check";
const MAIN = "https://tp-dashboard-aeg.pages.dev";
const BACKUP = "https://tp-dashboard-383.pages.dev";
const OWNER_CHAT = "6911005579";
const OLD_ACCOUNT = "7561b56d30e5676bcb41c4ac059bcd55";
const token = process.env.HOST_TG_BOT_TOKEN || "";
const notesToken = process.env.TP_NOTES_TOKEN || "";

const memLock = () => { const m = new Map(); return { async get(k) { return m.get(k) ?? null; }, async put(k, v) { m.set(k, v); } }; };

async function botName() {
  if (!token) return "";
  const r = await fetch("https://api.telegram.org/bot" + token + "/getMe").then((x) => x.json()).catch(() => ({}));
  return r?.result?.username || "";
}

async function lastFrozen(base) {
  const j = await fetch(base + "/snapshots/index.json", { cache: "no-store" }).then((r) => r.json()).catch(() => null);
  const days = ((j && j.days) || []).map((d) => d.date).sort();
  return days[days.length - 1] || "无";
}

async function oldAccountToday() {
  const t = process.env.CLOUDFLARE_API_TOKEN || "";
  if (!t) return console.log("旧账户运行情况：缺 CLOUDFLARE_API_TOKEN，跳过");
  const now = new Date();
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  const query = `query($a:String!,$s:Time!,$u:Time!){viewer{accounts(filter:{accountTag:$a}){
    w:workersInvocationsAdaptive(limit:200,filter:{datetime_geq:$s,datetime_leq:$u,scriptName_in:["cf-tgagnes","tp-report-bot"]}){dimensions{scriptName status datetimeHour} sum{requests errors subrequests}}
    d:durableObjectsInvocationsAdaptiveGroups(limit:200,filter:{datetime_geq:$s,datetime_leq:$u}){dimensions{scriptName status datetimeHour} sum{requests errors}}
  }}}`;
  const r = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST", headers: { authorization: "Bearer " + t, "content-type": "application/json" },
    body: JSON.stringify({ query, variables: { a: OLD_ACCOUNT, s: since, u: now.toISOString() } }),
  }).then((x) => x.json()).catch((e) => ({ errors: [{ message: String(e) }] }));
  if (r.errors?.length) return console.log("旧账户运行情况读不到：", r.errors.map((e) => e.message).join("; ").slice(0, 200));
  const acc = r.data?.viewer?.accounts?.[0] || {};
  const line = (x) => `${x.dimensions.datetimeHour.slice(11, 13)}时UTC ${x.dimensions.scriptName} ${x.dimensions.status} 次数${x.sum.requests} 出错${x.sum.errors}` + (x.sum.subrequests != null ? ` 子请求${x.sum.subrequests}` : "");
  const sort = (a, b) => (a.dimensions.datetimeHour + a.dimensions.scriptName).localeCompare(b.dimensions.datetimeHour + b.dimensions.scriptName);
  console.log("== 旧账户 Worker 今天（UTC）逐小时 ==");
  for (const x of (acc.w || []).sort(sort)) console.log(line(x));
  console.log("== 旧账户 Durable Object 今天（UTC）逐小时 ==");
  for (const x of (acc.d || []).sort(sort)) console.log(line(x));
}

async function check() {
  const name = await botName();
  console.log("HOST_TG_BOT_TOKEN：", token ? (name ? "@" + name : "读不到机器人名（令牌不对？）") : "还没设");
  console.log("主看板最后定格日：", await lastFrozen(MAIN));
  console.log("备用看板最后定格日：", await lastFrozen(BACKUP));
  const st = await fetch(BACKUP + "/api/settle?from=2026-12-17&to=2026-12-17", { headers: { "X-Edit-Token": notesToken } })
    .then(async (r) => [r.status, await r.json().catch(() => ({}))]).catch((e) => [String(e), {}]);
  console.log("备用看板结算接口：HTTP", st[0], "12-17 已锁定：", !!st[1]?.days?.["2026-12-17"]);
  const m = await fetch(MAIN + "/api/settle").then(async (r) => r.status + " " + (await r.text()).slice(0, 40).replace(/\s+/g, " ")).catch((e) => String(e));
  console.log("主看板结算接口（不带令牌）：", m, "→", (await mainBlocked()) ? "被挡住（今晚需要代发）" : "正常（旧机器人能自己发）");
  await oldAccountToday();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 主看板的结算接口是否被额度挡住。接口正常时不带令牌会回 401 的 JSON；额度用完时 Pages 改回静态页（404 网页）或回 429 / 1027。
// 挡住时旧账户的结算推送整晚发不出，才由这里代发；接口正常说明旧机器人能自己发，这里就不发，免得发两遍。
async function mainBlocked() {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(MAIN + "/api/settle", { signal: AbortSignal.timeout(15000) });
      const type = r.headers.get("content-type") || "";
      await r.text().catch(() => "");
      return !((r.status === 401 || r.status === 200) && type.includes("json"));
    } catch { await sleep(5000); }
  }
  return false; // 连不上主看板：不确定就不代发
}

async function run() {
  if ((await botName()) !== "Chat_061bot") { console.log("::error::HOST_TG_BOT_TOKEN 不是 @Chat_061bot 的令牌（或还没设），不发"); process.exit(1); }
  const now = new Date();
  // 目标：接下来的北京 00:00（UTC 16:00）。日报只读静态文件，旧账户的定时任务今天一直正常，照旧由它自己发；这里只代发结算推送。
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - (now.getUTCHours() < 4 ? 86400000 : 0);
  const at = (m) => day + 16 * 3600000 + m * 60000;
  const lock = memLock();
  const env = { HOST_TG_BOT_TOKEN: token, ALLOWED_CHAT_ID: OWNER_CHAT, TP_DASHBOARD_URL: BACKUP, TP_NOTES_TOKEN: notesToken };
  for (const [m, cron] of [[3, "3 16 * * *"], [10, "10 16 * * *"], [20, "20 16 * * *"], [35, "20 16 * * *"]]) {
    const wait = at(m) - Date.now();
    if (wait > 0) { console.log(`等到北京 00:${String(m).padStart(2, "0")}（约 ${Math.round(wait / 60000)} 分钟）`); await sleep(wait); }
    if (!(await mainBlocked())) { console.log(`00:${m} 主看板结算接口没被挡住：旧机器人会自己发，这里不代发`); return; }
    const s = await runSettlePushCron({ cron, scheduledTime: at(Math.min(m, 20)) }, env, { lock });
    console.log(`00:${m} 结算推送：`, JSON.stringify({ ok: s.ok, date: s.date, chars: s.chars, skipped: s.skipped, error: s.error, description: s.description }));
    if (s.ok) { console.log("结果：结算推送已代发，Telegram 回 ok"); return; }
  }
  console.log("::error::结果：结算推送没发出");
  process.exit(1);
}

if (MODE === "check") await check();
else if (MODE === "run") await run();
else { console.log("用法：check | run"); process.exit(1); }

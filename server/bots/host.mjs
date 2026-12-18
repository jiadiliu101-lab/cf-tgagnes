// tp-bots 主程序：在自己的服务器上原样运行四个 Cloudflare Worker（同一份打包代码，Miniflare / workerd 运行时），
// 机器人消息改用长轮询（getUpdates）取，再按原来 webhook 的路径交给对应 Worker；cron 按原来的表达式（UTC）定时触发。
// 只有 state.json 里 active 的 Worker 才会收消息、跑 cron；其余只是装着，不对外做任何事。
// 本机接口只监听 127.0.0.1:18811（给同机的 tp-bots-agent 用）。日志里不打印任何密钥。
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { parseCron, cronMatches } from "./cron.mjs";

const APP = process.env.TPB_APP || "/opt/tp-bots/current";
const ETC = process.env.TPB_ETC || "/etc/tp-bots";
const VAR = process.env.TPB_VAR || "/var/lib/tp-bots";
const LOCAL_PORT = Number(process.env.TPB_LOCAL_PORT || 18811);
const PUBLIC_ORIGIN = process.env.TPB_PUBLIC_ORIGIN || "https://18-140-17-186.sslip.io:8791";
const OWNER_ID = "6911005579";
const TG = process.env.TPB_TG_BASE || "https://api.telegram.org";

const log = (...a) => console.log(new Date().toISOString(), ...a);
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const writeJson = (f, v) => { const t = f + ".tmp"; fs.writeFileSync(t, JSON.stringify(v), { mode: 0o600 }); fs.renameSync(t, f); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const conf = readJson(path.join(APP, "dist/workers.json"), null);
if (!conf) { log("缺少 dist/workers.json，退出"); process.exit(1); }
const secrets = readJson(path.join(ETC, "secrets.json"), {});
const state = readJson(path.join(VAR, "state.json"), { active: {} });
const version = (() => { try { return fs.readFileSync(path.join(APP, "VERSION"), "utf8").trim(); } catch { return "dev"; } })();
let localKey = "";
try { localKey = fs.readFileSync(path.join(VAR, "local.key"), "utf8").trim(); } catch {}
if (localKey.length < 32) { localKey = crypto.randomBytes(32).toString("hex"); fs.writeFileSync(path.join(VAR, "local.key"), localKey, { mode: 0o600 }); }

// 每次启动给每个机器人生成新的校验值，只在本进程内用（原 webhook 的 secret 不需要搬）。
const hookSecrets = {};
const envFor = (w) => {
  const env = { ...w.vars, ...(secrets[w.name] || {}), CODE_VERSION: version };
  for (const b of w.bots) env[b.secret] = hookSecrets[w.name + ":" + b.id] ||= crypto.randomBytes(24).toString("hex");
  // 服务器上的 Worker 不做 Cloudflare 侧的「服务器是否在线」判断
  delete env.SRV_HEALTH_URL;
  // 搬家时把 Cloudflare 上导出的数据写进来（/srv/import、餐补的 /admin/restore）；只在本机、经部署入口签名调用
  env.SRV_ALLOW_IMPORT = "1";
  // 查询服务器和中转就在本机，访问密钥用本机文件（systemd 凭据）
  const ag = credRead("agproxy_key");
  if (ag && !env.AGPROXY_KEY && w.name === "cf-tgagnes") env.AGPROXY_KEY = ag;
  for (const k of Object.keys(env)) if (env[k] === null || env[k] === undefined) delete env[k];
  return env;
};
function credRead(name) {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  if (!dir) return "";
  try { return fs.readFileSync(path.join(dir, name), "utf8").trim(); } catch { return ""; }
}

const mf = new Miniflare(convertV4MiniflareOptions({
  host: "127.0.0.1", port: 0,
  defaultPersistRoot: path.join(VAR, "data"),
  workers: conf.workers.map((w) => ({
    name: w.name,
    modules: true,
    rootPath: path.join(APP, "dist"),
    scriptPath: w.script,
    compatibilityDate: w.compatibilityDate,
    compatibilityFlags: w.compatibilityFlags,
    bindings: envFor(w),
    durableObjects: w.durableObjects,
    serviceBindings: w.serviceBindings,
  })),
}));
await mf.ready;
const fetchers = {};
for (const w of conf.workers) fetchers[w.name] = await mf.getWorker(w.name);
log("tp-bots 启动", version, "运行中：", conf.workers.map((w) => w.name + (state.active[w.name] ? "(接管)" : "(待命)")).join(" "));

const status = { startedAt: Date.now(), version, bots: {}, crons: {} };
const isActive = (name) => !!(state.active && state.active[name]);

// ---------- 提醒主人（用 @Chat_061bot，没有就用查业绩机器人），同一件事 1 小时最多一次 ----------
const alerted = new Map();
async function alertOwner(key, text) {
  const last = alerted.get(key) || 0;
  if (Date.now() - last < 3600_000) return;
  alerted.set(key, Date.now());
  const tok = secrets["cf-tgagnes"]?.HOST_TG_BOT_TOKEN || secrets["cf-tgagnes"]?.TELEGRAM_BOT_TOKEN;
  if (!tok) return;
  try {
    await fetch(`${TG}/bot${tok}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: OWNER_ID, text: "【服务器机器人】" + text }) });
  } catch {}
}

// ---------- 长轮询 ----------
const offsets = readJson(path.join(VAR, "offsets.json"), {});
const saveOffsets = () => writeJson(path.join(VAR, "offsets.json"), offsets);

async function tg(token, method, body, timeoutMs = 15000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(`${TG}/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}), signal: ac.signal });
    return await r.json().catch(() => ({ ok: false, description: "HTTP " + r.status }));
  } finally { clearTimeout(t); }
}

async function deliver(w, b, update) {
  const url = PUBLIC_ORIGIN + b.path;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetchers[w.name].fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": hookSecrets[w.name + ":" + b.id] },
        body: JSON.stringify(update),
      });
      await r.arrayBuffer().catch(() => {});
      if (r.status < 500) return r.status;
      log(b.id, "处理返回", r.status, "重试");
    } catch (e) { log(b.id, "处理出错", String(e && e.message || e).slice(0, 120)); }
    await sleep(1000 * (i + 1));
  }
  return 0;
}

async function pollLoop(w, b) {
  const token = secrets[w.name]?.[b.token];
  const st = status.bots[b.id] = { worker: w.name, lastOk: 0, lastUpdate: 0, handled: 0, error: "" };
  if (!token) { st.error = "没有 Token"; return; }
  // 接管前读原 webhook 的设置（allowed_updates）；webhook 还在就删掉（不丢排队消息）。
  let allowed;
  for (;;) {
    const info = await tg(token, "getWebhookInfo", {}).catch((e) => ({ ok: false, description: String(e) }));
    if (info.ok) {
      allowed = info.result.allowed_updates;
      if (info.result.url) {
        const del = await tg(token, "deleteWebhook", { drop_pending_updates: false });
        if (!del.ok) { st.error = "删 webhook 失败：" + del.description; await sleep(30000); continue; }
        log(b.id, "已从 webhook 切到服务器长轮询");
      }
      break;
    }
    st.error = "getWebhookInfo 失败：" + info.description;
    await sleep(15000);
  }
  if (allowed) offsets[b.id + ":allowed"] = allowed; else allowed = offsets[b.id + ":allowed"];
  let fails = 0;
  while (isActive(w.name)) {
    let res;
    try {
      res = await tg(token, "getUpdates", { offset: offsets[b.id] || 0, timeout: 50, ...(allowed ? { allowed_updates: allowed } : {}) }, 65000);
    } catch (e) { res = { ok: false, description: String(e && e.message || e) }; }
    if (!res.ok) {
      fails++;
      st.error = String(res.description || "").slice(0, 160);
      // 409 = 有人又设了 webhook（例如 Cloudflare 侧在服务器失联时接管了）。不抢回来，停下并提醒，等人工处理。
      if (res.error_code === 409) {
        log(b.id, "webhook 被重新设置，停止轮询");
        status.bots[b.id].stopped = "webhook 已被设置（可能已退回 Cloudflare）";
        await alertOwner("409:" + b.id, `@${b.id} 的消息已经不由服务器处理（webhook 被重新设置），服务器这边已停下，等确认后再切回。`);
        return;
      }
      if (fails >= 10) await alertOwner("poll:" + b.id, `${b.id} 机器人连续 ${fails} 次取消息失败：${st.error}`);
      await sleep(Math.min(30000, 2000 * fails));
      continue;
    }
    fails = 0; st.error = ""; st.lastOk = Date.now();
    const ups = res.result || [];
    if (!ups.length) continue;
    // 和 webhook 一样可以并发处理（最多 8 条一起），全部交给 Worker 后再前移 offset。
    for (let i = 0; i < ups.length; i += 8) {
      await Promise.all(ups.slice(i, i + 8).map((u) => deliver(w, b, u)));
    }
    offsets[b.id] = ups[ups.length - 1].update_id + 1;
    saveOffsets();
    st.lastUpdate = Date.now(); st.handled += ups.length;
  }
}

// ---------- cron ----------
const crons = conf.workers.flatMap((w) => (w.crons || []).map((c) => ({ w, expr: c, parsed: parseCron(c) })));
async function cronTick(now) {
  for (const c of crons) {
    if (!isActive(c.w.name) || !cronMatches(c.parsed, now)) continue;
    const k = c.w.name + " " + c.expr;
    status.crons[k] = { at: now.getTime(), ok: null };
    fetchers[c.w.name].scheduled({ cron: c.expr, scheduledTime: now }).then(
      (r) => { status.crons[k].ok = r && r.outcome ? r.outcome === "ok" : true; },
      (e) => { status.crons[k].ok = false; log("cron 出错", k, String(e && e.message || e).slice(0, 120)); },
    );
  }
}
(function scheduleCron() {
  const now = Date.now();
  const next = Math.floor(now / 60000) * 60000 + 60000;
  setTimeout(() => { cronTick(new Date(next)).catch(() => {}); scheduleCron(); }, next - now + 200);
})();

// ---------- 本机接口 ----------
const publicStatus = () => ({
  ok: true, app: "tp-bots", ts: Date.now(), version, startedAt: status.startedAt,
  active: Object.fromEntries(conf.workers.map((w) => [w.name, isActive(w.name)])),
  bots: Object.fromEntries(Object.entries(status.bots).map(([k, v]) => [k, { worker: v.worker, lastOkAgeSec: v.lastOk ? Math.round((Date.now() - v.lastOk) / 1000) : null, handled: v.handled, error: v.error ? v.error.slice(0, 80) : "", stopped: v.stopped || "" }])),
  crons: Object.fromEntries(Object.entries(status.crons).map(([k, v]) => [k, { ageSec: Math.round((Date.now() - v.at) / 1000), ok: v.ok }])),
});

const srv = http.createServer(async (req, res) => {
  const send = (code, obj, type = "application/json; charset=utf-8") => { res.writeHead(code, { "content-type": type, "cache-control": "no-store" }); res.end(typeof obj === "string" ? obj : JSON.stringify(obj)); };
  try {
    const u = new URL(req.url, "http://local");
    if (req.method === "GET" && u.pathname === "/health") return send(200, publicStatus());
    // 原 Worker 的媒体文件地址（生图 / 视频给 Telegram 拉取）
    if (req.method === "GET" && u.pathname.startsWith("/media/")) {
      const r = await fetchers["cf-tgagnes"].fetch(PUBLIC_ORIGIN + u.pathname);
      res.writeHead(r.status, { "content-type": r.headers.get("content-type") || "application/octet-stream" });
      return res.end(Buffer.from(await r.arrayBuffer()));
    }
    const k = String(req.headers["x-local-key"] || "");
    if (k.length !== localKey.length || !crypto.timingSafeEqual(Buffer.from(k), Buffer.from(localKey))) return send(403, { error: "forbidden" });
    if (req.method === "POST" && u.pathname === "/worker") {
      // 给 agent 用：在本机直接调某个 Worker 的接口（导入数据、体检）。
      const chunks = []; for await (const c of req) chunks.push(c);
      const q = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (!fetchers[q.worker]) return send(404, { error: "no worker" });
      const r = await fetchers[q.worker].fetch(PUBLIC_ORIGIN + q.path, { method: q.method || "GET", headers: q.headers || {}, body: q.body === undefined ? undefined : (typeof q.body === "string" ? q.body : JSON.stringify(q.body)) });
      return send(200, { status: r.status, body: await r.text() });
    }
    return send(404, { error: "not found" });
  } catch (e) { send(500, { error: String(e && e.message || e).slice(0, 200) }); }
});
srv.listen(LOCAL_PORT, "127.0.0.1", () => log("本机接口 127.0.0.1:" + LOCAL_PORT));

for (const w of conf.workers) if (isActive(w.name)) for (const b of w.bots) pollLoop(w, b).catch((e) => log(b.id, "轮询退出", String(e)));

const stop = async () => { log("退出"); saveOffsets(); try { await mf.dispose(); } catch {} process.exit(0); };
process.on("SIGTERM", stop); process.on("SIGINT", stop);

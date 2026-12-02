/**
 * 开发助手（@TT996_bot / @Nvidia_0bot 私聊命令）。
 * Worker 只负责：鉴权、排队、调用模型、发 Telegram。
 * 真正改文件/部署/重启由共享电脑上的执行器（/workspace/agnes-dev/runner.py）完成，
 * 它用 X-Relay-Secret 拉取任务。密钥永远不进模型上下文，所有出站文本都会再过一遍脱敏。
 * /改 和 /查：Agnes 走 Agnes 模型；英伟达机器人走 NVIDIA Integrate API（不走 Agnes）。
 */
import { agnesJson } from "./agnes.js";
import { nvidiaGenerate } from "./nvidia.js";

export const DEV_HELP =
  "开发命令（只有你能用）：\n" +
  "/改 需求  让 Agnes 修改代码（网站 site: 或服务器 server:），自动备份、检查、部署\n" +
  "/查 问题  让 Agnes 读代码和日志帮你排查（只读）\n" +
  "/服务 状态|启动|停止|重启 名字  例如 /服务 重启 sniper-night\n" +
  "/日志 名字 [行数]  例如 /日志 sniper-live 80\n" +
  "/回滚 [任务号]  撤销最近一次（或指定）修改\n" +
  "/部署  重新部署网站\n" +
  "/记录  最近的修改记录\n" +
  "/状态  执行器和服务状态\n" +
  "/取消  清空排队中的任务\n" +
  "/帮助  查看本说明\n\n" +
  "前面加 pro 用 agnes-2.5-pro，例如：/改 pro 把夜盘页面的标题改成…\n" +
  "不会读取或显示任何私钥/密钥；不会执行转账或提现。";

const NVIDIA_DEV_HELP =
  "开发命令（只有你能用）：\n" +
  "/改 需求  让英伟达 Nemotron 修改代码（网站 site: 或服务器 server:），自动备份、检查、部署\n" +
  "/查 问题  让英伟达 Nemotron 读代码和日志帮你排查（只读）\n" +
  "/服务 状态|启动|停止|重启 名字  例如 /服务 重启 sniper-night\n" +
  "/日志 名字 [行数]  例如 /日志 sniper-live 80\n" +
  "/回滚 [任务号]  撤销最近一次（或指定）修改\n" +
  "/部署  重新部署网站\n" +
  "/记录  最近的修改记录\n" +
  "/状态  执行器和服务状态\n" +
  "/取消  清空排队中的任务\n" +
  "/帮助  查看本说明\n\n" +
  "前面加 pro 目前与默认相同，都用 nvidia/nemotron-3.5-lightning-30b-a3b（工作列表里没有更强的可用模型），例如：/改 pro 把夜盘页面的标题改成…\n" +
  "不会读取或显示任何私钥/密钥；不会执行转账或提现。";

export function devHelp(bot) {
  return bot === "nvidia" ? NVIDIA_DEV_HELP : DEV_HELP;
}

const ALIASES = {
  "改": "edit", "edit": "edit", "修改": "edit",
  "查": "ask", "ask": "ask", "debug": "ask", "排查": "ask",
  "服务": "svc", "svc": "svc",
  "日志": "logs", "logs": "logs",
  "回滚": "rollback", "rollback": "rollback",
  "部署": "deploy", "deploy": "deploy",
  "记录": "changes", "changes": "changes",
  "状态": "status", "status": "status",
  "取消": "cancel", "cancel": "cancel",
  "帮助": "devhelp", "devhelp": "devhelp",
};

const TRANSFER_RE =
  /(提现|提币|出金|转出|转走|转给|(?<!跳)转到|转账给|打款|汇款|划转|归集|withdraw|transfer\s+(sol|usdt|usdc|bnb|eth|funds?|tokens?|money)|send\s+(sol|usdt|usdc|bnb|funds?|money)|sweep\s+(funds?|wallet|sol|bnb))/i;
const SECRET_ASK_RE =
  /(私钥|助记词|密钥|秘钥|private\s*key|secret\s*key|mnemonic|seed\s*phrase|api[\s_-]*key|token\s*(值|是多少)|\/etc\/sniper|\.env\b|LIVE_SWITCH_PIN|keypair)/i;
const SECRET_VERB_RE = /(读出|打印|显示|发给|告诉|输出|导出|看看|是什么|是多少|\bcat\b|print|show|dump|echo|发我|给我|reveal)/i;

export function parseDev(text) {
  const m = String(text || "").match(/^\/([\u4e00-\u9fa5]{1,2}|[A-Za-z]+)(?:@[A-Za-z0-9_]+)?(?:\s+|$)([\s\S]*)$/);
  if (!m) return null;
  const name = ALIASES[m[1]] || ALIASES[m[1].toLowerCase()];
  if (!name) return null;
  return { name, rest: (m[2] || "").trim() };
}

export function devGuard(text) {
  const t = String(text || "");
  if (TRANSFER_RE.test(t)) return "transfer";
  if (SECRET_ASK_RE.test(t) && SECRET_VERB_RE.test(t)) return "secret";
  return "";
}

export function redact(s) {
  return String(s == null ? "" : s)
    .replace(/\d{8,12}:[A-Za-z0-9_-]{30,}/g, "[已隐藏]")
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]{8,}=*/gi, "Bearer [已隐藏]")
    .replace(/\b(sk|nvapi|ghp|gho|xox[bap])[-_][A-Za-z0-9_-]{12,}/g, "[已隐藏]")
    .replace(/AIza[0-9A-Za-z_-]{30,}/g, "[已隐藏]")
    .replace(/\b[xt]prv[1-9A-HJ-NP-Za-km-z]{100,}/g, "[已隐藏]")
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{80,}\b/g, "[已隐藏]")
    .replace(/\b(0x)?[0-9a-fA-F]{64}\b/g, "[已隐藏]")
    .replace(/\[\s*(\d{1,3}\s*,\s*){31,}\d{1,3}\s*\]/g, "[已隐藏]")
    .replace(/([?&](api[-_]?key|apikey|key|token|secret|access_token)=)[^&\s"'<>]{8,}/gi, "$1[已隐藏]")
    .replace(/((?:[a-z]{3,8} ){11,23}[a-z]{3,8})\b/g, "[已隐藏]");
}

function storeStub(env) {
  return env.STORE.get(env.STORE.idFromName("main3"));
}

async function store(env, path, body) {
  const res = await storeStub(env).fetch("https://store" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  if (!res.ok) throw new Error("store " + res.status);
  return res.json();
}

function botName(bot) {
  return bot === "nvidia" ? "nvidia" : "agnes";
}

function tgToken(env, bot) {
  return bot === "nvidia" ? env.NVIDIA_TG_BOT_TOKEN : env.TELEGRAM_BOT_TOKEN;
}

async function tgSend(env, chatId, text, bot) {
  const parts = [];
  let s = redact(text);
  while (s.length > 3900) { parts.push(s.slice(0, 3900)); s = s.slice(3900); }
  parts.push(s);
  const token = tgToken(env, bot);
  let last;
  for (const p of parts) {
    const r = await fetch("https://api.telegram.org/bot" + token + "/sendMessage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: p, disable_web_page_preview: true }),
    });
    last = await r.json().catch(() => ({ ok: false }));
  }
  return last;
}

async function reply(env, chatId, text, silent, bot) {
  if (silent) return store(env, "/dev/outbox/push", { text: redact(text) });
  return tgSend(env, chatId, text, bot);
}

function ago(ms) {
  if (!ms) return "从未";
  const s = Math.round((Date.now() - ms) / 1000);
  return s < 120 ? s + " 秒前" : Math.round(s / 60) + " 分钟前";
}

/** Handle a dev command from the allowed private chat. Returns true when handled. */
export async function handleDevCommand(env, chatId, text, opts = {}) {
  const p = parseDev(text);
  if (!p) return false;
  const silent = !!opts.silent;
  const bot = botName(opts.bot);
  // 2026-12-01：开发权限只保留给 @Nvidia_0bot，Agnes 不再处理任何开发命令。
  if (bot !== "nvidia") return false;
  if (p.name === "devhelp") { await reply(env, chatId, devHelp(bot), silent, bot); return true; }

  const guard = devGuard(p.rest);
  if (guard === "transfer") {
    await reply(env, chatId, "这个我不能做：开发助手不执行也不编写任何转账、提现、归集资金的操作。需要动资金请直接找 Grok Bot 并由你本人确认。", silent, bot);
    return true;
  }
  if (guard === "secret") {
    await reply(env, chatId, "这个我不能做：私钥、助记词、API 密钥、bot token、.env 文件内容都不会被读取或显示。代码里照常用环境变量即可。", silent, bot);
    return true;
  }

  if (p.name === "cancel") {
    const r = await store(env, "/dev/cancel", {});
    await reply(env, chatId, "已清空排队任务 " + (r.cleared || 0) + " 个。正在执行的任务不会被打断。", silent, bot);
    return true;
  }

  if (p.name === "status") {
    const st = await store(env, "/dev/state", {});
    const online = st.lastSeen && Date.now() - st.lastSeen < 90000;
    await reply(env, chatId,
      "执行器：" + (online ? "在线" : "离线") + "（上次联系 " + ago(st.lastSeen) + "）\n" +
      "排队：" + (st.queue || 0) + "，执行中：" + (st.running ? "#" + st.running.id + " " + st.running.type : "无") + "\n" +
      (online ? "服务器状态稍后由执行器发来。" : "执行器离线时命令会排队，等它上线再执行。"), silent, bot);
    if (online) await store(env, "/dev/enqueue", { job: { type: "status", text: "", silent, bot } });
    return true;
  }

  if ((p.name === "edit" || p.name === "ask") && !p.rest) {
    await reply(env, chatId, p.name === "edit" ? "请写上要改什么，例如：/改 把网站首页标题改成 无限量化 Pro" : "请写上问题，例如：/查 夜盘为什么一直重启", silent, bot);
    return true;
  }
  if (p.name === "svc" && !p.rest) {
    await reply(env, chatId, "用法：/服务 状态|启动|停止|重启 名字，例如 /服务 重启 sniper-night", silent, bot);
    return true;
  }
  if (p.name === "logs" && !p.rest) {
    await reply(env, chatId, "用法：/日志 名字 [行数]，例如 /日志 sniper-night 80", silent, bot);
    return true;
  }

  const r = await store(env, "/dev/enqueue", { job: { type: p.name, text: p.rest, silent, bot } });
  const online = r.lastSeen && Date.now() - r.lastSeen < 90000;
  const label = { edit: "修改", ask: "排查", svc: "服务操作", logs: "查日志", rollback: "回滚", deploy: "部署", changes: "查记录" }[p.name] || p.name;
  if (p.name === "edit" || p.name === "ask" || p.name === "rollback" || p.name === "deploy" || !online) {
    await reply(env, chatId,
      "已收到" + label + "任务 #" + r.id + (r.ahead ? "，前面还有 " + r.ahead + " 个" : "") + "。" +
      (online ? "" : "\n注意：执行器现在离线，任务会排队等它上线。"), silent, bot);
  }
  return true;
}

function wantNvidiaLlm(body) {
  if (body.provider === "nvidia") return true;
  const model = String(body.model || "");
  return model.startsWith("nvidia/") || model.startsWith("deepseek-ai/");
}

/** Runner-facing HTTP endpoints under /dev/*, authenticated with X-Relay-Secret. */
export async function handleDevHttp(request, env, url, safeEqual) {
  const got = request.headers.get("X-Relay-Secret") || "";
  if (!env.RELAY_SECRET || !safeEqual(got, env.RELAY_SECRET)) return new Response("unauthorized", { status: 401 });
  const body = await request.json().catch(() => ({}));
  const path = url.pathname;
  const chatId = String(env.ALLOWED_CHAT_ID || "");
  const out = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } });

  if (path === "/dev/pull") return out(await store(env, "/dev/pull", {}));
  if (path === "/dev/done") return out(await store(env, "/dev/done", body));
  if (path === "/dev/state") return out(await store(env, "/dev/state", {}));
  if (path === "/dev/outbox") return out(await store(env, "/dev/outbox/take", {}));
  if (path === "/dev/send") {
    const bot = botName(body.bot);
    const r = await reply(env, chatId, String(body.text || ""), !!body.silent, bot);
    return out({ ok: !!(r && (r.ok || r.queued)) });
  }
  if (path === "/dev/test") {
    const bot = botName(body.bot);
    const handled = await handleDevCommand(env, chatId, String(body.text || ""), { silent: true, bot });
    return out({ ok: true, handled });
  }
  if (path === "/dev/notescheck") {
    // 只读自检：备注接口用 Worker 的 TP_NOTES_TOKEN 能否读到（只返回状态和条数），以及一次 Agnes 群查询
    const base = String(env.TP_DASHBOARD_URL || "https://tp-dashboard-aeg.pages.dev").replace(/\/+$/, "");
    const h = { accept: "application/json" };
    if (env.TP_NOTES_TOKEN) h["X-Edit-Token"] = env.TP_NOTES_TOKEN;
    const r = await fetch(base + "/api/notes", { headers: h, cf: { cacheTtl: 0 } });
    const j = await r.json().catch(() => ({}));
    const res = { notesStatus: r.status, notesCount: Object.keys((j && j.notes) || {}).length, hasToken: !!env.TP_NOTES_TOKEN };
    if (body.addr && body.root) {
      const { scopedQuery } = await import("./tpquery.js");
      const t = await scopedQuery(env, String(body.addr), String(body.root)).catch(() => "err");
      res.query = String(t).split("\n").slice(0, 2).join(" | ");
    }
    return out(res);
  }
  if (path === "/dev/webhookinfo") {
    const r = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/getWebhookInfo");
    const j = await r.json().catch(() => ({}));
    const i = j.result || {};
    let host = "";
    try { host = new URL(i.url).host + new URL(i.url).pathname; } catch {}
    return out({ ok: !!j.ok, url: host, pending: i.pending_update_count, last_error: i.last_error_message || null,
      last_error_date: i.last_error_date || null, allowed_updates: i.allowed_updates || null });
  }
  if (path === "/dev/llm") {
    const messages = (Array.isArray(body.messages) ? body.messages : []).slice(-40).map((m) => ({
      role: m.role === "assistant" ? "assistant" : m.role === "system" ? "system" : "user",
      content: redact(String(m.content || "")).slice(0, 60000),
    }));
    const maxTokens = Math.min(Number(body.max_tokens) || 3000, 6000);
    if (wantNvidiaLlm(body)) {
      const system = ((messages.find((m) => m.role === "system") || {}).content) || "";
      const rest = messages.filter((m) => m.role !== "system");
      let user = "";
      if (rest.length && rest[rest.length - 1].role === "user") user = rest.pop().content;
      const res = await nvidiaGenerate(env, {
        system, history: rest, user, maxTokens, model: body.model, temperature: 0.2,
      });
      if (!res || !res.text) {
        return out({ error: String((res && res.error && (res.error.message || res.error.kind)) || "llm").slice(0, 80) });
      }
      return out({ content: redact(String(res.text || "")), model: res.model });
    }
    const model = body.model === "agnes-2.5-pro" ? "agnes-2.5-pro" : "agnes-3.0-flash";
    const res = await agnesJson(env, "/v1/chat/completions", {
      model, messages, max_tokens: maxTokens, temperature: 0.2,
    });
    if (!res || res.error) return out({ error: String((res && res.error && (res.error.kind || res.error.message)) || "llm").slice(0, 80) });
    const content = res.choices && res.choices[0] && res.choices[0].message && res.choices[0].message.content;
    return out({ content: redact(String(content || "")) });
  }
  return out({ error: "not-found" }, 404);
}

/** Durable Object side: queue, runner heartbeat, history, silent-test outbox. */
export async function devStore(storage, path, body) {
  const st = (await storage.get("dev:state")) || { seq: 0, queue: [], running: null, lastSeen: 0, history: [], outbox: [] };
  const save = () => storage.put("dev:state", st);
  if (path === "/dev/enqueue") {
    if (!body.job || body.job.bot !== "nvidia") return { error: "agnes-dev-disabled" };
    const job = { ...(body.job || {}), id: ++st.seq, created: Date.now() };
    st.queue.push(job);
    if (st.queue.length > 20) st.queue = st.queue.slice(-20);
    await save();
    return { id: job.id, ahead: st.queue.length - 1 + (st.running ? 1 : 0), lastSeen: st.lastSeen };
  }
  if (path === "/dev/pull") {
    st.lastSeen = Date.now();
    if (st.running && Date.now() - (st.running.started || 0) > 20 * 60000) {
      st.history.push({ id: st.running.id, type: st.running.type, status: "timeout", ts: Date.now() });
      st.running = null;
    }
    let job = null;
    if (!st.running && st.queue.length) {
      job = st.queue.shift();
      job.started = Date.now();
      st.running = job;
    }
    await save();
    return { job };
  }
  if (path === "/dev/done") {
    if (st.running && (!body.id || st.running.id === body.id)) {
      st.history.push({ id: st.running.id, type: st.running.type, status: String(body.status || "done").slice(0, 20), ts: Date.now() });
      st.running = null;
    }
    st.history = st.history.slice(-30);
    await save();
    return { ok: true };
  }
  if (path === "/dev/cancel") {
    const n = st.queue.length;
    st.queue = [];
    await save();
    return { cleared: n };
  }
  if (path === "/dev/state") {
    return { lastSeen: st.lastSeen, queue: st.queue.length, running: st.running ? { id: st.running.id, type: st.running.type, bot: st.running.bot } : null, history: st.history.slice(-10) };
  }
  if (path === "/dev/outbox/push") {
    st.outbox.push({ ts: Date.now(), text: String(body.text || "").slice(0, 8000) });
    st.outbox = st.outbox.slice(-30);
    await save();
    return { ok: true, queued: true };
  }
  if (path === "/dev/outbox/take") {
    const items = st.outbox;
    st.outbox = [];
    await save();
    return { items };
  }
  return { error: "unknown" };
}

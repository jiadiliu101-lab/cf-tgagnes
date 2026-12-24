// tp-report-bot：业绩播报机器人（和主机器人 cf-tgagnes、餐补机器人完全独立）。
// Telegram webhook → Worker 校验密钥 → 唯一的 Durable Object（ReportStore）逐条处理。
// 整点 cron（北京 09:00–23:00）→ 同一个 Durable Object 给所有授权过的群发播报。
import { DurableObject } from "cloudflare:workers";
import { handleUpdate, broadcastAll } from "./bot.mjs";
import { handleSrv, kvDump, kvLoad, srvGate } from "../../src/srv.mjs";
import { resolvePresaleState } from "../../src/presale-client.mjs";
import { fetchPresaleDailyOverview } from "../../src/tp-daily-report.mjs";

const REGION_ID = { "TP团队": "tp", "Moore团队": "moore", "公司账号": "company" };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class ReportStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.queue = Promise.resolve();
  }

  async getTeams() {
    try {
      const r = await fetch(this.env.TEAMS_URL, { cf: { cacheTtl: 30 } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      return await r.json();
    } catch (e) {
      console.log("teams data error", String(e));
      return null;
    }
  }

  async botUsername() {
    if (this.username) return this.username;
    try {
      const r = await fetch(`https://api.telegram.org/bot${this.env.TG_BOT_TOKEN}/getMe`);
      const j = await r.json();
      if (j && j.ok) this.username = j.result.username;
    } catch (e) { console.log("getMe", String(e)); }
    return this.username || null;
  }

  // 同一个群两条消息至少隔 3.2 秒（Telegram 每群每分钟最多 20 条）；被限流按 retry_after 等一次再发。
  async send(chatId, text, replyTo) {
    const body = { chat_id: chatId, text: String(text).slice(0, 4000), disable_web_page_preview: true };
    if (replyTo) Object.assign(body, { reply_to_message_id: replyTo, allow_sending_without_reply: true });
    const last = (this.lastSent ||= new Map()).get(String(chatId)) || 0;
    const wait = last + 3200 - Date.now();
    if (!replyTo && wait > 0) await sleep(wait);
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`https://api.telegram.org/bot${this.env.TG_BOT_TOKEN}/sendMessage`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      this.lastSent.set(String(chatId), Date.now());
      if (r.ok) return true;
      const j = await r.json().catch(() => ({}));
      console.log("sendMessage", chatId, r.status, j && j.description);
      if (r.status === 429 && i === 0) { await sleep(Math.min(60, Number(j?.parameters?.retry_after) || 5) * 1000 + 500); continue; }
      return false;
    }
    return false;
  }

  // 预售理财（单独统计）：读加密变量 PRESALE_SOURCE_URL + PRESALE_SOURCE_TOKEN（须在 tp-report-bot 上同样设置，
  // 未设置/取不到时播报里明说暂未取到，不报假 0）。bundle/spine 在 presale-client 内缓存 60 秒。
  async getPresaleRegion(name) {
    const date = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10); // 北京时间今日
    const c = this.presaleOverview;
    if (!c || c.date !== date || Date.now() - c.at > 60 * 1000) {
      this.presaleOverview = { date, at: Date.now(), data: await fetchPresaleDailyOverview(this.env, date).catch(() => null) };
    }
    const ov = this.presaleOverview.data;
    if (!ov || !Array.isArray(ov.rows)) return null;
    return ov.rows.find((r) => r.name === name || r.id === REGION_ID[name]) || null;
  }

  ctxObj() {
    return {
      store: this.ctx.storage, env: this.env,
      getTeams: () => this.getTeams(),
      getPresale: (addr) => resolvePresaleState(this.env, addr).catch(() => ({ status: "unavailable" })),
      getPresaleRegion: (name) => this.getPresaleRegion(name),
      send: (c, t, r) => this.send(c, t, r),
      botUsername: () => this.botUsername(),
      now: () => Date.now(),
    };
  }

  async fetch(request) {
    const url = new URL(request.url);
    // 搬到服务器用：数据导出 / 导入、Cloudflare 侧 cron 的服务器状态记录（见 src/srv.mjs）。不进消息队列。
    if (url.pathname === "/kv/dump" || url.pathname === "/kv/load" || url.pathname.startsWith("/srv/gate/")) {
      const body = await request.json().catch(() => ({}));
      const j = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } });
      if (url.pathname === "/kv/dump") return j(await kvDump(this.ctx.storage, body));
      if (url.pathname === "/kv/load") return String(this.env.SRV_ALLOW_IMPORT || "") === "1" ? j(await kvLoad(this.ctx.storage, body)) : j({ error: "import disabled" }, 403);
      if (url.pathname === "/srv/gate/get") return j({ value: (await this.ctx.storage.get("srv:gate")) || null });
      await this.ctx.storage.put("srv:gate", body.value || {});
      return j({ ok: true });
    }
    let out = { ok: true };
    const run = url.pathname === "/cron"
      ? async () => { out = await broadcastAll(this.ctxObj(), Number(url.searchParams.get("from")) || 0); console.log("broadcast", JSON.stringify(out)); }
      : async () => { await handleUpdate(await request.json(), this.ctxObj()); };
    // 逐条串行：上一条处理完才处理下一条。
    const p = this.queue.then(run).catch((e) => { out = { error: String(e) }; console.log("handle error", e && e.stack || String(e)); });
    this.queue = p;
    await p;
    return new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } });
  }
}

const stub = (env) => env.REPORT.get(env.REPORT.idFromName("main"));

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/tg") {
      if (!env.WEBHOOK_SECRET || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) return new Response("forbidden", { status: 403 });
      return stub(env).fetch("https://report/update", { method: "POST", body: await request.text() });
    }
    if (request.method === "POST" && (url.pathname === "/srv/export" || url.pathname === "/srv/import")) {
      return handleSrv(request, env, { token: env.TG_BOT_TOKEN, store: stub(env) });
    }
    return new Response("tp-report-bot ok");
  },
  async scheduled(event, env, ctx) {
    // 搬到服务器后：服务器在线并接管时这里不播报（避免发两遍）；没设 SRV_HEALTH_URL 时照常。
    const call = (p, b) => stub(env).fetch("https://report" + p, { method: "POST", body: JSON.stringify(b || {}) }).then((r) => r.json());
    if (!(await srvGate(env, {
      worker: "tp-report-bot",
      bots: [{ token: "TG_BOT_TOKEN", secret: "WEBHOOK_SECRET", path: "/tg", allowed: ["message"] }],
      gate: { get: () => call("/srv/gate/get").then((r) => r && r.value).catch(() => null), put: (value) => call("/srv/gate/put", { value }).catch(() => {}) },
      notifyToken: "TG_BOT_TOKEN",
      ownerId: env.OWNER_ID,
    }))) return;
    ctx.waitUntil((async () => {
      let from = 0;
      for (let n = 0; n < 20 && from != null; n++) {
        const r = await stub(env).fetch("https://report/cron?from=" + from, { method: "POST" });
        const j = await r.json().catch(() => ({}));
        from = j && Number.isFinite(j.next) ? j.next : null;
      }
    })());
  },
};

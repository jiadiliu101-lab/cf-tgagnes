// tp-report-bot：业绩播报机器人（和主机器人 cf-tgagnes、餐补机器人完全独立）。
// Telegram webhook → Worker 校验密钥 → 唯一的 Durable Object（ReportStore）逐条处理。
// 整点 cron（北京 09:00–23:00）→ 同一个 Durable Object 给所有授权过的群发播报。
import { DurableObject } from "cloudflare:workers";
import { handleUpdate, broadcastAll } from "./bot.mjs";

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

  ctxObj() {
    return {
      store: this.ctx.storage, env: this.env,
      getTeams: () => this.getTeams(),
      send: (c, t, r) => this.send(c, t, r),
      botUsername: () => this.botUsername(),
      now: () => Date.now(),
    };
  }

  async fetch(request) {
    const url = new URL(request.url);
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
    return new Response("tp-report-bot ok");
  },
  async scheduled(event, env, ctx) {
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

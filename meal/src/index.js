// tp-meal-bot：餐补客服机器人（和主机器人 cf-tgagnes 完全独立）。
// Telegram webhook → Worker 校验密钥 → 唯一的 Durable Object（MealStore）逐条处理，标记/报销不会并发冲突。
import { DurableObject } from "cloudflare:workers";
import { handleUpdate } from "./bot.mjs";

const DATA_TTL_MS = 60_000;

export class MealStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.queue = Promise.resolve();
    this.cache = null;
  }

  async getData() {
    if (this.cache && Date.now() - this.cache.t < DATA_TTL_MS) return this.cache.data;
    try {
      const r = await fetch(this.env.MEAL_DATA_URL, { cf: { cacheTtl: 30 } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const data = await r.json();
      this.cache = { t: Date.now(), data };
      return data;
    } catch (e) {
      console.log("meal data error", String(e));
      return this.cache ? this.cache.data : null;
    }
  }

  // 看板备注（只读）：用来在群里显示一级 / 独立额度的名字。没配 NOTES_TOKEN 或读失败时只显示地址。
  async getNames() {
    if (this.names && Date.now() - this.names.t < 10 * 60_000) return this.names.m;
    if (!this.env.NOTES_TOKEN || !this.env.NOTES_URL) return new Map();
    try {
      const r = await fetch(this.env.NOTES_URL, { headers: { "X-Pipeline-Token": this.env.NOTES_TOKEN } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      const m = new Map();
      for (const [k, v] of Object.entries((j && j.notes) || {})) {
        const n = String((v && typeof v === "object" ? v.note : v) || "").trim();
        if (n) m.set(k.toLowerCase(), n.slice(0, 40));
      }
      this.names = { t: Date.now(), m };
      return m;
    } catch (e) {
      console.log("notes error", String(e));
      return this.names ? this.names.m : new Map();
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

  async send(text, msg) {
    const r = await fetch(`https://api.telegram.org/bot${this.env.TG_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: msg.chat.id, text: text.slice(0, 4000), reply_to_message_id: msg.message_id, allow_sending_without_reply: true, disable_web_page_preview: true }),
    });
    if (!r.ok) console.log("sendMessage", r.status, await r.text());
  }

  async fetch(request) {
    const update = await request.json();
    const store = this.ctx.storage;
    const run = () => handleUpdate(update, {
      store, env: this.env,
      getData: () => this.getData(),
      getNames: () => this.getNames(),
      send: (t, m) => this.send(t, m),
      botUsername: () => this.botUsername(),
    }).catch((e) => console.log("handle error", e && e.stack || String(e)));
    // 逐条串行：上一条处理完才处理下一条（等待外部请求期间也不会插队）。
    const p = this.queue.then(run);
    this.queue = p;
    await p;
    return new Response("ok");
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/tg") {
      if (!env.WEBHOOK_SECRET || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) return new Response("forbidden", { status: 403 });
      const stub = env.MEAL.get(env.MEAL.idFromName("main"));
      return stub.fetch("https://meal/update", { method: "POST", body: await request.text() });
    }
    return new Response("tp-meal-bot ok");
  },
};

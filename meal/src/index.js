// tp-meal-bot：餐补客服机器人（和主机器人 cf-tgagnes 完全独立）。
// Telegram webhook → Worker 校验密钥 → 唯一的 Durable Object（MealStore）逐条处理，标记/报销不会并发冲突。
import { DurableObject } from "cloudflare:workers";
import { handleUpdate } from "./bot.mjs";
import { handleAdmin } from "./backup.mjs";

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

  // 看板备注（只读）：经服务绑定调主机器人 cf-tgagnes 的 NotesReader（它用自己的密钥代读），本 Worker 不放密钥。
  // 用来在群里显示一级 / 独立额度的名字；读失败时只显示地址。
  async getNames() {
    if (this.names && Date.now() - this.names.t < 10 * 60_000) return this.names.m;
    if (!this.env.NOTES || typeof this.env.NOTES.notes !== "function") return new Map();
    try {
      const m = new Map(Object.entries((await this.env.NOTES.notes()) || {}));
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
    const store = this.ctx.storage;
    // 管理接口（备份 / 校验 / 恢复）：同样排队，和群消息不并发。没设 ADMIN_KEY 时一律 403。
    if (new URL(request.url).pathname.startsWith("/admin/")) {
      const p = this.queue.then(() => handleAdmin(request, { store, env: this.env, storage: store, abort: (r) => this.ctx.abort(r) }))
        .catch((e) => new Response(JSON.stringify({ error: String(e && e.message || e) }), { status: 500 }));
      this.queue = p.then(() => {}, () => {});
      return p;
    }
    const update = await request.json();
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
    if (url.pathname.startsWith("/admin/")) {
      // 备份 / 恢复管理接口：原样转给唯一的 Durable Object（鉴权在 DO 里做）
      const stub = env.MEAL.get(env.MEAL.idFromName("main"));
      return stub.fetch(new Request("https://meal" + url.pathname + url.search, request));
    }
    return new Response("tp-meal-bot ok");
  },
};

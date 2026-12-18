// tp-meal-bot：餐补客服机器人（和主机器人 cf-tgagnes 完全独立）。
// Telegram webhook → Worker 校验密钥 → 唯一的 Durable Object（MealStore）逐条处理，标记/报销不会并发冲突。
import { pollTick } from "./poll.mjs";
import { DurableObject } from "cloudflare:workers";
import { handleUpdate } from "./bot.mjs";
import { retierAdmin } from "./retier.mjs";
import { transferAdmin } from "./transfer.mjs";
import { handleAdmin, exportStore, saveToR2, sourceMeta, restoreLock } from "./backup.mjs";
import { validateData, sourceState, dataTime, MAX_SH_DROP } from "./source.mjs";

const DATA_TTL_MS = 60_000;
const SOURCE_KEY = "sys:source"; // 数据源健康（sys: 开头，不进业务备份和校验值）
const BACKUP_KEY = "sys:lastbackup";
const ALERT_KEY = "sys:alert";
const DAY = 86_400_000;
const nowSec = () => Math.floor(Date.now() / 1000);
const errText = (e) => String((e && e.message) || e).slice(0, 200);

export class MealStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.queue = Promise.resolve();
    this.cache = null;
  }

  async health() {
    if (!this.h) this.h = (await this.ctx.storage.get(SOURCE_KEY)) || { failCount: 0 };
    return this.h;
  }

  async saveHealth(patch) {
    this.h = { ...(await this.health()), ...patch };
    await this.ctx.storage.put(SOURCE_KEY, this.h);
  }

  // 读看板 meal.json。读失败时可以用缓存，但能不能写账本按「数据自己的生成时间」判断（source.mjs），
  // 旧缓存不会无限期当作有效股东数据。格式不对的新数据不采用，只记失败。
  async getData() {
    if (this.cache && Date.now() - this.cache.t < DATA_TTL_MS) return this.cache.data;
    const at = nowSec();
    try {
      const r = await fetch(this.env.MEAL_DATA_URL, { cf: { cacheTtl: 30 } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const data = await r.json();
      const v = validateData(data);
      if (!v.ok) throw new Error("格式不对：" + v.problems.join("；"));
      const h = await this.health();
      const prev = h.lastGood && h.lastGood.sh;
      const drop = prev && v.stats.sh < prev * (1 - MAX_SH_DROP);
      // 股东数突降：前两次不采用新数据（继续用上一份，标为读取失败）；连续第 3 次照样采用，但 source.mjs 会把它判为只读，等人核对
      if (drop && (h.dropCount || 0) < 2 && this.cache) {
        await this.saveHealth({ lastAttemptAt: at, dropCount: (h.dropCount || 0) + 1, failCount: (h.failCount || 0) + 1, lastError: `股东数从 ${prev} 突降到 ${v.stats.sh}，暂不采用` });
        this.cache.t = Date.now();
        this.cache.stale = true;
        return this.cache.data;
      }
      this.cache = { t: Date.now(), data, stale: false };
      await this.saveHealth({ lastAttemptAt: at, lastOkAt: at, fetchedAt: at, failCount: 0, lastError: null, dropCount: drop ? h.dropCount : 0, lastGood: drop ? h.lastGood : { sh: v.stats.sh, up: v.stats.up, generatedAt: dataTime(data) } });
      return data;
    } catch (e) {
      console.log("meal data error", errText(e));
      const h = await this.health();
      await this.saveHealth({ lastAttemptAt: at, failCount: (h.failCount || 0) + 1, lastError: errText(e) });
      if (this.cache) { this.cache.t = Date.now(); this.cache.stale = true; } // 一分钟后再试
      return this.cache ? this.cache.data : null;
    }
  }

  async getHealth() {
    return { ...(await this.health()), fromCache: !!(this.cache && this.cache.stale) };
  }

  // 数据源异常提醒：同一种异常只提醒一次。ALERT_CHAT_ID 没设就只写日志。
  async alert(st) {
    const prev = await this.ctx.storage.get(ALERT_KEY);
    const sig = st.mode + ":" + st.reasons.map((r) => r.replace(/\d+/g, "#")).join("|");
    if (prev && prev.sig === sig) return;
    await this.ctx.storage.put(ALERT_KEY, { sig, at: nowSec() });
    console.log("meal source alert", sig);
    if (this.env.ALERT_CHAT_ID) await this.sendTo(this.env.ALERT_CHAT_ID, "⚠️ 餐补机器人数据源异常，已转为只读（备注、升档、报销暂停）：\n" + st.reasons.join("\n"));
  }

  // 看板备注（只读）：经服务绑定调主机器人 cf-tgagnes 的 NotesReader（它用自己的密钥代读），本 Worker 不放密钥。
  async getNames() {
    if (this.names && Date.now() - this.names.t < 10 * 60_000) return this.names.m;
    if (!this.env.NOTES || typeof this.env.NOTES.notes !== "function") return new Map();
    try {
      const m = new Map(Object.entries((await this.env.NOTES.notes()) || {}));
      this.names = { t: Date.now(), m };
      return m;
    } catch (e) {
      console.log("notes error", errText(e));
      return this.names ? this.names.m : new Map();
    }
  }

  async botUsername() {
    if (this.username) return this.username;
    try {
      const r = await fetch(`https://api.telegram.org/bot${this.env.TG_BOT_TOKEN}/getMe`);
      const j = await r.json();
      if (j && j.ok) this.username = j.result.username;
    } catch (e) { console.log("getMe", errText(e)); }
    return this.username || null;
  }

  async sendTo(chatId, text, extra = {}) {
    const r = await fetch(`https://api.telegram.org/bot${this.env.TG_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: String(text).slice(0, 4096), disable_web_page_preview: true, ...extra }),
    });
    if (!r.ok) console.log("sendMessage", r.status, (await r.text()).slice(0, 300)); // 只记 Telegram 的回复，不记请求地址（里面有 token）
  }

  send(text, msg) {
    return this.sendTo(msg.chat.id, text, { reply_to_message_id: msg.message_id, allow_sending_without_reply: true });
  }

  async backupStatus() {
    return (await this.ctx.storage.get(BACKUP_KEY)) || null;
  }

  // 每天自动备份到独立存储（R2 绑定 BACKUPS）。没绑定 R2 时什么都不做。
  async autoBackup() {
    if (!this.env.BACKUPS) return null;
    const b = await exportStore(this.ctx.storage, { source: sourceMeta(this.env), reason: "daily" });
    const key = await saveToR2(this.env, b, "daily");
    const s = { at: nowSec(), key, checksum: b.checksum, summary: b.summary };
    await this.ctx.storage.put(BACKUP_KEY, s);
    return s;
  }

  async ensureAlarm() {
    if (!this.env.BACKUPS) return;
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 60_000);
  }

  async alarm() {
    try { await this.autoBackup(); } catch (e) {
      console.log("auto backup failed", errText(e));
      if (this.env.ALERT_CHAT_ID) await this.sendTo(this.env.ALERT_CHAT_ID, "⚠️ 餐补机器人自动备份失败：" + errText(e));
    }
    if (this.env.BACKUPS) await this.ctx.storage.setAlarm(Date.now() + DAY);
  }

  // 健康检查（部署后的检查会调用）：不含任何密钥、地址或金额明细，只有状态和计数。
  async healthReport() {
    const data = await this.getData();
    const h = await this.getHealth();
    const st = sourceState(data, { ...h, now: nowSec(), maxStaleMin: this.env.MEAL_MAX_STALE_MIN });
    const lock = await restoreLock(this.ctx.storage);
    const last = await this.backupStatus();
    return {
      ok: st.readable && !lock,
      writable: st.writable && !lock,
      source: { mode: st.mode, reasons: st.reasons, ageMin: st.ageMin, lastOkAt: h.lastOkAt || null, failCount: h.failCount || 0, stats: data ? validateData(data).stats : null },
      restoreLock: lock ? { state: lock.state, id: lock.id } : null,
      lastBackup: last ? { at: last.at, checksum: last.checksum } : null,
      env: this.env.MEAL_ENV || null,
      codeVersion: this.env.CODE_VERSION || null,
    };
  }

  async fetch(request) {
    const store = this.ctx.storage;
    const path = new URL(request.url).pathname;
    // 管理接口（备份 / 校验 / 恢复）：同样排队，和群消息不并发。没设 ADMIN_KEY 时一律 403。
    if (path.startsWith("/admin/")) {
      const p = this.queue.then(() => handleAdmin(request, {
        store, env: this.env, storage: store, abort: (r) => this.ctx.abort(r),
        extraRoutes: (req, url, actor) => { const c = { store, env: this.env, actor, getData: () => this.getData(), getHealth: () => this.getHealth() }; return url.pathname.startsWith("/admin/transfer") ? transferAdmin(req, url, c) : retierAdmin(req, url, c); },
      }))
        .catch((e) => new Response(JSON.stringify({ error: errText(e) }), { status: 500 }));
      this.queue = p.then(() => {}, () => {});
      return p;
    }
    if (path === "/health") return new Response(JSON.stringify(await this.healthReport()), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
    try { await this.ensureAlarm(); } catch (e) { console.log("alarm", errText(e)); }
    const update = await request.json();
    const run = () => handleUpdate(update, {
      store, env: this.env,
      getData: () => this.getData(),
      getHealth: () => this.getHealth(),
      getNames: () => this.getNames(),
      alert: (st) => this.alert(st),
      backupStatus: () => this.backupStatus(),
      send: (t, m) => this.send(t, m),
      bookmark: () => this.ctx.storage.getCurrentBookmark(), // 取消 / 恢复一级前记下数据恢复点（30 天内可回到这里）
      botUsername: () => this.botUsername(),
    }).catch((e) => console.log("handle error", (e && e.stack) || String(e)));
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
    const stub = () => env.MEAL.get(env.MEAL.idFromName("main"));
    if (request.method === "POST" && url.pathname === "/tg") {
      if (!env.WEBHOOK_SECRET || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) return new Response("forbidden", { status: 403 });
      return stub().fetch("https://meal/update", { method: "POST", body: await request.text() });
    }
    if (url.pathname.startsWith("/admin/")) {
      // 备份 / 恢复管理接口：原样转给唯一的 Durable Object（鉴权在 DO 里做）
      return stub().fetch(new Request("https://meal" + url.pathname + url.search, request));
    }
    if (url.pathname === "/health") return stub().fetch("https://meal/health");
    return new Response("tp-meal-bot ok");
  },
  // 临时轮询（见 src/poll.mjs）：只在配置了 POLL_UNTIL 时工作。
  async scheduled(event, env, ctx) {
    const stub = env.MEAL.get(env.MEAL.idFromName("main"));
    const api = (method, body) => fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}),
    }).then((r) => r.json()).catch((e) => ({ ok: false, description: errText(e) }));
    const deliver = async (u) => { const r = await stub.fetch("https://meal/update", { method: "POST", body: JSON.stringify(u) }); await r.text(); };
    ctx.waitUntil(pollTick({ env, api, deliver }).catch((e) => console.log("meal poll error", errText(e))));
  },
};

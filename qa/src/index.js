// tp-qa-bot：看板数据问答机器人 @openclaw562_bot（和主机器人 cf-tgagnes、餐补、业绩播报机器人完全独立）。
// Telegram webhook → 校验密钥 → 只处理主人私聊。没有定时任务、不存数据。
import { handleUpdate } from "./bot.mjs";

function safeEqual(a, b) {
  a = String(a || ""); b = String(b || "");
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function tg(env, method, payload) {
  const r = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
  });
  if (!r.ok) console.log(method, r.status);
  return r.ok;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) return new Response("ok");
    if (request.method === "POST" && url.pathname === "/tg") {
      if (!safeEqual(request.headers.get("X-Telegram-Bot-Api-Secret-Token"), env.WEBHOOK_SECRET)) return new Response("unauthorized", { status: 401 });
      let update;
      try { update = await request.json(); } catch { return new Response("ok"); }
      ctx.waitUntil(handleUpdate(update, env, {
        send: (chatId, text) => tg(env, "sendMessage", { chat_id: chatId, text: String(text).slice(0, 4000), disable_web_page_preview: true }),
        typing: (chatId) => tg(env, "sendChatAction", { chat_id: chatId, action: "typing" }),
      }).then((r) => console.log("qa", r)).catch((e) => console.log("qa error", String(e && e.message || e).slice(0, 120))));
      return new Response("ok");
    }
    return new Response("not found", { status: 404 });
  },
};

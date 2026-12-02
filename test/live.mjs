// Live smoke test: real Gemini + real Pages (read-only). Telegram + PUT /api/notes are intercepted.
import worker from "../src/index.js";
const realFetch = globalThis.fetch;
const OWNER = "6911005579";
const log = { tg: [], puts: [], models: [] };
globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  if (url.startsWith("https://api.telegram.org/")) { log.tg.push(JSON.parse(opts.body).text); return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } })); }
  if (url.endsWith("/api/notes") && opts.method === "PUT") { const b = JSON.parse(opts.body); log.puts.push({ ...b, hasToken: !!opts.headers["X-Edit-Token"] }); return new Response(JSON.stringify({ ok: true, address: b.address, item: b.note ? { note: b.note } : null })); }
  if (url.includes("generativelanguage")) log.models.push(url.match(/models\/([^:]+)/)[1]);
  return realFetch(url, opts);
};
const ENV = { ALLOWED_CHAT_ID: OWNER, WEBHOOK_SECRET_HOST: "hs", HOST_TG_BOT_TOKEN: "x", GEMINI_API_KEY: process.env.GEMINI_API_KEY, TP_NOTES_TOKEN: "dummy", TP_GEMINI_MODEL: process.env.TP_GEMINI_MODEL || "gemini-3.5-flash-lite" };
async function say(text) {
  log.tg = []; log.puts = []; log.models = [];
  const waits = [];
  const t0 = Date.now();
  await worker.fetch(new Request("https://w/webhook/host", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "hs" }, body: JSON.stringify({ message: { from: { id: +OWNER }, chat: { id: +OWNER, type: "private" }, text } }) }), ENV, { waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  console.log("\n>>>", text.replace(/\n/g, " ⏎ "), `  [${Date.now() - t0}ms, models: ${[...new Set(log.models)].join(",")}]`);
  console.log(log.tg.join("\n---\n"));
  if (log.puts.length) console.log("INTERCEPTED PUTS:", JSON.stringify(log.puts));
}
const TOP = "0xd0a4fc08bc84b8e129b1a443ca87efab78177681";
const qs = process.argv.slice(2);
if (qs.length) for (const q of qs) await say(q.replace(/\\n/g, "\n"));
else {
  await say("/tp");
  await say("TP 今天新增业绩、新增注册和提现是多少？");
  await say("查 昨天(11-28)定格数据");
  await say(`${TOP} 业绩和伞下人数多少？`);
  await say("伞下业绩最高的前3个地址是谁？");
  await say(`给 ${TOP} 备注 张三\n0x8900edf64e3b7aa561c193094ce708660fe4d7e9 是李四的号`);
  await say(`0x0000000000000000000000000000000000000001 业绩多少`);
}

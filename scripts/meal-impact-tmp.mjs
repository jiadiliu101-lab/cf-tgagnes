import { handleUpdate } from "../meal/src/bot.mjs";
const data = await (await fetch("https://tp-dashboard-aeg.pages.dev/all/meal.json")).json();
const m = new Map(), out = [];
const store = { get: async k => m.get(k), put: async (k, v) => m.set(k, v), delete: async k => m.delete(k), list: async () => new Map() };
const ctx = { store, env: { ALLOWED_CHATS: "-1" }, getData: async () => data, send: async t => out.push(t), botUsername: async () => "x" };
for (const a of ["0x2c50e10166716e1d7671c4efdb4cb20389feb2b4", "0x67da98ba1cf366375a2613a656c89c6d466fc1d9", "0x527fee9d40a8d3999cc13298758c427a08eafdbe"]) {
  await handleUpdate({ message: { message_id: 1, text: "/cha " + a, chat: { id: -1, type: "supergroup" }, from: { id: 1 } } }, ctx);
}
for (const t of out) console.log("IMPACT\n" + t.split("\n").map(l => "IMPACT " + l).join("\n"));

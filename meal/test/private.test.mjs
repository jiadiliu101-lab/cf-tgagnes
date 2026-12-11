import test from "node:test";
import assert from "node:assert/strict";
import { buildIndex, area, ledger } from "../src/rules.mjs";
import { handleUpdate, parseCommand, parseDate } from "../src/bot.mjs";
import { LEVEL1 } from "../src/level1.mjs";

const A = (n) => "0x" + String(n).padStart(40, "0");
const NOW = 1796632250; // 北京 2026-12-07
// 根(1) → 一级A(2，股东)、一级F(7，非股东)、X(8，股东，不在一级下)
// A → 非股东 n(90) → B(3) → C(4) → C1..C5；B → B1..B3；A → D1、D2、一级E(6) → E1..E5
// F → F1..F5；X → X1..X5。A 去重 12（不含 E 线），E 5，F 5。
function data() {
  const sh = {}, up = {};
  const add = (a, p, isSh = true) => { up[A(a)] = p ? A(p) : null; if (isSh) sh[A(a)] = [null, null, 0, 0, 1]; };
  add(1, null, false); add(2, 1); add(7, 1, false); add(8, 1);
  add(90, 2, false); add(3, 90); add(4, 3); for (const i of [31, 32, 33]) add(i, 3); for (let i = 51; i <= 55; i++) add(i, 4);
  add(41, 2); add(42, 2); add(6, 2); for (let i = 61; i <= 65; i++) add(i, 6);
  for (let i = 71; i <= 75; i++) add(i, 7); for (let i = 81; i <= 85; i++) add(i, 8);
  return { root: A(1), generatedAt: NOW, sh, up };
}
const L1 = [A(2), A(6), A(7)];
function makeCtx(env = { ALLOWED_CHATS: "-100" }) {
  const m = new Map(), sent = [];
  const store = {
    get: async (k) => structuredClone(m.get(k)),
    put: async (k, v) => { m.set(k, structuredClone(v)); },
    delete: async (k) => m.delete(k),
    list: async ({ prefix = "" } = {}) => new Map([...m].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])),
  };
  return { m, sent, ctx: { store, env, level1: L1, extra: [], getData: async () => data(), send: async (t) => sent.push(t), now: () => NOW, botUsername: async () => "meal_bot" } };
}


import { dryStore } from "../src/bot.mjs";

const OWNER = 5550001, OTHER = 5550002;
const dm = (text, from = OWNER) => ({ message: { message_id: 1, text, chat: { id: from, type: "private" }, from: { id: from, first_name: "主人" } } });
const grp = (text) => ({ message: { message_id: 1, text, chat: { id: -100, type: "supergroup" }, from: { id: OWNER, first_name: "主人" } } });
const ENV = { ALLOWED_CHATS: "-100", OWNER_ID: String(OWNER) };
const snap = (m) => JSON.stringify([...m].filter(([k]) => !k.startsWith("sys:")));

test("私聊：只有 OWNER_ID 本人能触发，别人和没登记时都没反应", async () => {
  const c = makeCtx(ENV);
  for (const t of ["/start", "/help", "/qunhao", "/cha " + A(2), "/bz " + A(4) + " 老王", "@meal_bot " + A(4) + " 老王"]) await handleUpdate(dm(t, OTHER), c.ctx);
  assert.equal(c.sent.length, 0);
  const c2 = makeCtx({ ALLOWED_CHATS: "-100" });
  await handleUpdate(dm("/start"), c2.ctx);
  assert.equal(c2.sent.length, 0);
  await handleUpdate(dm("/start"), c.ctx);
  assert.match(c.sent.at(-1), /私聊已开通/);
  await handleUpdate(dm("/qunhao"), c.ctx);
  assert.match(c.sent.at(-1), new RegExp("你的 Telegram ID：" + OWNER));
});

test("私聊：查询和群里结果一样", async () => {
  const c = makeCtx(ENV);
  await handleUpdate(grp("/cha " + A(3)), c.ctx);
  const g = c.sent.at(-1);
  await handleUpdate(dm("/cha " + A(3)), c.ctx);
  assert.equal(c.sent.at(-1), g);
});

test("私聊：备注、报销、撤回、删除备注只试算，真实账本不变", async () => {
  const c = makeCtx(ENV);
  await handleUpdate(grp("@meal_bot " + A(4) + " 老王"), c.ctx);
  await handleUpdate(grp("/bx " + A(4) + " 100 12-05 午餐"), c.ctx);
  const before = snap(c.m);
  await handleUpdate(dm("/bz " + A(4) + " 改名"), c.ctx);
  assert.match(c.sent.at(-1), /^【试算，未记账】\n/);
  await handleUpdate(dm("/bx " + A(4) + " 300 12-05 晚餐"), c.ctx);
  assert.match(c.sent.at(-1), /^【试算，未记账】[\s\S]*本地址可用：600 U/);
  await handleUpdate(dm("/chehui " + A(4)), c.ctx);
  assert.match(c.sent.at(-1), /^【试算，未记账】/);
  await handleUpdate(dm("/scbz " + A(4)), c.ctx);
  assert.match(c.sent.at(-1), /^【试算，未记账】/);
  assert.equal(snap(c.m), before);
  await handleUpdate(dm("/cha " + A(4)), c.ctx);
  assert.doesNotMatch(c.sent.at(-1), /试算/);
  assert.match(c.sent.at(-1), /老王/);
  assert.doesNotMatch(c.sent.at(-1), /改名|晚餐/);
});

test("群里 /qunhao 同时显示发送人的 Telegram ID；群里照常记账", async () => {
  const c = makeCtx(ENV);
  await handleUpdate(grp("/qunhao"), c.ctx);
  assert.match(c.sent.at(-1), new RegExp("本群 ID：-100\\n你的 Telegram ID：" + OWNER));
  await handleUpdate(grp("@meal_bot " + A(4) + " 老王"), c.ctx);
  assert.doesNotMatch(c.sent.at(-1), /试算/);
  assert.ok(c.m.has("tag:" + A(4)));
});

test("dryStore：写只在内存里，读到的是叠加后的结果", async () => {
  const base = new Map([["tag:a", { n: 1 }], ["tag:b", { n: 2 }]]);
  const s0 = { get: async (k) => base.get(k), put: async () => assert.fail("不应写"), delete: async () => assert.fail("不应删"), list: async ({ prefix = "" } = {}) => new Map([...base].filter(([k]) => k.startsWith(prefix))) };
  const s = dryStore(s0);
  await s.put("tag:c", { n: 3 });
  await s.delete("tag:a");
  assert.equal(await s.get("tag:a"), undefined);
  assert.deepEqual([...(await s.list({ prefix: "tag:" })).keys()], ["tag:b", "tag:c"]);
  assert.equal(base.size, 2);
});

import test from "node:test";
import assert from "node:assert/strict";
import { buildIndex, assess, netArea } from "../src/rules.mjs";
import { handleUpdate, parseCommand } from "../src/bot.mjs";

const A = (n) => "0x" + String(n).padStart(40, "0");
// 树：R(root) → X → B → C；X 直推 B、D1..D2；B 下 C、B1..B3；C 下 C1..C5
function data() {
  const sh = {};
  const add = (a, p) => { sh[A(a)] = [p ? A(p) : null, p ? A(a) : null, 0, 0, 1]; };
  add(1); add(2, 1); // R=1, X=2
  add(3, 2); add(41, 2); add(42, 2); // B=3, D1 D2
  add(4, 3); add(31, 3); add(32, 3); add(33, 3); // C=4, B1..B3
  for (let i = 51; i <= 55; i++) add(i, 4); // C1..C5
  return { root: A(1), generatedAt: 1796632250, sh };
}

function makeCtx(env = { ALLOWED_CHATS: "-100" }) {
  const m = new Map();
  const sent = [];
  const store = {
    get: async (k) => structuredClone(m.get(k)),
    put: async (k, v) => { m.set(k, structuredClone(v)); },
    delete: async (k) => m.delete(k),
    list: async ({ prefix }) => new Map([...m].filter(([k]) => k.startsWith(prefix))),
  };
  return { m, sent, ctx: { store, env, getData: async () => data(), send: async (t) => sent.push(t), now: () => 1796632250 } };
}
const msg = (text, chat = -100) => ({ message: { message_id: 1, text, chat: { id: chat }, from: { id: 9, first_name: "客服" } } });

test("parseCommand", () => {
  assert.deepEqual(parseCommand("/cha@meal_bot 0xab"), { cmd: "cha", args: "0xab" });
  assert.equal(parseCommand("你好"), null);
});

test("截流：标记下级后上级净股东减少", () => {
  const idx = buildIndex(data());
  assert.equal(netArea(idx, A(2), new Set()).members.length, 12);
  const r = assess(idx, A(2), new Map([[A(4), { tiers: 1 }]]));
  assert.equal(r.members.length, 6); // 12 − C 及其 5 个
  assert.equal(r.tiers, 1);
  assert.deepEqual(r.cut, [{ addr: A(4), count: 6 }]);
  assert.ok(r.upline.length === 0);
});

test("单线预警：X 的股东集中在 B 线且 C 自己够一档", () => {
  const idx = buildIndex(data());
  const r = assess(idx, A(3), new Map()); // B：伞下 C + B1..B3 + C1..C5 = 9，全在 B 自己的直推… 线按直推分
  assert.equal(r.members.length, 9);
  const rx = assess(idx, A(2), new Map());
  assert.equal(rx.tiers, 2);
  assert.ok(rx.warn, "X 的 10/12 在 B 线，B 自己就够");
  assert.equal(rx.warn.via, A(3));
});

test("根地址和非股东不能标记", async () => {
  const { ctx, sent } = makeCtx();
  await handleUpdate(msg("/suo " + A(1)), ctx);
  assert.match(sent.at(-1), /根地址/);
  await handleUpdate(msg("/suo " + A(999)), ctx);
  assert.match(sent.at(-1), /不是股东/);
});

test("未开通群只能 /qunhao", async () => {
  const { ctx, sent } = makeCtx({ ALLOWED_CHATS: "" });
  await handleUpdate(msg("/qunhao", -5), ctx);
  assert.match(sent.at(-1), /-5/);
  await handleUpdate(msg("/cha " + A(2), -5), ctx);
  assert.match(sent.at(-1), /未开通/);
});

test("标记→截流→报销→撤销流程", async () => {
  const { ctx, sent, m } = makeCtx();
  await handleUpdate(msg("/suo " + A(4) + " 老王"), ctx); // C：5 个 → 1 档
  assert.match(sent.at(-1), /已标记/);
  assert.equal(m.get("tag:" + A(4)).tiers, 1);
  await handleUpdate(msg("/cha " + A(2)), ctx);
  assert.match(sent.at(-1), /净可用股东 6 个 → 1 档/);
  await handleUpdate(msg("/suo " + A(2)), ctx); // X：6 → 1 档
  assert.equal(m.get("tag:" + A(2)).tiers, 1);
  await handleUpdate(msg("/suo " + A(2)), ctx);
  assert.match(sent.at(-1), /没有可新增的档/);
  await handleUpdate(msg("/bx " + A(4) + " 150 午餐"), ctx);
  assert.match(sent.at(-1), /剩余 50/);
  await handleUpdate(msg("/bx " + A(4) + " 60"), ctx);
  assert.match(sent.at(-1), /超出剩余额度/);
  await handleUpdate(msg("/chexiao " + A(4)), ctx);
  assert.match(sent.at(-1), /不能撤销/);
  await handleUpdate(msg("/chexiao " + A(2)), ctx);
  assert.match(sent.at(-1), /已撤销/);
  await handleUpdate(msg("/jilu"), ctx);
  assert.match(sent.at(-1), /报销 150 U/);
  await handleUpdate(msg("/ye " + A(4)), ctx);
  assert.match(sent.at(-1), /午餐/);
});

test("单线预警需确认", async () => {
  const { ctx, sent, m } = makeCtx();
  await handleUpdate(msg("/suo " + A(2)), ctx);
  assert.match(sent.at(-1), /确认仍要标记/);
  assert.equal(m.has("tag:" + A(2)), false);
  await handleUpdate(msg("/suo " + A(2) + " 确认"), ctx);
  assert.equal(m.get("tag:" + A(2)).tiers, 2);
});

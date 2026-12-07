import test from "node:test";
import assert from "node:assert/strict";
import { buildIndex, assess, netArea } from "../src/rules.mjs";
import { handleUpdate, parseCommand, parseDate } from "../src/bot.mjs";

const A = (n) => "0x" + String(n).padStart(40, "0");
const NOW = 1796632250; // 北京 2026-12-07
// 树：R(1) → X(2)；X 直推 B(3)、D1、D2；B 下 C(4)、B1..B3；C 下 C1..C5
function data() {
  const sh = {};
  const add = (a, p) => { sh[A(a)] = [p ? A(p) : null, p ? A(a) : null, 0, 0, 1]; };
  add(1); add(2, 1); add(3, 2); add(41, 2); add(42, 2);
  add(4, 3); add(31, 3); add(32, 3); add(33, 3);
  for (let i = 51; i <= 55; i++) add(i, 4);
  return { root: A(1), generatedAt: NOW, sh };
}
function makeCtx(env = { ALLOWED_CHATS: "-100" }) {
  const m = new Map(), sent = [];
  const store = {
    get: async (k) => structuredClone(m.get(k)),
    put: async (k, v) => { m.set(k, structuredClone(v)); },
    delete: async (k) => m.delete(k),
    list: async ({ prefix }) => new Map([...m].filter(([k]) => k.startsWith(prefix))),
  };
  return { m, sent, ctx: { store, env, getData: async () => data(), send: async (t) => sent.push(t), now: () => NOW } };
}
const msg = (text, chat = -100) => ({ message: { message_id: 1, text, chat: { id: chat, type: chat > 0 ? "private" : "supergroup" }, from: { id: 9, first_name: "客服" } } });

test("parseCommand / parseDate", () => {
  assert.deepEqual(parseCommand("/cha@meal_bot 0xab"), { cmd: "cha", args: "0xab" });
  assert.equal(parseCommand("你好"), null);
  assert.equal(parseDate("12-05", NOW), "2026-12-05");
  assert.equal(parseDate("2026.12.5", NOW), "2026-12-05");
  assert.equal(parseDate("12月5日", NOW), "2026-12-05");
  assert.equal(parseDate("2-30", NOW), null);
  assert.equal(parseDate("午餐", NOW), null);
});

test("去重：下级有报销后整条扣掉", () => {
  const idx = buildIndex(data());
  assert.equal(netArea(idx, A(2), new Set()).members.length, 12);
  const r = assess(idx, A(2), new Map([[A(4), { tiers: 1 }]]));
  assert.equal(r.members.length, 6);
  assert.deepEqual(r.cut, [{ addr: A(4), count: 6 }]);
});

test("查询：合格 / 不合格 / 根地址 / 非股东", async () => {
  const { ctx, sent } = makeCtx();
  await handleUpdate(msg("/cha " + A(2)), ctx);
  assert.match(sent.at(-1), /✅ 合格：2 档/);
  assert.match(sent.at(-1), /去重购买股东：12 个/);
  assert.match(sent.at(-1), /考核额度：2 档（10,000 U 业绩）× 20% = 2,000 U/);
  assert.match(sent.at(-1), /剩余可用：2,000 U/);
  await handleUpdate(msg("/cha " + A(41)), ctx);
  assert.match(sent.at(-1), /不合格.*还差 5 个/);
  await handleUpdate(msg("/cha " + A(1)), ctx);
  assert.match(sent.at(-1), /根地址/);
  await handleUpdate(msg("/cha " + A(999)), ctx);
  assert.match(sent.at(-1), /没有购买 1000U 股东/);
});

test("未开通群只能 /qunhao", async () => {
  const { ctx, sent } = makeCtx({ ALLOWED_CHATS: "" });
  await handleUpdate(msg("/qunhao", -5), ctx);
  assert.match(sent.at(-1), /-5/);
  await handleUpdate(msg("/cha " + A(2), -5), ctx);
  assert.match(sent.at(-1), /未开通/);
});

test("录入报销→扣额度→去重→不收回→撤回", async () => {
  const { ctx, sent, m } = makeCtx();
  await handleUpdate(msg("/bx " + A(4) + " 750 12-05 午餐"), ctx);
  assert.match(sent.at(-1), /已录入：2026-12-05 报销 750 U/);
  assert.match(sent.at(-1), /剩余可用：250 U/);
  assert.match(sent.at(-1), /2026-12-05　750 U　午餐/);
  await handleUpdate(msg("/bx " + A(4) + " 260"), ctx);
  assert.match(sent.at(-1), /超出剩余可用额度/);
  await handleUpdate(msg("/bx " + A(4) + " 250"), ctx);
  assert.match(sent.at(-1), /2026-12-07 报销 250 U/);
  // X 去重后 6 个 → 1 档
  await handleUpdate(msg("/cha " + A(2)), ctx);
  assert.match(sent.at(-1), /去重购买股东：6 个/);
  assert.match(sent.at(-1), /✅ 合格：1 档/);
  assert.match(sent.at(-1), new RegExp("已扣除下级已报销地址 1 个[\\s\\S]*" + A(4) + "\\n  6 个股东 · 已报销 1,000 U（2026-12-05 750U、2026-12-07 250U）"));
  // B 报销后锁定 1 档；之后 B 伞下 C 已占用，B 现在 3 个（不足一档）但额度不收回
  await handleUpdate(msg("/bx " + A(2) + " 100"), ctx);
  assert.equal(m.get("tag:" + A(2)).tiers, 1);
  await handleUpdate(msg("/chehui " + A(4)), ctx);
  assert.match(sent.at(-1), /已撤回：2026-12-07 报销 250 U/);
  await handleUpdate(msg("/chehui " + A(4)), ctx);
  assert.equal(m.has("tag:" + A(4)), false);
  await handleUpdate(msg("/cha " + A(2)), ctx);
  assert.match(sent.at(-1), /去重购买股东：12 个/);
  assert.match(sent.at(-1), /✅ 合格：2 档/);
  assert.match(sent.at(-1), /已报销：100 U　剩余可用：1,900 U/);
});

test("锁定档数不收回", async () => {
  const { ctx, sent } = makeCtx();
  await handleUpdate(msg("/bx " + A(2) + " 100"), ctx); // X 锁 2 档
  await handleUpdate(msg("/bx " + A(4) + " 100"), ctx); // C 占用，X 只剩 6 个=1 档
  await handleUpdate(msg("/cha " + A(2)), ctx);
  assert.match(sent.at(-1), /✅ 合格：2 档/);
  assert.match(sent.at(-1), /已锁定 2 档，不收回/);
});

test("私聊一律不回复", async () => {
  const { ctx, sent } = makeCtx({ ALLOWED_CHATS: "-100,77" });
  for (const t of ["/start", "/help", "/qunhao", "/cha " + A(2), "你好"]) await handleUpdate(msg(t, 77), ctx);
  assert.equal(sent.length, 0);
});

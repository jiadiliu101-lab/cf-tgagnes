import test from "node:test";
import assert from "node:assert/strict";
import { buildIndex, netArea, ledger } from "../src/rules.mjs";
import { handleUpdate, parseCommand, parseDate } from "../src/bot.mjs";

const A = (n) => "0x" + String(n).padStart(40, "0");
const NOW = 1796632250; // 北京 2026-12-07
// 树：根(1) → A(2)；A 直推 B(3)、D1、D2；B 下 C(4)、B1..B3；C 下 C1..C5。A 伞下 12，B 9，C 5。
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
    list: async ({ prefix }) => new Map([...m].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])),
  };
  return { m, sent, ctx: { store, env, getData: async () => data(), send: async (t) => sent.push(t), now: () => NOW, botUsername: async () => "meal_bot" } };
}
const msg = (text, chat = -100) => ({ message: { message_id: 1, text, chat: { id: chat, type: chat > 0 ? "private" : "supergroup" }, from: { id: 9, first_name: "客服" } } });
const say = async (c, t) => { await handleUpdate(msg(t), c.ctx); return c.sent.at(-1); };

test("parseCommand / parseDate", () => {
  assert.deepEqual(parseCommand("/cha@meal_bot 0xab", "meal_bot"), { cmd: "cha", args: "0xab" });
  assert.equal(parseCommand("/cha@other_bot 0xab", "meal_bot"), null);
  assert.deepEqual(parseCommand("@Meal_Bot 0xab 老王", "meal_bot"), { cmd: "bz", args: "0xab 老王" });
  assert.deepEqual(parseCommand("0xab 老王 @meal_bot", "meal_bot"), { cmd: "bz", args: "0xab 老王" });
  assert.equal(parseCommand("@someone 0xab", "meal_bot"), null);
  assert.equal(parseCommand("你好", "meal_bot"), null);
  assert.equal(parseDate("12-05", NOW), "2026-12-05");
  assert.equal(parseDate("12月5日", NOW), "2026-12-05");
  assert.equal(parseDate("2-30", NOW), null);
});

test("去重和账本", () => {
  const idx = buildIndex(data());
  assert.equal(netArea(idx, A(2), new Set([A(4)])).members.length, 6);
  const tags = new Map([[A(2), { tiers: 2 }], [A(4), { tiers: 1 }]]);
  const L = ledger(idx, tags, new Map([[A(4), [{ amt: 300 }]], [A(2), [{ amt: 100 }]]]));
  assert.deepEqual(L.get(A(4)).parent, A(2));
  assert.equal(L.get(A(2)).allocated, 1000);
  assert.equal(L.get(A(2)).available, 900);
  assert.equal(L.get(A(2)).linePaid, 400);
  assert.equal(L.get(A(2)).lineRemaining, 1600);
});

test("私聊一律不回复；未开通群只能 /qunhao", async () => {
  const c = makeCtx({ ALLOWED_CHATS: "-100,77" });
  for (const t of ["/start", "/help", "/qunhao", "/cha " + A(2), "@meal_bot " + A(2) + " 老王"]) await handleUpdate(msg(t, 77), c.ctx);
  assert.equal(c.sent.length, 0);
  await handleUpdate(msg("/qunhao", -5), c.ctx);
  assert.match(c.sent.at(-1), /-5/);
  await handleUpdate(msg("/cha " + A(2), -5), c.ctx);
  assert.match(c.sent.at(-1), /未开通/);
});

test("不合格不能备注；根地址、非股东", async () => {
  const c = makeCtx();
  assert.match(await say(c, "@meal_bot " + A(41) + " 小李"), /未备注：不合格[\s\S]*去重购买股东 0 个/);
  assert.equal(c.m.has("tag:" + A(41)), false);
  assert.match(await say(c, "/bz " + A(1) + " 根"), /根地址/);
  assert.match(await say(c, "/cha " + A(999)), /没有购买 1000U 股东/);
});

test("先备注一级，再备注下级：下级额度从一级扣；报销；查询显示所属一级", async () => {
  const c = makeCtx();
  assert.match(await say(c, "/cha " + A(2)), /合格（还未备注）[\s\S]*可备注 2 档 = 2,000 U/);
  let t = await say(c, "@meal_bot " + A(2) + " 薛总");
  assert.match(t, /已备注「薛总」2 档/);
  assert.match(t, /备注：薛总 · 一级/);
  assert.match(t, /额度：2 档（10,000 U 业绩）× 20% = 2,000 U/);
  t = await say(c, "@meal_bot " + A(4) + " 老王");
  assert.match(t, /已备注「老王」1 档/);
  assert.match(t, /下级（上级 薛总/);
  assert.match(t, /从上级|所属一级：薛总/);
  assert.match(t, /所属一级：薛总 0x0+2\n  总额度 2,000 U · 分给下级 1,000 U · 全线已报销 0 U · 全线剩余 2,000 U/);
  // B 去重只剩 3 个
  assert.match(await say(c, "/cha " + A(3)), /不合格：去重购买股东 3 个/);
  t = await say(c, "/bx " + A(4) + " 300 12-05 午餐");
  assert.match(t, /已录入：2026-12-05 报销 300 U/);
  assert.match(t, /本地址可用：700 U/);
  assert.match(t, /全线已报销 300 U · 全线剩余 1,700 U/);
  assert.match(await say(c, "/bx " + A(2) + " 1200"), /超出本地址可用额度：可用 1,000 U/);
  t = await say(c, "/cha " + A(2));
  assert.match(t, /分给下级备注：1,000 U/);
  assert.match(t, /已扣除下级备注 1 个，共 6 个股东：\n· 老王 0x0+4\n  6 个股东 · 1 档 1,000 U · 全线已报销 300 U/);
  assert.match(t, /一级全线：总额度 2,000 U · 全线已报销 300 U · 全线剩余 1,700 U/);
  assert.match(await say(c, "/scbz " + A(2)), /下级备注，不能删除/);
  assert.match(await say(c, "/scbz " + A(4)), /已有报销记录/);
  assert.match(await say(c, "/chehui " + A(4)), /已撤回：2026-12-05 报销 300 U/);
  assert.match(await say(c, "/scbz " + A(4)), /已删除备注「老王」/);
  assert.match(await say(c, "@meal_bot " + A(2) + " 薛总2"), /已改名为「薛总2」/);
});

test("上级可用额度不够时下级不能备注", async () => {
  const c = makeCtx();
  await say(c, "/bz " + A(2) + " 薛总");
  await say(c, "/bx " + A(2) + " 1500");
  assert.match(await say(c, "/bz " + A(4) + " 老王"), /上级可用额度不够分 1 档/);
  assert.equal(c.m.has("tag:" + A(4)), false);
});

test("先备注下级再备注一级也能算对", async () => {
  const c = makeCtx();
  await say(c, "/bz " + A(4) + " 老王");
  const t = await say(c, "/bz " + A(2) + " 薛总");
  assert.match(t, /已备注「薛总」2 档/);
  assert.match(t, /分给下级备注：1,000 U/);
  assert.match(await say(c, "/cha " + A(4)), /下级（上级 薛总/);
});

test("/yiji 汇总", async () => {
  const c = makeCtx();
  assert.match(await say(c, "/yiji"), /还没有一级备注/);
  await say(c, "/bz " + A(2) + " 薛总");
  await say(c, "/bz " + A(4) + " 老王");
  await say(c, "/bx " + A(4) + " 300");
  const t = await say(c, "/yiji");
  assert.match(t, /一级 1 个：总额度 2,000 U · 全线已报销 300 U · 全线剩余 1,700 U/);
  assert.match(t, /薛总 0x0+2\n  2 档 · 总额度 2,000 U · 分给下级 1,000 U（1 个下级备注）/);
});

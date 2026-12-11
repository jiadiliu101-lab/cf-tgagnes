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
const msg = (text, chat = -100) => ({ message: { message_id: 1, text, chat: { id: chat, type: chat > 0 ? "private" : "supergroup" }, from: { id: 9, first_name: "客服" } } });
const say = async (c, t) => { await handleUpdate(msg(t), c.ctx); return c.sent.at(-1); };

test("一级名单：221 个、小写、无重复", () => {
  assert.equal(LEVEL1.length, 221);
  assert.equal(new Set(LEVEL1).size, 221);
  assert.ok(LEVEL1.every((a) => /^0x[0-9a-f]{40}$/.test(a)));
});

test("parseCommand / parseDate", () => {
  assert.deepEqual(parseCommand("/cha@meal_bot 0xab", "meal_bot"), { cmd: "cha", args: "0xab" });
  assert.equal(parseCommand("/cha@other_bot 0xab", "meal_bot"), null);
  assert.deepEqual(parseCommand("@Meal_Bot 0xab 老王", "meal_bot"), { cmd: "bz", args: "0xab 老王" });
  assert.equal(parseCommand("@someone 0xab", "meal_bot"), null);
  assert.equal(parseDate("12-05", NOW), "2026-12-05");
  assert.equal(parseDate("2-30", NOW), null);
});

test("一级去重：遇其他一级截断；非股东一级照样按全线人数计额度（2026-12-12 规则）", () => {
  const idx = buildIndex(data(), L1);
  assert.equal(area(idx, A(2), idx.l1).count, 12);
  const L = ledger(idx, new Map(), new Map());
  assert.equal(L.get(A(2)).total, 2000);
  assert.equal(L.get(A(6)).total, 1000);
  assert.equal(L.get(A(7)).total, 1000); // 12-12 起一级不要求本人是股东（旧规则为 0）
  assert.equal(ledger(buildIndex(data(), L1, { l1NeedShareholder: true }), new Map(), new Map()).get(A(7)).total, 0); // 旧规则只留给对账对比
});

test("私聊不回复；未开通群只能 /qunhao", async () => {
  const c = makeCtx({ ALLOWED_CHATS: "-100,77" });
  for (const t of ["/start", "/help", "/qunhao", "/cha " + A(2)]) await handleUpdate(msg(t, 77), c.ctx);
  assert.equal(c.sent.length, 0);
  await handleUpdate(msg("/qunhao", -5), c.ctx);
  assert.match(c.sent.at(-1), /-5/);
  await handleUpdate(msg("/cha " + A(2), -5), c.ctx);
  assert.match(c.sent.at(-1), /未开通/);
});

test("查询一级：写明上面有没有一级；扣除其他一级写出地址和人数（12-12 起，原来只显示数量）", async () => {
  const c = makeCtx();
  const t = await say(c, "/cha " + A(2));
  assert.match(t, /^地址 0x0+2\n上面没有其他一级\n一级\n人数：伞下原始 12 个股东（不含本人和其他一级）· 下级社区占用 0 个 · 自身归属 12 个\n自身完整档位：2 档（自身归属每满 5 个 1 档，余 2 个不算档）/);
  assert.match(t, /伞下另有一级 \/ 独立额度 1 个（共 6 个股东），单独算额度，不计入本地址：\n　· 一级 0x0+6（6 个股东）/);
  assert.match(t, /总额度：2 档（10,000 U 业绩）× 20% = 2,000 U/);
  assert.match(await say(c, "/cha " + A(7)), /一级（本人没有购买股东，不影响额度）[\s\S]*总额度：1 档（5,000 U 业绩）× 20% = 1,000 U/);
  assert.match(await say(c, "/bz " + A(2) + " 薛总"), /一级地址，不用备注/);
});

test("不在一级伞下 / 不合格的不能备注", async () => {
  const c = makeCtx();
  assert.match(await say(c, "/bz " + A(8) + " 小张"), /不在任何一级伞下/);
  assert.match(await say(c, "/bz " + A(41) + " 小李"), /不合格：自身归属股东 0 个，不足 5 个/);
  assert.match(await say(c, "/bz " + A(1) + " 根"), /根地址/);
  assert.equal([...c.m.keys()].filter((k) => k.startsWith("tag:")).length, 0);
});

test("下级备注从一级扣；报销；所属一级不显示地址", async () => {
  const c = makeCtx();
  let t = await say(c, "@meal_bot " + A(4) + " 老王");
  assert.match(t, /已备注「老王」1 档/);
  assert.match(t, /下级（上级 一级 0x0+2）/);
  assert.match(t, /所在伞下：一级 0x0+2/);
  assert.match(t, /所属一级：总额度 2,000 U · 分给下级 1,000 U · 全线已报销 0 U · 全线剩余 2,000 U/);
  assert.match(await say(c, "/cha " + A(3)), /人数：伞下原始 9 个股东（不含本人）· 下级社区占用 6 个 · 自身归属 3 个[\s\S]*不合格：自身归属股东 3 个，不足 5 个/);
  t = await say(c, "/bx " + A(4) + " 300 12-05 午餐");
  assert.match(t, /本地址可用：700 U/);
  assert.match(t, /全线已报销 300 U · 全线剩余 1,700 U/);
  assert.match(await say(c, "/bx " + A(2) + " 1200"), /超出本地址可用额度：可用 1,000 U/);
  t = await say(c, "/bx " + A(2) + " 200");
  assert.match(t, /一级本身已报销：200 U　一级本身可用：800 U/);
  assert.match(t, /客服已备注下级 1 个，共 6 个股东：\n· 老王 0x0+4\n  1 档 1,000 U · 自报 300 U · 下级划拨 0 U · 全线报 300 U · 全线剩 700 U/);
  assert.match(t, /全线已报销 500 U · 全线剩余 1,500 U/);
  t = await say(c, "/yiji");
  assert.match(t, /^一级 3 个，其中有额度 3 个\n总额度 4,000 U · 分给下级备注 1,000 U（1 个下级备注）\n全线已报销 500 U · 全线剩余 3,500 U/);
  assert.match(await say(c, "/scbz " + A(4)), /已有报销记录/);
  await say(c, "/chehui " + A(4));
  assert.match(await say(c, "/scbz " + A(4)), /已删除备注「老王」/);
});

test("上级可用额度不够时不能备注", async () => {
  const c = makeCtx();
  await say(c, "/bx " + A(2) + " 1500");
  assert.match(await say(c, "/bz " + A(4) + " 老王"), /上级可用额度不够分 1 档/);
});

test("独立额度地址：从所属一级扣出，自己单独按一级公式算额度", () => {
  const idx = buildIndex(data(), L1, { extra: [A(4)] });
  assert.equal(area(idx, A(2), idx.cut).count, 6); // 一级 A：12 − C 线 6 个（C 本人 + C1..C5）
  const L = ledger(idx, new Map(), new Map());
  assert.equal(L.get(A(2)).total, 1000); // 6 个 → 1 档
  assert.equal(L.get(A(4)).isExt, true);
  assert.equal(L.get(A(4)).total, 1000); // C1..C5 = 5 个股东 = 1 档
  assert.equal(L.get(A(4)).parent, null);
});

test("独立额度地址：群里查询显示独立额度，备注提示不用备注", async () => {
  const c = makeCtx();
  c.ctx.extra = [A(4)];
  c.ctx.getNames = async () => new Map([[A(2), "薛总"]]);
  const out = await say(c, "/cha " + A(4));
  assert.match(out, /所在伞下：一级 「薛总」0x0+2\n（独立额度：这条线的股东已从该一级的额度里扣出）/);
  assert.match(await say(c, "/cha " + A(51)), /所在伞下：一级 「薛总」0x0+2 › 独立额度 0x0+4/);
  assert.match(out, /独立额度（仍在上级伞下，额度单独算）/);
  assert.match(out, /1,000 U/);
  assert.match(await say(c, "/bz " + A(4) + " 张三"), /这是独立额度地址，不用备注/);
});

test("独立额度名单：杭州社区在独立额度里，不在一级名单里", async () => {
  const { EXTRA } = await import("../src/level1.mjs");
  assert.ok(EXTRA.includes("0x2c50e10166716e1d7671c4efdb4cb20389feb2b4"));
  assert.ok(!LEVEL1.includes("0x2c50e10166716e1d7671c4efdb4cb20389feb2b4"));
});

// ───────────────────────── 2026-12-11 需求文档：20 项必测 ─────────────────────────
import { assess, ownership, diagLines } from "../src/rules.mjs";
import { yijiPages, MSG_LIMIT } from "../src/bot.mjs";
import { exportStore, verifyBackup, restoreStore, handleAdmin, summarize } from "../src/backup.mjs";

// 小工具：edges = [[地址编号, 推荐人编号, 是否股东]]；根 = 1（非股东）
function build(edges) {
  const sh = {}, up = { [A(1)]: null };
  for (const [a, p, s = true] of edges) { up[A(a)] = p ? A(p) : null; if (s) sh[A(a)] = [null, null, 0, 0, 1]; }
  return { root: A(1), generatedAt: NOW, sh, up };
}
const under = (p, from, n, s = true) => Array.from({ length: n }, (_, i) => [from + i, p, s]);
function ctxWith(d, l1, env) {
  const c = makeCtx(env);
  c.ctx.level1 = l1;
  c.ctx.getData = async () => (typeof d === "function" ? d() : d);
  return c;
}
const T = new Map(), P = new Map();
const tagMap = (o) => new Map(Object.entries(o).map(([k, v]) => [A(k), { name: "社区" + k, tiers: v, history: [] }]));

test("1. 一级本人非股东，照样按全线人数计额度（2026-12-12 规则，旧规则为 0）", () => {
  const d = build([[2, 1, false], ...under(2, 100, 10)]);
  const L = ledger(buildIndex(d, [A(2)]), T, P);
  assert.equal(L.get(A(2)).lineCount, 10);
  assert.equal(L.get(A(2)).total, 2000);
  assert.equal(ledger(buildIndex(d, [A(2)], { l1NeedShareholder: true }), T, P).get(A(2)).total, 0);
});

test("2. 一级全线股东全局去重（同一地址大小写不同 / 推荐表重复也只算一次）", () => {
  const d = build([[2, 1], ...under(2, 100, 8)]);
  const lo = "0x" + "cd".repeat(20), hi = "0x" + "CD".repeat(20); // 同一地址的小写 / 大写写法
  d.sh[lo] = [null, null, 0, 0, 1]; d.up[lo] = A(2);
  d.sh[hi] = [null, null, 0, 0, 1]; d.up[hi] = A(2);
  const idx = buildIndex(d, [A(2)]);
  assert.equal(idx.sh.size, 10); // 一级本人 + 8 个 + 这一个地址只算一次
  assert.deepEqual(idx.diag.duplicateKeys, [lo]);
  const L = ledger(idx, T, P);
  assert.equal(L.get(A(2)).lineCount, 9);
  assert.equal(L.get(A(2)).total, 1000);
  assert.ok(L.meta.own.check.ok);
});

test("3. 社区支点本人非股东，不合格", async () => {
  const d = build([[2, 1], [3, 2, false], ...under(3, 100, 5)]);
  const r = assess(buildIndex(d, [A(2)]), A(3), T, P);
  assert.equal(r.members, 5);
  assert.equal(r.qualified, false);
  assert.equal(r.canAddTiers, 0);
  const c = ctxWith(d, [A(2)]);
  assert.match(await say(c, "/bz " + A(3) + " 小王"), /未备注[\s\S]*本人没有购买 1000U 股东/);
  assert.equal(c.m.has("tag:" + A(3)), false);
});

test("4. 社区伞下 4 名股东，不合格", async () => {
  const d = build([[2, 1], ...under(2, 200, 5), [3, 2], ...under(3, 100, 4)]);
  const c = ctxWith(d, [A(2)]);
  assert.match(await say(c, "/bz " + A(3) + " 小王"), /未备注：不合格[\s\S]*自身归属股东 4 个，不足 5 个/);
  assert.equal(c.m.has("tag:" + A(3)), false);
});

test("5. 社区伞下恰好 5 名股东，合格一档", async () => {
  const d = build([[2, 1], [3, 2], ...under(3, 100, 5)]);
  const c = ctxWith(d, [A(2)]);
  assert.match(await say(c, "/bz " + A(3) + " 小王"), /已备注「小王」1 档/);
  assert.equal(c.m.get("tag:" + A(3)).tiers, 1);
});

test("6. 支点本人不计入 5 名下级", () => {
  const d = build([[2, 1], [3, 2], ...under(3, 100, 4)]); // 支点本人 + 4 个 = 5 个股东地址
  const r = assess(buildIndex(d, [A(2)]), A(3), T, P);
  assert.equal(r.isShareholder, true);
  assert.equal(r.members, 4);
  assert.equal(r.qualified, false);
});

test("7. 支点 + 5 名下级共占用 6 个地址", () => {
  const d = build([[2, 1], [3, 2], ...under(3, 100, 5)]);
  const idx = buildIndex(d, [A(2)]);
  const r = assess(idx, A(2), tagMap({ 3: 1 }), P);
  assert.equal(r.occupied, 6);
  assert.deepEqual(r.cutTags, [{ addr: A(3), count: 6 }]);
  assert.equal(r.members, 0);
});

test("8. 一级 10 人、社区占 6 人：一级自身 4 人、完整档位 0、账本剩余 1000", () => {
  const d = build([[2, 1], [3, 2], ...under(3, 100, 5), ...under(2, 200, 4)]);
  const L = ledger(buildIndex(d, [A(2)]), tagMap({ 3: 1 }), P);
  const e = L.get(A(2));
  assert.equal(e.lineCount, 10);
  assert.equal(e.total, 2000);
  assert.equal(e.allocated, 1000);
  assert.equal(e.occupied, 6);
  assert.equal(e.selfCount, 4);
  assert.equal(e.selfTiers, 0);
  assert.equal(e.available, 1000);
});

test("9. 嵌套社区逐层扣除", () => {
  // 一级 2 → 社区 3（自身 5 个）→ 社区 4（自身 5 个）
  const d = build([[2, 1], [3, 2], ...under(3, 100, 5), [4, 3], ...under(4, 200, 5)]);
  const idx = buildIndex(d, [A(2)]);
  const tags = tagMap({ 3: 2, 4: 1 });
  const L = ledger(idx, tags, P);
  assert.deepEqual([L.get(A(2)).lineCount, L.get(A(2)).selfCount, L.get(A(2)).occupied], [12, 0, 12]);
  assert.deepEqual([L.get(A(3)).lineCount, L.get(A(3)).selfCount, L.get(A(3)).occupied], [11, 5, 6]);
  assert.deepEqual([L.get(A(4)).lineCount, L.get(A(4)).selfCount], [5, 5]);
  assert.equal(L.get(A(4)).parent, A(3));
  assert.equal(L.get(A(2)).total, 2000);
  assert.equal(L.get(A(2)).allocated, 2000);
  assert.equal(L.get(A(3)).allocated, 1000);
  assert.equal(L.get(A(3)).available, 1000);
  assert.equal(L.get(A(3)).entitledTiers, 2); // 自身 1 档 + 下级 1 档
  assert.equal(L.get(A(3)).anomalies.length, 0);
  assert.ok(L.meta.own.check.ok);
});

test("10. 多个社区不能重复占用同一股东", async () => {
  // 社区 3 下面只有社区 4 的整条分支：4 的股东已归 4，3 自身 0 个，不合格
  const d = build([[2, 1], ...under(2, 300, 10), [3, 2], [4, 3], ...under(4, 200, 5)]);
  const c = ctxWith(d, [A(2)]);
  await say(c, "/bz " + A(4) + " 老四");
  assert.equal(c.m.get("tag:" + A(4)).tiers, 1);
  const r = assess(buildIndex(d, [A(2)]), A(3), new Map([[A(4), c.m.get("tag:" + A(4))]]), P);
  assert.equal(r.pool, 6);
  assert.equal(r.members, 0);
  assert.equal(r.qualified, false);
  assert.match(await say(c, "/bz " + A(3) + " 老三"), /未备注：不合格/);
  const own = ownership(buildIndex(d, [A(2)]), new Map([[A(4), {}]]));
  for (let i = 200; i < 205; i++) assert.equal(own.owner(A(i)), A(4));
  assert.ok(own.check.ok);
});

test("11. 新增 5 名有效股东后动态升档，历史保留", async () => {
  let n = 5;
  const c = ctxWith(() => build([[2, 1], ...under(2, 300, 10), [3, 2], ...under(3, 100, n)]), [A(2)]);
  await say(c, "/bz " + A(3) + " 小王");
  assert.equal(c.m.get("tag:" + A(3)).tiers, 1);
  assert.match(await say(c, "/cha " + A(3)), /✅ 已备注 1 档/);
  n = 10;
  assert.match(await say(c, "/cha " + A(3)), /⬆️ 可升 1 档/);
  assert.match(await say(c, "/bz " + A(3)), /已升档 1 → 2 档/);
  const tag = c.m.get("tag:" + A(3));
  assert.equal(tag.tiers, 2);
  assert.deepEqual(tag.history.map((h) => [h.from, h.to]), [[0, 1], [1, 2]]);
});

test("12. 上级额度不足时不能划拨", async () => {
  const d = build([[2, 1], [3, 2], ...under(3, 100, 5), [4, 2], ...under(4, 200, 5)]); // 一级 12 人 = 2000U
  const c = ctxWith(d, [A(2)]);
  await say(c, "/bx " + A(2) + " 1500");
  const r = assess(buildIndex(d, [A(2)]), A(3), new Map(), await c.ctx.store.list({ prefix: "pay:" }).then((m) => new Map([...m].map(([k, v]) => [k.slice(4), v]))));
  assert.equal(r.canAddTiers, 0);
  assert.equal(r.blockedByParent, true);
  assert.match(await say(c, "/bz " + A(3) + " 小王"), /上级可用额度不够分 1 档/);
  assert.equal(c.m.has("tag:" + A(3)), false);
});

test("13. 已有备注和历史不丢失（历史档数超资格只提示，不改账本）", async () => {
  const d = build([[2, 1], ...under(2, 300, 20), [3, 2], ...under(3, 100, 5)]);
  const c = ctxWith(d, [A(2)]);
  const old = { name: "老账", tiers: 3, at: 1, byName: "客服甲", history: [{ at: 1, byName: "客服甲", from: 0, to: 3, name: "老账" }] };
  c.m.set("tag:" + A(3), structuredClone(old));
  const t = await say(c, "/cha " + A(3));
  assert.match(t, /✅ 已备注 3 档/);
  assert.match(t, /⚠️ 历史备注 3 档超过当前资格 1 档（原账本保留，不自动改）/);
  await say(c, "/yiji");
  await say(c, "/yiji 1");
  assert.deepEqual(c.m.get("tag:" + A(3)), old);
  assert.match(await say(c, "/bz " + A(3) + " 新名"), /已改名为「新名」/);
  const now = c.m.get("tag:" + A(3));
  assert.equal(now.tiers, 3);
  assert.equal(now.history.length, 2);
  assert.deepEqual(now.history[0], old.history[0]);
});

test("14. 已有报销金额不丢失", async () => {
  const d = build([[2, 1], [3, 2], ...under(3, 100, 10)]);
  const c = ctxWith(d, [A(2)]);
  c.m.set("tag:" + A(3), { name: "小王", tiers: 2, history: [] });
  const old = [{ date: "2026-12-01", amt: 120.5, note: "午餐", at: 1, byName: "客服甲" }, { date: "2026-12-02", amt: 80, note: "", at: 2, byName: "客服乙" }];
  c.m.set("pay:" + A(3), structuredClone(old));
  assert.match(await say(c, "/cha " + A(3)), /本地址已报销：200.5 U　本地址可用：1,799.5 U/);
  await say(c, "/bx " + A(3) + " 99.5 12-05 晚餐");
  const list = c.m.get("pay:" + A(3));
  assert.deepEqual(list.slice(0, 2), old);
  assert.equal(list.length, 3);
  assert.equal(list[2].amt, 99.5);
});

test("15. 社区递归报销汇总正确", async () => {
  const d = build([[2, 1], ...under(2, 300, 10), [3, 2], ...under(3, 100, 5), [4, 3], ...under(4, 200, 5)]);
  const c = ctxWith(d, [A(2)]);
  c.m.set("tag:" + A(3), { name: "三", tiers: 2, history: [] });
  c.m.set("tag:" + A(4), { name: "四", tiers: 1, history: [] });
  await say(c, "/bx " + A(4) + " 300");
  await say(c, "/bx " + A(3) + " 200");
  await say(c, "/bx " + A(2) + " 100");
  const tags = new Map([[A(3), c.m.get("tag:" + A(3))], [A(4), c.m.get("tag:" + A(4))]]);
  const pays = new Map([[A(2), c.m.get("pay:" + A(2))], [A(3), c.m.get("pay:" + A(3))], [A(4), c.m.get("pay:" + A(4))]]);
  const L = ledger(buildIndex(d, [A(2)]), tags, pays);
  assert.equal(L.get(A(4)).linePaid, 300);
  assert.equal(L.get(A(3)).linePaid, 500);
  assert.equal(L.get(A(3)).lineRemaining, 1500);
  assert.equal(L.get(A(2)).linePaid, 600);
  assert.equal(L.get(A(2)).lineRemaining, 3400); // 一级 22 人 = 4 档
  const t = await say(c, "/cha " + A(2));
  assert.match(t, /· 三 0x0+3\n {2}2 档 2,000 U · 自报 200 U · 下级划拨 1,000 U · 全线报 500 U · 全线剩 1,500 U\n {2}· 四 0x0+4\n {4}1 档 1,000 U · 自报 300 U/);
  assert.match(await say(c, "/yiji"), /全线已报销 600 U/);
});

test("16. 撤回只撤最后一笔", async () => {
  const d = build([[2, 1], [3, 2], ...under(3, 100, 5)]);
  const c = ctxWith(d, [A(2)]);
  await say(c, "/bz " + A(3) + " 小王");
  for (const a of ["100 12-01", "200 12-02", "300 12-03"]) await say(c, `/bx ${A(3)} ${a}`);
  assert.match(await say(c, "/chehui " + A(3)), /已撤回：2026-12-03 报销 300 U/);
  assert.deepEqual(c.m.get("pay:" + A(3)).map((p) => p.amt), [100, 200]);
});

test("17. 有报销记录不能删除备注", async () => {
  const d = build([[2, 1], [3, 2], ...under(3, 100, 5)]);
  const c = ctxWith(d, [A(2)]);
  await say(c, "/bz " + A(3) + " 小王");
  await say(c, "/bx " + A(3) + " 10");
  assert.match(await say(c, "/scbz " + A(3)), /已有报销记录，不能删除备注/);
  assert.ok(c.m.has("tag:" + A(3)));
});

test("18. 有下级备注不能删除上级备注", async () => {
  const d = build([[2, 1], [3, 2], ...under(3, 100, 5), [4, 3], ...under(4, 200, 5)]);
  const c = ctxWith(d, [A(2)]);
  await say(c, "/bz " + A(3) + " 三");
  await say(c, "/bz " + A(4) + " 四");
  assert.equal(c.m.get("tag:" + A(4)).tiers, 1);
  assert.match(await say(c, "/scbz " + A(3)), /下面还有 1 个下级备注，不能删除/);
  assert.ok(c.m.has("tag:" + A(3)));
});

test("19. /yiji 分页：总汇总兼容旧格式，每页不超过 Telegram 上限，社区不重不漏", async () => {
  const edges = [], l1 = [], tags = {};
  let id = 1000;
  for (let k = 0; k < 6; k++) {
    const top = 10 + k; l1.push(A(top)); edges.push([top, 1]);
    for (let j = 0; j < 25; j++) { const piv = id++; edges.push([piv, top]); for (let i = 0; i < 5; i++) edges.push([id++, piv]); tags[piv] = 1; }
  }
  const c = ctxWith(build(edges), l1);
  for (const [a, t] of Object.entries(tags)) c.m.set("tag:" + A(a), { name: "社区" + a, tiers: t, history: [] });
  const sum = await say(c, "/yiji");
  assert.match(sum, /^一级 6 个，其中有额度 6 个\n总额度 180,000 U · 分给下级备注 150,000 U（150 个下级备注）\n全线已报销 0 U · 全线剩余 180,000 U\n社区备注 150 个/);
  const m = sum.match(/社区明细共 (\d+) 页/);
  assert.ok(m && +m[1] > 1);
  const pages = +m[1];
  const seen = [];
  for (let p = 1; p <= pages; p++) {
    const t = await say(c, "/yiji " + p);
    assert.ok(t.length <= MSG_LIMIT, `第 ${p} 页 ${t.length} 字`);
    assert.match(t, new RegExp(`^社区明细 第 ${p}/${pages} 页`));
    for (const x of t.matchAll(/社区(\d+) 0x/g)) seen.push(+x[1]);
  }
  assert.equal(seen.length, 150);
  assert.equal(new Set(seen).size, 150);
  assert.match(await say(c, "/yiji " + (pages + 1)), /页码不对：共 \d+ 页/);
  assert.match(await say(c, "/yiji abc"), /页码不对/);
  assert.ok((await say(c, "/cha " + A(10))).length <= MSG_LIMIT);
});

test("20. 异常推荐树：成环、自己推荐自己、重复键、非法推荐人都不会死循环或重复计额", async () => {
  const d = build([[2, 1], ...under(2, 100, 5)]);
  // 环：500 → 501 → 502 → 500，挂一个分支到一级 2 下面（503 → 2，502 → 503 也成环）
  d.up[A(500)] = A(501); d.up[A(501)] = A(502); d.up[A(502)] = A(500);
  for (const a of [500, 501, 502]) d.sh[A(500 + (a - 500))] = [null, null, 0, 0, 1];
  d.up[A(600)] = A(600); d.sh[A(600)] = [null, null, 0, 0, 1]; // 推荐自己
  d.up[A(601)] = "not-an-address"; d.sh[A(601)] = [null, null, 0, 0, 1];
  const ab = "0x" + "ab".repeat(20);
  d.up[ab] = A(2); d.sh[ab] = [null, null, 0, 0, 1];
  d.up["0x" + "AB".repeat(20)] = A(1); // 同一地址的大写写法，填了另一个推荐人：只认第一次的
  d.up[A(700)] = A(2); d.up[A(701)] = A(700); d.up[A(700)] = A(701); // 700 ↔ 701 成环
  d.sh[A(701)] = [null, null, 0, 0, 1];
  const idx = buildIndex(d, [A(2)]);
  assert.ok(idx.diag.cycles.length >= 2);
  assert.deepEqual(idx.diag.selfLoops, [A(600)]);
  assert.deepEqual(idx.diag.invalidParents, [A(601)]);
  assert.deepEqual(idx.diag.conflictingParents, [ab]);
  const L = ledger(idx, new Map([[A(500), { tiers: 1 }]]), P);
  assert.ok(L.meta.own.check.ok);
  assert.equal(L.get(A(2)).lineCount, 6); // 只认第一次的推荐人；环里的地址不会算进一级
  assert.equal(L.get(A(2)).total, 1000);
  assert.ok(L.get(A(500)).anomalies.some((s) => /找不到所属一级/.test(s)));
  const lines = diagLines(idx, L);
  assert.ok(lines.some((s) => /推荐关系成环/.test(s)));
  const c = ctxWith(d, [A(2)]);
  c.m.set("tag:" + A(500), { name: "环", tiers: 1, history: [] });
  const t = await say(c, "/yiji");
  assert.match(t, /⚠️ 推荐关系成环/);
  assert.match(t, /找不到所属一级的备注 1 个/);
  assert.match(await say(c, "/yiji 1"), /找不到所属一级的备注/);
  assert.match(await say(c, "/cha " + A(501)), /不在任何一级伞下/);
});

// ───────────────────────── Durable Object 备份 / 恢复演练 ─────────────────────────
function memStore(init = []) {
  const m = new Map(init.map(([k, v]) => [k, structuredClone(v)]));
  return { m, get: async (k) => structuredClone(m.get(k)), put: async (k, v) => { m.set(k, structuredClone(v)); }, delete: async (k) => m.delete(k), list: async ({ prefix = "" } = {}) => new Map([...m].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])) };
}
const PROD_LIKE = [
  ["tag:" + A(3), { name: "三", tiers: 2, at: 1, byName: "甲", history: [{ at: 1, from: 0, to: 1 }, { at: 2, from: 1, to: 2 }] }],
  ["tag:" + A(4), { name: "四", tiers: 1, at: 3, byName: "乙", history: [{ at: 3, from: 0, to: 1 }] }],
  ["pay:" + A(3), [{ date: "2026-12-01", amt: 120.5, note: "午餐", at: 1, byName: "甲" }]],
  ["pay:" + A(2), [{ date: "2026-12-02", amt: 80, note: "", at: 2, byName: "乙" }, { date: "2026-12-03", amt: 19.5, note: "x", at: 3, byName: "乙" }]],
];

test("备份：导出条数、金额、档数、历史，校验值能发现改动", async () => {
  const b = await exportStore(memStore(PROD_LIKE));
  assert.deepEqual(b.summary, { keys: 4, tagCount: 2, tiersTotal: 3, historyCount: 3, payKeys: 2, payCount: 3, payTotal: 220, otherKeys: 0 });
  assert.equal((await verifyBackup(b)).ok, true);
  const bad = structuredClone(b); bad.entries[0][1][0].amt = 999;
  const v = await verifyBackup(bad);
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((s) => /校验值不一致/.test(s)));
});

test("恢复演练：清空 / 改坏的测试存储能按备份恢复，默认只演练不写入", async () => {
  const b = await exportStore(memStore(PROD_LIKE));
  const broken = memStore(PROD_LIKE.slice(1));
  await broken.put("pay:" + A(2), [{ date: "2026-12-02", amt: 1, at: 2 }]);
  await broken.put("tag:" + A(9), { name: "新加的", tiers: 1 });
  const dry = await restoreStore(broken, b);
  assert.equal(dry.applied, false);
  assert.deepEqual(dry.missing, ["tag:" + A(3)]);
  assert.deepEqual(dry.changed, ["pay:" + A(2)]);
  assert.deepEqual(dry.extra, ["tag:" + A(9)]);
  assert.equal(broken.m.has("tag:" + A(3)), false); // 演练不写
  const done = await restoreStore(broken, b, { apply: true });
  assert.equal(done.ok, true);
  assert.ok(broken.m.has("tag:" + A(9))); // 默认不删多出来的
  const full = await restoreStore(broken, b, { apply: true, deleteExtra: true });
  assert.equal(full.ok, true);
  assert.deepEqual((await exportStore(broken)).checksum, b.checksum);
  const empty = memStore();
  assert.equal((await restoreStore(empty, b, { apply: true })).ok, true);
  assert.deepEqual(summarize([...empty.m].sort()), b.summary);
});

test("管理接口：没设密钥 / 密钥不对拒绝；没开 ALLOW_RESTORE 不能写", async () => {
  const store = memStore(PROD_LIKE);
  const KEY = "k".repeat(40);
  const req = (path, method = "GET", key = KEY, body) => new Request("https://meal" + path, { method, headers: { "x-admin-key": key }, body: body && JSON.stringify(body) });
  assert.equal((await handleAdmin(req("/admin/backup"), { store, env: {} })).status, 403);
  assert.equal((await handleAdmin(req("/admin/backup", "GET", "wrong"), { store, env: { ADMIN_KEY: KEY } })).status, 403);
  const res = await handleAdmin(req("/admin/backup"), { store, env: { ADMIN_KEY: KEY } });
  assert.equal(res.status, 200);
  const b = await res.json();
  assert.equal(b.summary.payTotal, 220);
  assert.equal((await handleAdmin(req("/admin/restore?apply=1", "POST", KEY, b), { store, env: { ADMIN_KEY: KEY } })).status, 403);
  const dry = await (await handleAdmin(req("/admin/restore", "POST", KEY, b), { store, env: { ADMIN_KEY: KEY } })).json();
  assert.equal(dry.applied, false);
  assert.equal((await handleAdmin(req("/admin/pitr?bookmark=x", "POST"), { store, env: { ADMIN_KEY: KEY } })).status, 403);
});

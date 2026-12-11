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
    list: async ({ prefix }) => new Map([...m].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])),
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

test("一级去重：遇其他一级截断；非股东一级没有额度", () => {
  const idx = buildIndex(data(), L1);
  assert.equal(area(idx, A(2), idx.l1).count, 12);
  const L = ledger(idx, new Map(), new Map());
  assert.equal(L.get(A(2)).total, 2000);
  assert.equal(L.get(A(6)).total, 1000);
  assert.equal(L.get(A(7)).total, 0);
  assert.equal(ledger(buildIndex(data(), L1, { l1NeedShareholder: false }), new Map(), new Map()).get(A(7)).total, 1000);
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

test("查询一级：写明上面有没有一级；扣除其他一级只显示数量", async () => {
  const c = makeCtx();
  const t = await say(c, "/cha " + A(2));
  assert.match(t, /^地址 0x0+2\n上面没有其他一级\n一级\n伞下购买股东 12 个（不含其他一级）；去重 12 个/);
  assert.match(t, /伞下另有一级 \/ 独立额度 1 个（共 6 个股东），单独算额度，不计入本地址/);
  assert.doesNotMatch(t, /0x0+6/);
  assert.match(t, /总额度：2 档（10,000 U 业绩）× 20% = 2,000 U/);
  assert.match(await say(c, "/cha " + A(7)), /一级（本人没有购买股东）[\s\S]*总额度：0 档/);
  assert.match(await say(c, "/bz " + A(2) + " 薛总"), /一级地址，不用备注/);
});

test("不在一级伞下 / 不合格的不能备注", async () => {
  const c = makeCtx();
  assert.match(await say(c, "/bz " + A(8) + " 小张"), /不在任何一级伞下/);
  assert.match(await say(c, "/bz " + A(41) + " 小李"), /不合格：去重购买股东 0 个/);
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
  assert.match(await say(c, "/cha " + A(3)), /不合格：去重购买股东 3 个/);
  t = await say(c, "/bx " + A(4) + " 300 12-05 午餐");
  assert.match(t, /本地址可用：700 U/);
  assert.match(t, /全线已报销 300 U · 全线剩余 1,700 U/);
  assert.match(await say(c, "/bx " + A(2) + " 1200"), /超出本地址可用额度：可用 1,000 U/);
  t = await say(c, "/bx " + A(2) + " 200");
  assert.match(t, /一级本身已报销：200 U　一级本身可用：800 U/);
  assert.match(t, /客服已备注下级 1 个，共 6 个股东：\n· 老王 0x0+4/);
  assert.match(t, /全线已报销 500 U · 全线剩余 1,500 U/);
  t = await say(c, "/yiji");
  assert.match(t, /一级 3 个，其中有额度 2 个\n总额度 3,000 U · 分给下级备注 1,000 U（1 个下级备注）\n全线已报销 500 U · 全线剩余 2,500 U/);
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

import { exportStore, verifyBackup, restoreStore, handleAdmin, summarize } from "../src/backup.mjs";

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

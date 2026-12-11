// 2026-12-12 第二轮升级 + 一级规则调整的测试（只用测试数据，不连生产）。
// 原有 34 项测试在 meal.test.mjs，这里是新增项。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildIndex, ledger, assess, chainIssues } from "../src/rules.mjs";
import { handleUpdate, paginate, MSG_LIMIT } from "../src/bot.mjs";
import { audit, compareRules } from "../src/audit.mjs";
import { sourceState, validateData } from "../src/source.mjs";
import { exportStore, verifyBackup, restoreStore, handleAdmin, sha256, derivedAdminKey, restoreLock } from "../src/backup.mjs";

const A = (n) => "0x" + String(n).padStart(40, "0");
const X = (n) => "0x" + String(n).padStart(4, "0") + "ab".repeat(18); // 带字母的地址，用来测大小写
const UP = (a) => "0x" + a.slice(2).toUpperCase();
const hang = (d, parent, from, n) => { for (let i = 0; i < n; i++) { d.up[A(from + i)] = parent; d.sh[A(from + i)] = [null, null, 0, 0, 1]; } return d; };
const NOW = 1796632250; // 北京 2026-12-07
const T = new Map(), P = new Map();

// edges = [[编号, 推荐人编号, 是否股东]]；根 = 1（非股东）
function build(edges, gen = NOW) {
  const sh = {}, up = { [A(1)]: null };
  for (const [a, p, s = true] of edges) { up[A(a)] = p ? A(p) : null; if (s) sh[A(a)] = [null, null, 0, 0, 1]; }
  return { root: A(1), generatedAt: gen, sh, up };
}
const under = (p, from, n, s = true) => Array.from({ length: n }, (_, i) => [from + i, p, s]);

function memStore(init = []) {
  const m = new Map(init.map(([k, v]) => [k, structuredClone(v)]));
  return {
    m,
    get: async (k) => structuredClone(m.get(k)),
    put: async (k, v) => { m.set(k, structuredClone(v)); },
    delete: async (k) => m.delete(k),
    list: async ({ prefix = "" } = {}) => new Map([...m].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])),
  };
}
function bot(data, l1, opt = {}) {
  const store = opt.store || memStore();
  const sent = [];
  let now = opt.now || NOW, uid = 1000;
  const ctx = {
    store, env: { ALLOWED_CHATS: "-100", ...(opt.env || {}) }, level1: l1, extra: opt.extra || [],
    getData: async () => (typeof data === "function" ? data() : data),
    getHealth: opt.health ? async () => opt.health() : undefined,
    send: async (t) => sent.push(t), now: () => now, botUsername: async () => "meal_bot",
  };
  const upd = (text, id = uid++) => ({ update_id: id, message: { message_id: id, text, chat: { id: -100, type: "supergroup" }, from: { id: 9, first_name: "客服" } } });
  return {
    store, sent, ctx, upd,
    say: async (t) => { await handleUpdate(upd(t), ctx); return sent.at(-1); },
    tick: (s) => { now += s; },
  };
}

// ───────────── 一级规则调整（2026-12-12）─────────────

test("一级规则 1：一级本人是股东，按全线人数计额度", () => {
  const L = ledger(buildIndex(build([[2, 1], ...under(2, 100, 12)]), [A(2)]), T, P);
  assert.equal(L.get(A(2)).total, 2000);
});

test("一级规则 2：一级本人不是股东，照样按全线人数计额度；旧规则为 0", () => {
  const d = build([[2, 1, false], ...under(2, 100, 12)]);
  assert.equal(ledger(buildIndex(d, [A(2)]), T, P).get(A(2)).total, 2000);
  assert.equal(ledger(buildIndex(d, [A(2)], { l1NeedShareholder: true }), T, P).get(A(2)).total, 0);
});

for (const [n, tiers] of [[151, 30], [150, 30], [149, 29]]) {
  test(`一级规则 3：一级（本人非股东）${n} 名有效股东 → ${tiers} 档 ${tiers * 1000} U`, async () => {
    const d = build([[2, 1, false], ...under(2, 1000, n)]);
    const e = ledger(buildIndex(d, [A(2)]), T, P).get(A(2));
    assert.equal(e.lineCount, n);
    assert.equal(e.tiers, tiers);
    assert.equal(e.total, tiers * 1000);
    const b = bot(d, [A(2)]);
    const t = await b.say("/cha " + A(2));
    assert.match(t, new RegExp(`总额度：${tiers} 档[\\s\\S]*= ${(tiers * 1000).toLocaleString("en-US")} U`));
    assert.doesNotMatch(t, /实际 0 U/);
    if (n === 151) assert.match(t, /全线去重 151 个股东 ÷ 5 = 30 档（余 1 个不算档）/);
  });
}

test("一级规则 4：一级有下级社区时扣除整条分支（支点 + 下级），一级可用扣掉划拨", async () => {
  // 一级 2（非股东）伞下：社区 3（股东）+ 5 人，另 9 人直属。全线 15 → 3 档。
  const d = build([[2, 1, false], [3, 2], ...under(3, 300, 5), ...under(2, 200, 9)]);
  const b = bot(d, [A(2)]);
  assert.match(await b.say("/bz " + A(3) + " 甲"), /已备注「甲」1 档/);
  const e = ledger(buildIndex(d, [A(2)]), new Map([[A(3), { tiers: 1 }]]), P).get(A(2));
  assert.equal(e.lineCount, 15);
  assert.equal(e.occupied, 6);
  assert.equal(e.selfCount, 9);
  assert.equal(e.selfTiers, 1);
  assert.equal(e.total, 3000);
  assert.equal(e.allocated, 1000);
  assert.equal(e.available, 2000);
});

test("一级规则 5：一级本人非股东时，下级社区符合资格能正常划拨；不符合不划", async () => {
  const d = build([[2, 1, false], [3, 2], ...under(3, 300, 5), [4, 2], ...under(4, 400, 4), [5, 2, false], ...under(5, 500, 5)]);
  const b = bot(d, [A(2)]);
  assert.match(await b.say("/bz " + A(3) + " 合格"), /已备注「合格」1 档/);
  assert.match(await b.say("/bz " + A(4) + " 人数不够"), /不合格[\s\S]*自身归属股东 4 个/);
  assert.match(await b.say("/bz " + A(5) + " 支点非股东"), /本人不是购买股东/); // 社区支点资格不放宽
  assert.equal(b.store.m.has("tag:" + A(4)), false);
  assert.equal(b.store.m.has("tag:" + A(5)), false);
});

test("一级规则 6：同一股东在多个分支出现（大小写 / 重复推荐）只算一次", () => {
  const d = build([[2, 1, false], [3, 2], ...under(3, 300, 4), ...under(2, 200, 4)]);
  d.up[X(1)] = A(3); d.sh[X(1)] = [null, null, 0, 0, 1];
  d.up[UP(X(1))] = A(3); d.sh[UP(X(1))] = [null, null, 0, 0, 1]; // 同一个股东换大小写又出现一次
  const idx = buildIndex(d, [A(2)]);
  const L = ledger(idx, new Map([[A(3), { tiers: 1 }]]), P);
  assert.equal(L.get(A(2)).lineCount, 10);
  assert.ok(L.meta.own.check.ok);
  assert.equal(L.get(A(3)).selfCount, 5);
});

test("一级规则 7：一级可用余额不足时不允许超额划拨", async () => {
  const d = build([[2, 1, false], [3, 2], ...under(3, 300, 5), [4, 2], ...under(4, 400, 5)]); // 全线 12 → 2 档
  const b = bot(d, [A(2)]);
  await b.say("/bx " + A(2) + " 1000"); // 一级自己用掉 1000
  assert.match(await b.say("/bz " + A(3) + " 一"), /已备注「一」1 档/);
  assert.match(await b.say("/bz " + A(4) + " 二"), /上级可用额度不够分 1 档/);
  assert.equal(b.store.m.has("tag:" + A(4)), false);
});

test("一级规则 8：已备注锁定档数不因人数减少而自动降低", async () => {
  let n = 10;
  const d = () => build([[2, 1, false], [3, 2], ...under(3, 300, n)]);
  const b = bot(d, [A(2)]);
  assert.match(await b.say("/bz " + A(3) + " 甲"), /2 档/);
  n = 5;
  const t = await b.say("/cha " + A(3));
  assert.match(t, /已备注 2 档/);
  assert.match(t, /历史备注 2 档超过当前资格 1 档（原账本保留，不自动改）/);
  assert.equal(b.store.m.get("tag:" + A(3)).tiers, 2);
});

test("一级规则 9：新旧算法切换不改账本、不重复加额度；历史报销和撤回不受影响", async () => {
  const d = build([[2, 1, false], [3, 2], ...under(3, 300, 5), ...under(2, 200, 9)]);
  const store = memStore([
    ["tag:" + A(3), { name: "老社区", tiers: 1, at: 1, history: [{ at: 1, from: 0, to: 1 }] }],
    ["pay:" + A(3), [{ date: "2026-12-01", amt: 200, at: 1 }]],
    ["rev:" + A(3), [{ id: "r1", at: 2, record: { date: "2026-12-01", amt: 50, at: 1 } }]],
  ]);
  const before = await exportStore(store);
  const b = bot(d, [A(2)], { store });
  for (const c of ["/cha " + A(2), "/cha " + A(3), "/yiji", "/yiji 列表", "/yiji " + A(2), "/duizhang", "/bxcx " + A(3)]) await b.say(c);
  const after = await exportStore(store);
  assert.equal(after.checksum, before.checksum); // 只查询，账本一个字节都没变
  const tags = new Map([[A(3), { tiers: 1 }]]), pays = new Map([[A(3), [{ date: "2026-12-01", amt: 200 }]]]);
  const cmp = compareRules(d, tags, pays, { level1: [A(2)] });
  assert.equal(cmp.l1.length, 1);
  assert.equal(cmp.l1[0].oldTotal, 0);
  assert.equal(cmp.l1[0].newTotal, 3000);
  assert.equal(cmp.l1[0].allocated, 1000); // 下级档数不变，没有重复划拨
  assert.equal(cmp.totals.newTotal - cmp.totals.oldTotal, 3000);
  // 社区自己的额度不受一级规则影响
  const L = ledger(buildIndex(d, [A(2)]), tags, pays);
  assert.equal(L.get(A(3)).total, 1000);
  assert.equal(L.get(A(3)).available, 800);
});

// ───────────── 金额 ─────────────

for (const [n, want] of [[4, 0], [5, 1], [6, 1], [9, 1], [10, 2], [11, 2], [14, 2], [15, 3], [16, 3]]) {
  test(`金额：社区自身 ${n} 人 → ${want} 档；一级全线 ${n} 人 → ${Math.floor(n / 5)} 档`, async () => {
    const d = build([[2, 1], [3, 2], ...under(3, 300, n)]);
    const b = bot(d, [A(2)]);
    const t = await b.say("/bz " + A(3) + " 社");
    if (want) { assert.match(t, new RegExp(`已备注「社」${want} 档`)); assert.equal(b.store.m.get("tag:" + A(3)).tiers, want); }
    else { assert.match(t, /不合格/); assert.equal(b.store.m.has("tag:" + A(3)), false); }
    const d2 = build([[2, 1], ...under(2, 200, n)]);
    assert.equal(ledger(buildIndex(d2, [A(2)]), T, P).get(A(2)).total, Math.floor(n / 5) * 1000);
  });
}

test("金额：独立额度从所属一级扣出，单独算，不重复", () => {
  const d = build([[2, 1], ...under(2, 200, 12), [20, 2], ...under(20, 2000, 6)]);
  const L = ledger(buildIndex(d, [A(2)], { extra: [A(20)] }), T, P);
  assert.equal(L.get(A(2)).lineCount, 12);
  assert.equal(L.get(A(2)).total, 2000);
  assert.equal(L.get(A(20)).lineCount, 6);
  assert.equal(L.get(A(20)).total, 1000);
  assert.ok(L.meta.own.check.ok);
});

test("金额：多层嵌套逐层划拨，全线已报销 / 剩余逐层汇总", async () => {
  // 一级 2 → 社区 3（5 人）→ 社区 4（5 人）
  const d = build([[2, 1], [3, 2], ...under(3, 300, 5), [4, 3], ...under(4, 400, 5)]);
  const b = bot(d, [A(2)]);
  assert.match(await b.say("/bz " + A(3) + " 上"), /已备注「上」2 档/);
  assert.match(await b.say("/bz " + A(4) + " 下"), /已备注「下」1 档/);
  await b.say("/bx " + A(4) + " 300");
  await b.say("/bx " + A(3) + " 100");
  const L = ledger(buildIndex(d, [A(2)]), await b.store.list({ prefix: "tag:" }).then((m) => new Map([...m].map(([k, v]) => [k.slice(4), v]))), await b.store.list({ prefix: "pay:" }).then((m) => new Map([...m].map(([k, v]) => [k.slice(4), v]))));
  assert.equal(L.get(A(3)).allocated, 1000);
  assert.equal(L.get(A(3)).available, 900);
  assert.equal(L.get(A(3)).linePaid, 400);
  assert.equal(L.get(A(2)).allocated, 2000);
  assert.equal(L.get(A(2)).linePaid, 400);
  assert.equal(L.get(A(2)).lineRemaining, 1600);
  const t = await b.say("/yiji " + A(2));
  assert.match(t, /下级社区 2 个（逐层缩进）/);
  assert.match(t, new RegExp(`\\n {4}└ 下 ${A(4)}`)); // 第二层缩进
});

test("金额：同时多个划拨只按顺序成功到上级额度用完为止", async () => {
  const d = build([[2, 1], [3, 2], ...under(3, 300, 5), [4, 2], ...under(4, 400, 5)]); // 一级 2 档
  const b = bot(d, [A(2)]);
  await b.say("/bx " + A(2) + " 1000");
  const res = await Promise.all([b.say("/bz " + A(3) + " 甲"), b.say("/bz " + A(4) + " 乙")].map((p) => p));
  const ok = [A(3), A(4)].filter((a) => b.store.m.has("tag:" + a));
  assert.equal(ok.length, 1);
  assert.ok(res.length === 2);
});

// ───────────── 地址 ─────────────

test("地址：大小写不同按同一地址处理（查询、备注写入都用小写）", async () => {
  const d = hang(build([[2, 1]]), X(3), 300, 5);
  d.up[UP(X(3))] = A(2); d.sh[UP(X(3))] = [null, null, 0, 0, 1];
  const b = bot(d, [A(2)]);
  assert.match(await b.say("/bz " + UP(X(3)) + " 大写"), /已备注「大写」1 档/);
  assert.ok(b.store.m.has("tag:" + X(3)));
  assert.match(await b.say("/cha " + X(3)), /已备注 1 档/);
});

test("地址：同一地址有不同推荐人 / 成环 / 断链 → 对账报出，涉及额度的操作暂停", async () => {
  const d = hang(build([[2, 1], [6, 7], [7, 6], ...under(6, 600, 5), [8, 99], ...under(8, 800, 5)]), X(3), 300, 5);
  d.up[X(3)] = A(2); d.sh[X(3)] = [null, null, 0, 0, 1];
  d.up[UP(X(3))] = A(1); // 同一地址换大小写又出现一次，推荐人不同
  const idx = buildIndex(d, [A(2)]);
  assert.ok(chainIssues(idx, A(300)).some((c) => /不同推荐人/.test(c.why)));
  const res = audit(idx, T, P, new Map(), { level1: [A(2)] });
  const codes = new Set(res.findings.map((f) => f.code));
  for (const c of ["CONFLICT_PARENT", "CYCLE", "BROKEN_CHAIN"]) assert.ok(codes.has(c), c);
  const b = bot(d, [A(2)]);
  assert.match(await b.say("/bz " + X(3) + " 冲突"), /推荐关系异常/);
  assert.equal(b.store.m.has("tag:" + X(3)), false);
  assert.match(await b.say("/cha " + A(6)), /不在任何一级伞下/);
});

test("地址：跨一级不重复（一级伞下的另一个一级整条截断）", () => {
  const d = build([[2, 1], ...under(2, 200, 6), [6, 2], ...under(6, 600, 5)]);
  const L = ledger(buildIndex(d, [A(2), A(6)]), T, P);
  assert.equal(L.get(A(2)).lineCount, 6);
  assert.equal(L.get(A(6)).lineCount, 5);
  assert.ok(L.meta.own.check.ok);
});

test("地址：社区支点后来不是股东 → 对账报出，原备注保留", async () => {
  let sh = true;
  const d = () => build([[2, 1], [3, 2, sh], ...under(3, 300, 5)]);
  const b = bot(d, [A(2)]);
  await b.say("/bz " + A(3) + " 支点");
  sh = false;
  const t = await b.say("/duizhang " + A(3));
  assert.match(t, /社区支点本人不是股东/);
  assert.equal(b.store.m.get("tag:" + A(3)).tiers, 1);
});

// ───────────── 报销 ─────────────

test("报销：正常录入带记录号、录入人 ID、所属一级 / 社区", async () => {
  const d = build([[2, 1], [3, 2], ...under(3, 300, 5)]);
  const b = bot(d, [A(2)]);
  await b.say("/bz " + A(3) + " 甲");
  assert.match(await b.say("/bx " + A(3) + " 120.5 12-05 午餐"), /已录入：2026-12-05 报销 120.5 U（记录号 bx-/);
  const [p] = b.store.m.get("pay:" + A(3));
  assert.equal(p.amt, 120.5);
  assert.equal(p.byId, 9);
  assert.equal(p.l1, A(2));
  assert.equal(p.community, A(3));
  assert.equal(p.status, "ok");
  assert.ok(p.id && p.updateId);
});

test("报销：超额、非法金额都拒绝", async () => {
  const d = build([[2, 1], [3, 2], ...under(3, 300, 5)]);
  const b = bot(d, [A(2)]);
  await b.say("/bz " + A(3) + " 甲");
  assert.match(await b.say("/bx " + A(3) + " 1000.01"), /超出本地址可用额度/);
  for (const bad of ["0", "-5", "abc", "1.234", "1e3"]) assert.match(await b.say(`/bx ${A(3)} ${bad}`), /金额不对/, bad);
  assert.equal(b.store.m.has("pay:" + A(3)), false);
});

test("报销：2 分钟内重复提交同一笔被拒绝；同一个 Telegram 消息重发只处理一次", async () => {
  const d = build([[2, 1], [3, 2], ...under(3, 300, 5)]);
  const b = bot(d, [A(2)]);
  await b.say("/bz " + A(3) + " 甲");
  await b.say("/bx " + A(3) + " 100 12-05 午餐");
  assert.match(await b.say("/bx " + A(3) + " 100 12-05 午餐"), /防止重复提交/);
  b.tick(200);
  assert.match(await b.say("/bx " + A(3) + " 100 12-05 午餐"), /已录入/); // 过了 2 分钟算另一笔
  const u = b.upd("/bx " + A(3) + " 50", 777);
  await handleUpdate(u, b.ctx);
  await handleUpdate(u, b.ctx); // webhook 重试
  assert.equal(b.store.m.get("pay:" + A(3)).length, 3);
});

test("报销：撤回留撤回记录，余额恢复，原记录不改", async () => {
  const d = build([[2, 1], [3, 2], ...under(3, 300, 5)]);
  const b = bot(d, [A(2)]);
  await b.say("/bz " + A(3) + " 甲");
  await b.say("/bx " + A(3) + " 100 12-04");
  await b.say("/bx " + A(3) + " 300 12-05 晚餐");
  const orig = b.store.m.get("pay:" + A(3))[1];
  const t = await b.say("/chehui " + A(3));
  assert.match(t, /已撤回：2026-12-05 报销 300 U（原记录已转入撤回记录/);
  assert.match(t, /本地址可用：900 U/);
  const rv = b.store.m.get("rev:" + A(3));
  assert.equal(rv.length, 1);
  assert.deepEqual(rv[0].record, orig);
  assert.equal(rv[0].byId, 9);
  assert.equal(b.store.m.get("pay:" + A(3)).length, 1);
  const q = await b.say("/bxcx " + A(3));
  assert.match(q, /有效报销 1 笔 100 U · 撤回 1 笔 300 U/);
  assert.match(await b.say("/bxcx 12-05"), /撤回 2026-12-05　300 U/);
});

test("报销：并发录入不会超额（逐条处理）", async () => {
  const d = build([[2, 1], [3, 2], ...under(3, 300, 5)]);
  const b = bot(d, [A(2)]);
  await b.say("/bz " + A(3) + " 甲");
  await Promise.all([1, 2, 3, 4, 5].map((i) => b.say(`/bx ${A(3)} 300 12-05 第${i}笔`)));
  const list = b.store.m.get("pay:" + A(3));
  assert.equal(list.length, 3);
  assert.equal(list.reduce((s, p) => s + p.amt, 0), 900);
});

test("删除备注会存档原内容", async () => {
  const d = build([[2, 1], [3, 2], ...under(3, 300, 5)]);
  const b = bot(d, [A(2)]);
  await b.say("/bz " + A(3) + " 甲");
  assert.match(await b.say("/scbz " + A(3)), /删除前的内容已存档/);
  assert.equal(b.store.m.get("deltag:" + A(3))[0].tag.name, "甲");
});

// ───────────── 数据源 ─────────────

const OLD = NOW - 1500 * 60;
test("数据源：正常可写；读取失败但数据新鲜时用缓存可写并提示", () => {
  const d = build([[2, 1], ...under(2, 200, 5)]);
  assert.equal(sourceState(d, { now: NOW }).mode, "ok");
  const c = sourceState(d, { now: NOW + 600, fromCache: true, failCount: 3 });
  assert.equal(c.writable, true);
  assert.match(c.notice, /最近 3 次读取失败/);
});

test("数据源：链上安静几个小时（看板没重新发布）照常可写；读取失败超过 60 分钟只读", async () => {
  const d = build([[2, 1], [3, 2], ...under(3, 300, 10)], NOW - 180 * 60);
  assert.equal(sourceState(d, { now: NOW, lastOkAt: NOW - 60 }).writable, true);
  const b = bot(d, [A(2)], { health: () => ({ failCount: 0, lastOkAt: NOW - 60 }) });
  assert.match(await b.say("/bz " + A(3) + " 甲"), /已备注「甲」2 档/);
  const c = sourceState(d, { now: NOW, fromCache: true, failCount: 9, lastOkAt: NOW - 90 * 60 });
  assert.equal(c.writable, false);
  assert.match(c.reasons[0], /已经 90 分钟读不到最新数据/);
  assert.equal(sourceState(d, { now: NOW, fromCache: true, failCount: 2, lastOkAt: NOW - 20 * 60 }).writable, true);
});

test("数据源：读不到数据 → 查询也回失败提示", async () => {
  const b = bot(null, [A(2)]);
  assert.match(await b.say("/cha " + A(2)), /链上数据暂时读取失败/);
});

test("数据源：缓存过期 / 长时间读不到 → 只读：查询正常，备注、升档、报销都拒绝", async () => {
  const d = build([[2, 1], [3, 2], ...under(3, 300, 10)], OLD);
  const b = bot(d, [A(2)], { health: () => ({ failCount: 40, fromCache: true, lastError: "HTTP 503" }) });
  const t = await b.say("/cha " + A(3));
  assert.match(t, /数据源异常，只能查询/);
  assert.match(await b.say("/bz " + A(3) + " 甲"), /未备注：数据源异常，只能查询（数据已经 1500 分钟没更新/);
  assert.match(await b.say("/bx " + A(2) + " 10"), /未录入：数据源异常/);
  assert.equal(b.store.m.has("tag:" + A(3)), false);
  assert.match(await b.say("/shuju"), /只读（禁止写账本）[\s\S]*连续失败次数：40/);
});

test("数据源：格式错误 / 股东数突降 → 只读", () => {
  assert.equal(validateData({ up: {} }).ok, false);
  assert.equal(sourceState({ up: {}, generatedAt: NOW }, { now: NOW }).writable, false);
  const d = build(under(2, 200, 10));
  assert.equal(sourceState(d, { now: NOW, lastGood: { sh: 100 } }).writable, false);
});

// ───────────── 备份恢复 ─────────────

const PROD = [
  ["tag:" + A(3), { name: "三", tiers: 2, at: 1, history: [{ at: 1, from: 0, to: 2 }] }],
  ["pay:" + A(3), [{ date: "2026-12-01", amt: 120.5, at: 1 }]],
  ["rev:" + A(3), [{ id: "r", at: 2, record: { date: "2026-12-01", amt: 9, at: 1 } }]],
  ["sys:seen", [1, 2, 3]],
];
const withSum = async (b) => { b.checksum = await sha256(JSON.stringify(b.entries)); return b; };

test("备份：正常导出，系统键不进业务校验值，统计含撤回", async () => {
  const s = memStore(PROD);
  const b = await exportStore(s);
  assert.equal((await verifyBackup(b)).ok, true);
  assert.equal(b.entries.length, 3);
  assert.equal(b.stats.revCount, 1);
  await s.put("sys:seen", [9]);
  assert.equal((await exportStore(s)).checksum, b.checksum);
});

test("备份：损坏文件、校验值不符、缺字段、重复键都检查出来", async () => {
  const b = await exportStore(memStore(PROD));
  assert.equal((await verifyBackup({ format: b.format })).ok, false);
  const x = structuredClone(b); x.entries[0][1][0].amt = 1;
  assert.match((await verifyBackup(x)).problems.join(), /校验值不一致/);
  const y = structuredClone(b); delete y.summary;
  assert.match((await verifyBackup(y)).problems.join(), /缺少汇总/);
  const z = await withSum({ ...structuredClone(b), entries: [...b.entries, b.entries[0]] });
  assert.match((await verifyBackup(z)).problems.join(), /键重复/);
  const w = structuredClone(b); w.entries = w.entries.map(([k, v]) => [k, k.startsWith("tag:") ? { name: "x" } : v]); await withSum(w);
  assert.match((await verifyBackup(w)).problems.join(), /备注缺档数/);
});

test("备份：测试环境的备份不能写入生产", async () => {
  const b = await exportStore(memStore(PROD), { source: { env: "test" } });
  const r = await restoreStore(memStore(), b, { apply: true, targetEnv: "production" });
  assert.equal(r.applied, false);
  assert.match(r.problems.join(), /不能写入生产/);
});

test("备份：恢复写到一半失败 → 记失败检查点，机器人停止写账本", async () => {
  const b = await exportStore(memStore(PROD), { source: { env: "production" } });
  const s = memStore([["tag:" + A(9), { name: "x", tiers: 1 }]]);
  let n = 0;
  const realPut = s.put;
  s.put = async (k, v) => { if (!k.startsWith("sys:") && ++n === 2) throw new Error("断电"); return realPut(k, v); };
  const r = await restoreStore(s, b, { apply: true, journal: s, targetEnv: "production" });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(), /恢复写入失败：断电/);
  const lock = await restoreLock(s);
  assert.equal(lock.state, "failed");
  s.put = realPut;
  const d = build([[2, 1], ...under(2, 200, 10)]);
  const bb = bot(d, [A(2)], { store: s });
  assert.match(await bb.say("/bx " + A(2) + " 10"), /未执行：数据恢复检查点显示上次恢复没有正常结束/);
  assert.match(await bb.say("/cha " + A(2)), /总额度/);
});

test("备份：有事务时整批写入失败会回滚，账本不变", async () => {
  const b = await exportStore(memStore(PROD), { source: { env: "production" } });
  const s = memStore([["tag:" + A(9), { name: "x", tiers: 1 }]]);
  s.transaction = async (fn) => {
    const snap = new Map(s.m);
    try { let k = 0; await fn({ put: async (a, v) => { if (++k === 2) throw new Error("中断"); s.m.set(a, v); }, delete: async (a) => s.m.delete(a) }); }
    catch (e) { s.m.clear(); for (const [a, v] of snap) s.m.set(a, v); throw e; }
  };
  const before = (await exportStore(s)).checksum;
  const r = await restoreStore(s, b, { apply: true, journal: s });
  assert.equal(r.unchanged, true);
  assert.equal((await exportStore(s)).checksum, before);
});

test("备份：恢复后条数、金额、余额和备份一致；默认不删多出来的键", async () => {
  const d = build([[2, 1], [3, 2], ...under(3, 300, 5)]);
  const src = bot(d, [A(2)]);
  await src.say("/bz " + A(3) + " 甲");
  await src.say("/bx " + A(3) + " 250");
  const b = await exportStore(src.store, { source: { env: "production" } });
  const yBefore = await src.say("/cha " + A(3));
  const dst = memStore([["tag:" + A(77), { name: "多的", tiers: 1 }]]);
  const r = await restoreStore(dst, b, { apply: true, targetEnv: "production" });
  assert.equal(r.ok, true);
  assert.ok(dst.m.has("tag:" + A(77)));
  dst.m.delete("tag:" + A(77));
  assert.equal((await exportStore(dst)).checksum, b.checksum);
  const after = bot(d, [A(2)], { store: dst });
  assert.equal(await after.say("/cha " + A(3)), yBefore);
});

test("管理接口：Token 派生密钥能导出，不用人工设密钥；恢复写入仍要 ALLOW_RESTORE 和 confirm", async () => {
  const store = memStore(PROD);
  const TOKEN = "123456:" + "x".repeat(35);
  const key = await derivedAdminKey(TOKEN);
  const req = (path, k = key, body) => new Request("https://meal" + path, { method: body ? "POST" : "GET", headers: { "x-admin-key": k }, body: body && JSON.stringify(body) });
  const env = { TG_BOT_TOKEN: TOKEN, MEAL_ENV: "production" };
  assert.equal((await handleAdmin(req("/admin/backup", "wrong"), { store, env })).status, 403);
  const res = await handleAdmin(req("/admin/backup"), { store, env });
  assert.equal(res.status, 200);
  const b = await res.json();
  assert.equal(b.source.env, "production");
  assert.equal((await handleAdmin(req("/admin/restore?apply=1", key, b), { store, env })).status, 403);
  const env2 = { ...env, ALLOW_RESTORE: "1" };
  assert.equal((await handleAdmin(req("/admin/restore?apply=1&confirm=bad", key, b), { store, env: env2 })).status, 409);
  const ok = await handleAdmin(req("/admin/restore?apply=1&confirm=" + b.checksum, key, b), { store, env: env2 });
  const j = await ok.json();
  assert.equal(ok.status, 200);
  assert.ok(j.preRestoreBackup && j.preRestoreBackup.checksum === b.checksum);
});

// ───────────── 展示 ─────────────

test("展示：/yiji 总览、列表、单个一级的树；/cha 大量社区分页不截断", async () => {
  const edges = [[2, 1, false], [6, 1]];
  for (let i = 0; i < 60; i++) { const c = 1000 + i * 10; edges.push([c, 2], ...under(c, c + 1, 5)); }
  edges.push(...under(6, 9000, 7));
  const d = build(edges);
  const b = bot(d, [A(2), A(6)], { extra: [] });
  for (let i = 0; i < 60; i++) await b.say(`/bz ${A(1000 + i * 10)} 社区${i}`);
  const ov = await b.say("/yiji");
  assert.match(ov, /^一级 2 个，其中有额度 2 个\n总额度 73,000 U · 分给下级备注 60,000 U（60 个下级备注）/);
  assert.match(ov, /独立额度 0 个/);
  assert.match(ov, /\/yiji 列表/);
  const list = await b.say("/yiji 列表");
  assert.match(list, new RegExp(A(2)));
  assert.match(list, /本人不是股东（不影响额度）/);
  const pages = [];
  const first = await b.say("/cha " + A(2));
  const N = +first.match(/第 1\/(\d+) 页/)[1];
  assert.ok(N > 1);
  pages.push(first);
  for (let i = 2; i <= N; i++) pages.push(await b.say(`/cha ${A(2)} ${i}`));
  for (const p of pages) assert.ok(p.length <= MSG_LIMIT, p.length);
  const all = pages.join("\n");
  for (let i = 0; i < 60; i++) assert.ok(all.includes(A(1000 + i * 10)), i);
  assert.doesNotMatch(all, /已截断/);
  assert.ok(paginate("x\n".repeat(5000)).every((p) => p.length <= 3700));
});

// ───────────── 部署与配置（静态检查）─────────────

const root = new URL("../../", import.meta.url);
const rd = (p) => readFileSync(new URL(p, root), "utf8");

test("部署：普通提交 / 合并不会触发上线；上线要手动、绑定审批环境、核对提交号和主人", () => {
  const y = rd(".github/workflows/deploy-meal.yml");
  const on = y.split(/^on:/m)[1].split(/^\S/m)[0];
  assert.doesNotMatch(on, /push:|pull_request:|schedule:/);
  assert.match(on, /workflow_dispatch:/);
  assert.match(y, /environment: production-meal/);
  assert.match(y, /GITHUB_ACTOR" = "\$GITHUB_REPOSITORY_OWNER/);
  assert.match(y, /confirm 要填「上线」/);
  assert.match(y, /上线前备份/);
});

test("部署：PR 自动跑测试和配置检查，不部署", () => {
  const y = rd(".github/workflows/meal-ci.yml");
  assert.match(y, /pull_request:/);
  assert.match(y, /node --test/);
  assert.match(y, /check-config\.mjs/);
  for (const line of y.split("\n")) if (/wrangler@4 deploy/.test(line)) assert.match(line, /--dry-run/);
});

test("部署：Webhook 不丢排队消息；密钥不写进代码和日志；恢复写入默认关闭", () => {
  for (const f of ["deploy-meal.yml", "meal-backup.yml", "meal-rollback.yml", "meal-retier.yml"]) {
    const y = rd(".github/workflows/" + f);
    assert.doesNotMatch(y, /drop_pending_updates["']?\s*[=:]\s*["']?true/);
    assert.doesNotMatch(y, /set -x/);
  }
  assert.match(rd(".github/workflows/deploy-meal.yml"), /drop_pending_updates=false/);
  const toml = rd("meal/wrangler.toml");
  assert.doesNotMatch(toml, /ALLOW_RESTORE\s*=/);
  assert.doesNotMatch(toml, /\d{8,10}:[A-Za-z0-9_-]{35}/);
  for (const f of ["meal/src/index.js", "meal/src/backup.mjs", "meal/src/bot.mjs"]) {
    for (const line of rd(f).split("\n")) if (/console\.log/.test(line)) assert.doesNotMatch(line, /TG_BOT_TOKEN|ADMIN_KEY|WEBHOOK_SECRET/, line);
  }
  const sh = rd("meal/scripts/backup-prod.sh");
  assert.match(sh, /add-mask::\$KEY/);
  for (const line of sh.split("\n")) if (/echo[^#]*\$\{?(KEY|MEAL_TOKEN)\b/.test(line)) assert.match(line, /add-mask/, line);
});

test("调档流程：只能手动、主人运行、绑定审批环境；执行前必须先备份成功", () => {
  const y = rd(".github/workflows/meal-retier.yml");
  const on = y.split(/^on:/m)[1].split(/^\S/m)[0];
  assert.doesNotMatch(on, /push:|pull_request:|schedule:/);
  assert.match(y, /environment: production-meal/);
  assert.match(y, /GITHUB_ACTOR" != "\$GITHUB_REPOSITORY_OWNER/);
  assert.match(y, /confirm 要填「调档」/);
  // checkout 之前的步骤不能用默认的 meal 目录（那时目录还不存在）
  for (const wf of ["meal-retier.yml", "deploy-meal.yml"]) {
    const t = rd(".github/workflows/" + wf);
    const first = t.split("steps:")[1].split("- uses: actions/checkout")[0];
    if (/run:/.test(first) && /working-directory: meal/.test(t)) assert.match(first, /working-directory: \./, wf);
  }
  const steps = y.split("- name: ");
  const iBackup = steps.findIndex((x) => x.startsWith("执行前备份")), iApply = steps.findIndex((x) => x.startsWith("执行调档"));
  assert.ok(iBackup > 0 && iBackup < iApply);
  assert.match(steps[iBackup], /backup-prod\.sh/);
  assert.doesNotMatch(steps[iBackup], /continue-on-error/);
});

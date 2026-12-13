// 独立额度换号：旧地址取消，新地址当一级，报销记录原样搬过去；编号防过期；可撤销；不合并、不留负余额。
import test from "node:test";
import assert from "node:assert/strict";
import { planTransfer, applyTransfer, undoTransfer, transferAdmin } from "../src/transfer.mjs";
import { activeLists } from "../src/level1.mjs";
import { buildIndex, ledger } from "../src/rules.mjs";

const A = (n) => "0x" + String(n).padStart(40, "0");
const NOW = 1796632250;
const OLD = A(20), NEW = A(10), UP = A(2);
// 根(1) → 一级(2) → [5 个股东 + 新地址(10) → 2 个非股东(11,12) → 旧地址(20) → 14 个股东]
function data() {
  const sh = {}, up = { [A(1)]: null, [UP]: A(1) };
  const add = (a, p, s = true) => { up[A(a)] = A(p); if (s) sh[A(a)] = [null, null, 0, 0, 1]; };
  for (let i = 100; i < 105; i++) add(i, 2);
  add(10, 2); add(11, 10, false); add(12, 11, false); add(20, 12);
  for (let i = 200; i < 214; i++) add(i, 20);
  return { root: A(1), generatedAt: NOW, sh, up };
}
const LEVEL1 = [UP, NEW], EXTRA = [OLD]; // 新地址是普通一级，不是独立额度
const recs = [
  { date: "2026-12-07", amt: 268, note: "", at: 1, byName: "Lan" },
  { date: "2026-12-08", amt: 142, note: "", at: 2, byName: "Lan" },
  { id: "bx-3", date: "2026-12-11", amt: 685, note: "", at: 3, byName: "沐辰", l1: OLD, community: null, parent: null, status: "ok" },
];
function memStore(init = []) {
  const m = new Map(init.map(([k, v]) => [k, structuredClone(v)]));
  return {
    m, get: async (k) => structuredClone(m.get(k)), put: async (k, v) => { m.set(k, structuredClone(v)); }, delete: async (k) => m.delete(k),
    list: async ({ prefix = "" } = {}) => new Map([...m].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])),
  };
}
const opts = { level1: LEVEL1, extra: EXTRA };

test("清单：旧地址 2 档 → 新地址 3 档，报销 1095 原样搬，上级不变负", async () => {
  const s = memStore([["pay:" + OLD, recs]]);
  const r = await planTransfer(data(), s, OLD, NEW, opts);
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.equal(r.plan.moved, 3);
  assert.equal(r.plan.movedTotal, 1095);
  assert.deepEqual([r.plan.fromBefore.tiers, r.plan.fromBefore.available], [2, 905]);
  assert.deepEqual([r.plan.toAfter.tiers, r.plan.toAfter.ownPaid, r.plan.toAfter.available], [3, 1095, 1905]);
  assert.equal(r.plan.fromAfter, null);
  assert.ok(r.plan.upperAfter.available >= 0);
  assert.match(r.id, /^[0-9a-f]{16}$/);
  // 只读：账本没动
  assert.equal(s.m.size, 1);
});

test("执行：记录搬到新地址并标来源，旧地址取消并留历史，原记录存 mv:，可撤销", async () => {
  const s = memStore([["pay:" + OLD, recs]]);
  const p = await planTransfer(data(), s, OLD, NEW, opts);
  assert.equal((await applyTransfer(s, p, { confirm: "0000000000000000" })).status, 409);
  const r = await applyTransfer(s, p, { confirm: p.id, actor: "github-x", now: NOW });
  assert.equal(r.ok, true);
  assert.equal(s.m.has("pay:" + OLD), false);
  const moved = s.m.get("pay:" + NEW);
  assert.equal(moved.length, 3);
  assert.deepEqual(moved.map((x) => x.amt), [268, 142, 685]);
  assert.ok(moved.every((x) => x.l1 === NEW && x.movedFrom === OLD && x.movedId === p.id));
  assert.equal(moved[0].date, "2026-12-07"); assert.equal(moved[0].byName, "Lan");
  const off = s.m.get("l1off:" + OLD);
  assert.equal(off.off, true); assert.equal(off.history.at(-1).action, "取消");
  assert.deepEqual(s.m.get("mv:" + p.id).records, recs);
  // 执行后账本：新地址 3 档、已报 1095、剩 1905；旧地址不再是额度节点
  const act = await activeLists(s, LEVEL1, EXTRA);
  const pays = new Map([[NEW, moved]]);
  const L = ledger(buildIndex(data(), act.level1, { extra: act.extra }), new Map(), pays);
  assert.deepEqual([L.get(NEW).tiers, L.get(NEW).ownPaid, L.get(NEW).available], [3, 1095, 1905]);
  assert.equal(L.get(OLD), undefined);
  // 重复执行被拒
  assert.equal((await applyTransfer(s, await planTransfer(data(), s, OLD, NEW, opts), { confirm: p.id })).ok, false);
  // 撤销：旧地址恢复、记录搬回
  const u = await undoTransfer(s, p.id, { actor: "github-x", now: NOW + 10 });
  assert.equal(u.ok, true);
  assert.deepEqual(s.m.get("pay:" + OLD), recs);
  assert.equal(s.m.has("pay:" + NEW), false);
  assert.equal(s.m.get("l1off:" + OLD).off, false);
  assert.equal(s.m.get("mv:" + p.id).state, "undone");
  assert.equal((await undoTransfer(s, p.id)).status, 409);
});

test("撤销时新地址上之后新增的报销留在新地址", async () => {
  const s = memStore([["pay:" + OLD, recs]]);
  const p = await planTransfer(data(), s, OLD, NEW, opts);
  await applyTransfer(s, p, { confirm: p.id, now: NOW });
  const cur = s.m.get("pay:" + NEW);
  s.m.set("pay:" + NEW, [...cur, { id: "bx-new", date: "2026-12-14", amt: 50, at: 9, l1: NEW }]);
  await undoTransfer(s, p.id, { now: NOW + 1 });
  assert.equal(s.m.get("pay:" + NEW).length, 1);
  assert.equal(s.m.get("pay:" + NEW)[0].id, "bx-new");
  assert.equal(s.m.get("pay:" + OLD).length, 3);
});

test("拒绝：新地址不在名单、已有报销或备注、旧地址已取消、地址相同", async () => {
  const s = memStore([["pay:" + OLD, recs]]);
  assert.equal((await planTransfer(data(), s, OLD, NEW, { level1: [UP], extra: [OLD] })).ok, false);
  assert.equal((await planTransfer(data(), s, OLD, OLD, opts)).ok, false);
  const s2 = memStore([["pay:" + OLD, recs], ["pay:" + NEW, [recs[0]]]]);
  assert.match((await planTransfer(data(), s2, OLD, NEW, opts)).problems.join(), /已经有 1 笔报销/);
  const s3 = memStore([["pay:" + OLD, recs], ["tag:" + NEW, { name: "x", tiers: 1 }]]);
  assert.match((await planTransfer(data(), s3, OLD, NEW, opts)).problems.join(), /社区备注/);
  const s4 = memStore([["pay:" + OLD, recs], ["l1off:" + OLD, { off: true, history: [] }]]);
  assert.match((await planTransfer(data(), s4, OLD, NEW, opts)).problems.join(), /不是一级 \/ 独立额度/);
});

test("管理接口：GET 只读、POST 带编号执行、编号错误不执行", async () => {
  const s = memStore([["pay:" + OLD, recs]]);
  const ctx = { store: s, env: {}, actor: "t", level1: LEVEL1, extra: EXTRA, now: () => NOW, getData: async () => data(), getHealth: async () => ({ fetchedAt: NOW, lastOkAt: NOW, failCount: 0 }) };
  const g = await (await transferAdmin(new Request(`https://x/admin/transfer?from=${OLD}&to=${NEW}`), new URL(`https://x/admin/transfer?from=${OLD}&to=${NEW}`), ctx)).json();
  assert.equal(g.ok, true);
  const bad = new URL(`https://x/admin/transfer?apply=1&confirm=deadbeefdeadbeef&from=${OLD}&to=${NEW}`);
  assert.equal((await transferAdmin(new Request(bad, { method: "POST" }), bad, ctx)).status, 409);
  assert.equal(s.m.has("pay:" + OLD), true);
  const good = new URL(`https://x/admin/transfer?apply=1&confirm=${g.id}&from=${OLD}&to=${NEW}`);
  const res = await transferAdmin(new Request(good, { method: "POST" }), good, ctx);
  assert.equal(res.status, 200); assert.equal((await res.json()).applied, true);
  assert.equal(s.m.has("pay:" + NEW), true);
});

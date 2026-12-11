// 按新规则统一调档：清单只读、编号防过期、执行留历史、可撤销。
import test from "node:test";
import assert from "node:assert/strict";
import { buildIndex } from "../src/rules.mjs";
import { planRetier, applyRetier, undoRetier, retierAdmin, retierCsv } from "../src/retier.mjs";
import { handleUpdate } from "../src/bot.mjs";
import { exportStore, handleAdmin, derivedAdminKey } from "../src/backup.mjs";

const A = (n) => "0x" + String(n).padStart(40, "0");
const NOW = 1796632250;
function build(edges, gen = NOW) {
  const sh = {}, up = { [A(1)]: null };
  for (const [a, p, s = true] of edges) { up[A(a)] = p ? A(p) : null; if (s) sh[A(a)] = [null, null, 0, 0, 1]; }
  return { root: A(1), generatedAt: gen, sh, up };
}
const under = (p, from, n) => Array.from({ length: n }, (_, i) => [from + i, p, true]);
function memStore(init = []) {
  const m = new Map(init.map(([k, v]) => [k, structuredClone(v)]));
  return {
    m, get: async (k) => structuredClone(m.get(k)), put: async (k, v) => { m.set(k, structuredClone(v)); }, delete: async (k) => m.delete(k),
    list: async ({ prefix = "" } = {}) => new Map([...m].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])),
  };
}
const tagOf = (name, tiers) => ({ name, tiers, at: 1, history: [{ at: 1, from: 0, to: tiers }] });
const maps = async (s) => {
  const f = async (p) => new Map([...(await s.list({ prefix: p }))].map(([k, v]) => [k.slice(p.length), v]));
  return [await f("tag:"), await f("pay:")];
};

// 一级 2 伞下：社区 3（自身 12 人，锁 3 档 → 应得 2）、社区 4（自身 10 人，锁 1 档 → 应得 2）、
// 社区 5（自身 5 人，锁 1）下挂社区 6（自身 4 人，锁 1 → 0），社区 5 应得 1 + 0 = 1；
// 社区 7（自身 10 人，锁 2 → 不变，像「顶号老杨」那样本来就对）。
function scene() {
  const d = build([[2, 1, false], [3, 2], ...under(3, 300, 12), [4, 2], ...under(4, 400, 10), [5, 2], ...under(5, 500, 5), [6, 5], ...under(6, 600, 4), [7, 2], ...under(7, 700, 10), ...under(2, 200, 20)]);
  const store = memStore([
    ["tag:" + A(3), tagOf("降档社区", 3)], ["pay:" + A(3), [{ date: "2026-12-01", amt: 2500, at: 1 }]],
    ["tag:" + A(4), tagOf("升档社区", 1)],
    ["tag:" + A(5), tagOf("上层", 2)], ["tag:" + A(6), tagOf("下层", 1)],
    ["tag:" + A(7), tagOf("本来就对", 2)], ["pay:" + A(7), [{ date: "2026-12-02", amt: 800, at: 1 }]],
  ]);
  return { d, store, idx: buildIndex(d, [A(2)]) };
}

test("调档清单：升档、降档、下级降档带动上级、本来就对的不动、负余额标出", async () => {
  const { store, idx } = scene();
  const [tags, pays] = await maps(store);
  const plan = await planRetier(idx, tags, pays);
  const row = (n) => plan.rows.find((r) => r.addr === A(n));
  assert.deepEqual([row(3).from, row(3).to], [3, 2]);
  assert.equal(row(3).negative, true); // 已报销 2500 > 新额度 2000
  assert.equal(row(3).newAvailable, -500);
  assert.deepEqual([row(4).from, row(4).to], [1, 2]);
  assert.deepEqual([row(6).from, row(6).to], [1, 0]);
  assert.deepEqual([row(5).from, row(5).to], [2, 1]); // 自身 1 档 + 下级调整后 0 档
  assert.equal(row(7).diff, 0);
  assert.equal(plan.summary.up, 1);
  assert.equal(plan.summary.down, 3);
  assert.equal(plan.summary.negative, 1);
  const l1 = plan.l1Rows.find((r) => r.addr === A(2));
  assert.equal(l1.total, 13000); // 全线 66 人（含 5 个社区支点）：一级本人不是股东也按人数
  assert.equal(l1.oldAllocated, 8000);
  assert.equal(l1.newAllocated, 7000);
  assert.ok(!l1.overAllocated);
  assert.match(retierCsv(plan), /降档社区.*"3","2","-1".*"是"/);
});

test("调档执行：编号不对拒绝；对了才改，每条留历史和调整记录；不重复执行；能撤销", async () => {
  const { store, idx } = scene();
  const [tags, pays] = await maps(store);
  const before = await exportStore(store);
  const plan = await planRetier(idx, tags, pays);
  assert.equal((await applyRetier(store, plan, { confirm: "bad" })).status, 409);
  assert.equal((await exportStore(store)).checksum, before.checksum);
  const r = await applyRetier(store, plan, { confirm: plan.id, actor: "owner", now: NOW });
  assert.equal(r.applied, true);
  assert.equal(r.changed, 4);
  const t3 = store.m.get("tag:" + A(3));
  assert.equal(t3.tiers, 2);
  assert.deepEqual(t3.history.at(-1), { at: NOW, byName: "规则调整", by: "owner", from: 3, to: 2, name: "降档社区", reason: "按 2026-12-12 新规则统一调档", adjust: plan.id });
  assert.equal(t3.history.length, 2); // 历史保留
  assert.equal(store.m.get("pay:" + A(3))[0].amt, 2500); // 报销不动
  assert.equal(store.m.get("tag:" + A(7)).history.length, 1); // 不需要调的不碰
  assert.equal(store.m.get("adj:" + plan.id).changes.length, 4);
  assert.equal((await applyRetier(store, plan, { confirm: plan.id })).status, 409);
  // 调整后再按清单算，没有要调的了
  const [t2, p2] = await maps(store);
  assert.equal((await planRetier(idx, t2, p2)).changes.length, 0);
  // 撤销前有人又把社区 4 改了 → 那条跳过，其他改回
  const t4 = store.m.get("tag:" + A(4)); store.m.set("tag:" + A(4), { ...t4, tiers: 3 });
  const u = await undoRetier(store, plan.id, { actor: "owner", now: NOW + 5 });
  assert.equal(u.reverted, 3);
  assert.equal(u.skipped.length, 1);
  assert.equal(store.m.get("tag:" + A(3)).tiers, 3);
  assert.equal(store.m.get("tag:" + A(3)).history.length, 3);
  assert.equal(store.m.get("adj:" + plan.id).state, "undone");
  assert.equal((await undoRetier(store, plan.id)).status, 409);
});

test("调档：账本在看清单后变了 → 编号变，旧编号执行被拒；排除地址后编号也变", async () => {
  const { store, idx } = scene();
  const [tags, pays] = await maps(store);
  const plan = await planRetier(idx, tags, pays);
  const skip = await planRetier(idx, tags, pays, { skip: [A(3)] });
  assert.notEqual(skip.id, plan.id);
  assert.equal(skip.rows.find((r) => r.addr === A(3)).to, 3);
  assert.equal(skip.changes.length, 3);
  store.m.set("tag:" + A(4), { ...store.m.get("tag:" + A(4)), tiers: 2 });
  const [t2, p2] = await maps(store);
  const fresh = await planRetier(idx, t2, p2);
  assert.notEqual(fresh.id, plan.id);
  assert.equal((await applyRetier(store, fresh, { confirm: plan.id })).status, 409);
});

test("调档：推荐关系异常的地址先不调", async () => {
  const { d, store } = scene();
  const Y = "0x" + "cd".repeat(20);
  d.up[Y] = A(2); d.sh[Y] = [null, null, 0, 0, 1];
  for (let i = 0; i < 5; i++) { d.up[A(900 + i)] = Y; d.sh[A(900 + i)] = [null, null, 0, 0, 1]; }
  d.up["0x" + "CD".repeat(20)] = A(1); // 同一地址换大小写又出现，推荐人不同
  store.m.set("tag:" + Y, tagOf("关系异常", 2));
  const idx = buildIndex(d, [A(2)]);
  const [tags, pays] = await maps(store);
  const plan = await planRetier(idx, tags, pays);
  assert.match(plan.rows.find((r) => r.addr === Y).note, /推荐关系异常/);
  assert.equal(plan.rows.find((r) => r.addr === Y).diff, 0);
});

test("群里 /tiaodang 只看不改，能按地址看单个", async () => {
  const { d, store } = scene();
  const sent = [];
  const ctx = { store, env: { ALLOWED_CHATS: "-100" }, level1: [A(2)], extra: [], getData: async () => d, send: async (t) => sent.push(t), now: () => NOW, botUsername: async () => "meal_bot" };
  const say = async (t, id) => { await handleUpdate({ update_id: id, message: { message_id: id, text: t, chat: { id: -100, type: "supergroup" }, from: { id: 9, first_name: "客服" } } }, ctx); return sent.at(-1); };
  const before = (await exportStore(store)).checksum;
  const t = await say("/tiaodang", 1);
  assert.match(t, /要调 4 个：升档 1 个共 \+1 档，降档 3 个共 -3 档/);
  assert.match(t, /❗ 降档社区 0x0+3\n {2}3 档 → 2 档（-1）/);
  const one = await say("/tiaodang " + A(7), 2);
  assert.match(one, /本来就对[\s\S]*2 档 → 2 档（0）/);
  assert.equal((await exportStore(store)).checksum, before);
});

test("调档管理接口：要管理密钥；数据过期不准执行；编号对才执行", async () => {
  const { d, store } = scene();
  const TOKEN = "123456:" + "y".repeat(35);
  const key = await derivedAdminKey(TOKEN);
  let data = d;
  const env = { TG_BOT_TOKEN: TOKEN, MEAL_ENV: "production" };
  const call = (path, method = "GET", k = key) => handleAdmin(new Request("https://meal" + path, { method, headers: { "x-admin-key": k, "x-admin-actor": "owner" } }), {
    store, env, extraRoutes: (req, url, actor) => retierAdmin(req, url, { store, env, actor, level1: [A(2)], extra: [], getData: async () => data, now: () => NOW }),
  });
  assert.equal((await call("/admin/retier", "GET", "nope")).status, 403);
  const plan = await (await call("/admin/retier")).json();
  assert.equal(plan.changes.length, 4);
  data = { ...d, generatedAt: NOW - 1500 * 60 };
  assert.equal((await call(`/admin/retier?apply=1&confirm=${plan.id}`, "POST")).status, 409);
  data = d;
  const ok = await call(`/admin/retier?apply=1&confirm=${plan.id}`, "POST");
  assert.equal(ok.status, 200);
  assert.equal(store.m.get("tag:" + A(3)).history.at(-1).by, "owner");
  const undo = await call(`/admin/retier/undo?id=${plan.id}`, "POST");
  assert.equal((await undo.json()).reverted, 4);
});

// 回归：深层推荐树 + 很多根/很多备注地址时，一次群查询不能超过 Cloudflare 免费套餐 50 次子请求。
import test from "node:test";
import assert from "node:assert/strict";
import { handleAgnesQueryUpdate, grantStore, clearCutsCache, NO_PERM } from "../src/tpquery.js";

const OWNER = "6911005579";
const env = { ALLOWED_CHAT_ID: OWNER, TELEGRAM_BOT_TOKEN: "111222333:FAKE", TP_DASHBOARD_URL: "https://tp.test" };
const h = (n) => "0x" + n.toString(16).padStart(40, "0");
const N = 130; // chain depth like the real tree (~119)
const C = Array.from({ length: N }, (_, i) => h(0xc000 + i)); // C[0] top ... C[N-1] deepest
const recs = {};
C.forEach((a, i) => {
  const ups = []; for (let j = i - 1; j >= 0 && ups.length < 10; j--) ups.push(C[j]);
  recs[a] = { address: a, referrer: i ? C[i - 1] : null, uplines: ups, teamCount: N - 1 - i, teamDepth: N - 1 - i, personalUsdt: 10, teamUsdt: 100 + (N - i), personalSubUsdt: 0, personalNodeUsdt: 10, teamSubUsdt: 0, teamNodeUsdt: 100 };
});
const NOTES = {};
// 15 tagged first-level roots spread along the chain, each nested inside the previous (like the real tree)
const TAGGED = Array.from({ length: 15 }, (_, k) => C[2 + k * 6]);
TAGGED.forEach((a, k) => { NOTES[a] = { note: "根" + k }; });

let fetches = 0;
globalThis.fetch = async (url) => {
  fetches++;
  const u = new URL(url);
  if (u.pathname === "/api/notes") return new Response(JSON.stringify({ notes: NOTES }));
  const m = u.pathname.match(/^\/bot\/a\/(0x[0-9a-f]{40})\.json$/);
  if (m && recs[m[1]]) return new Response(JSON.stringify(recs[m[1]]));
  return new Response("<html>", { status: 200 });
};
function mkDeps() {
  const mem = new Map([["tpq:x:cfg:settings", { texts: { prefix: "" } }]]); // 旧测试逐字比对回复：关掉开场白（开场白另有测试）
  const storage = { get: async (k) => mem.get(k), put: async (k, v) => { mem.set(k, JSON.parse(JSON.stringify(v))); }, delete: async (k) => mem.delete(k), list: async ({ prefix }) => new Map([...mem].filter(([k]) => k.startsWith(prefix))) };
  const sent = []; let doCalls = 0;
  return { sent, calls: () => doCalls, store: (p, b) => { doCalls++; return grantStore(storage, p, b); }, tg: async (method, payload) => { sent.push({ method, ...payload }); return { ok: true }; } };
}
const GID = "-1005804730608";
let uid = 100;
const gmsg = (text) => ({ update_id: 1, message: { message_id: 5, chat: { id: Number(GID), type: "supergroup", title: "Test01" }, from: { id: ++uid, is_bot: false, first_name: "x" }, text } });
const OTHER_ROOT = h(0xdd01);
recs[OTHER_ROOT] = { address: OTHER_ROOT, uplines: [], teamCount: 0 };

async function bind(d, roots) {
  await d.store("/tpq/grant/put", { grant: { chatId: GID, title: "Test01", roots, root: roots[0], at: 1 } });
}

test("16 roots + 15 tagged + deep chain: one group query stays well under 50 subrequests", async () => {
  clearCutsCache();
  const d = mkDeps();
  // all tagged are first-level; root = deepest tagged, so nothing between target and root is tagged except none
  await bind(d, [OTHER_ROOT, ...TAGGED]);
  const target = C[N - 1];
  fetches = 0;
  const r = await handleAgnesQueryUpdate(gmsg(target), env, d);
  assert.equal(r, "group:answered");
  assert.match(d.sent.at(-1).text, /个人入金/);
  const total = fetches + d.calls() + d.sent.length;
  assert.ok(total <= 40, "subrequests used: " + total);
});

test("first-level tags under a bound root cut access; 二级 and tags above root do not; addresses above a lower bound root are refused", async () => {
  clearCutsCache();
  for (const k of Object.keys(NOTES)) delete NOTES[k];
  const d = mkDeps();
  const root = C[10];
  await bind(d, [root]);
  // tag above root: no effect
  NOTES[C[5]] = { note: "上面的一级" };
  assert.match((await (async () => { await handleAgnesQueryUpdate(gmsg(C[20]), env, d); return d.sent.at(-1); })()).text, /个人入金/);
  // 2nd-level tag between root and target: still answered
  NOTES[C[15]] = { note: "二级（谦哥）：张三" };
  clearCutsCache();
  await handleAgnesQueryUpdate(gmsg(C[20]), env, d);
  assert.match(d.sent.at(-1).text, /个人入金/);
  // 三级 tag: still answered
  NOTES[C[15]] = { note: "三级：李四" };
  clearCutsCache();
  await handleAgnesQueryUpdate(gmsg(C[20]), env, d);
  assert.match(d.sent.at(-1).text, /个人入金/);
  // first-level tag with the same text as the root's own tag: same team, not cut
  NOTES[root] = { note: "谦哥" };
  NOTES[C[15]] = { note: "谦哥" };
  clearCutsCache();
  await handleAgnesQueryUpdate(gmsg(C[20]), env, d);
  assert.match(d.sent.at(-1).text, /个人入金/, "same label as root is not a cut");
  delete NOTES[root];
  // first-level tag between root and target: cut (the tag and everything under it)
  NOTES[C[15]] = { note: "一级切断" };
  clearCutsCache();
  await handleAgnesQueryUpdate(gmsg(C[20]), env, d);
  assert.equal(d.sent.at(-1).text, NO_PERM, "address under a first-level tag beneath the bound root is refused");
  await handleAgnesQueryUpdate(gmsg(C[15]), env, d);
  assert.equal(d.sent.at(-1).text, NO_PERM, "the first-level tagged address itself is refused");
  await handleAgnesQueryUpdate(gmsg(C[12]), env, d);
  assert.match(d.sent.at(-1).text, /个人入金/);
  await handleAgnesQueryUpdate(gmsg(root), env, d);
  assert.match(d.sent.at(-1).text, /个人入金/);
  // bound to a lower address: nothing above that root
  await bind(d, [C[15]]);
  clearCutsCache();
  d.sent.length = 0;
  await handleAgnesQueryUpdate(gmsg(C[20]), env, d);
  assert.match(d.sent.at(-1).text, /个人入金/, "bound directly to the first-level address: its own subtree is answered");
  await handleAgnesQueryUpdate(gmsg(C[10]), env, d);
  assert.equal(d.sent.at(-1).text, NO_PERM, "address above a group's lower bound root is refused");
  await handleAgnesQueryUpdate(gmsg(C[12]), env, d);
  assert.equal(d.sent.at(-1).text, NO_PERM, "address between the old higher root and the new lower root is refused");
  delete NOTES[C[5]]; delete NOTES[C[15]];
  clearCutsCache();
});

test("31-level address (teamDepth 6) + 16 roots + 15 deep small tagged cousins stays under 50 and answers", async () => {
  clearCutsCache();
  // Model of 0xba848d… under 赵姐: uplines truncated to 10, 31 referrer levels, teamCount 40, teamDepth 6.
  // 15 first-level tags sit at the leaves of other 31-level trees (small team, so old code would upChain each one).
  const DEPTH = 31;
  const recs2 = {};
  const notes2 = {};
  const h2 = (n) => "0x" + n.toString(16).padStart(40, "0");
  function chain(prefix, depth, leafTeam, leafDepth) {
    const C = Array.from({ length: depth + 1 }, (_, i) => h2(prefix + i));
    C.forEach((a, i) => {
      const ups = []; for (let j = i - 1; j >= 0 && ups.length < 10; j--) ups.push(C[j]);
      const below = depth - i;
      recs2[a] = {
        address: a, referrer: i ? C[i - 1] : null, uplines: ups,
        teamCount: i === depth ? leafTeam : leafTeam + 1000 + below * 10,
        teamDepth: i === depth ? leafDepth : leafDepth + below,
        personalUsdt: i === depth ? 1000 : 10,
        teamUsdt: i === depth ? 25010 : 1000 + below,
        personalSubUsdt: 0, personalNodeUsdt: i === depth ? 1000 : 10,
        teamSubUsdt: 0, teamNodeUsdt: i === depth ? 25010 : 1000,
      };
    });
    return C;
  }
  const main = chain(0xa000, DEPTH, 40, 6);
  const target = main[DEPTH];
  const roots = [main[0]];
  for (let k = 0; k < 15; k++) {
    const C = chain(0xb000 + k * 0x40, DEPTH, 20, 3);
    roots.push(C[0]);
    notes2[C[DEPTH]] = { note: "小分支" + k };
  }
  while (roots.length < 16) roots.push(h2(0xdd00 + roots.length));
  roots.forEach((r, i) => {
    if (!recs2[r]) recs2[r] = { address: r, uplines: [], teamCount: 99999, teamDepth: 80, personalUsdt: 1, teamUsdt: 1 };
    if (!notes2[r]) notes2[r] = { note: "根" + i };
  });
  // A labelled descendant 5 levels below the target (within teamDepth 6) must still count toward 大区.
  const kidChain = chain(0xcc00, 5, 8, 2);
  // hook kidChain[0] under target: make kidChain[0] referrer = target, and put target in uplines
  recs2[kidChain[0]] = {
    ...recs2[kidChain[0]],
    referrer: target,
    uplines: [target, ...((recs2[target] && recs2[target].uplines) || [])].slice(0, 10),
    teamCount: 15, teamDepth: 5,
  };
  recs2[kidChain[5]] = {
    ...recs2[kidChain[5]],
    uplines: [...recs2[kidChain[5]].uplines, target].slice(0, 10),
  };
  // put target into every hop of the 5-level kid so mid addresses also resolve; leaf 5 levels down:
  // rebuild leaf uplines properly: parents toward target then target's ups
  const kid = h2(0xcc00 + 5);
  const kidUps = [];
  for (let j = 4; j >= 0 && kidUps.length < 10; j--) kidUps.push(h2(0xcc00 + j));
  kidUps.push(target);
  recs2[kid].uplines = kidUps.slice(0, 10);
  recs2[kid].referrer = h2(0xcc00 + 4);
  notes2[kid] = { note: "二级（下级）：叶子" };

  const prev = globalThis.fetch;
  let localFetches = 0;
  globalThis.fetch = async (url) => {
    localFetches++;
    const u = new URL(url);
    if (u.pathname === "/api/notes") return new Response(JSON.stringify({ notes: notes2 }));
    if (u.pathname === "/bot/today.json") return new Response(JSON.stringify({ addresses: {} }));
    const m = u.pathname.match(/^\/bot\/a\/(0x[0-9a-f]{40})\.json$/);
    if (m && recs2[m[1]]) return new Response(JSON.stringify(recs2[m[1]]));
    return prev(url);
  };
  const d = mkDeps();
  await bind(d, roots);
  const r = await handleAgnesQueryUpdate(gmsg(target), env, d);
  globalThis.fetch = prev;
  assert.equal(r, "group:answered");
  const text = d.sent.at(-1).text;
  assert.match(text, /个人入金：合计 1,000 U/);
  assert.match(text, /伞下入金：合计 25,010 U/);
  // leaf 5 levels down is labelled L2, so it is a nearest labelled descendant (大区 > 0)
  assert.match(text, /大区业绩：/);
  const total = localFetches + d.calls() + d.sent.length;
  // Old walk: ~91 (80 bot/a hops). After the bounded descendant check this fixture is ~46, still under the free-plan 50.
  assert.ok(total < 50, "subrequests used: " + total + " fetches=" + localFetches);
});

test("labelled descendant 12 levels below (teamDepth 15) still found with bounded hops", async () => {
  clearCutsCache();
  const DEPTH = 15;
  const recs2 = {};
  const notes2 = {};
  const h2 = (n) => "0x" + n.toString(16).padStart(40, "0");
  const root = h2(0xee00);
  const target = h2(0xee00 + DEPTH);
  for (let i = 0; i <= DEPTH; i++) {
    const a = h2(0xee00 + i);
    const ups = []; for (let j = i - 1; j >= 0 && ups.length < 10; j--) ups.push(h2(0xee00 + j));
    recs2[a] = { address: a, referrer: i ? h2(0xee00 + i - 1) : null, uplines: ups, teamCount: i === DEPTH ? 50 : 50 + (DEPTH - i) * 20, teamDepth: i === DEPTH ? 15 : 15 + (DEPTH - i), personalUsdt: 10, teamUsdt: 500, personalSubUsdt: 0, personalNodeUsdt: 10, teamSubUsdt: 0, teamNodeUsdt: 500 };
  }
  // descendant 12 levels below target
  const deep = h2(0xef00 + 12);
  for (let i = 0; i <= 12; i++) {
    const a = h2(0xef00 + i);
    const ups = [];
    for (let j = i - 1; j >= 0 && ups.length < 10; j--) ups.push(h2(0xef00 + j));
    if (ups.length < 10) ups.push(target, ...((recs2[target] && recs2[target].uplines) || []));
    recs2[a] = { address: a, referrer: i ? h2(0xef00 + i - 1) : target, uplines: ups.slice(0, 10), teamCount: 5, teamDepth: 12 - i, personalUsdt: 20, teamUsdt: 80, personalSubUsdt: 0, personalNodeUsdt: 20, teamSubUsdt: 0, teamNodeUsdt: 80 };
  }
  notes2[deep] = { note: "二级（下级）：深" };
  const prev = globalThis.fetch;
  let localFetches = 0;
  globalThis.fetch = async (url) => {
    localFetches++;
    const u = new URL(url);
    if (u.pathname === "/api/notes") return new Response(JSON.stringify({ notes: notes2 }));
    if (u.pathname === "/bot/today.json") return new Response(JSON.stringify({ addresses: {} }));
    const m = u.pathname.match(/^\/bot\/a\/(0x[0-9a-f]{40})\.json$/);
    if (m && recs2[m[1]]) return new Response(JSON.stringify(recs2[m[1]]));
    return prev(url);
  };
  const d = mkDeps();
  await bind(d, [target]);
  const r = await handleAgnesQueryUpdate(gmsg(target), env, d);
  // 卡片的大区已改为「最大直推线」，这里直接验证按备注找下级的工具函数仍能在有限跳数内找到深层备注地址。
  const { nearestLabelledDescendants } = await import("../src/tpquery.js");
  const kids = await nearestLabelledDescendants(env, target, notes2);
  globalThis.fetch = prev;
  assert.equal(r, "group:answered");
  assert.deepEqual(kids.map((k) => k.address), [deep]);
  assert.equal(kids[0].personalUsdt + kids[0].teamUsdt, 100);
  const total = localFetches + d.calls() + d.sent.length;
  assert.ok(total <= 40, "subrequests used: " + total);
});

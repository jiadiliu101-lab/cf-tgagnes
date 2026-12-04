import test from "node:test";
import assert from "node:assert/strict";
import { nearestLabelledDescendants, clearJsonCache, clearCutsCache, setJsonCacheLimits } from "../src/tpquery.js";
const h = (n) => "0x" + n.toString(16).padStart(40, "0");
// 查询服务器并行：结果与逐个处理一致，且明显更快。
// 主干 220 层；每 5 层分出一条 60 层的旁支，旁支末端有备注；主干上也有备注
const recs = {}; const NOTES = {};
const spine = Array.from({ length: 220 }, (_, i) => h(0x100000 + i));
const mk = (a, ups) => { recs[a] = { address: a, uplines: ups.slice(0, 10), _full: ups, teamCount: 0, teamDepth: 0, personalUsdt: 10, teamUsdt: 0 }; };
spine.forEach((a, i) => mk(a, spine.slice(0, i).reverse()));
let id = 0x200000;
for (let i = 0; i < 220; i += 5) {
  let prev = spine.slice(0, i + 1).reverse();
  for (let d = 0; d < 60; d++) { const a = h(id++); mk(a, prev); prev = [a, ...prev]; }
  NOTES[prev[0]] = { note: "一级" + i };
}
for (let i = 30; i < 220; i += 40) NOTES[spine[i]] = { note: "主干" + i };
// teamCount/teamDepth: 粗略给主干
spine.forEach((a, i) => { recs[a].teamCount = 100000 - i; recs[a].teamDepth = 280 - i; recs[a].teamUsdt = 1e6; });
let fetches = 0;
globalThis.fetch = async (url) => {
  fetches++; await new Promise((r) => setTimeout(r, 15));
  const u = new URL(url);
  if (u.pathname === "/api/notes") return new Response(JSON.stringify({ notes: NOTES }));
  const m = u.pathname.match(/^\/bot\/a\/(0x[0-9a-f]{40})\.json$/);
  if (m && recs[m[1]]) { const { _full, ...r } = recs[m[1]]; return new Response(JSON.stringify(r)); }
  return new Response("<html>");
};
const env = (c) => ({ TP_DASHBOARD_URL: "https://d.test", TPQ_CONCURRENCY: c });
test("parallel labelled-descendant search gives the same result and is much faster", async () => {
  setJsonCacheLimits({ ttlMs: 120000, max: 20000 });
  const run = async (c) => { clearJsonCache(); clearCutsCache(); fetches = 0; const t = Date.now(); const k = await nearestLabelledDescendants(env(c), spine[2], Object.fromEntries(Object.entries(NOTES).map(([a, v]) => [a, v.note]))); return { k, ms: Date.now() - t, f: fetches }; };
  const s1 = await run(1), s16 = await run(16);
  console.log({ notes: Object.keys(NOTES).length, seq: s1.ms, par: s16.ms, f1: s1.f, f2: s16.f });
  assert.deepEqual(s1.k.map((x) => x.address).sort(), s16.k.map((x) => x.address).sort());
  assert.ok(s1.k.length > 0);
  assert.ok(s16.ms * 4 < s1.ms, "parallel at least 4x faster");
});

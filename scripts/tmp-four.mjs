import { getAddr, upChainAny } from "../src/tpquery.js";
import { periodDelta } from "../src/tpq-period.js";
import { LEVEL1 } from "../meal/src/level1.mjs";
const env = { TP_DASHBOARD_URL: "https://tp-dashboard-aeg.pages.dev" };
const T = ["0xD6eB73Ea5441B7a165f8F7c6738aE78511d9571C","0xba848dad87c6aedd82ed8255ac940f66e093194f","0x98143880c18e4a164afcbd1c84a8207ee1c8a33f","0xea19ffc08d2088cc6e34e9ce2c6fadb2a9ae1275"].map(s=>s.toLowerCase());
const L = new Set([...LEVEL1.map(s=>s.toLowerCase()), ...T]);
const deps = { base: env.TP_DASHBOARD_URL, getAddr: x => getAddr(env, x), now: Date.now() };
const nested = Object.fromEntries(T.map(t=>[t,[]]));
const list = [...L];
for (let i = 0; i < list.length; i += 12) {
  await Promise.all(list.slice(i, i+12).map(async a => {
    const r = await getAddr(env, a); if (!r) return;
    const u = await upChainAny(env, r, L);
    if (u.found && nested[u.root]) nested[u.root].push(a);
  }));
}
const day = "2026-12-08";
const v = r => (r.personalUsdt||0) + (r.teamUsdt||0);
const w = r => (r.personalWithdraw||0) + (r.teamWithdraw||0);
const dd = async a => { const p = await periodDelta(a, day, day, deps); return p.ok ? p.delta.personalUsdt + p.delta.teamUsdt : NaN; };
for (const t of T) {
  const r = await getAddr(env, t);
  let tot = v(r), add = await dd(t), wd = r.teamWithdraw || 0;
  const subs = [];
  for (const n of nested[t]) { const x = await getAddr(env, n); const a = await dd(n); tot -= v(x); add -= a; wd -= w(x); subs.push([n.slice(0,8), v(x), a, +w(x).toFixed(2)]); }
  console.log("ROW", JSON.stringify({ t, inL1: LEVEL1.includes(t), self: v(r), selfAdd: await dd(t), tw: r.teamWithdraw, dedup: tot, add, wd: +wd.toFixed(2), subs }));
}

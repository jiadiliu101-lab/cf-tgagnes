// 发布前完整检查（full-check）里跑：用看板真实定格快照核对「按时间段查业绩」的算法。
// 根地址 0x91af… 的（伞下 + 个人）某天新增，必须等于看板日结的全站当天总业绩（index.json 的 totalUsdt）。
import { periodDelta, formatPeriod, shiftDate, bjDate } from "../src/tpq-period.js";

const BASE = process.env.TP_DASHBOARD_URL || "https://tp-dashboard-aeg.pages.dev";
const ROOT = "0x91af615af7eb28370b1e419cce75ab55f1094437";
const get = async (p) => { const r = await fetch(BASE + p); if (!r.ok) throw new Error(p + " " + r.status); return r.json(); };

const idx = await get("/snapshots/index.json");
const days = (idx.days || []).map((d) => d.date).filter((d) => d > idx.start).slice(-3);
if (!days.length) throw new Error("no frozen days");
const deps = { base: BASE, getAddr: async (a) => get("/bot/a/" + a + ".json"), now: Date.now() };
let bad = 0;
for (const d of days) {
  const want = idx.days.find((x) => x.date === d).totalUsdt;
  const r = await periodDelta(ROOT, d, d, deps);
  if (!r.ok) { console.log("FAIL", d, r.reason, r.date || ""); bad++; continue; }
  const got = +(r.delta.teamUsdt + r.delta.personalUsdt).toFixed(6);
  const ok = Math.abs(got - want) < 0.01 && Math.abs(r.delta.teamUsdt - r.delta.teamNodeUsdt - r.delta.teamSubUsdt) < 0.01;
  console.log(ok ? "OK  " : "FAIL", d, "根地址伞下+个人", got, "看板全站当天", want);
  if (!ok) bad++;
}
// 区间 = 各天之和
if (days.length >= 2) {
  const r = await periodDelta(ROOT, days[0], days.at(-1), deps);
  const want = days.reduce((s, d) => s + idx.days.find((x) => x.date === d).totalUsdt, 0);
  const got = r.ok ? +(r.delta.teamUsdt + r.delta.personalUsdt).toFixed(6) : NaN;
  console.log(Math.abs(got - want) < 0.01 ? "OK  " : "FAIL", days[0] + "~" + days.at(-1), "区间", got, "各天之和", want);
  if (!(Math.abs(got - want) < 0.01)) bad++;
  if (r.ok) console.log(formatPeriod(ROOT, r));
}
// 今天（最新数据 − 昨天 24:00）不应为负
const today = bjDate();
const t = await periodDelta(ROOT, today, today, deps);
if (t.ok) {
  console.log(t.delta.teamUsdt >= 0 ? "OK  " : "FAIL", "今天", today, "伞下新增", t.delta.teamUsdt);
  if (t.delta.teamUsdt < 0) bad++;
} else console.log("SKIP 今天", t.reason, t.date || "", "(", shiftDate(today, -1), "可能还没定格 )");
// 独立核对：用快照里的推荐关系（rows.referrer）找出伞下，再把当天逐笔交易（tx）加起来，和「快照相减」比。
const CHECK = (process.env.CHECK_ADDRS || "0x67da98ba1cf366375a2613a656c89c6d466fc1d9,0xdcb6c3a85751c2ae9b591beda577d0340d077652,0xd0a4fc08bc84b8e129b1a443ca87efab78177681").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
for (const d of days.slice(-2)) {
  const snap = await get("/snapshots/" + d + ".json");
  const kids = new Map();
  for (const r of snap.rows) if (r.referrer) { const p = String(r.referrer).toLowerCase(); (kids.get(p) || kids.set(p, []).get(p)).push(String(r.address).toLowerCase()); }
  for (const a of CHECK) {
    const team = new Set(); const st = [...(kids.get(a) || [])];
    while (st.length) { const x = st.pop(); if (team.has(x)) continue; team.add(x); st.push(...(kids.get(x) || [])); }
    let usdt = 0, node = 0, nodeN = 0, binds = 0;
    for (const t of snap.tx || []) {
      const who = String(t.address).toLowerCase();
      if (!team.has(who)) continue;
      if (t.type === "subscribe" || t.type === "node") usdt += t.amount;
      if (t.type === "node") { node += t.amount; nodeN++; }
      if (t.type === "bind") binds++;
    }
    const r = await periodDelta(a, d, d, deps);
    const got = r.ok ? r.delta : null;
    const ok = got && Math.abs(got.teamUsdt - usdt) < 0.01 && Math.abs(got.teamNodeUsdt - node) < 0.01 && got.teamCount === binds;
    console.log(ok ? "OK  " : "FAIL", d, a.slice(0, 8), "快照相减 伞下", got && got.teamUsdt, "股东", got && got.teamNodeUsdt, "注册", got && got.teamCount,
      "| 逐笔交易 伞下", +usdt.toFixed(6), "股东", node, "(" + nodeN + " 个)", "注册", binds);
    if (!ok) bad++;
  }
}
if (bad) { console.error(bad + " 项不一致"); process.exit(1); }

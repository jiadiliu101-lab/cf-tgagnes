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
if (bad) { console.error(bad + " 项不一致"); process.exit(1); }

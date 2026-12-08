// 发布前核对（只读）：看板问答用的 all/bot/qa-stats.json 和看板自己的汇总一致。
//   新合约 / 全部：总业绩、认购、购买股东、已领 U、已领 TP、求购成交（= 卖出 TP）、求购单数、撤单数；
//   每天：总业绩 = all/bot/daily.json。另外用真实数据生成一条「新合约卖出 TP」的回答。
// QA_BASE 可指向测试站。看板还没生成 qa-stats.json（404）时只提示并跳过。
import { sumRange, formatAnswer } from "../src/dash-qa.js";

const BASE = (process.env.QA_BASE || "https://tp-dashboard-aeg.pages.dev").replace(/\/+$/, "");
const get = async (p) => { const r = await fetch(BASE + p, { headers: { "user-agent": "cf-tgagnes-check/1.0" } }); return { status: r.status, j: r.ok ? await r.json() : null }; };

const q = await get("/all/bot/qa-stats.json");
if (q.status === 404) { console.log("看板还没有 all/bot/qa-stats.json（看板改动未上线），跳过"); process.exit(0); }
if (!q.j) { console.error("读不到 qa-stats.json：HTTP " + q.status); process.exit(1); }
const S = q.j;
const [all, v2, daily] = await Promise.all([get("/all/summary.json"), get("/v2/summary.json"), get("/all/bot/daily.json")]);
let bad = 0;
const eq = (name, a, b, tol = 0.01) => { const ok = Math.abs((a || 0) - (b || 0)) <= tol; if (!ok) bad++; console.log((ok ? "OK  " : "FAIL") + " " + name + "：问答 " + a + " / 看板 " + b); };
if (all.j.dataCutTime !== S.cutTime || v2.j.dataCutTime !== S.cutTime) console.log("注意：数据时刻不同（问答 " + S.cutTime + "，全部 " + all.j.dataCutTime + "，新合约 " + v2.j.dataCutTime + "），下面的差异可能是刷新间隔造成的");
for (const [cs, sm] of [["new", v2.j], ["all", all.j]]) {
  const s = sumRange(S, cs, null, null).s;
  const tag = cs === "new" ? "新合约" : "全部";
  eq(tag + " 总业绩", s.totalUsdt, sm.totalUsdt);
  eq(tag + " 认购", s.subUsdt, sm.subUsdt);
  eq(tag + " 购买股东", s.nodeUsdt, sm.nodeUsdt);
  eq(tag + " 已领 U", s.usdtOut, sm.usdtWithdrawn, 0.05);
  eq(tag + " 已领 TP", s.tpOut, sm.tpDelivered, 0.05);
  eq(tag + " 卖出 TP（求购成交）", s.buyFillTp, sm.buyOrderStats.filledAmount, 0.05);
  eq(tag + " 求购单数", s.buyMadeN, sm.buyOrderStats.total, 0);
  eq(tag + " 撤单数", s.buyCancelN, sm.buyOrderStats.cancelled, 0);
}
for (const d of daily.j.days) {
  const s = sumRange(S, "all", d.period, d.period).s;
  eq(d.period + " 总业绩", s.totalUsdt || 0, (d.subUsdt || 0) + (d.nodeUsdt || 0));
}
console.log("\n示例回答：\n" + formatAnswer(S, { kind: "data", metrics: ["sold"], contract: "new", from: null, to: null }));
if (bad) { console.error("\n" + bad + " 项对不上"); process.exit(1); }
console.log("\n全部一致");

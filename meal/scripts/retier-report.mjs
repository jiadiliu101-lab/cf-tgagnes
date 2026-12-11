// 把 /admin/retier 返回的调档清单 JSON 写成 CSV（Excel 能直接打开），并打印汇总。
// 用法：node scripts/retier-report.mjs plan.json out.csv [--case 地址 ...]
// 日志里只打印汇总和 --case 指定地址的行，不打印整份清单。
import { readFileSync, writeFileSync } from "node:fs";
import { retierCsv } from "../src/retier.mjs";
import { fmtU } from "../src/rules.mjs";

const [file, out, ...rest] = process.argv.slice(2);
const plan = JSON.parse(readFileSync(file, "utf8"));
if (!plan || !Array.isArray(plan.rows)) { console.error("不是调档清单"); process.exit(1); }
writeFileSync(out, retierCsv(plan));
const s = plan.summary;
const lines = [
  `调档清单编号 ${plan.id}`,
  `社区备注 ${s.communities} 个，要调 ${s.changed} 个：升档 ${s.up} 个 +${s.upTiers} 档，降档 ${s.down} 个 -${s.downTiers} 档`,
  `调整后负余额 ${s.negative} 个；推荐关系异常或按要求不调 ${s.skipped} 个`,
  plan.skip && plan.skip.length ? `排除不调：${plan.skip.length} 个` : "",
];
const cases = [];
for (let i = 0; i < rest.length; i++) if (rest[i] === "--case" && rest[i + 1]) cases.push(rest[++i].toLowerCase());
for (const a of cases) {
  const r = plan.rows.find((x) => x.addr === a);
  const l = plan.l1Rows.find((x) => x.addr === a);
  if (r) lines.push(`${r.name || ""} ${a}：${r.from} → ${r.to} 档 · 自身 ${r.selfCount} 人 ${r.ownTiers} 档 + 下级 ${r.childNew} 档 · 已报 ${fmtU(r.ownPaid)} U · 可用 ${fmtU(r.oldAvailable)} → ${fmtU(r.newAvailable)} U${r.note ? " · " + r.note : ""}`);
  else if (l) lines.push(`一级 ${a}：全线 ${l.lineCount} 人 ${l.tiers} 档 ${fmtU(l.total)} U · 划拨 ${fmtU(l.oldAllocated)} → ${fmtU(l.newAllocated)} U · 可用 ${fmtU(l.oldAvailable)} → ${fmtU(l.newAvailable)} U`);
  else lines.push(`${a}：不在清单里`);
}
// --rows：逐行列出（日志是公开的，所以只放缩写地址、档数、人数和是否负余额，不放名字和金额；完整清单看 Telegram 里的 CSV）
if (rest.includes("--rows")) {
  const sa = (a) => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "—");
  for (const r of plan.rows) lines.push(`社区 ${sa(r.addr)}（一级 ${sa(r.l1)}）：${r.from} → ${r.to} 档 · 自身归属 ${r.selfCount} 人（${r.isShareholder ? "支点是股东" : "支点不是股东"}）→ ${r.ownTiers} 档 + 下级 ${r.childNew} 档 · ${r.negative ? "调整后负余额" : "余额不为负"}${r.note ? " · " + r.note : ""}`);
  for (const r of plan.l1Rows.filter((x) => x.oldAllocated || x.newAllocated)) lines.push(`一级 ${sa(r.addr)}：全线 ${r.lineCount} 人 ${r.tiers} 档 · 划给下级 ${r.oldAllocated / 1000} → ${r.newAllocated / 1000} 档 · ${r.negative ? "调整后负余额" : "余额不为负"}`);
  for (const t of plan.l1Tags) lines.push(`一级上的群备注 ${sa(t.addr)}：备注 ${t.noted} 档，新规则一级 ${t.ruleTiers ?? "—"} 档（不参与计算）`);
}
console.log(lines.filter(Boolean).join("\n"));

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
console.log(lines.filter(Boolean).join("\n"));

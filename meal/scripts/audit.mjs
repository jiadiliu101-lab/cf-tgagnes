#!/usr/bin/env node
// 账本对账 + 新旧一级规则对比（只读，不碰生产存储）。
// 用法：node scripts/audit.mjs [--data meal.json 路径或网址] [--backup 备份文件.json] [--out 完整报告.txt] [--public] [--case 地址 …]
//   --data    不写时读 wrangler.toml 里的 MEAL_DATA_URL（看板公开数据）
//   --backup  /admin/backup 导出的备份（含社区备注、报销、撤回）；不给时只按公开数据算一级额度
//   --out     完整报告（含地址、名称、金额）写到这个文件
//   --public  标准输出只打印汇总数字和新旧规则下一级额度的变化（只含公开数据），给公开的 GitHub 日志用
//   --case    额外核对的地址（可多个），打印它的人数、档数、额度推导
// 退出码：0 正常；1 发现 ❌ 级异常；2 参数或数据错误。
import { readFileSync, writeFileSync } from "node:fs";
import { buildIndex, ledger, assess, fmtU, norm, isAddr, PER_TIER } from "../src/rules.mjs";
import { LEVEL1 as LEVEL1_ALL, EXTRA as EXTRA_ALL, offSetFrom, activeFrom } from "../src/level1.mjs";
import { audit, auditLines, compareRules, compareLines } from "../src/audit.mjs";
import { verifyBackup } from "../src/backup.mjs";

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const cases = args.flatMap((a, i) => (args[i - 1] === "--case" ? [a] : [])).filter(isAddr).map(norm);
const pub = args.includes("--public");
const src = opt("--data") || (readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8").match(/MEAL_DATA_URL\s*=\s*"([^"]+)"/) || [])[1];
if (!src) { console.error("没有数据来源"); process.exit(2); }
const read = async (s) => JSON.parse(/^https?:\/\//.test(s) ? await (await fetch(s)).text() : readFileSync(s, "utf8"));
const data = await read(src);

const tags = new Map(), pays = new Map(), revs = new Map();
let off = new Set();
if (opt("--backup")) {
  const b = await read(opt("--backup"));
  const v = await verifyBackup(b);
  if (!v.ok) { console.error("备份文件校验不通过：\n" + v.problems.join("\n")); process.exit(2); }
  off = offSetFrom(b.entries); // 账本里取消了的一级不算
  for (const [k, val] of b.entries) {
    if (k.startsWith("tag:")) tags.set(k.slice(4), val);
    else if (k.startsWith("pay:")) pays.set(k.slice(4), val);
    else if (k.startsWith("rev:")) revs.set(k.slice(4), val);
  }
  console.log(`备份：${b.exportedAt} · 校验值 ${b.checksum} · 备注 ${b.summary.tagCount} 条 · 报销 ${b.summary.payCount} 笔`);
}

const { level1: LEVEL1, extra: EXTRA } = activeFrom(off, LEVEL1_ALL, EXTRA_ALL);
const idx = buildIndex(data, LEVEL1, { extra: EXTRA });
const res = audit(idx, tags, pays, revs, { level1: LEVEL1, extra: EXTRA });
const cmp = compareRules(data, tags, pays, { level1: LEVEL1, extra: EXTRA });
const nameOf = (a) => (tags.get(a) && tags.get(a).name) || "";
const caseLines = [];
for (const a of cases) {
  const r = assess(idx, a, tags, pays);
  const e = r.ledger.get(a);
  const L = ledger(idx, tags, pays);
  caseLines.push(`核对 ${a}：${r.isL1 ? (r.isExt ? "独立额度" : "一级") : r.tag ? "社区" : "未备注"} · 本人${r.isShareholder ? "是" : "不是"}股东 · 伞下原始 ${r.pool} · 下级占用 ${r.occupied} · 自身归属 ${r.members}`
    + (e ? ` · 全线 ${e.lineCount} → ${e.isL1 ? e.tiers : e.entitledTiers} 档 · 总额度 ${fmtU(e.total)} U · 已划拨 ${fmtU(e.allocated)} U · 已报销 ${fmtU(e.linePaid)} U · 可用 ${fmtU(e.available)} U · 余 ${e.lineCount % PER_TIER}` : "")
    + (r.top && !r.isL1 ? ` · 所属一级 ${r.top}（总额度 ${fmtU(L.get(r.top).total)} U）` : "")
    + (r.cutL1 && r.cutL1.length ? ` · 伞下另算额度 ${r.cutL1.map((c) => `${c.isExt ? "独立额度" : "一级"} ${c.addr}（${c.count} 个股东）`).join("、")}` : ""));
}

const full = [...caseLines, "", ...compareLines(cmp, nameOf), "", ...auditLines(res, nameOf)].join("\n\n");
if (opt("--out")) writeFileSync(opt("--out"), full);
const s = res.stats, t = cmp.totals;
const n = (lv) => res.findings.filter((f) => f.level === lv).length;
if (pub) {
  console.log([
    `数据生成时间：${data.generatedAt || "未知"} · 股东 ${s.shareholders} 个`,
    `一级 ${s.l1} 个 · 独立额度 ${s.ext} 个 · 社区备注 ${s.communities} 个（${opt("--backup") ? "来自备份" : "没给备份，按 0 个算"}）`,
    `异常：❌ ${n("error")} · ⚠️ ${n("warn")} · ℹ️ ${n("info")}`,
    ...compareLines({ ...cmp, communities: [] }).slice(0, 4),
    ...cmp.l1.sort((a, b) => b.newTotal - a.newTotal).map((x) => `  ${x.addr}：全线 ${x.lineCount} 个股东 · ${fmtU(x.oldTotal)} → ${fmtU(x.newTotal)} U`),
    ...caseLines,
  ].join("\n"));
} else console.log(full);
process.exit(n("error") ? 1 : 0);

#!/usr/bin/env node
// 校验一份备份文件（只读）：格式、SHA-256、汇总和内容是否一致、每条记录结构、重复键。
// 用法：node scripts/verify-backup.mjs 备份.json
// 只打印条数、金额合计和校验值，不打印地址和备注内容（可以放心出现在公开日志里）。
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { verifyBackup } from "../src/backup.mjs";

const f = process.argv[2];
if (!f) { console.error("用法：node scripts/verify-backup.mjs 备份.json"); process.exit(2); }
const raw = readFileSync(f);
let b;
try { b = JSON.parse(raw.toString("utf8")); } catch { console.error("不是合法的 JSON（文件损坏或不完整）"); process.exit(1); }
const v = await verifyBackup(b);
const s = v.summary || {}, x = v.stats || {};
console.log([
  `备份时间：${b.exportedAt || "未知"} · 来源环境：${(b.source && b.source.env) || "未知"} · 代码版本：${(b.source && b.source.codeVersion) || "未知"}`,
  `文件 SHA-256：${createHash("sha256").update(raw).digest("hex")}`,
  `业务数据校验值：${b.checksum}`,
  `社区备注 ${s.tagCount} 条 · 档数合计 ${s.tiersTotal} · 升档历史 ${s.historyCount} 条`,
  `报销 ${s.payCount} 笔 · 合计 ${s.payTotal} U · 撤回事件 ${x.revCount || 0} 条 · 删除备注存档 ${x.deltagCount || 0} 条 · 其他键 ${s.otherKeys}`,
  b.bookmark ? "附带时间点恢复书签：有" : "附带时间点恢复书签：无",
  v.ok ? "校验：通过" : "校验：不通过\n" + v.problems.map((p) => "  - " + p).join("\n"),
].join("\n"));
process.exit(v.ok ? 0 : 1);

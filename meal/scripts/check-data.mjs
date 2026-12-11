#!/usr/bin/env node
// 上线前核对真实推荐数据（只读，不碰生产存储）。
// 用法：node scripts/check-data.mjs [meal.json 文件路径或网址]
//   不带参数时读取 wrangler.toml 里的 MEAL_DATA_URL。
// 输出：股东数、推荐表条数、重复键 / 推荐人冲突 / 非法推荐人 / 自推 / 成环 / 无推荐链的股东，
//       全局归属自检（每个股东是否恰好归属一次），以及一级额度汇总。退出码：0 没发现问题，1 有问题。
import { readFileSync } from "node:fs";
import { buildIndex, ledger } from "../src/rules.mjs";
import { LEVEL1, EXTRA } from "../src/level1.mjs";

const arg = process.argv[2];
const url = arg || (readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8").match(/MEAL_DATA_URL\s*=\s*"([^"]+)"/) || [])[1];
if (!url) { console.error("没有数据来源：请传 meal.json 路径或网址"); process.exit(2); }
const text = /^https?:\/\//.test(url) ? await (await fetch(url)).text() : readFileSync(url, "utf8");
const data = JSON.parse(text);

const idx = buildIndex(data, LEVEL1, { l1NeedShareholder: true, extra: EXTRA });
const L = ledger(idx, new Map(), new Map());
const d = idx.diag;
const sample = (a) => a.slice(0, 10).join("\n    ") + (a.length > 10 ? `\n    … 共 ${a.length} 个` : "");
const lines = [
  `数据：${url}`,
  `生成时间：${data.generatedAt || "未知"}`,
  `股东（sh）${Object.keys(data.sh || {}).length} 条，去重后 ${idx.sh.size} 个；推荐表（up）${Object.keys(data.up || {}).length} 条`,
  `地址格式不对的股东键：${d.invalidShKeys}`,
  `同一地址重复出现（大小写不同）：${d.duplicateKeys.length}${d.duplicateKeys.length ? "\n    " + sample(d.duplicateKeys) : ""}`,
  `同一地址填了不同推荐人（只认第一次）：${d.conflictingParents.length}${d.conflictingParents.length ? "\n    " + sample(d.conflictingParents) : ""}`,
  `推荐人不是合法地址：${d.invalidParents.length}${d.invalidParents.length ? "\n    " + sample(d.invalidParents) : ""}`,
  `自己推荐自己：${d.selfLoops.length}${d.selfLoops.length ? "\n    " + sample(d.selfLoops) : ""}`,
  `推荐关系成环：${d.cycles.length}${d.cycles.length ? "\n    " + d.cycles.slice(0, 10).map((c) => `${c.members.length} 个地址，在 ${c.cutAt} 处截断`).join("\n    ") : ""}`,
  `没有推荐链的股东：${d.shWithoutChain}`,
  `一级名单 ${LEVEL1.length} 个，其中不在数据里的：${LEVEL1.filter((a) => !idx.up.has(a) && !idx.sh.has(a)).length}`,
];
const chk = L.meta.own.check;
lines.push(`全局归属自检：${chk.ok ? "通过" : "不通过"}（股东 ${chk.shareholders}，归属合计 ${chk.selfSum}，支点 ${chk.pivots}，不在任何一级伞下 ${chk.outside}）`);
let total = 0, n = 0;
for (const e of L.values()) if (e.isL1 || e.isExt) { n++; total += e.total; }
lines.push(`一级 / 独立额度 ${n} 个，按真实数据算出总额度 ${total.toLocaleString("en-US")} U（不含任何备注和报销）`);
console.log(lines.join("\n"));
const bad = d.invalidShKeys || d.duplicateKeys.length || d.conflictingParents.length || d.invalidParents.length || d.selfLoops.length || d.cycles.length || !chk.ok;
process.exit(bad ? 1 : 0);

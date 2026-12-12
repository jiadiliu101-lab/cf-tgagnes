// 发布前核对：看板 /bot/deposits.json 能读到、字段齐全、新的在前；按真实数据预览一条入金通知（只打印，不发送）。只读。
import { renderDeposits, FEED_PATH } from "../src/deposit-watch.mjs";
const base = "https://tp-dashboard-aeg.pages.dev";
const res = await fetch(base + FEED_PATH, { signal: AbortSignal.timeout(20_000) });
if (res.status === 404) { console.log("看板还没有 /bot/deposits.json（看板 PR 未上线或还没刷新部署），跳过"); process.exit(0); }
if (!res.ok) { console.log("FAIL 读取 " + res.status); process.exit(1); }
const feed = await res.json();
const tx = feed.tx || [];
let bad = 0;
const fail = m => { bad++; console.log("FAIL " + m); };
if (!tx.length) fail("没有入金记录");
for (const t of tx) {
  if (!Number.isFinite(Number(t.block)) || !Number.isFinite(Number(t.logIndex)) || !t.address || !(Number(t.amount) > 0) || !["subscribe", "node"].includes(t.type)) { fail("字段不全 " + JSON.stringify(t).slice(0, 160)); break; }
}
for (let i = 1; i < tx.length; i++) {
  const a = tx[i - 1], b = tx[i];
  if (a.block < b.block || (a.block === b.block && a.logIndex < b.logIndex)) { fail("顺序不对 @" + i); break; }
}
const bj = ts => new Date((ts + 8 * 3600) * 1000).toISOString().slice(0, 16).replace("T", " ");
console.log(`共 ${tx.length} 笔；最新 北京 ${bj(tx[0]?.time || 0)}，最早 北京 ${bj(tx.at(-1)?.time || 0)}；数据截至 北京 ${bj(feed.dataCutTime || 0)}`);
console.log("---- 预览（最近 3 笔当作新入金）----");
console.log(renderDeposits(tx.slice(0, 3).reverse(), { dataCutTime: feed.dataCutTime }));
process.exit(bad ? 1 : 0);

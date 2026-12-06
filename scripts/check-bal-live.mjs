// 发布前核对：用真实链上数据读监控地址的 USDT / BNB 余额，并按当前门槛判断会不会提醒（只读，不发消息）。
import { WATCHES, readBalances } from "../src/bal-watch.mjs";
let bad = 0;
for (const w of WATCHES) {
  try {
    const b = await readBalances(w.addr);
    const low = [b.usdt < w.usdtMin ? "USDT 低于门槛" : "", b.bnb < w.bnbMin ? "BNB 低于门槛" : ""].filter(Boolean).join("、") || "都够";
    console.log(`${w.addr}  USDT ${b.usdt}  BNB ${b.bnb}  → ${low}`);
  } catch (e) { bad++; console.log(`${w.addr}  读取失败：${e.message}`); }
}
process.exit(bad ? 1 : 0);

// 发布前核对：没注册的地址在看板数据里确实不存在（群里会回「查无此地址」），已注册的地址存在（照常判断范围 / 回卡片）。只读。
import { getAddr } from "../src/tpquery.js";
const env = { TP_DASHBOARD_URL: "https://tp-dashboard-aeg.pages.dev" };
const cases = [
  ["0x6bbf2E51Db818FECeB4c295911421C5f5b3f8307", false, "用户反馈的未注册地址"],
  ["0x91af615af7eb28370b1e419cce75ab55f1094437", true, "根地址"],
];
let bad = 0;
for (const [a, want, label] of cases) {
  let got;
  try { got = !!(await getAddr(env, a)); } catch (e) { got = "读取出错 " + e.message; }
  const ok = got === want;
  if (!ok) bad++;
  console.log(`${ok ? "OK  " : "FAIL"} ${label} ${a} → ${got === true ? "存在" : got === false ? "查无此地址" : got}`);
}
process.exit(bad ? 1 : 0);

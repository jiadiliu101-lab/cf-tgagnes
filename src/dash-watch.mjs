// 看板刷新监控（2026-12-09 用户要求：刷新失败必须提醒，不然数据卡住没人知道）。
// 每 10 分钟随 cron 读看板 /api/refresh-status（刷新任务每轮结束写的心跳），由 @Chat_061bot 私聊主人：
//   · 连续 2 次刷新失败；或
//   · 太久没有成功刷新（刷新根本没跑起来，比如 GitHub / Cloudflare 出问题）：超过「2 个刷新间隔 + 15 分钟」；或
//   · 心跳接口连续 2 次读不到（看板网站打不开）；或
//   · 刷新在正常跑，但链上数据没有前进（2026-12-19 起：心跳带 dataCutAt = 新合约数据截止的区块时间，
//     落后超过「2 个刷新间隔 + 30 分钟」就提醒；起因：免费节点返回过期区块号，新合约数据停了 2.5 小时没人发现）。
// 每次故障只提醒一次；恢复后再发一条「已恢复」。
// 另外（2026-12-11 用户要求「预防再撞上限」）：心跳里的 limitWarn（部署前量到文件数 / 单个文件接近 Cloudflare Pages 限额）
// 不为空就私聊主人一次；同一批文件不重复提醒，提示消失后再出现才再提醒。
export const STATE_KEY = "dashwatch:state";
export const STATUS_PATH = "/api/refresh-status";

const bjHour = sec => new Date((sec + 8 * 3600) * 1000).getUTCHours();
const bjTime = sec => new Date((sec + 8 * 3600) * 1000).toISOString().slice(5, 16).replace("T", " ");
/** 刷新间隔（分钟）：北京 10:00–01:00 每 10 分钟；01:00–03:00 每 30 分钟；03:00–10:00 每小时。 */
export function intervalMin(sec) {
  const h = bjHour(sec);
  if (h >= 3 && h < 10) return 60;
  if (h >= 1 && h < 3) return 30;
  return 10;
}
export const staleLimitMin = lastOkSec => 2 * intervalMin(lastOkSec) + 15;
/** 数据截止时间落后多久才算「没前进」：比「太久没成功」再宽 15 分钟（刷新要跑几分钟，数据截止在每轮开始时读到的区块）。 */
export const dataLagLimitMin = lastOkSec => staleLimitMin(lastOkSec) + 15;

/** 判断当前是否故障。st = 心跳（可能 null = 读不到）。返回 {bad, reason} */
export function judge(st, nowSec, readFails) {
  if (!st) return readFails >= 2 ? { bad: true, reason: `看板网站连续 ${readFails} 次打不开（读不到刷新状态）` } : { bad: false };
  if (!st.lastOkAt) return { bad: false }; // 还没有第一次心跳
  if ((st.failStreak || 0) >= 2) return { bad: true, reason: `看板刷新连续失败 ${st.failStreak} 次` };
  const mins = Math.floor((nowSec - st.lastOkAt) / 60);
  if (mins > staleLimitMin(st.lastOkAt)) return { bad: true, reason: `看板已经 ${mins} 分钟没有成功刷新（刷新可能没跑起来）` };
  if (st.dataCutAt) {
    const lag = Math.floor((nowSec - st.dataCutAt) / 60);
    if (lag > dataLagLimitMin(st.lastOkAt)) return { bad: true, reason: `看板刷新在跑，但新合约链上数据已经 ${lag} 分钟没有前进（停在北京 ${bjTime(st.dataCutAt)}），可能是节点区块号过期` };
  }
  return { bad: false };
}

export function renderAlert(st, reason) {
  const L = ["⚠️ 看板刷新异常", reason];
  if (st && st.lastOkAt) L.push(`最后一次成功：北京 ${bjTime(st.lastOkAt)}（之后的数据没有更新）`);
  if (st && st.lastUrl) L.push(`最近一轮：${st.lastUrl}`);
  L.push("请让 Claude 查一下原因。");
  return L.join("\n");
}

/** 「接近限额」提示的去重键：只看是哪些文件 / 文件数，不看大小（大小每轮都在变）。 */
export const limitKey = w => (w ? String(w).split("；").map(p => p.trim().split(" ")[0]).filter(Boolean).sort().join(",") : "");
export function renderLimit(w) {
  return ["⚠️ 看板部署快到 Cloudflare 上限", String(w).slice(0, 300), "现在还能正常更新，到上限后部署会失败、数据停更。请让 Claude 处理。"].join("\n");
}

/** deps: { lock:{get,put}, send(text), readStatus() → 心跳对象（读不到时抛错）, now? } */
export async function runDashWatch(deps) {
  const now = deps.now || Math.floor(Date.now() / 1000);
  let state = {};
  try { state = JSON.parse((await deps.lock.get(STATE_KEY)) || "{}") || {}; } catch { state = {}; }
  let st = null;
  try { st = await deps.readStatus(); state.readFails = 0; }
  catch { state.readFails = (state.readFails || 0) + 1; }
  const j = judge(st, now, state.readFails || 0);
  let sent = null;
  if (j.bad && !state.alerted) {
    const r = await deps.send(renderAlert(st, j.reason));
    if (r && r.ok) { state.alerted = true; state.since = now; sent = "alert"; }
  } else if (!j.bad && state.alerted && st) {
    const r = await deps.send(`✅ 看板刷新已恢复\n最新一次成功：北京 ${bjTime(st.lastOkAt)}`);
    if (r && r.ok) { state.alerted = false; sent = "recovered"; }
  }
  if (st && typeof st.limitWarn === "string") {
    const k = limitKey(st.limitWarn);
    if (k && k !== state.limitKey) {
      const r = await deps.send(renderLimit(st.limitWarn));
      if (r && r.ok) { state.limitKey = k; sent = sent ? sent + "+limit" : "limit"; }
    } else if (!k && state.limitKey) state.limitKey = "";
  }
  await deps.lock.put(STATE_KEY, JSON.stringify(state));
  return { bad: j.bad, reason: j.reason || null, sent, failStreak: st && st.failStreak, lastOkAt: st && st.lastOkAt };
}

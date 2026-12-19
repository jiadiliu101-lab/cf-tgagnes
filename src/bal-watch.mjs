// 地址余额监控（BSC）：只看 USDT，低于门槛时由 @Chat_061bot 私聊提醒主人（2026-12-20 用户确认 BNB 不足没关系，BNB 只在提醒里显示、不触发提醒）。
// 每 2 分钟查一次：cron（*/2）直接触发检查，BotStore 闹钟作备份（闹钟链断了也不用等 10 分钟 cron 重新排）。
// 只提醒一次，充回门槛以上后，下次再低于才再提醒。
// 连续 FAIL_ALERT_AFTER 次读不到链上余额时私聊提醒一次（避免「没提醒」被当成「余额够」），读到后自动恢复。

export const USDT_BSC = "0x55d398326f99059fF775485246999027B3197955"; // 18 位小数
export const STATE_KEY = "balwatch:state";
export const EVERY_MS = 2 * 60 * 1000;
export const FAIL_ALERT_AFTER = 5;
export const WATCHES = [
  { addr: "0x0100Fd03B9adF535F04a8fE95A8fFd4bE8584873", usdtMin: 200 },
];
const RPCS = ["https://bsc-dataseed.binance.org", "https://bsc-rpc.publicnode.com", "https://bsc-dataseed1.defibit.io"];

async function rpc(fetchFn, method, params) {
  let lastErr;
  for (const url of RPCS) {
    try {
      const r = await fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(5_000),
      });
      const j = await r.json();
      const hex = String(j?.result || "");
      if (!/^0x[0-9a-f]+$/i.test(hex)) throw new Error("bad result");
      return BigInt(hex.length > 66 ? hex.slice(0, 66) : hex);
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("rpc failed");
}

const toNum = raw => Number(raw / 10n ** 12n) / 1e6; // 18 位小数 → 保留 6 位

export async function readBalances(addr, fetchFn = fetch) {
  const data = "0x70a08231" + addr.slice(2).toLowerCase().padStart(64, "0");
  const [bnb, usdt] = await Promise.all([
    rpc(fetchFn, "eth_getBalance", [addr, "latest"]),
    rpc(fetchFn, "eth_call", [{ to: USDT_BSC, data }, "latest"]),
  ]);
  return { bnb: toNum(bnb), usdt: toNum(usdt) };
}

const fmt = (n, d) => Number(n).toLocaleString("en-US", { maximumFractionDigits: d });
const short = a => a.slice(0, 6) + "…" + a.slice(-4);
export const bjTime = ms => new Date(ms + 8 * 3600 * 1000).toISOString().slice(5, 16).replace("T", " ");

// */2 cron 里非整 10 分钟的那几次只查余额，其余任务（日报 / 结算 / 求购 / 看板 / 入金）仍只在整 10 分钟跑。
export function isBalOnlyCron(event) {
  if (String(event?.cron || "") !== "*/2 * * * *") return false;
  const d = new Date(Number(event?.scheduledTime || Date.now()));
  return d.getUTCMinutes() % 10 !== 0;
}

export function renderAlert(w, bal, low, now) {
  const lines = ["⚠️ 地址余额不足（BSC）", w.addr];
  if (low.usdt) lines.push(`USDT：${fmt(bal.usdt, 2)}（低于 ${w.usdtMin}）`);
  else lines.push(`USDT：${fmt(bal.usdt, 2)}`);
  lines.push(`BNB：${fmt(bal.bnb, 6)}`);
  if (now) lines.push(`查到时间：北京 ${bjTime(now)}`);
  return lines.join("\n");
}

export function renderReadFail(w, fails, now) {
  return [
    "⚠️ 余额监控暂时读不到链上余额（BSC）",
    w.addr,
    `已连续 ${fails} 次读取失败（每 2 分钟一次），这段时间余额不足也不会提醒。`,
    "读到后自动恢复，不用处理。",
    now ? `北京 ${bjTime(now)}` : "",
  ].filter(Boolean).join("\n");
}

/**
 * deps: { lock: {get,put}, send(text), read(addr), watches?, now? }
 * 返回每个地址的结果，不抛错。
 */
export async function runBalWatch(deps) {
  const watches = deps.watches || WATCHES;
  let state = {};
  try { state = JSON.parse((await deps.lock.get(STATE_KEY)) || "{}") || {}; } catch { state = {}; }
  const out = [];
  let changed = false;
  const now = deps.now ? deps.now() : Date.now();
  for (const w of watches) {
    const k = w.addr.toLowerCase();
    const prev = { usdt: false, bnb: false, fails: 0, failAlerted: false, ...(state[k] || {}) };
    const next = { ...prev };
    let bal;
    try { bal = await deps.read(w.addr); }
    catch (e) {
      next.fails = (prev.fails || 0) + 1;
      const res = { addr: short(w.addr), error: "read-failed", fails: next.fails, detail: String(e && e.message || e).slice(0, 80) };
      if (next.fails >= FAIL_ALERT_AFTER && !prev.failAlerted) {
        const r = await deps.send(renderReadFail(w, next.fails, now)).catch(() => null);
        if (r?.ok) { next.failAlerted = true; res.failAlertSent = true; }
      }
      out.push(res);
      if (JSON.stringify(next) !== JSON.stringify(prev)) { state[k] = next; changed = true; }
      continue;
    }
    next.fails = 0; next.failAlerted = false;
    const low = { usdt: bal.usdt < w.usdtMin, bnb: false };
    const fresh = low.usdt && !prev.usdt;
    if (fresh) {
      const r = await deps.send(renderAlert(w, bal, low, now)).catch(e => ({ ok: false, description: String(e && e.message || e).slice(0, 80) }));
      if (!r?.ok) {
        out.push({ addr: short(w.addr), error: "send-failed", detail: r?.description || r?.skipped });
        // 余额状态不记，下次重试发送；只记读取恢复
        if (prev.fails || prev.failAlerted) { state[k] = { ...prev, fails: 0, failAlerted: false }; changed = true; }
        continue;
      }
      out.push({ addr: short(w.addr), sent: true, ...bal });
    } else {
      out.push({ addr: short(w.addr), skipped: low.usdt ? "already-alerted" : "ok", ...bal });
    }
    next.usdt = low.usdt; next.bnb = low.bnb;
    if (JSON.stringify(next) !== JSON.stringify(prev)) { state[k] = next; changed = true; }
  }
  if (changed) await deps.lock.put(STATE_KEY, JSON.stringify(state));
  return out;
}

// 地址余额监控（BSC）：USDT 或 BNB 低于门槛时，由 @Chat_061bot 私聊提醒主人。
// 每 10 分钟随 cron 查一次；每项只提醒一次，充回门槛以上后，下次再低于才再提醒。

export const USDT_BSC = "0x55d398326f99059fF775485246999027B3197955"; // 18 位小数
export const STATE_KEY = "balwatch:state";
export const WATCHES = [
  { addr: "0x0100Fd03B9adF535F04a8fE95A8fFd4bE8584873", usdtMin: 200, bnbMin: 0.005 },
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
        signal: AbortSignal.timeout(10_000),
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

export function renderAlert(w, bal, low) {
  const lines = ["⚠️ 地址余额不足（BSC）", w.addr];
  if (low.usdt) lines.push(`USDT：${fmt(bal.usdt, 2)}（低于 ${w.usdtMin}）`);
  else lines.push(`USDT：${fmt(bal.usdt, 2)}`);
  if (low.bnb) lines.push(`BNB：${fmt(bal.bnb, 6)}（低于 ${w.bnbMin}）`);
  else lines.push(`BNB：${fmt(bal.bnb, 6)}`);
  return lines.join("\n");
}

/**
 * deps: { lock: {get,put}, send(text), read(addr), watches? }
 * 返回每个地址的结果，不抛错。
 */
export async function runBalWatch(deps) {
  const watches = deps.watches || WATCHES;
  let state = {};
  try { state = JSON.parse((await deps.lock.get(STATE_KEY)) || "{}") || {}; } catch { state = {}; }
  const out = [];
  let changed = false;
  for (const w of watches) {
    const k = w.addr.toLowerCase();
    let bal;
    try { bal = await deps.read(w.addr); }
    catch (e) { out.push({ addr: short(w.addr), error: "read-failed", detail: String(e && e.message || e).slice(0, 80) }); continue; }
    const low = { usdt: bal.usdt < w.usdtMin, bnb: bal.bnb < w.bnbMin };
    const prev = state[k] || { usdt: false, bnb: false };
    const fresh = (low.usdt && !prev.usdt) || (low.bnb && !prev.bnb);
    if (fresh) {
      const r = await deps.send(renderAlert(w, bal, low));
      if (!r?.ok) { out.push({ addr: short(w.addr), error: "send-failed", detail: r?.description || r?.skipped }); continue; }
      out.push({ addr: short(w.addr), sent: true, ...bal });
    } else {
      out.push({ addr: short(w.addr), skipped: low.usdt || low.bnb ? "already-alerted" : "ok", ...bal });
    }
    if (prev.usdt !== low.usdt || prev.bnb !== low.bnb) { state[k] = low; changed = true; }
  }
  if (changed) await deps.lock.put(STATE_KEY, JSON.stringify(state));
  return out;
}

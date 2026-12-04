// 求购单补单提醒（新合约）：
// 出价 ≥ 指导价、还挂着的求购单，剩余 TP 合计低于门槛时，给主人发一条提醒。
// 只提醒一次：补回门槛以上后，下次再低于门槛才会再提醒。每 10 分钟随 cron 检查一次。
// 订单来自看板 /v2/data-core.json（看板每 10 分钟刷新，北京 01:00–09:00 每 30 分钟）；指导价现读链上 market(TP)。

export const BUY_ORDER = "0xcbb47C12195C48cA24e7822A3A8Af82D0A7a9Ef5";
export const TP_TOKEN = "0x85302FEdc4a4DA4acD2b006425fbbF4CD1b53449";
export const DEFAULT_THRESHOLD_TP = 100;
export const STATE_KEY = "buywatch:state";
const SEL_MARKET = "0x9f382f6a"; // market(address) → [指导价, 是否开放, 手续费bps, …]
const RPCS = ["https://bsc-dataseed.binance.org", "https://bsc-rpc.publicnode.com"];
const E18 = 10n ** 18n;

export async function readGuidePrice(fetchFn = fetch) {
  const data = SEL_MARKET + TP_TOKEN.slice(2).toLowerCase().padStart(64, "0");
  let lastErr;
  for (const url of RPCS) {
    try {
      const r = await fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: BUY_ORDER, data }, "latest"] }),
        signal: AbortSignal.timeout(10_000),
      });
      const j = await r.json();
      const hex = String(j?.result || "");
      if (!/^0x[0-9a-f]{64,}$/i.test(hex)) throw new Error("bad result");
      return BigInt("0x" + hex.slice(2, 66)); // 指导价，18 位小数
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("rpc failed");
}

// 返回 {count, remaining, orders}：出价 ≥ 指导价、仍在挂的订单
export function summarizeOpen(buyOrders, guideRaw) {
  const orders = (buyOrders || []).filter(o => (o.status === "open" || o.status === "partial")
    && String(o.token || "TP").toUpperCase() === "TP"
    && BigInt(o.priceRaw || "0") >= guideRaw);
  const remaining = orders.reduce((s, o) => s + Math.max(0, Number(o.amount || 0) - Number(o.filledAmount || 0)), 0);
  return { count: orders.length, remaining: Math.round(remaining * 1e6) / 1e6, orders };
}

const fmtPrice = raw => {
  const s = (Number(raw * 10000n / E18) / 10000).toString();
  return s;
};
const bjTime = ts => new Date((ts + 8 * 3600) * 1000).toISOString().slice(5, 16).replace("T", " ");

export function renderAlert({ guideRaw, count, remaining, threshold, generatedAt }) {
  return [
    "⚠️ 求购单需要补充（新合约 TP）",
    `指导价：${fmtPrice(guideRaw)} U`,
    `出价不低于指导价的在挂单：${count} 张，剩余 ${remaining} TP（低于 ${threshold} TP）`,
    generatedAt ? `数据截至 北京 ${bjTime(generatedAt)}` : "",
  ].filter(Boolean).join("\n");
}

/**
 * deps: { lock: {get,put}, send(text), fetchCore(), readGuide(), threshold }
 * 返回 {sent|skipped|error, ...}，不抛错。
 */
export async function runBuyWatch(deps) {
  const threshold = Number(deps.threshold || DEFAULT_THRESHOLD_TP);
  let core, guideRaw;
  try { [core, guideRaw] = await Promise.all([deps.fetchCore(), deps.readGuide()]); }
  catch (e) { return { error: "fetch-failed", detail: String(e && e.message || e).slice(0, 120) }; }
  if (!guideRaw || guideRaw <= 0n) return { skipped: "no-guide" };
  const { count, remaining } = summarizeOpen(core?.buyOrders, guideRaw);
  const below = remaining < threshold;
  let state = {};
  try { state = JSON.parse((await deps.lock.get(STATE_KEY)) || "{}") || {}; } catch { state = {}; }
  if (!below) {
    if (state.below) await deps.lock.put(STATE_KEY, JSON.stringify({ below: false, at: Date.now() }));
    return { skipped: "ok", count, remaining };
  }
  if (state.below) return { skipped: "already-alerted", count, remaining };
  const text = renderAlert({ guideRaw, count, remaining, threshold, generatedAt: core?.generatedAt });
  const r = await deps.send(text);
  if (!r?.ok) return { error: "send-failed", detail: r?.description || r?.skipped };
  await deps.lock.put(STATE_KEY, JSON.stringify({ below: true, at: Date.now(), remaining }));
  return { sent: true, count, remaining };
}

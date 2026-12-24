// Presale/finance deposit notifications (separate from on-chain deposit-watch.mjs).
// Runs alongside the 10-min cron, reads encrypted PRESALE_SOURCE_URL + PRESALE_SOURCE_TOKEN ONLY,
// fetches `${cfg.url}/api/deposits?all=1`, and sends newly arrived valid orders via @Chat_061bot.
// Never logs upstream URL/token/body, never hardcodes private domains, and fails closed cleanly.

export const PRESALE_STATE_KEY = "presaledep:state";
export const PRESALE_DEPOSITS_PATH = "/api/deposits?all=1";
export const MAX_LINES = 30;
const MAX_SEEN_IDS = 250;

const fmtU = (n) => Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });
const isVoidStatus = (s) => /作废|撤销|取消|void|cancel|refund/i.test(String(s || ""));

function itemKey(it) {
  const raw = it?.id ?? it?.orderId ?? it?.order_id ?? "";
  const s = String(raw).trim();
  if (s) return s;
  const addr = String(it?.address || "").trim().toLowerCase();
  const time = String(it?.time || "").trim();
  const amt = String(it?.amountUsd ?? it?.amount_usd ?? "").trim();
  return `${addr}|${time}|${amt}`;
}

function numericIdOf(it) {
  const raw = String(it?.id ?? it?.order_id ?? "").trim();
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  const oid = String(it?.orderId ?? "").trim();
  const m = oid.match(/^DEP-(\d+)$/i);
  if (m) {
    const n = Number(m[1]);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  return 0;
}

function validItems(feed) {
  const raw = Array.isArray(feed?.items) ? feed.items : [];
  const out = [];
  for (const it of raw) {
    if (!it || isVoidStatus(it.status)) continue;
    const amt = Number(it.amountUsd ?? it.amount_usd ?? 0);
    if (!Number.isFinite(amt) || amt <= 0) continue;
    const addr = String(it.address || "").trim();
    if (!addr) continue;
    out.push({
      key: itemKey(it),
      numId: numericIdOf(it),
      orderId: String(it.orderId || it.id || "").trim(),
      address: addr,
      amount: amt,
      time: String(it.time || it.date || "").trim(),
      source: String(it.source || "理财").trim() || "理财",
    });
  }
  return out;
}

function sortOldestFirst(items) {
  return [...items].sort((a, b) => {
    if (a.time && b.time && a.time !== b.time) return a.time.localeCompare(b.time);
    if (a.numId > 0 && b.numId > 0 && a.numId !== b.numId) return a.numId - b.numId;
    return a.key.localeCompare(b.key);
  });
}

function shortBjTime(raw) {
  const s = String(raw || "").trim();
  // "2026-12-24 21:30:00" -> "12-24 21:30"
  const m = s.match(/^\d{4}-(\d{2}-\d{2})[ T](\d{2}:\d{2})/);
  if (m) return `${m[1]} ${m[2]}`;
  return s || "—";
}

function computeNextState(prevState, allValid) {
  let lastNumId = Number(prevState?.lastNumId || 0) || 0;
  const seenSet = new Set(Array.isArray(prevState?.seenIds) ? prevState.seenIds : []);
  for (const it of allValid) {
    if (it.numId > lastNumId) lastNumId = it.numId;
    seenSet.add(it.key);
  }
  const seenIds = [...seenSet].slice(-MAX_SEEN_IDS);
  return { lastNumId, seenIds, at: Date.now() };
}

export function newPresaleDeposits(feed, state) {
  const all = validItems(feed);
  const lastNumId = Number(state?.lastNumId || 0) || 0;
  const seenSet = new Set(Array.isArray(state?.seenIds) ? state.seenIds : []);
  const fresh = all.filter((it) => {
    if (seenSet.has(it.key)) return false;
    if (it.numId > 0 && lastNumId > 0 && it.numId <= lastNumId) return false;
    return true;
  });
  return { all, fresh: sortOldestFirst(fresh) };
}

export function renderPresaleDeposits(fresh, { updatedAt } = {}) {
  const total = fresh.reduce((s, t) => s + t.amount, 0);
  const bySource = {};
  for (const t of fresh) {
    const k = t.source || "理财";
    const x = (bySource[k] ??= { n: 0, u: 0 });
    x.n++;
    x.u += t.amount;
  }
  const head = `预售理财入金通知：新增 ${fresh.length} 笔，合计 ${fmtU(total)} U`;
  const kinds = Object.entries(bySource).map(([k, x]) => `${k} ${x.n} 笔 ${fmtU(x.u)} U`).join("；");
  const shown = fresh.slice(-MAX_LINES);
  const lines = shown.map((t) => {
    const idTag = t.orderId ? `｜${t.orderId}` : "";
    return `北京 ${shortBjTime(t.time)}｜${t.source}｜${fmtU(t.amount)} U｜${t.address}${idTag}`;
  });
  const hidden = fresh.length - shown.length;
  return [
    head,
    kinds,
    "",
    ...lines,
    hidden > 0 ? `（更早的 ${hidden} 笔没有逐条列出，已算进上面的合计）` : "",
    updatedAt ? `数据时间：北京 ${shortBjTime(updatedAt)}` : "",
  ].filter((l, i) => l !== "" || i === 2).join("\n");
}

/**
 * deps: { lock: {get,put}, fetchFeed(), send(text) }
 * Never throws; advances state ONLY after send succeeds so failed deliveries retry.
 */
export async function runPresaleDepositWatch(deps) {
  let feed;
  try {
    feed = await deps.fetchFeed();
  } catch (e) {
    return { error: "fetch-failed", detail: String((e && e.message) || e).slice(0, 120) };
  }
  if (!feed || !Array.isArray(feed.items)) {
    return { skipped: "empty-feed" };
  }
  const all = validItems(feed);
  let state = null;
  try {
    state = JSON.parse((await deps.lock.get(PRESALE_STATE_KEY)) || "null");
  } catch {
    state = null;
  }
  if (!state || (!Array.isArray(state.seenIds) && !Number.isFinite(Number(state.lastNumId)))) {
    const initState = { ...computeNextState(null, all), init: true };
    await deps.lock.put(PRESALE_STATE_KEY, JSON.stringify(initState));
    return { skipped: "initialized", count: all.length, lastNumId: initState.lastNumId };
  }
  const { fresh } = newPresaleDeposits(feed, state);
  if (!fresh.length) return { skipped: "no-new" };
  const r = await deps.send(renderPresaleDeposits(fresh, { updatedAt: feed.updatedAt }));
  if (!r?.ok) return { error: "send-failed", detail: r?.description || r?.skipped };
  const nextState = computeNextState(state, all);
  await deps.lock.put(PRESALE_STATE_KEY, JSON.stringify(nextState));
  return { sent: true, count: fresh.length, lastNumId: nextState.lastNumId };
}

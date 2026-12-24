// Official TP daily report: Cloudflare cron at 16:00 UTC (Beijing 00:00).
// Renders the locked plain-text layout and sendMessage to the host chat.
// Owner-only does not apply to cron. Never log tokens. sendMessage only.
import {
  render as renderLocked,
  reportDateFromScheduledTime,
} from "./locked-layout.mjs";
import { presaleConfig } from "./presale-client.mjs";

export { renderLocked, reportDateFromScheduledTime };

export const SENT_KEY_PREFIX = "report:sent:";
export const DEFAULT_CHAT_ID = "6911005579";
export const DEFAULT_DASHBOARD = "https://tp-dashboard-aeg.pages.dev";
const FORBIDDEN_TG = /\/(getUpdates|setWebhook|deleteWebhook)\b/i;

export function sentKey(date) {
  return SENT_KEY_PREFIX + date;
}

export function memoryLock(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    async get(key) {
      return map.has(key) ? map.get(key) : null;
    },
    async put(key, value) {
      map.set(key, value);
    },
  };
}

export function kvLock(ns) {
  return {
    async get(key) {
      const v = await ns.get(key);
      return v == null ? null : v;
    },
    async put(key, value) {
      await ns.put(key, typeof value === "string" ? value : JSON.stringify(value));
    },
  };
}

/** Durable Object BotStore adapter. storeCall(path, body) => {value?} */
export function storeLock(storeCall) {
  return {
    async get(key) {
      const r = await storeCall("/report/lock/get", { key });
      return r?.value ?? null;
    },
    async put(key, value) {
      await storeCall("/report/lock/put", { key, value: typeof value === "string" ? value : JSON.stringify(value) });
    },
  };
}

export async function alreadySent(lock, date) {
  const v = await lock.get(sentKey(date));
  return v != null && v !== "";
}

export async function stampSent(lock, date, meta = {}) {
  const payload = typeof meta === "string" ? meta : JSON.stringify({ at: Date.now(), ...meta });
  await lock.put(sentKey(date), payload);
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
function numOrNull(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function fromTotal(cum = {}, day = {}) {
  const cumUsdt = num(cum.totalUsdt);
  const dayUsdt = num(day.totalUsdt);
  const cumWithdraw = num(cum.usdtOut ?? cum.usdtWithdrawn ?? cum.totalWithdraw);
  const dayWithdraw = num(day.usdtOut ?? day.usdtWithdrawn ?? day.totalWithdraw);
  const cumTp = num(cum.tpOut ?? cum.tpDelivered ?? cum.totalTp);
  const dayTp = num(day.tpOut ?? day.tpDelivered ?? day.totalTp);
  const pendingUsdt = numOrNull(cum.pendingUsdt ?? day.pendingUsdt);
  const pendingTp = numOrNull(cum.pendingTp ?? day.pendingTp);
  return {
    cumUsdt,
    dayUsdt,
    dayRegs: num(day.binds ?? day.totalRegs),
    cumRegs: num(cum.binds ?? cum.registered ?? cum.totalRegs),
    cumWithdraw,
    dayWithdraw,
    cumTp,
    dayTp,
    netDay: +(dayUsdt - dayWithdraw).toFixed(6),
    pendingUsdt,
    pendingTp,
    pendingUsdtCount: numOrNull(cum.pendingUsdtCount ?? day.pendingUsdtCount),
    pendingTpCount: numOrNull(cum.pendingTpCount ?? day.pendingTpCount),
    lockedTpGift: numOrNull(cum.lockedTpGift ?? day.lockedTpGift),
    foundationUsdt: numOrNull(cum.foundationUsdt ?? day.foundationUsdt),
    subPeople: numOrNull(cum.subscribers ?? cum.subPeople),
    subCount: numOrNull(cum.subCount),
    subUsdt: num(cum.subUsdt),
    nodeCount: numOrNull(cum.nodeCount),
    nodeUsdt: num(cum.nodeUsdt),
    daySubUsdt: num(day.subUsdt),
    dayNodeUsdt: num(day.nodeUsdt),
    withdrawCount: numOrNull(cum.usdtWithdrawnCount ?? cum.usdtOutCount ?? cum.withdrawCount),
    tpCount: numOrNull(cum.tpDeliveredCount ?? cum.tpOutCount ?? cum.tpCount),
    dayWithdrawCount: numOrNull(day.usdtWithdrawnCount ?? day.usdtOutCount ?? day.withdrawCount),
    dayTpCount: numOrNull(day.tpDeliveredCount ?? day.tpOutCount ?? day.tpCount),
    pendingUsdtDelta: numOrNull(day.pendingUsdtDelta ?? cum.pendingUsdtDelta),
    pendingTpDelta: numOrNull(day.pendingTpDelta ?? cum.pendingTpDelta),
  };
}

function fromSeg(live = {}, period = {}) {
  const dayUsdt = num(period.indepUsdt);
  const dayWithdraw = num(period.indepWithdraw);
  return {
    cumUsdt: num(live.indepUsdt),
    dayUsdt,
    cumRegs: num(live.indepRegs),
    dayRegs: num(period.indepRegs),
    cumWithdraw: num(live.indepWithdraw),
    dayWithdraw,
    cumTp: num(live.indepTp),
    dayTp: num(period.indepTp),
    netDay: +(dayUsdt - dayWithdraw).toFixed(6),
    pendingUsdt: numOrNull(live.pendingUsdt ?? live.indepPendingUsdt),
    pendingTp: numOrNull(live.pendingTp ?? live.indepPendingTp),
    // Region period.pending* is the day's change (pending today minus day start).
    pendingUsdtDelta: numOrNull(period.pendingUsdt ?? period.indepPendingUsdt),
    pendingTpDelta: numOrNull(period.pendingTp ?? period.indepPendingTp),
  };
}

const SEG_ORDER = [
  { id: "tp", name: "TP团队" },
  { id: "moore", name: "Moore团队" },
  { id: "company", name: "公司账号" },
];

export function buildModelFromSources({ date, preview = false, asOf = null, asOfBlock = null, cum, day, regions, presale = null } = {}) {
  const checksum = regions?.checksum || {};
  const periodChecksum = regions?.periodChecksum || {};
  const total = fromTotal(cum, day);
  if (checksum.totalUsdt != null && !preview) {
    total.cumUsdt = num(checksum.totalUsdt, total.cumUsdt);
    if (checksum.totalRegs != null) total.cumRegs = num(checksum.totalRegs, total.cumRegs);
    if (checksum.totalWithdraw != null) total.cumWithdraw = num(checksum.totalWithdraw, total.cumWithdraw);
    if (checksum.totalTp != null) total.cumTp = num(checksum.totalTp, total.cumTp);
  }
  if (periodChecksum.totalUsdt != null && !preview) {
    total.dayUsdt = num(periodChecksum.totalUsdt, total.dayUsdt);
    if (periodChecksum.totalRegs != null) total.dayRegs = num(periodChecksum.totalRegs, total.dayRegs);
    if (periodChecksum.totalWithdraw != null) total.dayWithdraw = num(periodChecksum.totalWithdraw, total.dayWithdraw);
    if (periodChecksum.totalTp != null) total.dayTp = num(periodChecksum.totalTp, total.dayTp);
    total.netDay = +(total.dayUsdt - total.dayWithdraw).toFixed(6);
  }
  if (total.pendingUsdt == null) total.pendingUsdt = numOrNull(checksum.pendingUsdt ?? checksum.totalPendingUsdt);
  if (total.pendingTp == null) total.pendingTp = numOrNull(checksum.pendingTp ?? checksum.totalPendingTp);
  const segs = SEG_ORDER.map((meta) => {
    const cur = (regions?.segments || []).find((s) => s.id === meta.id || s.name === meta.name);
    return {
      ...meta,
      name: cur?.name || meta.name,
      metrics: fromSeg(cur?.live || {}, cur?.period || {}),
    };
  });
  const outsideCum = regions?.outsideSum || {};
  return {
    date,
    preview: !!preview,
    asOf,
    asOfBlock,
    total,
    segs,
    outside: {
      cumUsdt: num(outsideCum.usdt ?? regions?.checksum?.outsideUsdt),
      dayUsdt: num(regions?.outsidePeriod?.usdt ?? regions?.periodChecksum?.outsideUsdt),
      cumRegs: num(outsideCum.regs ?? regions?.checksum?.outsideRegs),
      pendingUsdt: numOrNull(outsideCum.pendingUsdt ?? regions?.checksum?.outsidePendingUsdt),
      pendingTp: numOrNull(outsideCum.pendingTp ?? regions?.checksum?.outsidePendingTp),
    },
    presale: presale || null,
  };
}

/**
 * Fetches date-scoped presale/finance overview (Moore/TP/Company breakdown) from encrypted PRESALE_SOURCE_URL.
 * Fails closed to null if unconfigured or upstream fails; never logs URL/token.
 */
export async function fetchPresaleDailyOverview(env, date, fetchImpl) {
  const cfg = presaleConfig(env);
  if (!cfg || !date) return null;
  try {
    const f = fetchImpl || globalThis.fetch;
    const r = await f(`${cfg.url}/api/overview?date=${encodeURIComponent(date)}`, {
      method: "GET",
      headers: { Accept: "application/json", "X-Finance-Bot-Token": cfg.token },
      signal: AbortSignal.timeout(8_000),
      cf: { cacheTtl: 0 },
    });
    if (!r || !r.ok) return null;
    const j = await r.json().catch(() => null);
    const rep = j?.report;
    const totals = rep?.totals;
    if (!rep || !totals) return null;
    const rows = Array.isArray(rep.rows)
      ? rep.rows.map((row) => ({
          id: String(row?.id || ""),
          name: String(row?.name || row?.id || ""),
          excludeFromTotal: Boolean(row?.excludeFromTotal),
          cumUsd: num(row?.net?.linePerfUsd),
          dayUsd: num(row?.net?.rangeUsd),
          dayOrders: num(row?.net?.rangeOrders),
        }))
      : [];
    return {
      cumUsd: num(totals.effectiveTotalLineUsd),
      dayUsd: num(totals.effectiveTotalRangeUsd),
      dayOrders: num(totals.effectiveTotalRangeOrders),
      rows,
    };
  } catch {
    return null;
  }
}

async function getJson(base, path, { timeout = 15000 } = {}) {
  const url = String(base).replace(/\/+$/, "") + path;
  const r = await fetch(url, { headers: { "cache-control": "no-cache" }, signal: AbortSignal.timeout(timeout) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("http " + r.status + " " + path);
  const raw = await r.text();
  const trimmed = raw.trim();
  const ct = (r.headers.get("content-type") || "").toLowerCase();
  // Pages may serve the SPA HTML with 200 instead of 404 for a missing snap.
  if (!trimmed || trimmed.startsWith("<") || (ct.includes("text/html") && !trimmed.startsWith("{") && !trimmed.startsWith("["))) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Prefer a frozen snapshot for `date`; fall back to live summary+regions
 * only when todayBeijing.date is still that day.
 */
export async function fetchReportSources(base, date) {
  const [summary, regions, snap, snapRegions, botSnap] = await Promise.all([
    getJson(base, "/summary.json"),
    getJson(base, "/regions.json"),
    getJson(base, `/snapshots/${date}.json`),
    getJson(base, `/snapshots/${date}.regions.json`),
    getJson(base, `/bot/snap-${date}.json`),
  ]);
  return { summary, regions, snap, snapRegions, botSnap };
}

export function pickOfficialPack({ date, summary, regions, snap, snapRegions, botSnap }) {
  const frozen = snap || botSnap;
  const frozenRegions = snapRegions || (frozen && regions && summary?.todayBeijing?.date === date ? regions : null);
  if (frozen && frozenRegions && (frozen.date === date || !frozen.date)) {
    const cum = frozen.cumulative || {};
    const day = frozen.day || {};
    // Pending often lives on the regions checksum / live summary when the
    // older snap file predates TP-6; prefer snap fields, else regions, else summary if same day.
    const sameDay = summary?.todayBeijing?.date === date;
    const enrich = (obj) => ({
      ...obj,
      pendingUsdt: obj.pendingUsdt ?? frozenRegions.checksum?.pendingUsdt ?? (sameDay ? summary?.pendingUsdt : undefined),
      pendingTp: obj.pendingTp ?? frozenRegions.checksum?.pendingTp ?? (sameDay ? summary?.pendingTp : undefined),
      pendingUsdtCount: obj.pendingUsdtCount ?? (sameDay ? summary?.pendingUsdtCount : undefined),
      pendingTpCount: obj.pendingTpCount ?? (sameDay ? summary?.pendingTpCount : undefined),
      lockedTpGift: obj.lockedTpGift ?? (sameDay ? summary?.lockedTpGift : undefined),
      pendingUsdtDelta: obj.pendingUsdtDelta ?? (sameDay ? summary?.pendingUsdtDelta ?? summary?.todayBeijing?.pendingUsdtDelta : undefined),
      pendingTpDelta: obj.pendingTpDelta ?? (sameDay ? summary?.pendingTpDelta ?? summary?.todayBeijing?.pendingTpDelta : undefined),
      foundationUsdt: obj.foundationUsdt ?? cum.foundationUsdt ?? (sameDay ? summary?.foundationUsdt : undefined),
      subscribers: obj.subscribers ?? cum.subscribers ?? (sameDay ? summary?.subscribers : undefined),
      subUsdt: obj.subUsdt ?? cum.subUsdt,
      nodeCount: obj.nodeCount ?? cum.nodeCount,
      nodeUsdt: obj.nodeUsdt ?? cum.nodeUsdt,
      usdtWithdrawnCount: obj.usdtWithdrawnCount ?? obj.usdtOutCount ?? (sameDay ? summary?.usdtWithdrawnCount : undefined),
      tpDeliveredCount: obj.tpDeliveredCount ?? obj.tpOutCount ?? (sameDay ? summary?.tpDeliveredCount : undefined),
    });
    return {
      ok: true,
      source: snap ? "snapshot" : "bot-snap",
      modelInput: {
        date,
        preview: false,
        asOf: frozen.lastTime || frozen.frozenAt || (sameDay ? summary?.dataCutTime : null),
        asOfBlock: frozen.lastBlock || (sameDay ? summary?.dataCutBlock : null),
        cum: enrich(cum),
        day: enrich(day),
        regions: frozenRegions,
      },
    };
  }
  const today = summary?.todayBeijing;
  if (today && today.date === date && regions && summary) {
    return {
      ok: true,
      source: "live",
      modelInput: {
        date,
        preview: false,
        asOf: summary.dataCutTime || today.asOf,
        asOfBlock: summary.dataCutBlock || today.asOfBlock,
        cum: {
          totalUsdt: summary.totalUsdt,
          binds: summary.registered,
          registered: summary.registered,
          usdtOut: summary.usdtWithdrawn,
          usdtWithdrawn: summary.usdtWithdrawn,
          usdtWithdrawnCount: summary.usdtWithdrawnCount,
          tpOut: summary.tpDelivered,
          tpDelivered: summary.tpDelivered,
          tpDeliveredCount: summary.tpDeliveredCount,
          pendingUsdt: summary.pendingUsdt,
          pendingTp: summary.pendingTp,
          pendingUsdtCount: summary.pendingUsdtCount,
          pendingTpCount: summary.pendingTpCount,
          lockedTpGift: summary.lockedTpGift,
          pendingUsdtDelta: summary.pendingUsdtDelta ?? summary.todayBeijing?.pendingUsdtDelta,
          pendingTpDelta: summary.pendingTpDelta ?? summary.todayBeijing?.pendingTpDelta,
          foundationUsdt: summary.foundationUsdt,
          subscribers: summary.subscribers,
          subUsdt: summary.subUsdt,
          subCount: summary.subCount,
          nodeCount: summary.nodeCount,
          nodeUsdt: summary.nodeUsdt,
        },
        day: {
          totalUsdt: today.totalUsdt,
          binds: today.binds,
          usdtOut: today.usdtOut,
          usdtOutCount: today.usdtOutCount,
          tpOut: today.tpOut,
          tpOutCount: today.tpOutCount,
          pendingUsdt: today.pendingUsdt ?? summary.pendingUsdt,
          pendingTp: today.pendingTp ?? summary.pendingTp,
          pendingUsdtCount: today.pendingUsdtCount ?? summary.pendingUsdtCount,
          pendingTpCount: today.pendingTpCount ?? summary.pendingTpCount,
          lockedTpGift: today.lockedTpGift ?? summary.lockedTpGift,
          pendingUsdtDelta: today.pendingUsdtDelta ?? summary.pendingUsdtDelta,
          pendingTpDelta: today.pendingTpDelta ?? summary.pendingTpDelta,
          foundationUsdt: today.foundationUsdt,
          subUsdt: today.subUsdt,
          subCount: today.subCount,
          nodeCount: today.nodeCount,
          nodeUsdt: today.nodeUsdt,
        },
        regions,
      },
    };
  }
  return { ok: false, reason: "no-frozen-snapshot-and-live-day-mismatch", todayDate: today?.date || null };
}

export async function sendMessageOnly(token, chatId, text) {
  if (!token || !chatId) return { ok: false, skipped: "missing-credentials" };
  const url = "https://api.telegram.org/bot" + token + "/sendMessage";
  if (FORBIDDEN_TG.test(url) || !url.endsWith("/sendMessage")) {
    throw new Error("refusing to call a non-sendMessage Telegram endpoint");
  }
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok || body.ok === false) {
    return { ok: false, status: r.status, description: body.description || r.statusText };
  }
  return { ok: true };
}

function safeLog(...parts) {
  try {
    const s = parts.map((x) => (typeof x === "string" ? x : String(x))).join(" ");
    console.log(s.replace(/\d{8,12}:[A-Za-z0-9_-]{20,}/g, "[redacted]").replace(/Bearer\s+\S+/gi, "[redacted]"));
  } catch {}
}

/**
 * Cron entry. Returns { skipped|ok|error, ... } and never throws to the caller
 * after logging. Does not stamp the lock if send failed.
 */
function isFinalAttempt(event) {
  const cron = String(event?.cron || "");
  if (cron && cron !== "*/10 * * * *" && cron !== "*/2 * * * *") return cron === "20 16 * * *";
  if (event?.scheduledTime == null) return true; // 手动触发：不等待
  const d = new Date(Number(event.scheduledTime));
  return d.getUTCHours() !== 16 || d.getUTCMinutes() >= 20;
}

export async function runDailyReportCron(event, env, { lock, fetchSources, fetchPresale, send, forceDate, force } = {}) {
  const when = event?.scheduledTime != null ? Number(event.scheduledTime) : Date.now();
  const date = forceDate || reportDateFromScheduledTime(when);
  const store = lock || (env?.TP_REPORT_KV ? kvLock(env.TP_REPORT_KV) : null);
  if (!store) return { error: "no-lock", date };
  if (!force && await alreadySent(store, date)) {
    safeLog("daily-report skip already-sent", date);
    return { skipped: "already-sent", date };
  }
  const base = (env?.TP_DASHBOARD_URL || DEFAULT_DASHBOARD).replace(/\/+$/, "");
  let sources;
  try {
    sources = await (fetchSources || fetchReportSources)(base, date);
  } catch (e) {
    safeLog("daily-report fetch failed", date, String(e && e.message || e).slice(0, 120));
    return { error: "fetch-failed", date };
  }
  const pack = pickOfficialPack({ date, ...sources });
  // 00:00 时当天快照往往还没定格（约 00:01 才定格），实时数据只到上次刷新（可能漏掉 23:5x 的交易）。
  // 所以前两次尝试遇到实时数据就先不发，等 00:10 / 00:20 用定格快照发；最后一次才允许实时兜底。
  const finalAttempt = isFinalAttempt(event);
  if (pack.ok && pack.source === "live" && !finalAttempt) {
    safeLog("daily-report wait-for-snapshot", date);
    return { skipped: "waiting-for-snapshot", date };
  }
  if (!pack.ok) {
    safeLog("daily-report no data", date, pack.reason || "", pack.todayDate || "");
    return { skipped: pack.reason, date, todayDate: pack.todayDate };
  }
  const presale = await (fetchPresale ? fetchPresale(date) : fetchPresaleDailyOverview(env, date));
  const model = buildModelFromSources({ ...pack.modelInput, presale });
  const text = renderLocked(model);
  const token = env?.ENG_TG_BOT_TOKEN || env?.HOST_TG_BOT_TOKEN || env?.TP_TG_BOT_TOKEN || ""; // 截图机器人优先，未配置回退旧机器人防断
  const chatId = env?.ALLOWED_CHAT_ID || DEFAULT_CHAT_ID;
  const sendFn = send || sendMessageOnly;
  let sent;
  try {
    sent = await sendFn(token, chatId, text);
  } catch (e) {
    safeLog("daily-report send threw", date, String(e && e.message || e).slice(0, 120));
    return { error: "send-threw", date };
  }
  if (!sent?.ok) {
    safeLog("daily-report send failed", date, sent?.description || sent?.skipped || "");
    return { error: "send-failed", date, description: sent?.description || sent?.skipped };
  }
  await stampSent(store, date, { source: pack.source, asOf: model.asOf, asOfBlock: model.asOfBlock, chars: text.length });
  safeLog("daily-report sent", date, "chars", String(text.length), "source", pack.source);
  return { ok: true, date, source: pack.source, chars: text.length, text };
}

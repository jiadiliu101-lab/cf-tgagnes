// Daily settlement text push: Cloudflare cron at 16:00 UTC (Beijing 00:00), after the previous Beijing day is frozen.
// Retries at Beijing 00:03/00:05/00:06/00:10/00:20/00:30/00:40/00:50/01:10 if the snapshot is not ready yet
// (all carried by the existing */2 cron plus the 16:03/16:05 UTC dedicated crons; no new cron trigger).
// Sent lock prevents duplicates. Freezes/locks the previous Beijing day first, then sendMessage (text only).
// Never logs tokens.
import { sendMessageOnly, fetchPresaleDailyOverview } from "./tp-daily-report.mjs";
import { reportDateFromScheduledTime } from "./locked-layout.mjs";

export { reportDateFromScheduledTime, sendMessageOnly };

export const SETTLED_SENT_PREFIX = "settle:sent:";
export const DEFAULT_CHAT_ID = "6911005579";
export const DEFAULT_DASHBOARD = "https://tp-dashboard-aeg.pages.dev";
export const SETTLE_FIRST_DAY = "2026-11-27";
export const SETTLE_FIRST_PERIOD_END = "2026-11-30";
const PAYING_REGIONS = ["tp", "moore"];
export const REGION_ORDER = ["tp", "moore", "company"];
export const REGION_CN = { tp: "TP团队", moore: "Moore团队", company: "公司账号" };
const UA = "Mozilla/5.0 (compatible; TP-settle-cron/1.0)";

export function settleSentKey(date) {
  return SETTLED_SENT_PREFIX + date;
}

function safeLog(...parts) {
  try {
    const s = parts.map((x) => (typeof x === "string" ? x : String(x))).join(" ");
    console.log(s.replace(/\d{8,12}:[A-Za-z0-9_-]{20,}/g, "[redacted]").replace(/Bearer\s+\S+/gi, "[redacted]"));
  } catch {}
}

export function fmtAmt(n) {
  return Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function displayWidth(s) {
  let w = 0;
  for (const ch of String(s || "")) w += /[\u1100-\u115F\u2329\u232A\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(ch) ? 2 : 1;
  return w;
}

function padName(s, width) {
  const t = String(s || "");
  const n = Math.max(0, width - displayWidth(t));
  return t + " ".repeat(n);
}

export function referrerMapFromRows(rows) {
  const ref = new Map();
  for (const r of rows || []) {
    const a = String(r.address || "").toLowerCase();
    const p = String(r.referrer || "").toLowerCase();
    if (a && p) ref.set(a, p);
  }
  return ref;
}

function notedUpline(addr, notedSet, ref) {
  let x = ref.get(addr), g = 0;
  const seen = new Set();
  while (x && g++ < 20000 && !seen.has(x)) {
    if (notedSet.has(x)) return x;
    seen.add(x);
    x = ref.get(x);
  }
  return null;
}

/** Depth-first among noted addresses: upline first, downlines immediately below; siblings by selfTeam desc, then createdAt, then address. */
export function sortNotedTree(rows, ref) {
  const by = new Map();
  for (const r of rows || []) {
    const a = String(r.address || "").toLowerCase();
    if (a) by.set(a, { ...r, address: a });
  }
  const notedSet = new Set(by.keys());
  const children = {};
  const roots = [];
  for (const a of notedSet) {
    const p = notedUpline(a, notedSet, ref || new Map());
    if (p) (children[p] ??= []).push(a);
    else roots.push(a);
  }
  const cmp = (a, b) => {
    const ra = by.get(a), rb = by.get(b);
    const va = Number(ra && ra.selfTeam) || 0, vb = Number(rb && rb.selfTeam) || 0;
    if (vb !== va) return vb - va;
    const ca = Number(ra && ra.createdAt) || 0, cb = Number(rb && rb.createdAt) || 0;
    if (ca !== cb) return ca - cb;
    return a.localeCompare(b);
  };
  roots.sort(cmp);
  for (const k of Object.keys(children)) children[k].sort(cmp);
  const out = [], seen = new Set();
  const walk = (a, depth) => {
    if (seen.has(a)) return;
    seen.add(a);
    const row = by.get(a);
    if (row) { row.treeDepth = depth; out.push(row); }
    for (const c of children[a] || []) walk(c, depth + 1);
  };
  for (const a of roots) walk(a, 0);
  for (const r of by.values()) {
    if (!seen.has(r.address)) { r.treeDepth = 0; out.push(r); }
  }
  return out;
}

const ROOT_ADDR = "0x91af615af7eb28370b1e419cce75ab55f1094437";
const LOWER_RE = /^(?:二级|三级|l2|l3)(?![0-9a-z])/i;

/** 1 = 一级, 2/3 = 二级/三级 (same parsing as the dashboard's note-level.js); 0 = no note. */
export function noteLevel(raw) {
  const s = String(raw || "").trim();
  if (!s) return 0;
  const m = s.match(/^(二级|三级|l2|l3)(?![0-9a-z])/i);
  if (!m) return 1;
  const t = m[1].toLowerCase();
  return t === "三级" || t === "l3" ? 3 : 2;
}

/**
 * 公司只和一级结算：二级 / 三级的独立业绩、应结算并入推荐关系上最近的一级备注（同一团队），
 * 和看板「全部」页结算一致。根地址不算一级。合计不变。
 * notesNow: {addr: note} 当前备注（没有就用记录里的 note）。
 */
export function rollupToL1(rows, ref, notesNow) {
  const refMap = ref || new Map();
  const cur = notesNow || {};
  const noteOf = (a) => (a === ROOT_ADDR ? "" : String((cur[a] != null ? cur[a] : "") || ""));
  const by = new Map();
  for (const r of rows || []) {
    const a = String(r.address || "").toLowerCase();
    if (a) by.set(a, { ...r, address: a });
  }
  const levelOf = (r) => noteLevel(noteOf(r.address) || (r.address === ROOT_ADDR ? "" : r.note));
  const l1Above = (a) => {
    let x = refMap.get(a), g = 0;
    const seen = new Set();
    while (x && g++ < 20000 && !seen.has(x)) {
      const n = noteOf(x) || (by.has(x) && x !== ROOT_ADDR ? by.get(x).note : "");
      if (noteLevel(n) === 1) return x;
      seen.add(x);
      x = refMap.get(x);
    }
    return null;
  };
  const out = [];
  const merged = new Map();
  for (const r of by.values()) {
    if (levelOf(r) >= 2) {
      const top = l1Above(r.address);
      const t = top && by.get(top);
      if (t && t.region === r.region) { (merged.get(top) || merged.set(top, []).get(top)).push(r); continue; }
    }
    out.push(r);
  }
  for (const r of out) {
    const ch = merged.get(r.address);
    if (!ch) continue;
    r.indep = (Number(r.indep) || 0) + ch.reduce((s, x) => s + (Number(x.indep) || 0), 0);
    r.pay = Math.round(((Number(r.pay) || 0) + ch.reduce((s, x) => s + (Number(x.pay) || 0), 0)) * 100) / 100;
  }
  return out;
}

export function payingRows(rec, { ref } = {}) {
  const rows = ((rec && rec.rows) || []).filter((r) => PAYING_REGIONS.includes(r.region));
  if (ref && ref.size) return sortNotedTree(rows, ref);
  rows.sort((a, b) => (Number(b.selfTeam) || 0) - (Number(a.selfTeam) || 0) || (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0) || String(a.address || "").localeCompare(String(b.address || "")));
  return rows;
}

export function accumulatePaying(daysMap, { from = SETTLE_FIRST_DAY, to, ref } = {}) {
  const recs = Object.values(daysMap || {}).filter((r) => r && r.date && r.date >= from && (!to || r.date <= to));
  recs.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const by = new Map();
  let indep = 0, pay = 0;
  for (const rec of recs) {
    const t = (rec.totals && rec.totals.paying) || { indep: 0, pay: 0 };
    indep += Number(t.indep) || 0;
    pay += Number(t.pay) || 0;
    for (const r of rec.rows || []) {
      if (r.region !== "tp" && r.region !== "moore" && r.region !== "company") continue;
      const a = String(r.address || "").toLowerCase();
      if (!a) continue;
      const cur = by.get(a) || { address: a, note: "", region: r.region, indep: 0, pay: 0, selfTeam: 0, createdAt: 0 };
      cur.note = r.note || cur.note;
      cur.region = r.region || cur.region;
      cur.indep += Number(r.indep) || 0;
      cur.pay += Number(r.pay) || 0;
      if (r.selfTeam != null) cur.selfTeam = Number(r.selfTeam) || 0;
      if (r.createdAt) cur.createdAt = r.createdAt;
      by.set(a, cur);
    }
  }
  const rows = sortNotedTree([...by.values()], ref || new Map());
  const companyRows = rows.filter((r) => r.region === "company");
  const company = {
    indep: companyRows.reduce((s, r) => s + (Number(r.indep) || 0), 0),
    pay: 0,
  };
  return {
    from: recs[0] ? recs[0].date : from,
    to: recs.length ? recs[recs.length - 1].date : (to || from),
    rows,
    totals: { paying: { indep, pay }, company },
  };
}

function allSettleRows(rec, { ref, notesNow } = {}) {
  const rows = rollupToL1(((rec && rec.rows) || []).filter((r) => r.region === "tp" || r.region === "moore" || r.region === "company"), ref, notesNow);
  if (ref && ref.size) return sortNotedTree(rows, ref);
  rows.sort((a, b) => (Number(b.selfTeam) || 0) - (Number(a.selfTeam) || 0) || (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0) || String(a.address || "").localeCompare(String(b.address || "")));
  return rows;
}

function formatSettleBlock(title, sub, rec, ref, notesNow) {
  const rows = allSettleRows(rec, { ref, notesNow });
  const paying = rows.filter((r) => PAYING_REGIONS.includes(r.region));
  const tot = (rec && rec.totals && rec.totals.paying) || {
    indep: paying.reduce((s, r) => s + (Number(r.indep) || 0), 0),
    pay: paying.reduce((s, r) => s + (Number(r.pay) || 0), 0),
  };
  const labels = [];
  for (const r of rows) labels.push("L" + ((r.treeDepth || 0) + 1) + " " + (r.note || "") + (r.region === "company" ? " 不结算" : ""));
  const nameW = Math.max(4, ...labels.map(displayWidth), displayWidth("合计（应结算）"), displayWidth("公司账号小计"));
  const lines = [title];
  if (sub) lines.push(sub);
  lines.push("");
  if (!paying.length && !rows.some((r) => r.region === "company")) {
    lines.push("暂无应结算记录。");
  } else {
    for (const id of REGION_ORDER) {
      const rs = rows.filter((r) => r.region === id);
      if (!rs.length) continue;
      const nosettle = id === "company";
      lines.push("【" + REGION_CN[id] + (nosettle ? " · 不结算" : "") + "】");
      let indep = 0, pay = 0;
      for (const r of rs) {
        indep += Number(r.indep) || 0;
        if (!nosettle) pay += Number(r.pay) || 0;
        const label = "L" + ((r.treeDepth || 0) + 1) + " " + (r.note || "") + (nosettle ? " 不结算" : "");
        lines.push(padName(label, nameW) + "    独立业绩 " + fmtAmt(r.indep) + "    应结算 " + (nosettle ? "—" : fmtAmt(r.pay)));
      }
      lines.push(padName(REGION_CN[id] + "小计", nameW) + "    独立业绩 " + fmtAmt(indep) + "    应结算 " + (nosettle ? "—" : fmtAmt(pay)));
      lines.push("");
    }
    lines.push(padName("合计（应结算）", nameW) + "    独立业绩 " + fmtAmt(tot.indep) + "    应结算 " + fmtAmt(tot.pay));
  }
  return lines;
}

/**
 * 结算文字末尾的预售理财段：单独统计、不参与应结算。
 * presale 为 fetchPresaleDailyOverview 的结果（大区累计/当日）；null = 取不到，明说暂未取到；
 * 取到了但为 0 也明说 0，不省略。
 */
export function formatPresaleSettleLines(presale) {
  const lines = ["", "【预售理财 · 单独统计，不参与应结算】"];
  if (!presale) {
    lines.push("预售理财：暂未取到（单独统计，不参与应结算）");
    return lines;
  }
  lines.push("合计    累计 " + fmtAmt(presale.cumUsd) + " U    当日新增 " + fmtAmt(presale.dayUsd) + " U（" + (Number(presale.dayOrders) || 0) + " 笔）");
  for (const row of Array.isArray(presale.rows) ? presale.rows : []) {
    const label = row.excludeFromTotal ? row.name + "（不计入合计）" : row.name;
    lines.push(label + "    累计 " + fmtAmt(row.cumUsd) + " U    当日新增 " + fmtAmt(row.dayUsd) + " U（" + (Number(row.dayOrders) || 0) + " 笔）");
  }
  return lines;
}

/** Plain-text settlement box. Optional first line 「测试」 for a one-off test send. Optional cumulative section. */
export function formatSettleText(rec, { test = false, ref, cumulative, notesNow, presale = null } = {}) {
  const lines = [];
  if (test) lines.push("测试");
  lines.push(...formatSettleBlock(
    "TP 每日结算 · " + rec.date,
    "统计区间：北京时间 00:00:00 至 23:59:59（UTC+8），已定格；仅计绑定合约入金（1000U，含本人购买）",
    rec,
    ref,
    notesNow,
  ));
  if (cumulative) {
    const from = cumulative.from || SETTLE_FIRST_DAY;
    const to = cumulative.to || rec.date;
    lines.push("");
    lines.push(...formatSettleBlock(
      "累计结算 · " + from + " 至 " + to,
      "从结算首日 " + SETTLE_FIRST_DAY + " 起至当日的已定格合计（北京时间）；仅计绑定合约入金（1000U，含本人购买）",
      cumulative,
      ref,
      notesNow,
    ));
  }
  lines.push(...formatPresaleSettleLines(presale));
  return lines.join("\n");
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJson(url, opts = {}) {
  const r = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(opts.timeout || 20000),
    headers: { "user-agent": UA, accept: "application/json", ...(opts.headers || {}) },
    ...opts,
  });
  const text = await r.text();
  let body = {};
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 120) }; }
  return { ok: r.ok, status: r.status, body };
}

export async function snapshotHasDate(base, date) {
  const r = await fetchJson(base + "/snapshots/index.json");
  if (!r.ok) return false;
  return ((r.body && r.body.days) || []).some((d) => d && d.date === date);
}

export async function tickSettle(base) {
  return fetchJson(base + "/api/settle", {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": UA },
    body: JSON.stringify({ op: "tick" }),
  });
}

export async function loadSettleDay(base, date, token) {
  const r = await loadSettleRange(base, date, date, token);
  if (!r.ok) return { ok: false, status: r.status, rec: null };
  const rec = r.days && r.days[date] ? r.days[date] : null;
  return { ok: true, rec, pending: !!r.pending };
}

export async function loadSettleRange(base, from, to, token) {
  const r = await fetchJson(base + "/api/settle?from=" + encodeURIComponent(from) + "&to=" + encodeURIComponent(to), {
    headers: token ? { "X-Edit-Token": token, "user-agent": UA } : { "user-agent": UA },
  });
  if (!r.ok) return { ok: false, status: r.status, days: {} };
  const current = {};
  for (const [a, v] of Object.entries((r.body && r.body.current) || {})) current[String(a).toLowerCase()] = (v && v.note) || "";
  return { ok: true, days: (r.body && r.body.days) || {}, current, pending: !!(r.body && r.body.pending) };
}

/**
 * Wait until the frozen snapshot exists, then tick the settle lock, then return the day record.
 * Does not send. Returns { rec } or { error, reason }.
 */
export async function freezeThenLoad(date, env, { fetchSnapshot = snapshotHasDate, tick = tickSettle, load = loadSettleDay, sleepFn = sleep } = {}) {
  const base = (env?.TP_DASHBOARD_URL || DEFAULT_DASHBOARD).replace(/\/+$/, "");
  const token = env?.TP_NOTES_TOKEN || env?.NOTES_EDIT_TOKEN || "";
  let has = false;
  for (let i = 0; i < 8; i++) {
    try { has = await fetchSnapshot(base, date); } catch (e) {
      safeLog("settle-push snapshot check failed", date, String(e && e.message || e).slice(0, 120));
      has = false;
    }
    if (has) break;
    if (i < 7) await sleepFn(15000);
  }
  if (!has) return { error: "snapshot-not-frozen", date };

  let rec = null;
  for (let i = 0; i < 6; i++) {
    try { await tick(base); } catch (e) {
      safeLog("settle-push tick failed", date, String(e && e.message || e).slice(0, 80));
    }
    try {
      const got = await load(base, date, token);
      if (got.rec) { rec = got.rec; break; }
      if (got.status === 401) return { error: "unauthorized", date };
    } catch (e) {
      safeLog("settle-push load failed", date, String(e && e.message || e).slice(0, 80));
    }
    if (i < 5) await sleepFn(4000);
  }
  if (!rec) return { error: "settle-not-locked", date };
  return { rec, date };
}

export async function alreadySent(lock, date) {
  const v = await lock.get(settleSentKey(date));
  return v != null && v !== "";
}

export async function stampSent(lock, date, meta = {}) {
  await lock.put(settleSentKey(date), JSON.stringify({ at: Date.now(), ...meta }));
}

/**
 * Cron entry. Freeze first, then push text. Never throws to the caller.
 * Does not stamp the lock if send failed, so retry crons can try again.
 */
export async function loadReferrerMap(date, env, { fetchSnap } = {}) {
  const base = (env?.TP_DASHBOARD_URL || DEFAULT_DASHBOARD).replace(/\/+$/, "");
  const fetchFn = fetchSnap || (async (url) => {
    const r = await fetchJson(url);
    if (!r.ok) throw new Error("http " + r.status);
    return r.body;
  });
  let j = null;
  try { j = await fetchFn(base + "/snapshots/" + date + ".core.json"); } catch {}
  if (!j || !Array.isArray(j.rows)) {
    try { j = await fetchFn(base + "/snapshots/" + date + ".json"); } catch {}
  }
  return referrerMapFromRows(j && j.rows);
}

export async function runSettlePushCron(event, env, { lock, freeze, send, test = false, referrerMap, cumulative, loadRange, notesNow, fetchPresale } = {}) {
  const when = event?.scheduledTime != null ? Number(event.scheduledTime) : Date.now();
  const date = reportDateFromScheduledTime(when);
  if (!lock) return { error: "no-lock", date };
  if (!test && await alreadySent(lock, date)) {
    safeLog("settle-push skip already-sent", date);
    return { skipped: "already-sent", date };
  }
  const frozen = await (freeze || freezeThenLoad)(date, env);
  if (!frozen?.rec) {
    safeLog("settle-push not ready", date, frozen?.error || "unknown");
    return { skipped: frozen?.error || "not-ready", date };
  }
  let ref = referrerMap;
  if (ref === undefined) {
    try { ref = await loadReferrerMap(date, env); } catch (e) {
      safeLog("settle-push referrer map failed", date, String(e && e.message || e).slice(0, 80));
    }
  }
  let cum = cumulative;
  let notes = notesNow;
  if (cum === undefined) {
    try {
      const base = (env?.TP_DASHBOARD_URL || DEFAULT_DASHBOARD).replace(/\/+$/, "");
      const token = env?.TP_NOTES_TOKEN || env?.NOTES_EDIT_TOKEN || "";
      const loadFn = loadRange || loadSettleRange;
      const loaded = await loadFn(base, SETTLE_FIRST_DAY, date, token);
      if (notes === undefined && loaded.current) notes = loaded.current;
      const days = { ...(loaded.days || {}) };
      if (frozen.rec) days[date] = days[date] || frozen.rec;
      cum = accumulatePaying(days, { from: SETTLE_FIRST_DAY, to: date, ref });
    } catch (e) {
      safeLog("settle-push cumulative failed", date, String(e && e.message || e).slice(0, 80));
      cum = null;
    }
  }
  // 预售理财按结算日取大区累计/当日，单独附在末尾；取不到不阻断结算发送，文字里明说暂未取到。
  let presale = null;
  try {
    presale = await (fetchPresale ? fetchPresale(date) : fetchPresaleDailyOverview(env, date));
  } catch (e) {
    safeLog("settle-push presale failed", date, String(e && e.message || e).slice(0, 80));
    presale = null;
  }
  const text = formatSettleText(frozen.rec, { test, ref, cumulative: cum || undefined, notesNow: notes, presale });
  const token = env?.ENG_TG_BOT_TOKEN || env?.HOST_TG_BOT_TOKEN || env?.TP_TG_BOT_TOKEN || ""; // 截图机器人优先（与内部汇总/余额报警/求购补充同路由），未配置回退旧机器人防断
  const chatId = env?.ALLOWED_CHAT_ID || DEFAULT_CHAT_ID;
  const sendFn = send || sendMessageOnly;
  let sent;
  try {
    sent = await sendFn(token, chatId, text);
  } catch (e) {
    safeLog("settle-push send threw", date, String(e && e.message || e).slice(0, 120));
    return { error: "send-threw", date };
  }
  if (!sent?.ok) {
    safeLog("settle-push send failed", date, sent?.description || sent?.skipped || "");
    return { error: "send-failed", date, description: sent?.description || sent?.skipped };
  }
  if (!test) await stampSent(lock, date, { chars: text.length });
  safeLog("settle-push sent", date, "chars", String(text.length), test ? "test" : "ok");
  return { ok: true, date, chars: text.length, text };
}

// 日报 / 结算文字共用同一组尝试时点（北京时间）：00:00 / 00:03 / 00:05 / 00:06 / 00:10 / 00:20 /
// 00:30 / 00:40 / 00:50 / 01:10。00:03、00:05 是专用 cron，其余由每 2 分钟 cron（*/2）带上，
// 不新增 cron 触发器。00:30 起的延长重试是因为定格连续两晚晚于 00:20（2026-12-31、2027-01-01），
// 旧版 00:20 后无人再试，内部汇总 / 结算文字整套漏发、截图等已发标记超时乱序。
// 已发送锁（report:sent:<date> / settle:sent:<date>）防重复：正常夜 00:03 前后发完，后面几次只查锁跳过。
// 日报实时兜底口径不变：00:20 前只用定格快照，00:20 起（isFinalAttempt）快照仍没有才退回实时数据；
// 结算文字没有实时兜底，定格快照没出就不发，等下一次重试。顺序不变：内部汇总先、结算文字后（src/index.js 串行）。
const DAILY_WINDOW_UTC = { 16: [0, 3, 5, 6, 10, 20, 30, 40, 50], 17: [10] };
function isDailyWindowCron(event) {
  const cron = String(event?.cron || "");
  if (/^(0|3|5|6|10|20|30|40|50) 16 \* \* \*$/.test(cron) || cron === "10 17 * * *") return true;
  if (cron && cron !== "*/10 * * * *" && cron !== "*/2 * * * *") return false;
  const d = new Date(Number(event?.scheduledTime || Date.now()));
  return (DAILY_WINDOW_UTC[d.getUTCHours()] || []).includes(d.getUTCMinutes());
}

export function isSettleCron(event) {
  return isDailyWindowCron(event);
}

export function isDailyReportCron(event) {
  return isDailyWindowCron(event);
}

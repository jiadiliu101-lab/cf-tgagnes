// 按时间段查地址业绩（给 AI 业绩问答用）：数字只来自看板的定格快照，不让 AI 编数字。
//   某天 / 某几天新增 = 结束那天 24:00 的累计 − 开始前一天 24:00 的累计（/snapshots/<日期>.json 的 rows）
//   今天新增 = 最新地址文件（/bot/a/<地址>.json）− 昨天 24:00 的累计
// 快照文件约 1.5 MB，只在查询服务器（tpq-query）上读，不在 Worker 里读。

export const SNAP_FIRST = "2026-11-27"; // 第一份定格快照；每日新增最早从下一天起
export const MAX_DAYS = 31;
export const FIELDS = [
  "personalUsdt", "personalSubUsdt", "personalNodeUsdt", "personalNodeCount",
  "teamUsdt", "teamSubUsdt", "teamNodeUsdt", "teamNodeCount", "teamCount",
];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BJ_MS = 8 * 3600 * 1000;

export function bjDate(ms = Date.now()) {
  return new Date(ms + BJ_MS).toISOString().slice(0, 10);
}
export function shiftDate(d, n) {
  const t = Date.parse(d + "T00:00:00Z");
  return new Date(t + n * 86400000).toISOString().slice(0, 10);
}
export function dayCount(from, to) {
  return Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000) + 1;
}
export function validDate(d) {
  return typeof d === "string" && DATE_RE.test(d) && !Number.isNaN(Date.parse(d + "T00:00:00Z")) && shiftDate(d, 0) === d;
}

export function pick(row) {
  const o = {};
  for (const k of FIELDS) o[k] = Number((row && row[k]) || 0);
  if (row && row.teamSubUsdt == null && row.teamUsdt != null && row.teamNodeUsdt != null) o.teamSubUsdt = Number(row.teamUsdt) - Number(row.teamNodeUsdt);
  if (row && row.personalSubUsdt == null && row.personalUsdt != null && row.personalNodeUsdt != null) o.personalSubUsdt = Number(row.personalUsdt) - Number(row.personalNodeUsdt);
  return o;
}
export function diff(end, start) {
  const o = {};
  for (const k of FIELDS) o[k] = +((end[k] || 0) - (start[k] || 0)).toFixed(6);
  return o;
}

/**
 * 检查要查的时间段。返回 {ok:true, from, to, today} 或 {ok:false, reason}。
 * reason：bad-date / future / too-early / too-long
 */
export function checkRange(from, to, now = Date.now()) {
  const today = bjDate(now);
  if (!validDate(from) || !validDate(to)) return { ok: false, reason: "bad-date" };
  if (from > to) [from, to] = [to, from];
  if (to > today) return { ok: false, reason: "future", today };
  if (from <= SNAP_FIRST) return { ok: false, reason: "too-early", today };
  if (dayCount(from, to) > MAX_DAYS) return { ok: false, reason: "too-long", today };
  return { ok: true, from, to, today };
}

/** 快照行缓存：过去的日期不会再变，缓存久一点；只留需要的字段。 */
const snapCache = new Map();
const SNAP_CACHE_MAX = 12;
export function clearSnapCache() { snapCache.clear(); }

/** 读某天的定格快照，返回 Map(地址 → 字段)；没有这天的快照返回 null。 */
export async function snapRows(base, date, { fetchImpl, ttlMs = 6 * 3600 * 1000 } = {}) {
  const hit = snapCache.get(date);
  if (hit && Date.now() - hit.at < ttlMs) return hit.rows;
  const f = fetchImpl || globalThis.fetch;
  const r = await f(String(base).replace(/\/+$/, "") + "/snapshots/" + date + ".json", { headers: { accept: "application/json" } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("snapshot " + r.status);
  const t = await r.text();
  if (/^\s*</.test(t)) return null; // Pages 对缺失文件回 index.html
  const j = JSON.parse(t);
  if (!j || j.date !== date || !Array.isArray(j.rows)) return null;
  const rows = new Map();
  for (const row of j.rows) if (row && row.address) rows.set(String(row.address).toLowerCase(), pick(row));
  if (snapCache.size >= SNAP_CACHE_MAX) snapCache.delete(snapCache.keys().next().value);
  snapCache.set(date, { at: Date.now(), rows });
  return rows;
}

/**
 * 地址在 [from, to]（北京时间，含两端）的新增业绩。
 * deps: { base, getAddr(addr) → 最新地址文件, fetchImpl, now }
 * 返回 {ok:true, from, to, today, live, delta} 或 {ok:false, reason, date?}
 *   reason：bad-date / future / too-early / too-long / no-snap（那天还没定格）/ not-found
 */
export async function periodDelta(addr, from, to, deps) {
  addr = String(addr || "").toLowerCase();
  const rg = checkRange(from, to, deps.now);
  if (!rg.ok) return rg;
  ({ from, to } = rg);
  const startDate = shiftDate(from, -1);
  const opt = { fetchImpl: deps.fetchImpl };
  const live = to === rg.today;
  let end;
  if (live) {
    const rec = await deps.getAddr(addr);
    if (!rec) return { ok: false, reason: "not-found" };
    end = pick(rec);
  } else {
    const rows = await snapRows(deps.base, to, opt);
    if (!rows) return { ok: false, reason: "no-snap", date: to };
    end = rows.get(addr) || pick(null);
  }
  const startRows = await snapRows(deps.base, startDate, opt);
  if (!startRows) return { ok: false, reason: "no-snap", date: startDate };
  const start = startRows.get(addr) || pick(null);
  if (!live && !startRows.has(addr)) {
    const endRows = await snapRows(deps.base, to, opt);
    if (!endRows || !endRows.has(addr)) return { ok: false, reason: "not-found" };
  }
  return { ok: true, from, to, today: rg.today, live, delta: diff(end, start) };
}

const fmt = (n) => Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });
const fmtInt = (n) => Math.round(Number(n || 0)).toLocaleString("en-US");
const short = (a) => a.slice(0, 6) + "…" + a.slice(-4);

export function rangeLabel(from, to, today) {
  const yest = shiftDate(today, -1);
  const one = (d) => (d === today ? "今天 " + d : d === yest ? "昨天 " + d : d);
  if (from === to) return one(from) + (from === today ? "（北京时间 00:00 至看板最近一次更新）" : "（北京时间 00:00–24:00，定格数据）");
  return one(from) + " 至 " + one(to) + "（北京时间，共 " + dayCount(from, to) + " 天" + (to === today ? "，今天截至看板最近一次更新" : "，定格数据") + "）";
}

/** 固定格式的回复（中文；其他语言由调用方翻译）。 */
export function formatPeriod(addr, r) {
  const d = r.delta;
  const nodes = d.personalNodeCount + d.teamNodeCount;
  return [
    "📅 " + short(addr) + " · " + rangeLabel(r.from, r.to, r.today),
    "个人新增：" + fmt(d.personalUsdt) + " U（1000U股东 " + fmt(d.personalNodeUsdt) + " + 认购 " + fmt(d.personalSubUsdt) + "）",
    "伞下新增：" + fmt(d.teamUsdt) + " U（1000U股东 " + fmt(d.teamNodeUsdt) + " + 认购 " + fmt(d.teamSubUsdt) + "）",
    "新增股东：" + fmtInt(nodes) + " 个",
    "伞下新增注册：" + fmtInt(d.teamCount) + " 人",
  ].join("\n");
}

export function periodError(r) {
  switch (r && r.reason) {
    case "future": return "还没到这个日期，请换一个时间。";
    case "too-early": return "每日新增最早只能查 " + shiftDate(SNAP_FIRST, 1) + " 起；更早的只能看累计。";
    case "too-long": return "一次最多查 " + MAX_DAYS + " 天，请缩小时间范围。";
    case "no-snap": return r.date ? r.date + " 的日结数据还在生成，请稍后再试。" : "日结数据还在生成，请稍后再试。";
    case "bad-date": return "没看懂要查的日期，请写成例如「昨天」「12月3日」「12月1日到12月5日」。";
    default: return "查询失败，请稍后再试。";
  }
}

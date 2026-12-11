// 数据源健康（纯函数，方便测试）。数据源 = 看板生成的 meal.json（股东名单 sh + 推荐关系 up）。
// 规则（2026-12-12 任务书第六节）：
// - 数据正常：允许查询和写入。
// - 读取失败但缓存还没超过最大陈旧时间：照常使用，回复里标注缓存时间。
// - 数据超过最大陈旧时间、格式不对、股东数异常突降：只读（只能查询），涉及额度的写入一律拒绝。
// - 不允许旧缓存无限期当作有效股东数据：陈旧时间按数据自己的生成时间算，缓存再新也没用。

import { isAddr, bj } from "./rules.mjs";

// 看板只在链上有新数据时才重新发布 meal.json（夜里每小时最多一次），链上安静时 generatedAt 停几个小时是正常的。
// 所以分两道：数据生成时间超过 24 小时才算看板停了；读取看板连续失败超过 60 分钟（只能用缓存）也进入只读。
export const DEFAULT_MAX_STALE_MIN = 1440;
export const DEFAULT_MAX_FAIL_MIN = 60;
export const MAX_SH_DROP = 0.2; // 股东数比上次正常数据少 20% 以上，当作数据不完整

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** 数据生成时间（秒）。meal.json 的 generatedAt 可能是秒、毫秒或 ISO 字符串。 */
export function dataTime(data) {
  const g = data && data.generatedAt;
  if (num(g)) return g > 1e12 ? Math.floor(g / 1000) : g;
  if (typeof g === "string" && !Number.isNaN(Date.parse(g))) return Math.floor(Date.parse(g) / 1000);
  return null;
}

/** 格式检查：返回 { ok, problems, stats }。 */
export function validateData(data) {
  const problems = [];
  if (!data || typeof data !== "object") return { ok: false, problems: ["数据不是 JSON 对象"], stats: null };
  const sh = data.sh, up = data.up;
  if (!sh || typeof sh !== "object" || Array.isArray(sh)) problems.push("缺少股东名单 sh");
  if (up != null && (typeof up !== "object" || Array.isArray(up))) problems.push("推荐关系 up 格式不对");
  const shKeys = sh && typeof sh === "object" ? Object.keys(sh) : [];
  const upKeys = up && typeof up === "object" ? Object.keys(up) : [];
  if (sh && !shKeys.length) problems.push("股东名单是空的");
  const badSh = shKeys.filter((k) => !isAddr(k)).length;
  if (shKeys.length && badSh / shKeys.length > 0.01) problems.push(`股东名单里 ${badSh} 个不是合法地址`);
  if (up && shKeys.length && !upKeys.length) problems.push("推荐关系是空的");
  if (data.generatedAt != null && dataTime(data) == null) problems.push("生成时间 generatedAt 格式不对");
  return { ok: problems.length === 0, problems, stats: { sh: shKeys.length, up: upKeys.length, generatedAt: dataTime(data) } };
}

/**
 * 当前数据能不能用来写账本。
 * h = { now 秒, fetchedAt 秒（这份数据是什么时候成功读到的）, lastOkAt, failCount, lastError, fromCache, lastGood: {sh} , maxStaleMin }
 * 返回 { readable, writable, mode: ok|cache|readonly|down, reasons[], ageMin, notice（回复里加的一行，可空） }
 */
export function sourceState(data, h = {}) {
  const now = h.now || Math.floor(Date.now() / 1000);
  const maxStale = Number(h.maxStaleMin) > 0 ? Number(h.maxStaleMin) : DEFAULT_MAX_STALE_MIN;
  if (!data) return { readable: false, writable: false, mode: "down", reasons: ["读不到链上数据" + (h.lastError ? `（${h.lastError}）` : "")], ageMin: null, notice: "" };
  const reasons = [];
  const v = validateData(data);
  if (!v.ok) reasons.push("数据格式不对：" + v.problems.join("；"));
  const t = dataTime(data) || h.fetchedAt || null;
  const ageMin = t ? Math.max(0, Math.round((now - t) / 60)) : null;
  if (ageMin != null && ageMin > maxStale) reasons.push(`数据已经 ${ageMin} 分钟没更新（超过 ${maxStale} 分钟上限）`);
  const prev = h.lastGood && Number(h.lastGood.sh);
  if (v.stats && prev && v.stats.sh < prev * (1 - MAX_SH_DROP)) reasons.push(`股东数从 ${prev} 突降到 ${v.stats.sh}，数据可能不完整`);
  if (reasons.length) return { readable: true, writable: false, mode: "readonly", reasons, ageMin, notice: "⚠️ 数据源异常，只能查询：" + reasons.join("；") };
  const maxFail = Number(h.maxFailMin) > 0 ? Number(h.maxFailMin) : DEFAULT_MAX_FAIL_MIN;
  const lastOk = Number(h.lastOkAt) || Number(h.fetchedAt) || 0;
  if (h.fromCache && lastOk && (now - lastOk) / 60 > maxFail) {
    const m = Math.round((now - lastOk) / 60);
    const why = [`已经 ${m} 分钟读不到最新数据（超过 ${maxFail} 分钟上限，正在用缓存）`];
    return { readable: true, writable: false, mode: "readonly", reasons: why, ageMin, notice: "⚠️ 数据源异常，只能查询：" + why[0] };
  }
  if (h.fromCache) {
    const fails = h.failCount ? `最近 ${h.failCount} 次读取失败，` : "";
    return { readable: true, writable: true, mode: "cache", reasons: [], ageMin, notice: `⚠️ ${fails}正在用缓存数据（生成于 ${t ? bj(t) : "未知时间"}，${ageMin ?? "?"} 分钟前）` };
  }
  return { readable: true, writable: true, mode: "ok", reasons: [], ageMin, notice: t ? "" : "（数据里没有生成时间，无法判断新旧）" };
}

/** /shuju 的文字。 */
export function sourceReport(st, h = {}, stats = null) {
  const L = [`数据源状态：${{ ok: "正常", cache: "读取失败，用缓存", readonly: "只读（禁止写账本）", down: "不可用" }[st.mode] || st.mode}`];
  if (stats) L.push(`股东 ${stats.sh} 个 · 推荐关系 ${stats.up} 条 · 生成于 ${stats.generatedAt ? bj(stats.generatedAt) : "未知"}`);
  if (st.ageMin != null) L.push(`数据年龄：${st.ageMin} 分钟（上限 ${Number(h.maxStaleMin) > 0 ? h.maxStaleMin : DEFAULT_MAX_STALE_MIN} 分钟）`);
  if (h.lastOkAt) L.push(`最近一次成功读取：${bj(h.lastOkAt)}`);
  if (h.lastAttemptAt) L.push(`最近一次尝试：${bj(h.lastAttemptAt)}`);
  L.push(`连续失败次数：${h.failCount || 0}` + (h.lastError ? `（最近错误：${String(h.lastError).slice(0, 120)}）` : ""));
  for (const r of st.reasons) L.push("⚠️ " + r);
  L.push(st.writable ? "备注、升档、报销：可以写入" : "备注、升档、报销：暂停，只能查询");
  return L.join("\n");
}

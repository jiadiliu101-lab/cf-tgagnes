// Zero-leak server-side client for presale data source.
// Reads ONLY encrypted Worker env bindings: PRESALE_SOURCE_URL + PRESALE_SOURCE_TOKEN.
// Never hardcodes upstream domains/keys, never logs upstream URL/token/body, and fails closed to null.

export const PRESALE_TIMEOUT_MS = 5000;
const PRESALE_CACHE_TTL_MS = 60 * 1000;

let cache = { key: "", at: 0, data: null };
let inflight = null;

export function clearPresaleCache() {
  cache = { key: "", at: 0, data: null };
  inflight = null;
}

export function presaleConfig(env) {
  let url = String((env && env.PRESALE_SOURCE_URL) || "").trim();
  while (url.endsWith("/")) url = url.slice(0, -1);
  const token = String((env && env.PRESALE_SOURCE_TOKEN) || "").trim();
  if (!/^https:\/\//.test(url) || !token) return null;
  return { url, token };
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function fmtU(n) {
  return Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function fmtN(n) {
  return Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 0 });
}

function beijingToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function isVoidStatus(s) {
  return /作废|撤销|取消|void|cancel|refund/i.test(String(s || ""));
}

async function safeGetJson(fetchImpl, url, token, timeoutMs) {
  try {
    const r = await fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "X-Finance-Bot-Token": token,
      },
      cf: { cacheTtl: 0 },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r || !r.ok) return null;
    const j = await r.json();
    return j && typeof j === "object" ? j : null;
  } catch {
    return null;
  }
}

export function buildPresaleBundle(depositsJson, areasJson) {
  const todayStr = beijingToday();
  const byAddress = {};
  const ensure = (addr) => {
    const k = String(addr || "").trim().toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(k)) return null;
    if (!byAddress[k]) {
      byAddress[k] = {
        personal: 0,
        team: 0,
        line: 0,
        bigArea: 0,
        smallArea: 0,
        todayPersonal: 0,
        todayOrders: 0,
        orders: 0,
        directCount: 0,
        validDirectCount: 0,
        fanCount: 0,
        validFanCount: 0,
      };
    }
    return byAddress[k];
  };

  let depTotalUsd = 0;
  let depTotalOrders = 0;
  let depTodayUsd = 0;
  let depTodayOrders = 0;
  const addrSet = new Set();

  if (depositsJson && Array.isArray(depositsJson.items)) {
    for (const it of depositsJson.items) {
      if (!it || isVoidStatus(it.status)) continue;
      const amt = num(it.amountUsd ?? it.amount_usd);
      if (amt <= 0) continue;
      depTotalUsd += amt;
      depTotalOrders++;
      const row = ensure(it.address);
      if (row) {
        addrSet.add(String(it.address).toLowerCase());
        row.personal += amt;
        row.orders++;
      }
      const d = String(it.date || "").slice(0, 10) || String(it.time || "").slice(0, 10);
      if (d === todayStr) {
        depTodayUsd += amt;
        depTodayOrders++;
        if (row) {
          row.todayPersonal += amt;
          row.todayOrders++;
        }
      }
    }
  }

  const ds = (depositsJson && depositsJson.summary) || null;
  const as = (areasJson && areasJson.summary) || null;

  if (areasJson && Array.isArray(areasJson.items)) {
    for (const it of areasJson.items) {
      const row = ensure(it && it.address);
      if (!row) continue;
      row.personal = num(it.personal_invest_usd);
      row.team = num(it.team_perf_usd);
      row.line = num(it.line_perf_usd);
      row.bigArea = num(it.big_area_perf_usd);
      row.smallArea = num(it.small_area_perf_usd);
      row.directCount = num(it.direct_count);
      row.validDirectCount = num(it.valid_direct_count);
      row.fanCount = num(it.fan_count);
      row.validFanCount = num(it.valid_fan_count);
      if (row.personal > 0) addrSet.add(String(it.address).toLowerCase());
    }
  }

  const totalUsd = ds && ds.totalAmountUsd != null
    ? num(ds.totalAmountUsd)
    : as && as.total_real_invest_usd != null
      ? num(as.total_real_invest_usd)
      : depTotalUsd;
  const totalOrders = ds && ds.validOrders != null
    ? num(ds.validOrders)
    : as && as.total_real_orders != null
      ? num(as.total_real_orders)
      : depTotalOrders;
  const uniqueAddresses = ds && ds.uniqueAddresses != null ? num(ds.uniqueAddresses) : addrSet.size;
  const todayUsd = ds && ds.todayAmountUsd != null ? num(ds.todayAmountUsd) : depTodayUsd;
  const todayOrders = ds && ds.todayOrders != null ? num(ds.todayOrders) : depTodayOrders;

  return {
    updatedAt: (depositsJson && depositsJson.updatedAt) || (areasJson && areasJson.meta && areasJson.meta.generated_at) || null,
    summary: {
      totalUsd,
      totalOrders,
      uniqueAddresses,
      todayUsd,
      todayOrders,
      totalMembers: as ? num(as.total_members) : 0,
      perfMembers: as ? num(as.perf_members) : 0,
    },
    byAddress,
  };
}

/**
 * Fetches cached presale summary + per-address breakdown.
 * Returns null if unconfigured or both upstream calls fail (never throws, never leaks secrets).
 */
export async function fetchPresaleBundle(env, { fetchImpl, timeoutMs = PRESALE_TIMEOUT_MS, force = false } = {}) {
  const cfg = presaleConfig(env);
  if (!cfg) return null;

  const key = cfg.url;
  const useCache = !fetchImpl && !force;
  if (useCache && cache.data && cache.key === key && Date.now() - cache.at < PRESALE_CACHE_TTL_MS) {
    return cache.data;
  }
  if (useCache && inflight) return inflight;

  const f = fetchImpl || globalThis.fetch;
  const run = (async () => {
    const [depositsJson, areasJson] = await Promise.all([
      safeGetJson(f, `${cfg.url}/api/deposits?all=1`, cfg.token, timeoutMs),
      safeGetJson(f, `${cfg.url}/api/member-areas?page=1&size=500&only_with_perf=1&order_by=line_desc`, cfg.token, timeoutMs),
    ]);
    if (!depositsJson && !areasJson) return null;
    const bundle = buildPresaleBundle(depositsJson, areasJson);
    if (useCache) {
      cache = { key, at: Date.now(), data: bundle };
    }
    return bundle;
  })();

  if (useCache) {
    inflight = run;
    try {
      return await run;
    } finally {
      inflight = null;
    }
  }
  return run;
}

export function presaleForAddress(bundle, addr) {
  if (!bundle || !bundle.byAddress || !addr) return null;
  const row = bundle.byAddress[String(addr).toLowerCase()];
  if (!row) return null;
  if (row.personal <= 0 && row.team <= 0 && row.line <= 0 && row.todayPersonal <= 0) return null;
  return row;
}

/**
 * Extracts "个人入金：合计 X U" / "伞下入金：合计 Y U" from rendered card text (works for both local & remote cards).
 */
function parseCardTotal(text, re) {
  const m = String(text || "").match(re);
  if (!m) return null;
  const n = Number(String(m[1]).replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

/**
 * Pure formatter: appends 预售理财 & combined total lines to an address card when entry is non-zero.
 */
export function appendPresaleLines(text, entry, { isZh = true } = {}) {
  if (!text || !entry) return text;
  if (entry.personal <= 0 && entry.team <= 0 && entry.line <= 0 && entry.todayPersonal <= 0) {
    return text;
  }

  const extra = [];
  if (isZh) {
    let line = `预售理财：个人 ${fmtU(entry.personal)} U ｜ 伞下 ${fmtU(entry.team)} U`;
    if (entry.bigArea > 0 || entry.smallArea > 0) {
      line += ` ｜ 大区 ${fmtU(entry.bigArea)} U ｜ 小区 ${fmtU(entry.smallArea)} U`;
    }
    extra.push(line);
    if (entry.todayPersonal > 0) {
      extra.push(`今日预售理财：${fmtU(entry.todayPersonal)} U（${fmtN(entry.todayOrders)} 笔）`);
    }
    const basePersonal = parseCardTotal(text, /个人入金[：:]\s*合计\s*([\d.,]+)\s*U/);
    const baseTeam = parseCardTotal(text, /伞下入金[：:]\s*合计\s*([\d.,]+)\s*U/);
    if (basePersonal != null || baseTeam != null) {
      const parts = [];
      if (basePersonal != null) parts.push(`个人 ${fmtU(basePersonal + entry.personal)} U`);
      if (baseTeam != null) parts.push(`伞下 ${fmtU(baseTeam + entry.team)} U`);
      extra.push(`总业绩（含预售理财）：${parts.join(" ｜ ")}`);
    }
  } else {
    let line = `Presale: Personal ${fmtU(entry.personal)} U | Team ${fmtU(entry.team)} U`;
    if (entry.bigArea > 0 || entry.smallArea > 0) {
      line += ` | Big ${fmtU(entry.bigArea)} U | Small ${fmtU(entry.smallArea)} U`;
    }
    extra.push(line);
    if (entry.todayPersonal > 0) {
      extra.push(`Today presale: ${fmtU(entry.todayPersonal)} U (${fmtN(entry.todayOrders)})`);
    }
    const basePersonal = parseCardTotal(text, /Personal deposit[：:]\s*Total\s*([\d.,]+)\s*U/i);
    const baseTeam = parseCardTotal(text, /Team deposit[：:]\s*Total\s*([\d.,]+)\s*U/i);
    if (basePersonal != null || baseTeam != null) {
      const parts = [];
      if (basePersonal != null) parts.push(`Personal ${fmtU(basePersonal + entry.personal)} U`);
      if (baseTeam != null) parts.push(`Team ${fmtU(baseTeam + entry.team)} U`);
      extra.push(`Total (incl. presale): ${parts.join(" | ")}`);
    }
  }

  return `${text}\n${extra.join("\n")}`;
}

export async function appendPresaleToCard(env, addr, text, opts = {}) {
  const bundle = await fetchPresaleBundle(env, opts);
  if (!bundle) return text;
  const entry = presaleForAddress(bundle, addr);
  if (!entry) return text;
  return appendPresaleLines(text, entry, { isZh: opts.isZh !== false });
}

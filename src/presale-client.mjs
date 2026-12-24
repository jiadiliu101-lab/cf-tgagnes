// Zero-leak server-side client for presale data source.
// Reads ONLY encrypted Worker env bindings: PRESALE_SOURCE_URL + PRESALE_SOURCE_TOKEN.
// Never hardcodes upstream domains/keys, never logs upstream URL/token/body, and fails closed to null.

export const PRESALE_TIMEOUT_MS = 5000;
const PRESALE_CACHE_TTL_MS = 60 * 1000;
const DEFAULT_DASH_BASE = "https://tp-dashboard-aeg.pages.dev";

let cache = { key: "", at: 0, data: null };
let inflight = null;
let spineCache = { key: "", at: 0, data: null };
let spineInflight = null;

export function clearPresaleCache() {
  cache = { key: "", at: 0, data: null };
  inflight = null;
  spineCache = { key: "", at: 0, data: null };
  spineInflight = null;
}

export function presaleConfig(env) {
  let url = String((env && env.PRESALE_SOURCE_URL) || "").trim();
  while (url.endsWith("/")) url = url.slice(0, -1);
  const token = String((env && env.PRESALE_SOURCE_TOKEN) || "").trim();
  if (!/^https:\/\//.test(url) || !token) return null;
  return { url, token };
}

function dashBase(env) {
  let url = String((env && env.TP_DASHBOARD_URL) || DEFAULT_DASH_BASE).trim();
  while (url.endsWith("/")) url = url.slice(0, -1);
  return url || DEFAULT_DASH_BASE;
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

const LOWER_LABEL_RE = /^(?:二级|三级|l2|l3)(?![0-9a-z])/i;
function isLevel1NoteText(raw) {
  const s = String(raw || "").trim();
  return !!s && !LOWER_LABEL_RE.test(s);
}

async function safeGetJson(fetchImpl, url, headers, timeoutMs) {
  try {
    const r = await fetchImpl(url, {
      method: "GET",
      headers,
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

export function buildRegionsSpine(regionsJson) {
  if (!regionsJson || !Array.isArray(regionsJson.rows)) return null;
  const byAddr = new Map();
  const byId = new Map();
  for (const r of regionsJson.rows) {
    if (!r) continue;
    const a = String(r.addressLc || r.address || "").trim().toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(a)) continue;
    const entry = {
      id: r.id,
      addressLc: a,
      nextId: r.nextId != null ? r.nextId : null,
      nextUnder: r.nextUnder === true,
      segmentId: String(r.segmentId || ""),
    };
    byAddr.set(a, entry);
    if (entry.id != null) byId.set(entry.id, entry);
  }
  return { byAddr, byId };
}

export async function fetchRegionsSpine(env, { fetchImpl, timeoutMs = PRESALE_TIMEOUT_MS, force = false } = {}) {
  const key = dashBase(env);
  const useCache = !fetchImpl && !force;
  if (useCache && spineCache.data && spineCache.key === key && Date.now() - spineCache.at < PRESALE_CACHE_TTL_MS) {
    return spineCache.data;
  }
  if (useCache && spineInflight) return spineInflight;

  const f = fetchImpl || globalThis.fetch;
  const run = (async () => {
    const j = await safeGetJson(f, `${key}/regions.json`, { Accept: "application/json" }, timeoutMs);
    const spine = buildRegionsSpine(j);
    if (spine && useCache) {
      spineCache = { key, at: Date.now(), data: spine };
    }
    return spine;
  })();

  if (useCache) {
    spineInflight = run;
    try {
      return await run;
    } finally {
      spineInflight = null;
    }
  }
  return run;
}

export function buildPresaleBundle(depositsJson, areasJson) {
  const complete = !!(depositsJson && areasJson);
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
    // complete=false 表示 deposits 或 member-areas 有一边没取到：
    // 此时不能把缺失当成 0，卡片应显示「暂未取到」。
    complete,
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
  const authHeaders = { Accept: "application/json", "X-Finance-Bot-Token": cfg.token };
  // member-areas 必须分页拉全：只拉第一页时，排在 500 名之后的地址会被误报成预售理财 0。
  // 任一页取不到就整边判失败（complete=false），宁可显示「暂未取到」也不报假 0。
  const fetchMemberAreas = async () => {
    const size = 500;
    const items = [];
    let first = null;
    for (let page = 1; page <= 20; page++) {
      const j = await safeGetJson(
        f,
        `${cfg.url}/api/member-areas?page=${page}&size=${size}&only_with_perf=1&order_by=line_desc`,
        authHeaders,
        timeoutMs,
      );
      if (!j || !Array.isArray(j.items)) return null;
      if (!first) first = j;
      items.push(...j.items);
      const total = num(j.total ?? (j.meta && j.meta.total) ?? (j.summary && j.summary.perf_members));
      if (total > 0 && items.length >= total) break;
      if (j.has_next === false || j.hasNext === false) break;
      const pageSize = num(j.size ?? (j.meta && j.meta.size) ?? j.per_page) || size;
      if (j.items.length < pageSize && j.has_next !== true && j.hasNext !== true) break;
      if (page === 20) return null; // 超过 10000 条仍没拉完：不完整，判取不到
    }
    return { ...first, items };
  };
  const run = (async () => {
    const [depositsJson, areasJson] = await Promise.all([
      safeGetJson(f, `${cfg.url}/api/deposits?all=1`, authHeaders, timeoutMs),
      fetchMemberAreas(),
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

/**
 * Resolves presale entry for a single address:
 * - Level-1 spine address (in regions.json): returns INDEPENDENT presale performance
 *   (ownLine - nextUnderLine), NEVER raw umbrella presale.
 * - Fail-safe: if spine is unavailable and note indicates level-1, returns null (never leaks raw umbrella).
 * - Other addresses (level-2/3 or unlabelled): returns normal umbrella presale performance.
 */
// Finance tree spine next-node overrides (on-chain regions.json remains unchanged).
// Reflects the live finance tree order: #102..#112 -> #115 -> #113 -> #114 -> #116..#199 -> #2..#101 -> #200..#222.
export const FINANCE_SPINE_NEXT_OVERRIDES = {
  "0x1e4240c57aa8da2453e5bbe314b22c6798c2471d": "0xd6eb73ea5441b7a165f8f7c6738ae78511d9571c", // #112 -> #115
  "0xd6eb73ea5441b7a165f8f7c6738ae78511d9571c": "0x0c377d45f27bc6a9ee8b6a3f0910b8663492efe7", // #115 -> #113
  "0xe00f27afee0b4a50db4ddb7487daaf725511d83f": "0xfb1a702b091e6f6e32ce0ce11e27e259f513c9c6", // #114 -> #116
  "0x6f2cb2da15ab31f4bc2c63e98dda74814553f91b": "0xdcb6c3a85751c2ae9b591beda577d0340d077652", // #199 -> #2
  "0xac4528655611f062cd0f36fd2e456a776a9dcac2": "0x222779ee8eb3ec00ff8be3dbd0ba5d092a1e21ec", // #101 -> #200
};

export function presaleForAddress(bundle, addr, { spine = null, note = "" } = {}) {
  if (!bundle || !bundle.byAddress || !addr) return null;
  const a = String(addr).toLowerCase();
  const row = bundle.byAddress[a] || null;
  const sRow = spine && spine.byAddr ? spine.byAddr.get(a) : null;

  if (sRow) {
    if (!row || (row.personal <= 0 && row.team <= 0 && row.line <= 0 && row.todayPersonal <= 0)) {
      return null;
    }
    const ownLine = num(row.line || (row.personal + row.team));
    let nextLine = 0;
    const ovNext = FINANCE_SPINE_NEXT_OVERRIDES[a];
    if (ovNext) {
      const nxtEntry = bundle.byAddress[ovNext];
      if (nxtEntry) nextLine = num(nxtEntry.line || (nxtEntry.personal + nxtEntry.team));
    } else if (sRow.nextUnder && sRow.nextId != null && spine.byId) {
      const nxt = spine.byId.get(sRow.nextId);
      const nxtEntry = nxt && bundle.byAddress[nxt.addressLc];
      if (nxtEntry) {
        nextLine = num(nxtEntry.line || (nxtEntry.personal + nxtEntry.team));
      }
    }
    const indepLine = Math.max(0, +(ownLine - nextLine).toFixed(4));
    const indepTeam = Math.max(0, +(indepLine - row.personal).toFixed(4));
    return {
      isLevel1: true,
      personal: row.personal,
      indepLine,
      indepTeam,
      nextLine,
      todayPersonal: row.todayPersonal,
      todayOrders: row.todayOrders,
      orders: row.orders,
    };
  }

  // Fail closed if spine could not load but caller tells us this address is a level-1 address.
  if (!spine && isLevel1NoteText(note)) return null;

  if (!row) return null;
  if (row.personal <= 0 && row.team <= 0 && row.line <= 0 && row.todayPersonal <= 0) return null;
  return { isLevel1: false, ...row };
}

export async function resolvePresaleForAddress(env, addr, opts = {}) {
  if (!presaleConfig(env)) return null;
  const [bundle, spine] = await Promise.all([
    fetchPresaleBundle(env, opts),
    fetchRegionsSpine(env, opts).catch(() => null),
  ]);
  if (!bundle) return null;
  return presaleForAddress(bundle, addr, { spine, note: opts.note || "" });
}

/**
 * 状态版解析，区分三种情况（客服 / 播报卡片用）：
 * - { status: "ok", entry }：取到了且大于 0
 * - { status: "zero", isLevel1 }：数据源完整取到了，这个地址确实是 0
 * - { status: "unavailable" }：未配置 / 取不到 / 数据不完整，不能当成 0
 */
export async function resolvePresaleState(env, addr, opts = {}) {
  if (!presaleConfig(env)) return { status: "unavailable" };
  const [bundle, spine] = await Promise.all([
    fetchPresaleBundle(env, opts),
    fetchRegionsSpine(env, opts).catch(() => null),
  ]);
  if (!bundle || bundle.complete === false) return { status: "unavailable" };
  const entry = presaleForAddress(bundle, addr, { spine, note: opts.note || "" });
  if (entry) return { status: "ok", entry };
  // 一级地址但 spine 没取到：分不清独立口径，宁可说暂未取到，也不报伞下数或假 0。
  if (!spine && isLevel1NoteText(opts.note)) return { status: "unavailable" };
  const a = String(addr || "").toLowerCase();
  return { status: "zero", isLevel1: !!(spine && spine.byAddr && spine.byAddr.has(a)) };
}

/**
 * Pure formatter:
 * - Level-1 address (entry.isLevel1 === true): prints INDEPENDENT presale ONLY (never raw umbrella).
 * - Other addresses: prints standalone umbrella presale (NEVER merged into on-chain totals).
 * - entry 为 { status: "zero" } 时明说 0 U；{ status: "unavailable" } 时明说暂未取到。
 * - 今日预售理财也始终明说，为 0 显示 0 U（0 笔）。
 */
export function appendPresaleLines(text, entry, { isZh = true } = {}) {
  if (!text || !entry) return text;
  const extra = [];

  if (entry.status === "unavailable") {
    extra.push(isZh ? "预售理财：暂未取到（单独统计，不计入总业绩）" : "Presale: temporarily unavailable (counted separately)");
    return `${text}\n${extra.join("\n")}`;
  }
  if (entry.status === "zero") {
    if (entry.isLevel1) {
      extra.push(isZh
        ? "预售理财（独立）：合计 0 U（本人 0 U ｜ 独立伞下 0 U）"
        : "Presale (independent): Total 0 U (Personal 0 U | Subtree 0 U)");
    } else {
      extra.push(isZh ? "预售理财：个人 0 U ｜ 伞下 0 U" : "Presale: Personal 0 U | Team 0 U");
    }
    extra.push(isZh ? "今日预售理财：0 U（0 笔）" : "Today presale: 0 U (0)");
    return `${text}\n${extra.join("\n")}`;
  }
  if (entry.status === "ok" && entry.entry) entry = entry.entry;

  if (entry.isLevel1) {
    if (isZh) {
      extra.push(`预售理财（独立）：合计 ${fmtU(entry.indepLine)} U（本人 ${fmtU(entry.personal)} U ｜ 独立伞下 ${fmtU(entry.indepTeam)} U）`);
      extra.push(`今日预售理财：${fmtU(entry.todayPersonal)} U（${fmtN(entry.todayOrders)} 笔）`);
    } else {
      extra.push(`Presale (independent): Total ${fmtU(entry.indepLine)} U (Personal ${fmtU(entry.personal)} U | Subtree ${fmtU(entry.indepTeam)} U)`);
      extra.push(`Today presale: ${fmtU(entry.todayPersonal)} U (${fmtN(entry.todayOrders)})`);
    }
    return `${text}\n${extra.join("\n")}`;
  }

  if (isZh) {
    let line = `预售理财：个人 ${fmtU(entry.personal)} U ｜ 伞下 ${fmtU(entry.team)} U`;
    if (entry.bigArea > 0 || entry.smallArea > 0) {
      line += ` ｜ 大区 ${fmtU(entry.bigArea)} U ｜ 小区 ${fmtU(entry.smallArea)} U`;
    }
    extra.push(line);
    extra.push(`今日预售理财：${fmtU(entry.todayPersonal)} U（${fmtN(entry.todayOrders)} 笔）`);
  } else {
    let line = `Presale: Personal ${fmtU(entry.personal)} U | Team ${fmtU(entry.team)} U`;
    if (entry.bigArea > 0 || entry.smallArea > 0) {
      line += ` | Big ${fmtU(entry.bigArea)} U | Small ${fmtU(entry.smallArea)} U`;
    }
    extra.push(line);
    extra.push(`Today presale: ${fmtU(entry.todayPersonal)} U (${fmtN(entry.todayOrders)})`);
  }

  return `${text}\n${extra.join("\n")}`;
}

export async function appendPresaleToCard(env, addr, text, opts = {}) {
  const state = await resolvePresaleState(env, addr, opts).catch(() => ({ status: "unavailable" }));
  return appendPresaleLines(text, state, { isZh: opts.isZh !== false });
}

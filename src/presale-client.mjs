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
let refCache = { key: "", at: 0, data: null };
let refInflight = null;

export function clearPresaleCache() {
  cache = { key: "", at: 0, data: null };
  inflight = null;
  spineCache = { key: "", at: 0, data: null };
  spineInflight = null;
  refCache = { key: "", at: 0, data: null };
  refInflight = null;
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


/**
 * 链上上级链索引（看板 all/tree.json 紧凑版：rows 为 [address, referrer, ...] 数组，
 * 也兼容对象行）。只用于把今日理财订单归到查询地址的伞下：
 * 理财上游没有「今日伞下」字段、也没有财务网体父子关系，今日金额只能按
 * 订单地址的链上上级链归属（与结算附页结算日金额同一口径）；理财网体
 * 重排过的线，今日独立伞下可能与财务面板当日独立有偏差，累计口径不受影响。
 */
export function buildReferrerMap(treeJson) {
  if (!treeJson || !Array.isArray(treeJson.rows) || !treeJson.rows.length) return null;
  const map = new Map();
  for (const r of treeJson.rows) {
    const a = String((Array.isArray(r) ? r[0] : r && r.address) || "").trim().toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(a)) continue;
    const ref = String((Array.isArray(r) ? r[1] : r && r.referrer) || "").trim().toLowerCase();
    map.set(a, /^0x[0-9a-f]{40}$/.test(ref) ? ref : "");
  }
  return map.size ? map : null;
}

export async function fetchReferrerMap(env, { fetchImpl, timeoutMs = PRESALE_TIMEOUT_MS, force = false } = {}) {
  const key = dashBase(env);
  const useCache = !fetchImpl && !force;
  if (useCache && refCache.data && refCache.key === key && Date.now() - refCache.at < PRESALE_CACHE_TTL_MS) {
    return refCache.data;
  }
  if (useCache && refInflight) return refInflight;
  const f = fetchImpl || globalThis.fetch;
  const run = (async () => {
    // 必须读 all/tree.json（全部数据）：根目录 tree.json 只有旧合约子集
    // （2026-12-27 实测 2,114 个地址，all 为 13,680 个），今日买家只要不在
    // 子集里，整行今日伞下就会被判「暂未取到」。all 取不到时退回根目录，
    // 兼容 TP_DASHBOARD_URL 已带 /all 或旧部署。all 文件较大，超时放宽到 10 秒。
    let j = await safeGetJson(
      f, `${key}/all/tree.json`, { Accept: "application/json" }, Math.max(timeoutMs, 10000),
    );
    let map = buildReferrerMap(j);
    if (!map) {
      j = await safeGetJson(f, `${key}/tree.json`, { Accept: "application/json" }, timeoutMs);
      map = buildReferrerMap(j);
    }
    if (map && useCache) refCache = { key, at: Date.now(), data: map };
    return map;
  })();
  if (useCache) {
    refInflight = run;
    try {
      return await run;
    } finally {
      refInflight = null;
    }
  }
  return run;
}

/**
 * 今日预售理财归属：本人 / 伞下（或一级独立伞下）/ 合计，含笔数。
 * - nextAddress（一级理财网体下一节点）本人及其链上伞下的今日订单不算进独立伞下。
 * - 归属查不清（上级链索引取不到、买家不在链上索引、订单明细与汇总笔数对不上）
 *   时 todayTeamKnown=false、todayTeam=null，卡片明说「伞下暂未取到」，绝不报假 0。
 * - 今天全站没有订单、或只有本人订单时，伞下 0 是确知的，不需要上级链索引。
 */
export function todayPresaleAttribution(bundle, addr, { referrerMap = null, nextAddress = null } = {}) {
  const a = String(addr || "").toLowerCase();
  const next = nextAddress ? String(nextAddress).toLowerCase() : null;
  const byAddress = (bundle && bundle.byAddress) || {};
  const self = byAddress[a] || {};
  const todayPersonal = num(self.todayPersonal);
  const todayOrders = num(self.todayOrders);
  const buyers = Object.entries(byAddress).filter(
    ([, r]) => r && (num(r.todayOrders) > 0 || num(r.todayPersonal) > 0),
  );
  const unknown = {
    todayPersonal, todayOrders,
    todayTeam: null, todayTeamOrders: null, todayLine: null, todayLineOrders: null,
    todayTeamKnown: false,
  };
  // 汇总今日笔数比订单明细多：明细不完整，伞下归属不可信。
  const summaryOrders = bundle && bundle.summary ? num(bundle.summary.todayOrders) : 0;
  const detailOrders = buyers.reduce((sum, [, r]) => sum + num(r.todayOrders), 0);
  if (summaryOrders > detailOrders) return unknown;

  const others = buyers.filter(([b]) => b !== a && b !== next);
  if (!others.length) {
    return {
      todayPersonal, todayOrders,
      todayTeam: 0, todayTeamOrders: 0,
      todayLine: todayPersonal, todayLineOrders: todayOrders,
      todayTeamKnown: true,
    };
  }
  if (!referrerMap) return unknown;

  let team = 0;
  let teamOrders = 0;
  for (const [buyer, r] of others) {
    if (!referrerMap.has(buyer)) return unknown;
    let underAddr = false;
    let underNext = false;
    const seen = new Set();
    let cur = buyer;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (cur === a) underAddr = true;
      if (next && cur === next) underNext = true;
      if (!referrerMap.has(cur)) return unknown;
      cur = referrerMap.get(cur);
    }
    if (underAddr && !underNext) {
      team += num(r.todayPersonal);
      teamOrders += num(r.todayOrders);
    }
  }
  team = Math.round(team * 10000) / 10000;
  return {
    todayPersonal, todayOrders,
    todayTeam: team, todayTeamOrders: teamOrders,
    todayLine: Math.round((todayPersonal + team) * 10000) / 10000,
    todayLineOrders: todayOrders + teamOrders,
    todayTeamKnown: true,
  };
}

function bundleHasOtherTodayBuyers(bundle, addr) {
  const a = String(addr || "").toLowerCase();
  return Object.entries((bundle && bundle.byAddress) || {}).some(
    ([b, r]) => b !== a && r && (num(r.todayOrders) > 0 || num(r.todayPersonal) > 0),
  );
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


/** 一级地址在理财网体里的下一节点地址（overrides 优先，其次 regions spine）。 */
export function financeNextAddress(spine, addr) {
  const a = String(addr || "").toLowerCase();
  if (FINANCE_SPINE_NEXT_OVERRIDES[a]) return FINANCE_SPINE_NEXT_OVERRIDES[a];
  const sRow = spine && spine.byAddr ? spine.byAddr.get(a) : null;
  if (sRow && sRow.nextUnder && sRow.nextId != null && spine.byId) {
    const nxt = spine.byId.get(sRow.nextId);
    if (nxt) return nxt.addressLc;
  }
  return null;
}

export function presaleForAddress(bundle, addr, { spine = null, note = "", referrerMap = null } = {}) {
  if (!bundle || !bundle.byAddress || !addr) return null;
  const a = String(addr).toLowerCase();
  const row = bundle.byAddress[a] || null;
  const sRow = spine && spine.byAddr ? spine.byAddr.get(a) : null;

  if (sRow) {
    if (!row || (row.personal <= 0 && row.team <= 0 && row.line <= 0 && row.todayPersonal <= 0)) {
      return null;
    }
    const ownLine = num(row.line || (row.personal + row.team));
    const nextAddress = financeNextAddress(spine, a);
    let nextLine = 0;
    if (nextAddress) {
      const nxtEntry = bundle.byAddress[nextAddress];
      if (nxtEntry) nextLine = num(nxtEntry.line || (nxtEntry.personal + nxtEntry.team));
    }
    const indepLine = Math.max(0, +(ownLine - nextLine).toFixed(4));
    const indepTeam = Math.max(0, +(indepLine - row.personal).toFixed(4));
    return {
      isLevel1: true,
      personal: row.personal,
      indepLine,
      indepTeam,
      nextLine,
      nextAddress,
      ...todayPresaleAttribution(bundle, a, { referrerMap, nextAddress }),
      orders: row.orders,
    };
  }

  // Fail closed if spine could not load but caller tells us this address is a level-1 address.
  if (!spine && isLevel1NoteText(note)) return null;

  if (!row) return null;
  if (row.personal <= 0 && row.team <= 0 && row.line <= 0 && row.todayPersonal <= 0) return null;
  return { isLevel1: false, ...row, ...todayPresaleAttribution(bundle, a, { referrerMap }) };
}

export async function resolvePresaleForAddress(env, addr, opts = {}) {
  if (!presaleConfig(env)) return null;
  const [bundle, spine] = await Promise.all([
    fetchPresaleBundle(env, opts),
    fetchRegionsSpine(env, opts).catch(() => null),
  ]);
  if (!bundle) return null;
  const referrerMap = bundleHasOtherTodayBuyers(bundle, addr)
    ? await fetchReferrerMap(env, opts).catch(() => null)
    : null;
  return presaleForAddress(bundle, addr, { spine, note: opts.note || "", referrerMap });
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
  const referrerMap = bundleHasOtherTodayBuyers(bundle, addr)
    ? await fetchReferrerMap(env, opts).catch(() => null)
    : null;
  const entry = presaleForAddress(bundle, addr, { spine, note: opts.note || "", referrerMap });
  if (entry) return { status: "ok", entry };
  // 一级地址但 spine 没取到：分不清独立口径，宁可说暂未取到，也不报伞下数或假 0。
  if (!spine && isLevel1NoteText(opts.note)) return { status: "unavailable" };
  const a = String(addr || "").toLowerCase();
  const isLevel1 = !!(spine && spine.byAddr && spine.byAddr.has(a));
  // 累计为 0 也要带今日归属：伞下今天刚买、累计还没刷新时，今日新增不能报假 0。
  const nextAddress = isLevel1 ? financeNextAddress(spine, a) : null;
  return {
    status: "zero", isLevel1,
    ...todayPresaleAttribution(bundle, a, { referrerMap, nextAddress }),
  };
}

/**
 * 今日新增一行：合计（本人 + 伞下/独立伞下），金额和笔数都拆开。
 * 伞下归属查不清时明说暂未取到，只报本人确知部分，绝不把伞下写成 0。
 */
function todayPresaleLine(entry, { isZh = true, isLevel1 = false } = {}) {
  const personal = num(entry && entry.todayPersonal);
  const personalOrders = num(entry && entry.todayOrders);
  const teamLabel = isZh ? (isLevel1 ? "独立伞下" : "伞下") : (isLevel1 ? "Subtree" : "Team");
  if (!entry || entry.todayTeamKnown !== true || entry.todayTeam == null) {
    return isZh
      ? `今日新增预售理财：本人 ${fmtU(personal)} U（${fmtN(personalOrders)} 笔）｜${teamLabel}暂未取到`
      : `Today presale: Personal ${fmtU(personal)} U (${fmtN(personalOrders)}) | ${teamLabel} unavailable`;
  }
  const team = num(entry.todayTeam);
  const teamOrders = num(entry.todayTeamOrders);
  const line = entry.todayLine != null ? num(entry.todayLine) : personal + team;
  const lineOrders = entry.todayLineOrders != null ? num(entry.todayLineOrders) : personalOrders + teamOrders;
  return isZh
    ? `今日新增预售理财：合计 ${fmtU(line)} U（${fmtN(lineOrders)} 笔）（本人 ${fmtU(personal)} U（${fmtN(personalOrders)} 笔）｜${teamLabel} ${fmtU(team)} U（${fmtN(teamOrders)} 笔））`
    : `Today presale: Total ${fmtU(line)} U (${fmtN(lineOrders)}) (Personal ${fmtU(personal)} U (${fmtN(personalOrders)}) | ${teamLabel} ${fmtU(team)} U (${fmtN(teamOrders)}))`;
}

/**
 * Pure formatter:
 * - Level-1 address (entry.isLevel1 === true): prints INDEPENDENT presale ONLY (never raw umbrella).
 * - Other addresses: prints standalone umbrella presale (NEVER merged into on-chain totals).
 * - entry 为 { status: "zero" } 时明说 0 U；{ status: "unavailable" } 时明说暂未取到。
 * - 今日新增始终明说并拆本人/伞下/合计（含笔数）；为 0 显示 0，伞下归属
 *   查不清时明说暂未取到，不报假 0。旧口径只报本人今日，伞下今天买的看不到。
 */
export function appendPresaleLines(text, entry, { isZh = true } = {}) {
  if (!entry) return text;
  const extra = [];

  if (entry.status === "unavailable") {
    extra.push(isZh ? "预售理财：暂未取到（单独统计，不计入总业绩）" : "Presale: temporarily unavailable (counted separately)");
    extra.push(isZh ? "今日新增预售理财：暂未取到" : "Today presale: temporarily unavailable");
    return text ? `${text}\n${extra.join("\n")}` : extra.join("\n");
  }
  if (entry.status === "zero") {
    if (entry.isLevel1) {
      extra.push(isZh
        ? "预售理财（独立）：合计 0 U（本人 0 U ｜ 独立伞下 0 U）"
        : "Presale (independent): Total 0 U (Personal 0 U | Subtree 0 U)");
    } else {
      extra.push(isZh ? "预售理财：个人 0 U ｜ 伞下 0 U" : "Presale: Personal 0 U | Team 0 U");
    }
    // zero 状态带今日归属时按归属报；没带（旧调用方）时今日确知为 0。
    const zeroEntry = entry.todayTeamKnown === undefined
      ? { todayPersonal: 0, todayOrders: 0, todayTeam: 0, todayTeamOrders: 0, todayLine: 0, todayLineOrders: 0, todayTeamKnown: true }
      : entry;
    extra.push(todayPresaleLine(zeroEntry, { isZh, isLevel1: !!entry.isLevel1 }));
    return text ? `${text}\n${extra.join("\n")}` : extra.join("\n");
  }
  if (entry.status === "ok" && entry.entry) entry = entry.entry;

  if (entry.isLevel1) {
    extra.push(isZh
      ? `预售理财（独立）：合计 ${fmtU(entry.indepLine)} U（本人 ${fmtU(entry.personal)} U ｜ 独立伞下 ${fmtU(entry.indepTeam)} U）`
      : `Presale (independent): Total ${fmtU(entry.indepLine)} U (Personal ${fmtU(entry.personal)} U | Subtree ${fmtU(entry.indepTeam)} U)`);
    extra.push(todayPresaleLine(entry, { isZh, isLevel1: true }));
    return text ? `${text}\n${extra.join("\n")}` : extra.join("\n");
  }

  if (isZh) {
    let line = `预售理财：个人 ${fmtU(entry.personal)} U ｜ 伞下 ${fmtU(entry.team)} U`;
    if (entry.bigArea > 0 || entry.smallArea > 0) {
      line += ` ｜ 大区 ${fmtU(entry.bigArea)} U ｜ 小区 ${fmtU(entry.smallArea)} U`;
    }
    extra.push(line);
  } else {
    let line = `Presale: Personal ${fmtU(entry.personal)} U | Team ${fmtU(entry.team)} U`;
    if (entry.bigArea > 0 || entry.smallArea > 0) {
      line += ` | Big ${fmtU(entry.bigArea)} U | Small ${fmtU(entry.smallArea)} U`;
    }
    extra.push(line);
  }
  extra.push(todayPresaleLine(entry, { isZh, isLevel1: false }));
  return text ? `${text}\n${extra.join("\n")}` : extra.join("\n");
}

export async function appendPresaleToCard(env, addr, text, opts = {}) {
  const state = await resolvePresaleState(env, addr, opts).catch(() => ({ status: "unavailable" }));
  return appendPresaleLines(text, state, { isZh: opts.isZh !== false });
}

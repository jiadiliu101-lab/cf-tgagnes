// 群快速查业绩补理财：带鉴权的团队理财汇总接口（只回大区/体系合计）。
// 理财上游地址与令牌只用本 Worker 已有的加密变量 PRESALE_SOURCE_URL /
// PRESALE_SOURCE_TOKEN，绝不下发给调用方；响应不含任何地址、上游域名或令牌。
// 鉴权：请求头 x-presale-teams-key 必须等于加密变量 PRESALE_TEAMS_KEY，
// 未配置或对不上直接 403（fail closed），不做公开接口。
import { fetchPresaleBundle, fetchReferrerMap, fetchRegionsSpine, presaleForAddress } from "./presale-client.mjs";
import { fetchPresaleDailyOverview } from "./tp-daily-report.mjs";

// 已核对的体系（面板备注 -> regions 行 id），与群快速通道 fast_team.py 同一份名单。
export const PRESALE_TEAM_SYSTEMS = {
  "杨总": 2,
  "亮总": 3,
  "天总": 4,
  "老孙": 5,
  "胡维": 6,
  "雄鹰": 114,
  "1949": 115,
  "蓝海": 116,
  "ted哥": 122,
  "二小姐": 123,
};

const CACHE_TTL_MS = 60 * 1000;
let cache = { date: "", at: 0, data: null };
let inflight = null;

export function clearPresaleTeamsCache() {
  cache = { date: "", at: 0, data: null };
  inflight = null;
}

function beijingToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function safeEqual(a, b) {
  const aa = new TextEncoder().encode(String(a || ""));
  const bb = new TextEncoder().encode(String(b || ""));
  if (!aa.byteLength || !bb.byteLength) return false;
  let acc = aa.byteLength ^ bb.byteLength;
  const n = Math.max(aa.byteLength, bb.byteLength);
  for (let i = 0; i < n; i++) acc |= (aa[i] || 0) ^ (bb[i] || 0);
  return acc === 0;
}

/**
 * 组装团队理财合计：
 * - 大区（tp/moore/company）累计与今日都用理财面板 overview 的行数据
 *   （理财网体口径，与内部汇总/结算文字同一数据源），不沿链上上级链推。
 * - 体系累计用一级独立口径（ownLine - 下一理财网体节点 line），与客服卡一致；
 *   体系今日用今日订单的独立伞下归属（todayLine，链上上级链归属、
 *   扣下一理财网体节点整条线，与客服今日归属同一逻辑；理财网体重排过的线
 *   可能与财务面板当日独立有偏差，大区今日不受此影响）。
 * - 任一边取不到就把对应值置 null（调用方明说暂未取到），绝不报假 0；
 *   数据完整且确实没有理财时才是 0。
 */
export async function buildPresaleTeams(env, { fetchImpl, date } = {}) {
  const day = date || beijingToday();
  const opts = fetchImpl ? { fetchImpl } : {};
  const [overview, bundle, spine] = await Promise.all([
    fetchPresaleDailyOverview(env, day, fetchImpl).catch(() => null),
    fetchPresaleBundle(env, opts).catch(() => null),
    fetchRegionsSpine(env, opts).catch(() => null),
  ]);

  const teams = { tp: null, moore: null, company: null };
  const todayTeams = { tp: null, moore: null, company: null };
  if (overview && Array.isArray(overview.rows)) {
    for (const row of overview.rows) {
      if (row && Object.prototype.hasOwnProperty.call(teams, row.id)) {
        teams[row.id] = num(row.cumUsd);
        todayTeams[row.id] = num(row.dayUsd);
      }
    }
  }

  // 今日有买家才需要上级链索引做体系今日归属；取不到时体系今日置 null，
  // 不拖累累计与大区今日（大区今日来自 overview，不依赖上级链）。
  const hasTodayBuyers = !!(bundle && bundle.byAddress &&
    Object.values(bundle.byAddress).some((r) => r && (num(r.todayOrders) > 0 || num(r.todayPersonal) > 0)));
  const referrerMap = hasTodayBuyers
    ? await fetchReferrerMap(env, opts).catch(() => null)
    : null;

  const todayDetailKnown = !(bundle && bundle.summary && bundle.byAddress &&
    num(bundle.summary.todayOrders) >
      Object.values(bundle.byAddress).reduce((sum, r) => sum + num(r && r.todayOrders), 0));
  const systems = {};
  const todaySystems = {};
  const systemsKnown = !!(bundle && bundle.complete !== false && spine && spine.byId);
  for (const [name, id] of Object.entries(PRESALE_TEAM_SYSTEMS)) {
    if (!systemsKnown) {
      systems[name] = null;
      todaySystems[name] = null;
      continue;
    }
    const entry = spine.byId.get(id);
    if (!entry) {
      systems[name] = null;
      todaySystems[name] = null;
      continue;
    }
    const p = presaleForAddress(bundle, entry.addressLc, { spine, referrerMap });
    systems[name] = p ? num(p.indepLine) : 0;
    // p 为空 = 该体系累计与本人今日均为 0；但伞下今日订单会让 line>0 从而 p 非空，
    // 故此时今日确为 0。p 非空但归属查不清（todayTeamKnown=false）时置 null 不编数。
    todaySystems[name] = !todayDetailKnown ? null : (!p ? 0 : (p.todayTeamKnown ? num(p.todayLine) : null));
  }

  return {
    ok: true,
    date: day,
    totalUsd: overview ? num(overview.cumUsd) : null,
    todayTotalUsd: overview ? num(overview.dayUsd) : null,
    teams,
    todayTeams,
    systems,
    todaySystems,
  };
}

export async function handlePresaleTeams(request, env, { fetchImpl } = {}) {
  const expected = String((env && env.PRESALE_TEAMS_KEY) || "");
  const got = request.headers.get("x-presale-teams-key") || "";
  if (!expected || !safeEqual(got, expected)) {
    return new Response("forbidden", { status: 403, headers: { "cache-control": "no-store" } });
  }
  const date = beijingToday();
  let data;
  if (!fetchImpl && cache.data && cache.date === date && Date.now() - cache.at < CACHE_TTL_MS) {
    data = cache.data;
  } else if (!fetchImpl && inflight) {
    data = await inflight;
  } else {
    const run = buildPresaleTeams(env, { fetchImpl, date });
    if (!fetchImpl) {
      inflight = run;
      try {
        data = await run;
        cache = { date, at: Date.now(), data };
      } finally {
        inflight = null;
      }
    } else {
      data = await run;
    }
  }
  return new Response(JSON.stringify(data), {
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

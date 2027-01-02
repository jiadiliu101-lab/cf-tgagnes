// 群快速查业绩补理财：带鉴权的团队理财汇总接口（只回大区/体系合计）。
// 理财上游地址与令牌只用本 Worker 已有的加密变量 PRESALE_SOURCE_URL /
// PRESALE_SOURCE_TOKEN，绝不下发给调用方；响应不含任何地址、上游域名或令牌。
// 鉴权：请求头 x-presale-teams-key 必须等于加密变量 PRESALE_TEAMS_KEY，
// 未配置或对不上直接 403（fail closed），不做公开接口。
import { fetchPresaleBundle, fetchRegionsSpine, presaleForAddress } from "./presale-client.mjs";
import { fetchPresaleDailyOverview, kvLock, storeLock } from "./tp-daily-report.mjs";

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

function beijingNow() {
  return new Date(Date.now() + 8 * 3600 * 1000);
}

function beijingToday() {
  return beijingNow().toISOString().slice(0, 10);
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function round4(v) {
  return Math.round(v * 10000) / 10000;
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

// 日初基线：北京时间 00:00 前后捕获的体系累计（理财网体独立口径）。
// 体系今日 = 当前累计 - 日初基线，与累计同一套口径。理财网体重排过的线
// （买家在理财里属于 A 体系、链上上级链挂在 B 体系）按链上归属会把今日数
// 记到 B 头上（2027-01-02 实测：1949 累计 40,700 -> 43,900，今日显示 0，
// 3,200 被记到雄鹰），差分口径不存在这个问题。
export function presaleBaselineKey(date) {
  return `presale-teams:baseline:${date}`;
}

// 一次性回填：2027-01-02 白天上线差分口径时已错过 00:00 捕获，当天体系今日
// 全是 null，And 要求立刻可查。用已有 00:00 累计快照作日初基线种子：
// 1949=40,700（北京时间 01-02 00:00 群查实测）；TP 大区今日 0，TP 五体系
// 基线=当前累计（杨总 3,300/天总 2,500/其余 0）；雄鹰今日理财网体为 0
// （旧链上归属记到雄鹰的 3,200 实为 1949 的），基线=当前 21,400；
// 蓝海今日 9,100，基线=25,000-9,100=15,900；ted哥 0、二小姐 100 不变。
// 对账：基线体系合计 83,900 + 名单外 200 = 当日总额基线 84,100
// （当前总额 96,900 - 今日 12,800）；体系今日合计 12,300 + 名单外今日 500
// = 大区今日 12,800。仅该日期生效，基线已存时不覆盖，次日起走正常捕获。
export const PRESALE_BASELINE_BACKFILL = {
  "2027-01-02": {
    date: "2027-01-02",
    systems: {
      "杨总": 3300, "亮总": 0, "天总": 2500, "老孙": 0, "胡维": 0,
      "雄鹰": 21400, "1949": 40700, "蓝海": 15900, "ted哥": 0, "二小姐": 100,
    },
    backfill: true,
  },
};

export function backfillBaseline(date) {
  const seed = PRESALE_BASELINE_BACKFILL[date];
  return seed ? { date: seed.date, systems: { ...seed.systems }, backfill: true } : null;
}

export function todaySystemsFromBaseline(systems, baseline, date) {
  const out = {};
  const base = baseline && baseline.date === date && baseline.systems ? baseline.systems : null;
  for (const name of Object.keys(PRESALE_TEAM_SYSTEMS)) {
    const cur = systems ? systems[name] : null;
    const prev = base ? base[name] : null;
    out[name] = cur == null || prev == null ? null : round4(num(cur) - num(prev));
  }
  return out;
}

function defaultStore(env) {
  if (env && env.TP_REPORT_KV) return kvLock(env.TP_REPORT_KV);
  if (env && env.STORE) {
    return storeLock(async (path, body) => {
      const stub = env.STORE.get(env.STORE.idFromName("main3"));
      const res = await stub.fetch("https://store" + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body || {}),
      });
      if (!res.ok) throw new Error("store");
      return res.json();
    });
  }
  return null;
}

async function readBaseline(store, date) {
  if (!store) return null;
  try {
    const v = await store.get(presaleBaselineKey(date));
    const parsed = typeof v === "string" ? JSON.parse(v) : v;
    return parsed && parsed.date === date && parsed.systems ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 捕获当日日初基线（已有则不覆盖，越接近 00:00 越准）。
 * 由午夜 cron 调用；接口在北京时间 00:10 前被查且基线缺失时也会补捕。
 * 基线缺失时体系今日置 null（调用方明说暂未取到），绝不退回链上归属编数。
 */
export async function capturePresaleTeamsBaseline(env, { fetchImpl, date, store } = {}) {
  const day = date || beijingToday();
  const st = store || defaultStore(env);
  if (!st) return null;
  const existing = await readBaseline(st, day);
  if (existing) return existing;
  const seed = backfillBaseline(day);
  if (seed) {
    // 回填日绝不能用当前累计当基线（今日会变 0），落盘种子后返回。
    try {
      await st.put(presaleBaselineKey(day), JSON.stringify(seed));
    } catch {
      // 存不进也返回种子，本次差分照样可用
    }
    return seed;
  }
  const data = await buildPresaleTeams(env, { fetchImpl, date: day });
  const known = Object.values(data.systems).some((v) => v != null);
  if (!known) return null;
  const baseline = { date: day, systems: data.systems, at: Date.now() };
  try {
    await st.put(presaleBaselineKey(day), JSON.stringify(baseline));
  } catch {
    return null;
  }
  return baseline;
}

/**
 * 组装团队理财合计：
 * - 大区（tp/moore/company）累计与今日都用理财面板 overview 的行数据
 *   （理财网体口径，与内部汇总/结算文字同一数据源），不沿链上上级链推。
 * - 体系累计用一级独立口径（ownLine - 下一理财网体节点 line），与客服卡一致；
 *   体系今日 = 当前累计 - 当日日初基线（同口径差分），不再按今日订单的
 *   链上上级链归属。基线缺失（上线首日、午夜捕获失败）时体系今日置 null。
 * - 任一边取不到就把对应值置 null（调用方明说暂未取到），绝不报假 0；
 *   数据完整且确实没有理财时才是 0。
 */
export async function buildPresaleTeams(env, { fetchImpl, date, baseline } = {}) {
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

  const systems = {};
  const systemsKnown = !!(bundle && bundle.complete !== false && spine && spine.byId);
  for (const [name, id] of Object.entries(PRESALE_TEAM_SYSTEMS)) {
    if (!systemsKnown) {
      systems[name] = null;
      continue;
    }
    const entry = spine.byId.get(id);
    if (!entry) {
      systems[name] = null;
      continue;
    }
    const p = presaleForAddress(bundle, entry.addressLc, { spine });
    systems[name] = p ? num(p.indepLine) : 0;
  }
  const todaySystems = todaySystemsFromBaseline(systems, baseline, day);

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

export async function handlePresaleTeams(request, env, { fetchImpl, store } = {}) {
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
    const run = (async () => {
      const st = store || defaultStore(env);
      let baseline = await readBaseline(st, date);
      if (!baseline) {
        baseline = backfillBaseline(date);
        if (baseline && st) {
          try {
            await st.put(presaleBaselineKey(date), JSON.stringify(baseline));
          } catch {
            // 存不进就用内存种子差分，不编数也不挡查询
          }
        }
      }
      const built = await buildPresaleTeams(env, { fetchImpl, date, baseline });
      if (!baseline) {
        // 北京时间 00:10 前基线缺失时用当前累计补捕（午夜 cron 没跑到的兜底）；
        // 00:00-00:10 之间的入金会算进基线，今日数最多差这几分钟的量。
        const bj = beijingNow();
        const minutes = bj.getUTCHours() * 60 + bj.getUTCMinutes();
        if (st && minutes < 10 && Object.values(built.systems).some((v) => v != null)) {
          baseline = { date, systems: built.systems, at: Date.now() };
          try {
            await st.put(presaleBaselineKey(date), JSON.stringify(baseline));
            built.todaySystems = todaySystemsFromBaseline(built.systems, baseline, date);
          } catch {
            // 存不进就保持 null，不编数
          }
        }
      }
      return built;
    })();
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

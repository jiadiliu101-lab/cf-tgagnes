import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPresaleTeams,
  handlePresaleTeams,
  capturePresaleTeamsBaseline,
  todaySystemsFromBaseline,
  presaleBaselineKey,
  backfillBaseline,
} from "../src/presale-teams.mjs";

const SRC = "https://private-vault.example.test";
const ENV = {
  PRESALE_SOURCE_URL: SRC,
  PRESALE_SOURCE_TOKEN: "fake-token",
  PRESALE_TEAMS_KEY: "fake-teams-key",
  TP_DASHBOARD_URL: "https://dash.example.test",
};
// 1949 = id115，理财网体下一节点为 id113（overrides），独立 = line 差。
const A115 = "0xd6eb73ea5441b7a165f8f7c6738ae78511d9571c";
const A113 = "0x0c377d45f27bc6a9ee8b6a3f0910b8663492efe7";
const A2 = "0x2222222222222222222222222222222222222222";

function mockFetch({ overviewOk = true, bundleOk = true } = {}) {
  return async (url) => {
    const u = String(url);
    const json = (obj, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => obj });
    if (u.includes("/api/overview")) {
      if (!overviewOk) return json({}, false);
      return json({
        report: {
          totals: { effectiveTotalLineUsd: 16500, effectiveTotalRangeUsd: 600, effectiveTotalRangeOrders: 1 },
          rows: [
            { id: "moore", name: "Moore团队", excludeFromTotal: false, net: { linePerfUsd: 13400, rangeUsd: 600, rangeOrders: 1 } },
            { id: "tp", name: "TP团队", excludeFromTotal: false, net: { linePerfUsd: 3100, rangeUsd: 0, rangeOrders: 0 } },
            { id: "company", name: "公司账号", excludeFromTotal: true, net: { linePerfUsd: 0, rangeUsd: 0, rangeOrders: 0 } },
          ],
        },
      });
    }
    if (u.includes("/api/deposits")) {
      if (!bundleOk) return json({}, false);
      const bjToday = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
      return json({
        summary: { totalAmountUsd: 16500, validOrders: 10, uniqueAddresses: 3, todayAmountUsd: 600, todayOrders: 1 },
        items: [{ address: A115, amountUsd: 600, date: bjToday, status: "valid" }],
      });
    }
    if (u.includes("/api/member-areas")) {
      if (!bundleOk) return json({}, false);
      return json({
        total: 3,
        summary: { total_real_invest_usd: 16500, perf_members: 3 },
        items: [
          { address: A115, personal_invest_usd: 0, team_perf_usd: 8100, line_perf_usd: 8100 },
          { address: A113, personal_invest_usd: 0, team_perf_usd: 900, line_perf_usd: 900 },
          { address: A2, personal_invest_usd: 3100, team_perf_usd: 0, line_perf_usd: 3100 },
        ],
      });
    }
    if (u.includes("/tree.json")) {
      return json({ rows: [[A115, ""], [A113, ""], [A2, ""]] });
    }
    if (u.endsWith("/regions.json")) {
      return json({
        rows: [
          { id: 115, addressLc: A115, nextId: 113, nextUnder: true, segmentId: "moore" },
          { id: 113, addressLc: A113, nextId: null, nextUnder: false, segmentId: "moore" },
          { id: 2, addressLc: A2, nextId: null, nextUnder: false, segmentId: "tp" },
        ],
      });
    }
    return json({}, false);
  };
}

test("presale teams: region rows from overview, systems independent, no addresses leaked", async () => {
  const baseline = { date: "2026-12-27", systems: { "1949": 6600, "杨总": 3100, "蓝海": null } };
  const data = await buildPresaleTeams(ENV, { fetchImpl: mockFetch(), date: "2026-12-27", baseline });
  assert.equal(data.totalUsd, 16500);
  assert.deepEqual(data.teams, { tp: 3100, moore: 13400, company: 0 });
  assert.equal(data.systems["1949"], 7200); // 8100 - 900 独立口径
  assert.equal(data.systems["杨总"], 3100);
  assert.equal(data.systems["蓝海"], null); // spine 里没有该体系：明说取不到，不编 0
  // 今日理财：大区取 overview 当日数，体系取累计差分（当前累计 - 日初基线），
  // 与累计同一理财网体口径，不按链上上级链归属
  assert.equal(data.todayTotalUsd, 600);
  assert.deepEqual(data.todayTeams, { tp: 0, moore: 600, company: 0 });
  assert.equal(data.todaySystems["1949"], 600);
  assert.equal(data.todaySystems["杨总"], 0);
  assert.equal(data.todaySystems["蓝海"], null);
  assert.ok(!JSON.stringify(data).includes("0x"));
  assert.ok(!JSON.stringify(data).includes("example.test"));
});

test("presale teams: upstream down -> nulls, never fake zero", async () => {
  const data = await buildPresaleTeams(ENV, {
    fetchImpl: mockFetch({ overviewOk: false, bundleOk: false }),
    date: "2026-12-27",
  });
  assert.equal(data.totalUsd, null);
  assert.equal(data.todayTotalUsd, null);
  assert.deepEqual(data.teams, { tp: null, moore: null, company: null });
  assert.deepEqual(data.todayTeams, { tp: null, moore: null, company: null });
  assert.equal(data.systems["1949"], null);
  assert.equal(data.todaySystems["1949"], null);
});

test("presale teams endpoint: fail closed without key, ok with key", async () => {
  const req = (key) => new Request("https://worker.example.test/tp/presale-teams", {
    headers: key ? { "x-presale-teams-key": key } : {},
  });
  assert.equal((await handlePresaleTeams(req(), ENV, { fetchImpl: mockFetch() })).status, 403);
  assert.equal((await handlePresaleTeams(req("wrong"), ENV, { fetchImpl: mockFetch() })).status, 403);
  assert.equal((await handlePresaleTeams(req("fake-teams-key"), { ...ENV, PRESALE_TEAMS_KEY: "" }, { fetchImpl: mockFetch() })).status, 403);
  const ok = await handlePresaleTeams(req("fake-teams-key"), ENV, { fetchImpl: mockFetch() });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.teams.tp, 3100);
  assert.equal(body.systems["1949"], 7200);
  assert.equal(body.todayTeams.moore, 600);
  // 无日初基线（未传 store）时体系今日置 null 明说暂未取到，不退回链上归属；
  // 回填日（2027-01-02）有种子基线，差分照常算（7200 - 40700）。
  const bjToday = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const seed = backfillBaseline(bjToday);
  assert.equal(body.todaySystems["1949"], seed ? 7200 - seed.systems["1949"] : null);
});

test("presale teams today: baseline diff uses finance-tree caliber (1949 regression)", () => {
  // 2027-01-02 实测：1949 累计 40,700 -> 43,900，雄鹰累计不变；
  // 旧链上归属把 3,200 记到雄鹰、1949 今日显示 0，差分口径记回 1949。
  const today = todaySystemsFromBaseline(
    { "1949": 43900, "雄鹰": 21400, "蓝海": 25000 },
    { date: "2027-01-02", systems: { "1949": 40700, "雄鹰": 21400, "蓝海": 15900 } },
    "2027-01-02",
  );
  assert.equal(today["1949"], 3200);
  assert.equal(today["雄鹰"], 0);
  assert.equal(today["蓝海"], 9100);
  // 基线日期不对或缺失时置 null，不编数
  assert.equal(todaySystemsFromBaseline({ "1949": 43900 }, null, "2027-01-02")["1949"], null);
  assert.equal(
    todaySystemsFromBaseline(
      { "1949": 43900 },
      { date: "2027-01-01", systems: { "1949": 40700 } },
      "2027-01-02",
    )["1949"],
    null,
  );
});

test("presale teams baseline: capture stores once, endpoint diffs against it", async () => {
  const map = new Map();
  const store = {
    get: async (k) => (map.has(k) ? map.get(k) : null),
    put: async (k, v) => { map.set(k, v); },
  };
  const bjToday = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  // capture 用非回填日测正常捕获（回填日返回种子，见下方 backfill 测试）
  const captured = await capturePresaleTeamsBaseline(ENV, { fetchImpl: mockFetch(), store, date: "2027-01-03" });
  assert.equal(captured.date, "2027-01-03");
  assert.equal(captured.systems["1949"], 7200);
  assert.ok(map.has(presaleBaselineKey("2027-01-03")));
  // 已有基线不覆盖（越接近 00:00 越准）
  map.set(presaleBaselineKey(bjToday), JSON.stringify({ date: bjToday, systems: { "1949": 6600, "杨总": 3100 } }));
  const again = await capturePresaleTeamsBaseline(ENV, { fetchImpl: mockFetch(), store });
  assert.equal(again.systems["1949"], 6600);
  const req = new Request("https://worker.example.test/tp/presale-teams", {
    headers: { "x-presale-teams-key": "fake-teams-key" },
  });
  const ok = await handlePresaleTeams(req, ENV, { fetchImpl: mockFetch(), store });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.todaySystems["1949"], 600); // 7200 - 6600
  assert.equal(body.todaySystems["杨总"], 0);
});

test("presale teams backfill: 2027-01-02 seed baseline makes today queryable now", async () => {
  const seed = backfillBaseline("2027-01-02");
  assert.equal(seed.systems["1949"], 40700);
  assert.equal(backfillBaseline("2027-01-03"), null);
  // 当前累计（2027-01-02 18:xx 接口实测）差分：1949 今日 3,200 立刻可查
  const today = todaySystemsFromBaseline(
    { "1949": 43900, "雄鹰": 21400, "蓝海": 25000, "ted哥": 0, "二小姐": 100, "杨总": 3300, "亮总": 0, "天总": 2500, "老孙": 0, "胡维": 0 },
    seed,
    "2027-01-02",
  );
  assert.equal(today["1949"], 3200);
  assert.equal(today["雄鹰"], 0);
  assert.equal(today["蓝海"], 9100);
  assert.equal(today["杨总"], 0);
  assert.equal(Object.values(today).reduce((s, v) => s + v, 0), 12300); // +名单外今日 500 = 大区今日 12,800
  // capture 在回填日返回种子并落盘，绝不用当前累计当基线
  const map = new Map();
  const store = {
    get: async (k) => (map.has(k) ? map.get(k) : null),
    put: async (k, v) => { map.set(k, v); },
  };
  const captured = await capturePresaleTeamsBaseline(ENV, { fetchImpl: mockFetch(), store, date: "2027-01-02" });
  assert.equal(captured.systems["1949"], 40700);
  assert.equal(JSON.parse(map.get(presaleBaselineKey("2027-01-02"))).systems["蓝海"], 15900);
});

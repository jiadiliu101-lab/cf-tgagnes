import test from "node:test";
import assert from "node:assert/strict";
import {
  clearPresaleCache,
  presaleConfig,
  fetchPresaleBundle,
  buildRegionsSpine,
  presaleForAddress,
  buildReferrerMap,
  todayPresaleAttribution,
  appendPresaleLines,
  appendPresaleToCard,
} from "../src/presale-client.mjs";
import { formatSummary, formatAddress, execTool } from "../src/tp.js";
import { handleAgnesQueryUpdate, handleGrantAdmin, grantStore } from "../src/tpquery.js";

const ADDR_1 = "0x1111111111111111111111111111111111111111";
const ADDR_2 = "0x2222222222222222222222222222222222222222";
const OWNER = "6911005579";
const FAKE_BASE = "https://private-vault.example.test";
const FAKE_TOKEN = "secret-token-for-unit-test";

test("presaleConfig returns null when unset or non-https", () => {
  assert.equal(presaleConfig({}), null);
  assert.equal(presaleConfig({ PRESALE_SOURCE_URL: FAKE_BASE }), null);
  assert.equal(presaleConfig({ PRESALE_SOURCE_TOKEN: FAKE_TOKEN }), null);
  assert.equal(presaleConfig({ PRESALE_SOURCE_URL: "http://insecure.example.test", PRESALE_SOURCE_TOKEN: FAKE_TOKEN }), null);
  assert.deepEqual(presaleConfig({ PRESALE_SOURCE_URL: FAKE_BASE + "/", PRESALE_SOURCE_TOKEN: FAKE_TOKEN }), {
    url: FAKE_BASE,
    token: FAKE_TOKEN,
  });
});

test("fetchPresaleBundle returns null with zero fetches when unconfigured", async () => {
  let called = 0;
  const res = await fetchPresaleBundle({}, { fetchImpl: async () => { called++; return new Response("{}"); } });
  assert.equal(res, null);
  assert.equal(called, 0);
});

test("fetchPresaleBundle merges deposits and member-areas and degrades gracefully on error", async () => {
  const seen = [];
  const todayStr = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const res = await fetchPresaleBundle(
    { PRESALE_SOURCE_URL: FAKE_BASE, PRESALE_SOURCE_TOKEN: FAKE_TOKEN },
    {
      fetchImpl: async (url, init) => {
        seen.push({ url: String(url), tok: init.headers["X-Finance-Bot-Token"] });
        if (String(url).includes("/api/deposits")) {
          return new Response(JSON.stringify({
            updatedAt: "2026-12-24 01:00:00",
            summary: { totalAmountUsd: "6100.0000", validOrders: 37, uniqueAddresses: 29, todayAmountUsd: "300.0000", todayOrders: 2 },
            items: [
              { address: ADDR_1, amountUsd: "300.0000", date: todayStr, status: "释放中" },
              { address: ADDR_1, amountUsd: "100.0000", date: "2026-12-20", status: "已作废" },
            ],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          summary: { total_members: 12273, perf_members: 275, total_real_invest_usd: "6100.0000", total_real_orders: 37 },
          items: [
            {
              address: ADDR_1,
              personal_invest_usd: "300.0000",
              team_perf_usd: "900.0000",
              line_perf_usd: "1200.0000",
              big_area_perf_usd: "600.0000",
              small_area_perf_usd: "300.0000",
            },
          ],
        }), { status: 200 });
      },
    }
  );
  assert.equal(seen.length, 2);
  assert.ok(seen.every((s) => s.tok === FAKE_TOKEN));
  assert.equal(res.summary.totalUsd, 6100);
  assert.equal(res.summary.todayUsd, 300);
  assert.equal(res.summary.uniqueAddresses, 29);
  const e1 = presaleForAddress(res, ADDR_1);
  assert.equal(e1.personal, 300);
  assert.equal(e1.team, 900);
  assert.equal(e1.bigArea, 600);
  assert.equal(e1.smallArea, 300);
  assert.equal(e1.todayPersonal, 300);
  assert.equal(e1.todayOrders, 1);
  assert.equal(presaleForAddress(res, ADDR_2), null);

  // Error path fails closed without throwing or leaking secrets
  const errRes = await fetchPresaleBundle(
    { PRESALE_SOURCE_URL: FAKE_BASE, PRESALE_SOURCE_TOKEN: FAKE_TOKEN },
    { fetchImpl: async () => new Response("boom " + FAKE_TOKEN, { status: 502 }) }
  );
  assert.equal(errRes, null);
});

test("appendPresaleLines adds presale breakdown and combined totals cleanly", () => {
  const card = [
    `地址：${ADDR_1}`,
    "日期：2026-12-24",
    "个人入金：合计 1,000 U（1000U股东 1,000 + 认购 0）",
    "伞下入金：合计 2,500 U（1000U股东 2,000 + 认购 500）",
  ].join("\n");
  const out = appendPresaleLines(card, {
    personal: 300,
    team: 900,
    line: 1200,
    bigArea: 600,
    smallArea: 300,
    todayPersonal: 300,
    todayOrders: 1,
    todayTeam: 500,
    todayTeamOrders: 2,
    todayLine: 800,
    todayLineOrders: 3,
    todayTeamKnown: true,
  });
  assert.match(out, /预售理财：个人 300 U ｜ 伞下 900 U ｜ 大区 600 U ｜ 小区 300 U/);
  assert.match(out, /今日新增预售理财：合计 800 U（3 笔）（本人 300 U（1 笔）｜伞下 500 U（2 笔））/);
  // 伞下归属查不清：明说暂未取到，绝不把伞下写成 0
  const unknownOut = appendPresaleLines(card, {
    personal: 300, team: 900, line: 1200, todayPersonal: 300, todayOrders: 1,
    todayTeam: null, todayTeamOrders: null, todayLine: null, todayLineOrders: null, todayTeamKnown: false,
  });
  assert.match(unknownOut, /今日新增预售理财：本人 300 U（1 笔）｜伞下暂未取到/);
  assert.doesNotMatch(unknownOut, /伞下 0 U（0 笔）/);
  assert.doesNotMatch(out, /总业绩（含预售理财）|private-vault/);
});

test("level-1 spine address replies with INDEPENDENT presale ONLY (never raw umbrella)", () => {
  const L1_TOP = "0x5555555555555555555555555555555555555555";
  const L1_NEXT = "0x6666666666666666666666666666666666666666";
  const L2_ADDR = "0x7777777777777777777777777777777777777777";
  const spine = buildRegionsSpine({
    rows: [
      { id: 1, addressLc: L1_TOP, nextId: 2, nextUnder: true, segmentId: "tp" },
      { id: 2, addressLc: L1_NEXT, nextId: null, nextUnder: false, segmentId: "tp" },
    ],
  });
  const bundle = {
    byAddress: {
      [L1_TOP]: { personal: 100, team: 900, line: 1000, bigArea: 700, smallArea: 200, todayPersonal: 0, todayOrders: 0, orders: 1 },
      [L1_NEXT]: { personal: 200, team: 400, line: 600, bigArea: 400, smallArea: 0, todayPersonal: 0, todayOrders: 0, orders: 1 },
      [L2_ADDR]: { personal: 50, team: 250, line: 300, bigArea: 200, smallArea: 50, todayPersonal: 0, todayOrders: 0, orders: 1 },
    },
  };

  // L1_TOP: ownLine 1000 - nextLine 600 = indepLine 400 (personal 100 + indepTeam 300)
  const eTop = presaleForAddress(bundle, L1_TOP, { spine });
  assert.equal(eTop.isLevel1, true);
  assert.equal(eTop.indepLine, 400);
  assert.equal(eTop.indepTeam, 300);

  const card = `地址：${L1_TOP}\n个人入金：合计 1,000 U（1000U股东 1,000 + 认购 0）\n伞下入金：合计 5,000 U（1000U股东 5,000 + 认购 0）`;
  const topOut = appendPresaleLines(card, eTop);
  assert.match(topOut, /预售理财（独立）：合计 400 U（本人 100 U ｜ 独立伞下 300 U）/);
  assert.match(topOut, /今日新增预售理财：合计 0 U（0 笔）（本人 0 U（0 笔）｜独立伞下 0 U（0 笔））/);
  assert.doesNotMatch(topOut, /大区|小区|伞下 900|总业绩（含预售理财）/);

  // Fail closed when spine missing and note is level-1
  assert.equal(presaleForAddress(bundle, L1_TOP, { spine: null, note: "张三" }), null);

  // Non-level-1 (L2/unlabelled) still replies with normal umbrella presale
  const eL2 = presaleForAddress(bundle, L2_ADDR, { spine, note: "二级（张三）：李四" });
  assert.equal(eL2.isLevel1, false);
  assert.equal(eL2.team, 250);
  const l2Out = appendPresaleLines(card, eL2);
  assert.match(l2Out, /预售理财：个人 50 U ｜ 伞下 250 U ｜ 大区 200 U ｜ 小区 50 U/);

  // formatAddress in tp.js also respects isLevel1
  const tpL1 = formatAddress({ address: L1_TOP, personalUsdt: 1000, teamUsdt: 5000 }, "张三", eTop);
  assert.match(tpL1, /预售理财（独立）：合计 400 U（本人 100 U ｜ 独立伞下 300 U）/);
  assert.doesNotMatch(tpL1, /大区|小区|总业绩（含预售理财）/);
});

test("live finance spine overrides prevent mis-cutting #115, #114, and #199", () => {
  const N112 = "0x1e4240c57aa8da2453e5bbe314b22c6798c2471d";
  const N115 = "0xd6eb73ea5441b7a165f8f7c6738ae78511d9571c";
  const N113 = "0x0c377d45f27bc6a9ee8b6a3f0910b8663492efe7";
  const N114 = "0xe00f27afee0b4a50db4ddb7487daaf725511d83f";
  const N116 = "0xfb1a702b091e6f6e32ce0ce11e27e259f513c9c6";
  const N199 = "0x6f2cb2da15ab31f4bc2c63e98dda74814553f91b";
  const N2 = "0xdcb6c3a85751c2ae9b591beda577d0340d077652";
  const N101 = "0xac4528655611f062cd0f36fd2e456a776a9dcac2";
  const N200 = "0x222779ee8eb3ec00ff8be3dbd0ba5d092a1e21ec";

  // Old chain order in regions.json: #112->#113->#114->#115->#116, #199->#200, #101->#102
  const spine = buildRegionsSpine({
    rows: [
      { id: 112, addressLc: N112, nextId: 113, nextUnder: true, segmentId: "moore" },
      { id: 113, addressLc: N113, nextId: 114, nextUnder: true, segmentId: "moore" },
      { id: 114, addressLc: N114, nextId: 115, nextUnder: true, segmentId: "moore" },
      { id: 115, addressLc: N115, nextId: 116, nextUnder: true, segmentId: "moore" },
      { id: 116, addressLc: N116, nextId: 199, nextUnder: true, segmentId: "moore" },
      { id: 199, addressLc: N199, nextId: 200, nextUnder: true, segmentId: "moore" },
      { id: 2, addressLc: N2, nextId: 101, nextUnder: true, segmentId: "tp" },
      { id: 101, addressLc: N101, nextId: 102, nextUnder: true, segmentId: "tp" },
      { id: 200, addressLc: N200, nextId: null, nextUnder: false, segmentId: "company" },
    ],
  });
  const mk = (p, t) => ({ personal: p, team: t, line: p + t, bigArea: t, smallArea: 0, todayPersonal: 0, todayOrders: 0, orders: 0 });
  const bundle = {
    byAddress: {
      [N112]: mk(0, 10800),
      [N115]: mk(0, 10800),
      [N113]: mk(0, 8800),
      [N114]: mk(0, 8800),
      [N116]: mk(0, 8400),
      [N199]: mk(0, 3100),
      [N2]: mk(100, 3000),
      [N101]: mk(0, 0),
      [N200]: mk(0, 0),
    },
  };

  assert.equal(presaleForAddress(bundle, N112, { spine }).indepLine, 0);
  assert.equal(presaleForAddress(bundle, N115, { spine }).indepLine, 2000);
  assert.equal(presaleForAddress(bundle, N113, { spine }).indepLine, 0);
  assert.equal(presaleForAddress(bundle, N114, { spine }).indepLine, 400);
  assert.equal(presaleForAddress(bundle, N116, { spine }).indepLine, 5300);
  assert.equal(presaleForAddress(bundle, N199, { spine }).indepLine, 0);
  assert.equal(presaleForAddress(bundle, N2, { spine }).indepLine, 3100);
});

test("tp.js formatSummary, formatAddress, and execTool include presale when configured and stay identical when unset", async () => {
  const baseSummary = {
    dataCutTime: 1735000000,
    dataCutBlock: 123,
    totalUsdt: 10000,
    subUsdt: 4000,
    nodeUsdt: 6000,
    subCount: 10,
    subscribers: 8,
    nodeCount: 6,
    registered: 20,
    todayBeijing: { date: "2026-12-24", totalUsdt: 500, subUsdt: 500, nodeUsdt: 0, binds: 2, usdtOut: 0, tpOut: 0 },
  };
  const plainSum = formatSummary(baseSummary);
  assert.doesNotMatch(plainSum, /预售理财/);
  const withSum = formatSummary(baseSummary, { summary: { totalUsd: 6100, totalOrders: 37, uniqueAddresses: 29, todayUsd: 300, todayOrders: 2 } });
  assert.match(withSum, /总业绩：10,000 USDT（认购 4,000 \+ 绑定合约入金 6,000）/);
  assert.match(withSum, /预售理财（单独统计）：6,100 USDT（37 笔 \/ 29 个地址；今日 2 笔 \/ 300 USDT）/);
  assert.match(withSum, /新增业绩 500 USDT（认购 500 \+ 1000U 0）/);

  const addrText = formatAddress({ address: ADDR_1, personalUsdt: 1000, personalSubUsdt: 0, personalNodeUsdt: 1000, teamUsdt: 2000 }, "测试", { personal: 300, team: 900, line: 1200, bigArea: 600, smallArea: 300, todayPersonal: 100, todayOrders: 1, todayTeam: 200, todayTeamOrders: 1, todayLine: 300, todayLineOrders: 2, todayTeamKnown: true });
  assert.match(addrText, /预售理财：个人 300 U ｜ 伞下 900 U ｜ 大区 600 U ｜ 小区 300 U/);
  assert.match(addrText, /今日新增预售理财：合计 300 U（2 笔）（本人 100 U（1 笔）｜伞下 200 U（1 笔））/);
  assert.doesNotMatch(addrText, /总业绩（含预售理财）/);

  // execTool get_presale_summary fails closed when unset
  const noCfg = await execTool({}, "get_presale_summary", {});
  assert.ok(noCfg.error);

  // execTool get_summary keeps presale separate (does NOT merge into on-chain totals)
  clearPresaleCache();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === "/summary.json") return new Response(JSON.stringify(baseSummary), { status: 200 });
    if (u.pathname === "/api/deposits") {
      return new Response(JSON.stringify({ summary: { totalAmountUsd: "6100.0000", validOrders: 37, uniqueAddresses: 29, todayAmountUsd: "300.0000", todayOrders: 2 }, items: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({ summary: {}, items: [] }), { status: 200 });
  };
  try {
    const res = await execTool(
      { TP_DASHBOARD_URL: "https://dash.example.test", PRESALE_SOURCE_URL: FAKE_BASE, PRESALE_SOURCE_TOKEN: FAKE_TOKEN },
      "get_summary",
      {}
    );
    assert.equal(res.totalUsdt, 10000);
    assert.equal(res.totalWithPresaleUsdt, undefined);
    assert.equal(res.todayWithPresaleUsdt, undefined);
    assert.equal(res.presale.totalUsd, 6100);
  } finally {
    globalThis.fetch = origFetch;
    clearPresaleCache();
  }
});

test("handleAgnesQueryUpdate appends presale on authorized card and NEVER calls presale on out-of-scope", async () => {
  clearPresaleCache();
  const origFetch = globalThis.fetch;
  let presaleCalls = 0;
  const ROOT = "0x3333333333333333333333333333333333333333";
  const OUT = "0x4444444444444444444444444444444444444444";

  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === "/api/deposits" || u.pathname === "/api/member-areas") {
      presaleCalls++;
      return new Response(JSON.stringify({
        summary: { totalAmountUsd: "300.0000", validOrders: 1, uniqueAddresses: 1, todayAmountUsd: "0", todayOrders: 0 },
        items: u.pathname === "/api/member-areas"
          ? [{ address: ADDR_1, personal_invest_usd: "300.0000", team_perf_usd: "500.0000", line_perf_usd: "800.0000", big_area_perf_usd: "500.0000", small_area_perf_usd: "0.0000" }]
          : [{ address: ADDR_1, amountUsd: "300.0000", date: "2026-12-20", status: "释放中" }],
      }), { status: 200 });
    }
    if (u.pathname === "/api/notes") return new Response(JSON.stringify({ notes: {} }), { status: 200 });
    if (u.pathname === `/bot/a/${ADDR_1}.json`) {
      return new Response(JSON.stringify({ address: ADDR_1, uplines: [ROOT], personalUsdt: 1000, personalNodeUsdt: 1000, personalSubUsdt: 0, teamUsdt: 2000, teamNodeUsdt: 1000, teamSubUsdt: 1000, directs: [] }), { status: 200 });
    }
    if (u.pathname === `/bot/a/${ROOT}.json`) {
      return new Response(JSON.stringify({ address: ROOT, uplines: [], personalUsdt: 0, teamUsdt: 3000, directs: [] }), { status: 200 });
    }
    if (u.pathname === `/bot/a/${OUT}.json`) {
      return new Response(JSON.stringify({ address: OUT, uplines: [], personalUsdt: 100, teamUsdt: 0, directs: [] }), { status: 200 });
    }
    return new Response("<html>", { status: 200 });
  };

  try {
    const env = {
      ALLOWED_CHAT_ID: OWNER,
      TELEGRAM_BOT_TOKEN: "111222333:FAKE",
      TP_DASHBOARD_URL: "https://dash.example.test",
      PRESALE_SOURCE_URL: FAKE_BASE,
      PRESALE_SOURCE_TOKEN: FAKE_TOKEN,
    };
    const mem = new Map([["tpq:x:cfg:settings", { texts: { prefix: "" } }]]);
    const storage = {
      get: async (k) => mem.get(k),
      put: async (k, v) => { mem.set(k, JSON.parse(JSON.stringify(v))); },
      delete: async (k) => mem.delete(k),
      list: async ({ prefix }) => new Map([...mem].filter(([k]) => k.startsWith(prefix))),
    };
    const sent = [];
    const deps = {
      store: (p, b) => grantStore(storage, p, b),
      tg: async (method, payload) => { sent.push(payload); return { ok: true }; },
      agnesTg: async () => ({ ok: true, result: { id: -1001234567890, type: "supergroup", title: "测试群" } }),
      reply: async () => {},
    };
    const GID = "-1001234567890";
    await handleGrantAdmin(env, `/grant ${GID} ${ROOT}`, deps);

    // Out-of-scope must NOT call presale
    await handleAgnesQueryUpdate({
      message: { message_id: 1, chat: { id: Number(GID), type: "supergroup" }, from: { id: 42, is_bot: false }, text: OUT },
    }, env, deps);
    assert.equal(presaleCalls, 0);

    // In-scope appends standalone presale (NOT merged into on-chain total)
    await handleAgnesQueryUpdate({
      message: { message_id: 2, chat: { id: Number(GID), type: "supergroup" }, from: { id: 42, is_bot: false }, text: ADDR_1 },
    }, env, deps);
    const outText = sent.at(-1).text;
    assert.equal(presaleCalls, 2);
    assert.match(outText, /预售理财：个人 300 U ｜ 伞下 500 U ｜ 大区 500 U ｜ 小区 0 U/);
    assert.doesNotMatch(outText, /总业绩（含预售理财）|private-vault/);

    // 取到了但这个地址确实没有预售理财：明说 0 U，不省略、不当取不到
    const zeroCard = await appendPresaleToCard(env, ADDR_2, "base text", {
      fetchImpl: async () => new Response(JSON.stringify({ items: [] }), { status: 200 }),
    });
    assert.match(zeroCard, /预售理财：个人 0 U ｜ 伞下 0 U/);
    assert.match(zeroCard, /今日新增预售理财：合计 0 U（0 笔）（本人 0 U（0 笔）｜伞下 0 U（0 笔））/);
    // 取不到（上游失败）：明说暂未取到，绝不报假 0
    const naCard = await appendPresaleToCard(env, ADDR_2, "base text", {
      fetchImpl: async () => new Response("boom", { status: 502 }),
    });
    assert.match(naCard, /预售理财：暂未取到/);
    assert.doesNotMatch(naCard, /预售理财：个人 0 U/);
  } finally {
    globalThis.fetch = origFetch;
    clearPresaleCache();
  }
});

test("member-areas 分页拉全：第二页地址不误报 0；分页中途失败判暂未取到", async () => {
  clearPresaleCache();
  const env = { PRESALE_SOURCE_URL: FAKE_BASE, PRESALE_SOURCE_TOKEN: FAKE_TOKEN };
  const page1 = Array.from({ length: 500 }, (_, i) => ({
    address: "0x" + String(i + 1).padStart(40, "0"),
    personal_invest_usd: "1", team_perf_usd: "0", line_perf_usd: "1", big_area_perf_usd: "0", small_area_perf_usd: "0",
  }));
  const mkFetch = (failPage2) => async (url) => {
    const u = String(url);
    if (u.includes("/api/deposits")) return new Response(JSON.stringify({ summary: {}, items: [] }), { status: 200 });
    if (u.includes("page=2")) {
      if (failPage2) return new Response("boom", { status: 502 });
      return new Response(JSON.stringify({ summary: { perf_members: 501 }, items: [
        { address: ADDR_1, personal_invest_usd: "300", team_perf_usd: "900", line_perf_usd: "1200", big_area_perf_usd: "600", small_area_perf_usd: "300" },
      ] }), { status: 200 });
    }
    return new Response(JSON.stringify({ summary: { perf_members: 501 }, items: page1 }), { status: 200 });
  };
  const bundle = await fetchPresaleBundle(env, { fetchImpl: mkFetch(false) });
  assert.equal(bundle.complete, true);
  assert.equal(presaleForAddress(bundle, ADDR_1).personal, 300);
  const broken = await fetchPresaleBundle(env, { fetchImpl: mkFetch(true) });
  assert.equal(broken.complete, false);
  clearPresaleCache();
});


test("今日新增拆本人/伞下/合计：一级独立伞下排除下一节点及其伞下，查不清不报假 0", () => {
  const ROOT = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const CHILD = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const GRAND = "0xcccccccccccccccccccccccccccccccccccccccc";
  const NEXT = "0xdddddddddddddddddddddddddddddddddddddddd";
  const NEXT_CHILD = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const OUTSIDE = "0xffffffffffffffffffffffffffffffffffffffff";
  // 链上上级链：GRAND -> CHILD -> ROOT；NEXT_CHILD -> NEXT -> ROOT；OUTSIDE 无上级
  const referrerMap = buildReferrerMap({ rows: [
    [ROOT, ""], [CHILD, ROOT], [GRAND, CHILD],
    [NEXT, ROOT], [NEXT_CHILD, NEXT], [OUTSIDE, ""],
  ]});
  const row = (todayPersonal, todayOrders) => ({
    personal: 0, team: 0, line: 0, todayPersonal, todayOrders, orders: todayOrders,
  });
  const bundle = {
    summary: { todayOrders: 7 },
    byAddress: {
      [ROOT]: row(100, 1),
      [CHILD]: row(200, 1),
      [GRAND]: row(300, 2),
      [NEXT]: row(400, 1),
      [NEXT_CHILD]: row(500, 1),
      [OUTSIDE]: row(600, 1),
    },
  };

  // 普通伞下：CHILD+GRAND+NEXT+NEXT_CHILD = 1400 / 5 笔；合计 1500 / 6 笔
  const normal = todayPresaleAttribution(bundle, ROOT, { referrerMap });
  assert.equal(normal.todayTeamKnown, true);
  assert.equal(normal.todayTeam, 1400);
  assert.equal(normal.todayTeamOrders, 5);
  assert.equal(normal.todayLine, 1500);
  assert.equal(normal.todayLineOrders, 6);

  // 一级独立伞下：排除 NEXT 本人及其伞下，只剩 CHILD+GRAND = 500 / 3 笔
  const indep = todayPresaleAttribution(bundle, ROOT, { referrerMap, nextAddress: NEXT });
  assert.equal(indep.todayTeam, 500);
  assert.equal(indep.todayTeamOrders, 3);
  assert.equal(indep.todayLine, 600);

  // 上级链索引取不到 / 买家不在索引 / 明细笔数对不上汇总：都判查不清
  assert.equal(todayPresaleAttribution(bundle, ROOT, {}).todayTeamKnown, false);
  const missingBuyer = { summary: { todayOrders: 1 }, byAddress: { [CHILD]: row(200, 1) } };
  assert.equal(todayPresaleAttribution(missingBuyer, ROOT, { referrerMap: new Map([[ROOT, ""]]) }).todayTeamKnown, false);
  const shortDetail = { summary: { todayOrders: 9 }, byAddress: { [ROOT]: row(100, 1) } };
  assert.equal(todayPresaleAttribution(shortDetail, ROOT, { referrerMap }).todayTeamKnown, false);

  // 今天只有本人订单：伞下 0 确知，不需要上级链索引
  const selfOnly = { summary: { todayOrders: 1 }, byAddress: { [ROOT]: row(100, 1) } };
  const selfAttr = todayPresaleAttribution(selfOnly, ROOT, {});
  assert.equal(selfAttr.todayTeamKnown, true);
  assert.equal(selfAttr.todayTeam, 0);
});

test("客服卡片今日新增带伞下：累计为 0 但伞下今天买了也不报假 0", async () => {
  clearPresaleCache();
  const ROOT = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const CHILD = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const todayStr = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const env = {
    PRESALE_SOURCE_URL: FAKE_BASE, PRESALE_SOURCE_TOKEN: FAKE_TOKEN,
    TP_DASHBOARD_URL: "https://dash.example.test",
  };
  const fetchImpl = async (url) => {
    const u = new URL(url);
    if (u.pathname === "/api/deposits") {
      return new Response(JSON.stringify({
        summary: { totalAmountUsd: "200", validOrders: 1, uniqueAddresses: 1, todayAmountUsd: "200", todayOrders: 1 },
        items: [{ address: CHILD, amountUsd: "200", date: todayStr, status: "释放中" }],
      }), { status: 200 });
    }
    if (u.pathname === "/api/member-areas") {
      return new Response(JSON.stringify({
        summary: { total_members: 2, perf_members: 1 },
        items: [{ address: CHILD, personal_invest_usd: "200", team_perf_usd: "0", line_perf_usd: "200", big_area_perf_usd: "0", small_area_perf_usd: "0" }],
      }), { status: 200 });
    }
    if (u.pathname === "/regions.json") return new Response(JSON.stringify({ rows: [] }), { status: 200 });
    // 根目录 tree.json 只有旧合约子集（这里故意不含 CHILD），完整上级链在 all/tree.json；
    // 若误读根目录，今日伞下会被判「暂未取到」。
    if (u.pathname === "/tree.json") {
      return new Response(JSON.stringify({ rows: [[ROOT, ""]] }), { status: 200 });
    }
    if (u.pathname === "/all/tree.json") {
      return new Response(JSON.stringify({ rows: [[ROOT, ""], [CHILD, ROOT]] }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  };
  const card = await appendPresaleToCard(env, ROOT, "base text", { fetchImpl });
  assert.match(card, /预售理财：个人 0 U ｜ 伞下 0 U/);
  assert.match(card, /今日新增预售理财：合计 200 U（1 笔）（本人 0 U（0 笔）｜伞下 200 U（1 笔））/);
  clearPresaleCache();
});

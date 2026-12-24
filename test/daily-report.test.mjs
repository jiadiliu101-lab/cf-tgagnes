// Unit tests for the official daily-report renderer and the already-sent lock.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  render as renderLocked,
  reportDateFromScheduledTime,
  isNearBeijingMidnight,
  clocksHM,
  fmtTp,
  fmtUsdt,
  formatReportDate,
  pendingChangeText,
  rateText,
} from "../src/locked-layout.mjs";
import {
  memoryLock,
  alreadySent,
  stampSent,
  sentKey,
  runDailyReportCron,
  buildModelFromSources,
  pickOfficialPack,
  reportDateFromScheduledTime as reportDateFromCron,
} from "../src/tp-daily-report.mjs";

test("number formatting: USDT up to 2 decimals, TP up to 4, trim trailing zeros", () => {
  assert.equal(fmtUsdt(2766.8), "2,766.8");
  assert.equal(fmtUsdt(57810), "57,810");
  assert.equal(fmtUsdt(4135.227373), "4,135.23");
  assert.equal(fmtUsdt(14286.222), "14,286.22");
  assert.equal(fmtUsdt(2611.922), "2,611.92");
  assert.equal(fmtUsdt(-2.745033), "-2.75");
  assert.equal(fmtTp(5859.044444), "5,859.0444");
  assert.equal(fmtTp(15500), "15,500");
  assert.equal(fmtTp(52761.918093), "52,761.9181");
  assert.equal(fmtTp(14844.705332), "14,844.7053");
  assert.equal(fmtTp(6284.905993), "6,284.906");
  assert.equal(fmtTp(40471.823227), "40,471.8232");
});

test("date header is M.DD of the Beijing report day", () => {
  assert.equal(formatReportDate("2026-11-30"), "11.30");
  assert.equal(formatReportDate("2026-01-05"), "1.05");
});

test("withdraw rate = withdraw / performance, 2 decimals", () => {
  assert.equal(rateText(49424.01, 363860), "13.58%");
  assert.equal(rateText(6607.64, 36730), "17.99%");
  assert.equal(rateText(5, 0), "—");
  assert.equal(rateText(0, 100), "0.00%");
});

test("team pending-change text", () => {
  assert.equal(pendingChangeText(0, 0), "0");
  assert.equal(pendingChangeText(null, null), "0");
  assert.equal(pendingChangeText(-2.745033, 0), "-2.75");
  assert.equal(pendingChangeText(0, 6284.905993), "TP +6,284.906");
  assert.equal(pendingChangeText(32.14, -485.4369), "USDT +32.14 / TP -485.4369");
});

test("report date at Beijing 00:00 / slightly late is the day that just ended", () => {
  // 2026-11-30 16:00:00 UTC = 2026-12-01 00:00 BJ → report 2026-11-30
  const fire = Date.UTC(2026, 10, 30, 16, 0, 0);
  assert.equal(reportDateFromScheduledTime(fire), "2026-11-30");
  assert.equal(reportDateFromCron(fire), "2026-11-30");
  assert.equal(reportDateFromScheduledTime(Date.UTC(2026, 10, 30, 16, 10, 0)), "2026-11-30");
});

test("near midnight: 23:58 Beijing is near, 15:40 is not", () => {
  assert.equal(isNearBeijingMidnight(1795881532), true); // 2026-11-28 23:58:52 BJ
  assert.equal(isNearBeijingMidnight(1795938007), false); // 2026-11-29 15:40:07 BJ
  const clk = clocksHM(1795938007);
  assert.equal(clk.bj, "15:40");
  assert.equal(clk.u7, "14:40");
});

const EXPECTED_1130 = `TokenPLUS AI 内部数据汇总日期：11.30
1. 总业绩（当日累计）
- 实际总业绩：123,060
- 累计认购：21,060
- 累计 1000U 入金：102,000
- 累计新增注册：2,175
- 累计提现：14,286.22
- 【累计提现率】11.61%
- 累计 TP：52,761.9181

2. 当日增量数据
- 当日新增业绩：27,960（认购 960 / 入金 27,000）
- 当日新增注册：71
- 当日 USDT 已领取：2,611.92（58 笔）
- 【当日提现率】9.34%
- 当日 TP 已领取：14,844.7053（67 笔）
- 当日 USDT 待领取：4,811.73（当日变动 -9.57）
- 当日 TP 待领取：40,471.8232（尚未释放 48,947.3591 / 当日变动 +12,595.5856）

3. TP团队 业绩（去重）
- 团队所有业绩：17,380
- 团队当日新增业绩：160
- 独立注册：15
- 当日提现：66.8
- 【提现率】当日 41.75% · 累计 8.55%
- 当日 TP 已领取：2,720
- 待领取变动：-59.3

4. Moore团队 业绩（去重）
- 团队所有业绩：98,030
- 团队当日新增业绩：27,790
- 独立注册：55
- 当日提现：2,541
- 【提现率】当日 9.14% · 累计 7.43%
- 当日 TP 已领取：12,124.7053
- 待领取变动：USDT +48.07 / TP +12,595.5856

5. 公司账号 业绩（去重）
- 公司号所有业绩：6,460

6. 预售理财业绩（单独统计，不计入总业绩）
- 预售理财：暂未取到`;

// 11-30 定格快照（看板 /snapshots/2026-11-30*.json、/bot/snap-2026-11-30.json 精简版，去掉报告不用的逐地址数组），
// 12-05 核对：公司段从 0x2227…（序号 200）起 = 6,460；待领取基准 = 11-29 23:59:59 逐地址链上读数。
// 12-01 实际发出的日报写的是公司号 6,030（当时代码有误，已查明不补发）。
const FIX1130 = JSON.parse(readFileSync(new URL("./fixtures/2026-11-30.json", import.meta.url), "utf8"));

test("11-30 frozen snapshot renders the official template", () => {
  const botSnap = FIX1130.botSnap;
  const snapRegions = FIX1130.regions;
  const packBot = pickOfficialPack({
    date: "2026-11-30",
    summary: { todayBeijing: { date: "2026-12-01" } },
    regions: null,
    snap: null,
    snapRegions,
    botSnap,
  });
  assert.equal(packBot.ok, true);
  assert.equal(packBot.source, "bot-snap");
  const pack2 = pickOfficialPack({
    date: "2026-11-30",
    summary: { todayBeijing: { date: "2026-12-01" } },
    regions: null,
    snap: FIX1130.snap,
    snapRegions,
    botSnap,
  });
  assert.equal(pack2.source, "snapshot");
  const model = buildModelFromSources(pack2.modelInput);
  const text = renderLocked(model);
  assert.equal(text, EXPECTED_1130);
  assert.doesNotMatch(text, /[\u{1F300}-\u{1FAFF}]/u);
  assert.doesNotMatch(text, /曼谷/);
  assert.doesNotMatch(text, /昨日|未定格|已定格|简要分析/);
});

test("already-sent lock skips a second send and does not stamp on failure", async () => {
  const lock = memoryLock();
  const date = "2026-11-29";
  // 16:20 UTC = 最后一次尝试，允许用实时数据兜底。
  const fire = { scheduledTime: Date.UTC(2026, 10, 29, 16, 20, 0) };
  const env = { HOST_TG_BOT_TOKEN: "TGTOKEN", ALLOWED_CHAT_ID: "6911005579", TP_DASHBOARD_URL: "https://dash.test" };
  const sources = {
    summary: {
      dataCutTime: 1795881532, dataCutBlock: 1, totalUsdt: 20, registered: 310, usdtWithdrawn: 0, tpDelivered: 0,
      subUsdt: 20, nodeUsdt: 0,
      todayBeijing: { date: "2026-11-29", totalUsdt: 20, binds: 310, usdtOut: 0, tpOut: 0, subUsdt: 20, nodeUsdt: 0 },
    },
    regions: {
      checksum: { totalUsdt: 20, totalRegs: 310, totalWithdraw: 0, totalTp: 0, outsideUsdt: 0, outsideRegs: 0 },
      periodChecksum: { totalUsdt: 20, totalRegs: 310, totalWithdraw: 0, totalTp: 0 },
      segments: [],
      outsideSum: { usdt: 0, regs: 0, pendingUsdt: 0, pendingTp: 0 },
    },
    snap: null, snapRegions: null, botSnap: null,
  };

  const failed = await runDailyReportCron(fire, env, {
    lock,
    fetchSources: async () => sources,
    send: async () => ({ ok: false, description: "boom" }),
  });
  assert.equal(failed.error, "send-failed");
  assert.equal(await alreadySent(lock, date), false);

  const sent = [];
  const first = await runDailyReportCron(fire, env, {
    lock,
    fetchSources: async () => sources,
    send: async (token, chat, text) => { sent.push({ token, chat, text }); return { ok: true }; },
  });
  assert.equal(first.ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chat, "6911005579");
  assert.equal(sent[0].token, "TGTOKEN");
  assert.match(sent[0].text, /TokenPLUS AI 内部数据汇总日期：11\.29/);
  assert.match(sent[0].text, /实际总业绩：20/);
  assert.doesNotMatch(sent[0].text, /已定格/);
  assert.equal(await alreadySent(lock, date), true);
  assert.ok(await lock.get(sentKey(date)));

  const second = await runDailyReportCron(fire, env, {
    lock,
    fetchSources: async () => { throw new Error("should not fetch"); },
    send: async () => { throw new Error("should not send"); },
  });
  assert.equal(second.skipped, "already-sent");
  assert.equal(sent.length, 1);
});

test("pickOfficialPack uses live summary when todayBeijing is the report date", () => {
  const pack = pickOfficialPack({
    date: "2026-11-29",
    summary: { totalUsdt: 100, registered: 10, subUsdt: 40, nodeUsdt: 60, todayBeijing: { date: "2026-11-29", totalUsdt: 90, subUsdt: 30, nodeUsdt: 60 }, dataCutTime: 1 },
    regions: { segments: [], checksum: {}, periodChecksum: {}, outsideSum: {} },
    snap: null, snapRegions: null, botSnap: null,
  });
  assert.equal(pack.ok, true);
  assert.equal(pack.source, "live");
  const model = buildModelFromSources(pack.modelInput);
  assert.equal(model.date, "2026-11-29");
  assert.equal(model.preview, false);
  assert.equal(model.total.dayUsdt, 90);
  assert.equal(model.total.cumUsdt, 100);
  assert.equal(model.total.subUsdt, 40);
  assert.equal(model.total.daySubUsdt, 30);
  assert.equal(model.total.nodeUsdt, 60);
});

test("pickOfficialPack refuses live data after the day has rolled", () => {
  const pack = pickOfficialPack({
    date: "2026-11-29",
    summary: { totalUsdt: 100, todayBeijing: { date: "2026-11-30", totalUsdt: 0 } },
    regions: { segments: [] },
    snap: null, snapRegions: null, botSnap: null,
  });
  assert.equal(pack.ok, false);
  assert.equal(pack.reason, "no-frozen-snapshot-and-live-day-mismatch");
});

test("00:00 / 00:10 遇到未定格的实时数据先不发，等定格快照；00:20 才用实时兜底", async () => {
  const lock = memoryLock();
  const env = { HOST_TG_BOT_TOKEN: "TGTOKEN", ALLOWED_CHAT_ID: "6911005579", TP_DASHBOARD_URL: "https://dash.test" };
  const live = {
    summary: {
      dataCutTime: 1795881532, dataCutBlock: 1, totalUsdt: 20, registered: 310, usdtWithdrawn: 0, tpDelivered: 0, subUsdt: 20, nodeUsdt: 0,
      todayBeijing: { date: "2026-11-29", totalUsdt: 20, binds: 310, usdtOut: 0, tpOut: 0, subUsdt: 20, nodeUsdt: 0 },
    },
    regions: {
      checksum: { totalUsdt: 20, totalRegs: 310, totalWithdraw: 0, totalTp: 0, outsideUsdt: 0, outsideRegs: 0 },
      periodChecksum: { totalUsdt: 20, totalRegs: 310, totalWithdraw: 0, totalTp: 0 },
      segments: [], outsideSum: { usdt: 0, regs: 0, pendingUsdt: 0, pendingTp: 0 },
    },
    snap: null, snapRegions: null, botSnap: null,
  };
  const sent = [];
  const send = async (_t, _c, text) => { sent.push(text); return { ok: true }; };
  for (const [min, cron] of [[0, "0 16 * * *"], [10, "10 16 * * *"]]) {
    const r = await runDailyReportCron({ cron, scheduledTime: Date.UTC(2026, 10, 29, 16, min, 0) }, env, { lock, fetchSources: async () => live, send });
    assert.equal(r.skipped, "waiting-for-snapshot");
  }
  assert.equal(sent.length, 0);
  assert.equal(await alreadySent(lock, "2026-11-29"), false);
  const last = await runDailyReportCron({ cron: "20 16 * * *", scheduledTime: Date.UTC(2026, 10, 29, 16, 20, 0) }, env, { lock, fetchSources: async () => live, send });
  assert.equal(last.ok, true);
  assert.equal(last.source, "live");
  assert.equal(sent.length, 1);
});

test("日报单独附上预售理财业绩（Moore团队 / TP团队 / 公司账号），绝不混入链上总业绩", async () => {
  const lock = memoryLock();
  const env = { HOST_TG_BOT_TOKEN: "TGTOKEN", ALLOWED_CHAT_ID: "6911005579", TP_DASHBOARD_URL: "https://dash.test" };
  const live = {
    summary: {
      dataCutTime: 1795881532, dataCutBlock: 1, totalUsdt: 1000, registered: 50, usdtWithdrawn: 100, tpDelivered: 0, subUsdt: 1000, nodeUsdt: 0,
      todayBeijing: { date: "2026-12-24", totalUsdt: 200, binds: 5, usdtOut: 20, tpOut: 0, subUsdt: 200, nodeUsdt: 0 },
    },
    regions: {
      checksum: { totalUsdt: 1000, totalRegs: 50, totalWithdraw: 100, totalTp: 0, outsideUsdt: 0, outsideRegs: 0 },
      periodChecksum: { totalUsdt: 200, totalRegs: 5, totalWithdraw: 20, totalTp: 0 },
      segments: [], outsideSum: { usdt: 0, regs: 0, pendingUsdt: 0, pendingTp: 0 },
    },
    snap: null, snapRegions: null, botSnap: null,
  };
  const sent = [];
  const res = await runDailyReportCron(
    { cron: "20 16 * * *", scheduledTime: Date.UTC(2026, 11, 24, 16, 20, 0) },
    env,
    {
      lock,
      fetchSources: async () => live,
      fetchPresale: async () => ({
        cumUsd: 16400,
        dayUsd: 5200,
        dayOrders: 10,
        rows: [
          { id: "moore", name: "Moore团队", excludeFromTotal: false, cumUsd: 13300, dayUsd: 2200, dayOrders: 8 },
          { id: "tp", name: "TP团队", excludeFromTotal: false, cumUsd: 3100, dayUsd: 3000, dayOrders: 2 },
          { id: "company", name: "公司账号", excludeFromTotal: true, cumUsd: 0, dayUsd: 0, dayOrders: 0 },
        ],
      }),
      send: async (_t, _c, text) => { sent.push(text); return { ok: true }; },
    }
  );
  assert.equal(res.ok, true);
  assert.equal(sent.length, 1);
  const text = sent[0];
  // Pure on-chain totals remain untouched!
  assert.match(text, /- 实际总业绩：1,000\n/);
  assert.match(text, /- 当日新增业绩：200（/);
  // Separate presale section appended cleanly
  assert.match(text, /6\. 预售理财业绩（单独统计，不计入总业绩）/);
  assert.match(text, /- 累计预售理财：16,400 U（当日新增 5,200 U（10 笔））/);
  assert.match(text, /- Moore团队：累计 13,300 U（当日新增 2,200 U（8 笔））/);
  assert.match(text, /- TP团队：累计 3,100 U（当日新增 3,000 U（2 笔））/);
  assert.match(text, /- 公司账号（不计入合计）：累计 0 U/);
});

test("内部汇总预售理财为 0 明说 0，取不到明说暂未取到", () => {
  const base = { date: "2026-12-24", total: {}, segs: [] };
  const zero = renderLocked({ ...base, presale: { cumUsd: 0, dayUsd: 0, dayOrders: 0, rows: [
    { name: "Moore团队", cumUsd: 0, dayUsd: 0, dayOrders: 0 },
    { name: "TP团队", cumUsd: 0, dayUsd: 0, dayOrders: 0 },
    { name: "公司账号", excludeFromTotal: true, cumUsd: 0, dayUsd: 0, dayOrders: 0 },
  ] } });
  assert.match(zero, /预售理财业绩（单独统计，不计入总业绩）/);
  assert.match(zero, /- 累计预售理财：0 U（当日新增 0 U（0 笔））/);
  assert.match(zero, /- Moore团队：累计 0 U/);
  const na = renderLocked({ ...base, presale: null });
  assert.match(na, /- 预售理财：暂未取到/);
});

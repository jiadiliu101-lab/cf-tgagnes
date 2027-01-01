import test from "node:test";
import assert from "node:assert/strict";
import {
  formatSettleText,
  fmtAmt,
  payingRows,
  sortNotedTree,
  referrerMapFromRows,
  accumulatePaying,
  SETTLE_FIRST_DAY,
  settleSentKey,
  alreadySent,
  stampSent,
  runSettlePushCron,
  isSettleCron,
  isDailyReportCron,
  reportDateFromScheduledTime,
} from "../src/tp-settle-push.mjs";
import { memoryLock } from "../src/tp-daily-report.mjs";

const rec = {
  date: "2026-11-30",
  totals: { paying: { indep: 27960, pay: 5592 } },
  rows: [
    { note: "赵姐", region: "moore", address: "0xa", indep: 16150, pay: 3230, selfTeam: 16150 },
    { note: "公司", region: "company", address: "0xb", indep: 0, pay: 0, selfTeam: 0 },
    { note: "A总", region: "moore", address: "0xc", indep: 10, pay: 2, selfTeam: 10 },
    { note: "天意", region: "tp", address: "0xd", indep: 110, pay: 22, selfTeam: 110 },
  ],
};

test("formatSettleText lists paying names, amounts, total; skips company; test prefix", () => {
  const t = formatSettleText(rec);
  assert.match(t, /^TP 每日结算 · 2026-11-30/);
  assert.match(t, /北京时间 00:00:00 至 23:59:59/);
  assert.match(t, /赵姐/);
  assert.match(t, /独立业绩 16,150\.00/);
  assert.match(t, /应结算 3,230\.00/);
  assert.match(t, /合计（应结算）\s+独立业绩 27,960\.00\s+应结算 5,592\.00/);
  assert.match(t, /【Moore团队】/);
  assert.match(t, /【TP团队】/);
  assert.match(t, /【公司账号 · 不结算】/);
  assert.match(t, /公司 不结算\s+独立业绩 0\.00\s+应结算 —/);
  assert.equal(t.startsWith("测试"), false);
  const testText = formatSettleText(rec, { test: true });
  assert.ok(testText.startsWith("测试\n"));
  assert.equal(payingRows(rec).map((r) => r.note).join(","), "赵姐,天意,A总");
  assert.equal(fmtAmt(27960), "27,960.00");
});

test("16:00 UTC (Beijing 00:00) cron date is the Beijing day that just ended", () => {
  // 2026-11-30 16:00 UTC = 2026-12-01 00:00 Beijing → previous BJ day 2026-11-30
  assert.equal(reportDateFromScheduledTime(Date.parse("2026-11-30T16:00:00Z")), "2026-11-30");
  assert.equal(reportDateFromScheduledTime(Date.parse("2026-11-30T16:10:00Z")), "2026-11-30");
  assert.equal(reportDateFromScheduledTime(Date.parse("2026-11-30T16:20:00Z")), "2026-11-30");
  assert.equal(reportDateFromScheduledTime(Date.parse("2026-12-01T16:00:00Z")), "2026-12-01");
  assert.ok(isSettleCron({ cron: "0 16 * * *" }));
  assert.ok(isSettleCron({ cron: "10 16 * * *" }));
  assert.ok(isSettleCron({ cron: "20 16 * * *" }));
  assert.equal(isSettleCron({ cron: "0 17 * * *" }), false);
  assert.ok(isDailyReportCron({ cron: "0 16 * * *" }));
  assert.ok(isDailyReportCron({ cron: "10 16 * * *" }));
  assert.ok(isDailyReportCron({ cron: "20 16 * * *" }));
  // 00:05 / 00:06 重试轮（北京）：刷新慢时内部汇总不再滑到 00:10
  assert.ok(isDailyReportCron({ cron: "5 16 * * *" }));
  assert.ok(isSettleCron({ cron: "5 16 * * *" }));
  assert.ok(isSettleCron({ cron: "30 16 * * *" }));
  assert.ok(isSettleCron({ cron: "40 16 * * *" }));
  assert.ok(isSettleCron({ cron: "50 16 * * *" }));
  assert.ok(isSettleCron({ cron: "10 17 * * *" })); // 北京 01:10 定格迟到最后一次重试
  assert.ok(isDailyReportCron({ cron: "10 17 * * *" }));
  assert.equal(isSettleCron({ cron: "20 17 * * *" }), false);
  assert.ok(isDailyReportCron({ cron: "*/2 * * * *", scheduledTime: Date.parse("2026-12-22T16:06:00Z") }));
  assert.ok(isSettleCron({ cron: "*/2 * * * *", scheduledTime: Date.parse("2026-12-22T16:06:00Z") }));
  assert.equal(isDailyReportCron({ cron: "*/2 * * * *", scheduledTime: Date.parse("2026-12-22T16:04:00Z") }), false);
  assert.equal(isDailyReportCron({ cron: "*/2 * * * *", scheduledTime: Date.parse("2026-12-22T16:08:00Z") }), false);
});

test("cron freezes first, sends text, skips second time; does not stamp when not ready", async () => {
  const lock = memoryLock();
  const env = { ENG_TG_BOT_TOKEN: "eng", HOST_TG_BOT_TOKEN: "x", ALLOWED_CHAT_ID: "6911005579" };
  const event = { scheduledTime: Date.parse("2026-11-30T16:00:00Z"), cron: "0 16 * * *" };
  const sent = [];
  const r1 = await runSettlePushCron(event, env, {
    lock,
    referrerMap: null,
    cumulative: null,
    freeze: async () => ({ rec }),
    send: async (tok, chat, text) => { sent.push({ tok, chat, text }); return { ok: true }; },
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.date, "2026-11-30");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chat, "6911005579");
  assert.equal(sent[0].tok, "eng"); // 截图机器人优先，不走旧机器人
  assert.match(sent[0].text, /TP 每日结算 · 2026-11-30/);
  assert.equal(sent[0].text.includes("测试"), false);
  assert.equal(await alreadySent(lock, "2026-11-30"), true);
  assert.equal(settleSentKey("2026-11-30"), "settle:sent:2026-11-30");

  const r2 = await runSettlePushCron(event, env, {
    lock,
    referrerMap: null,
    cumulative: null,
    freeze: async () => ({ rec }),
    send: async () => { sent.push("again"); return { ok: true }; },
  });
  assert.equal(r2.skipped, "already-sent");
  assert.equal(sent.length, 1);

  const lock2 = memoryLock();
  const r3 = await runSettlePushCron(event, env, {
    lock: lock2,
    referrerMap: null,
    cumulative: null,
    freeze: async () => ({ error: "snapshot-not-frozen", date: "2026-11-30" }),
    send: async () => { sent.push("nope"); return { ok: true }; },
  });
  assert.equal(r3.skipped, "snapshot-not-frozen");
  assert.equal(await alreadySent(lock2, "2026-11-30"), false);
  assert.equal(sent.length, 1);
});

test("freezeThenLoad is used before send (order recorded)", async () => {
  const order = [];
  const lock = memoryLock();
  await runSettlePushCron({ scheduledTime: Date.parse("2026-11-30T16:00:00Z"), cron: "0 16 * * *" }, { HOST_TG_BOT_TOKEN: "x" }, {
    lock,
    referrerMap: null,
    cumulative: null,
    freeze: async (date) => { order.push("freeze:" + date); return { rec }; },
    send: async () => { order.push("send"); return { ok: true }; },
  });
  assert.deepEqual(order, ["freeze:2026-11-30", "send"]);
});

test("tree order: upline before downline, siblings by selfTeam desc", () => {
  const rows = [
    { address: "0xroot", note: "根", selfTeam: 300, pay: 1, indep: 50, region: "moore" },
    { address: "0xsmall", note: "小", selfTeam: 50, pay: 1, indep: 50, region: "moore" },
    { address: "0xbig", note: "大", selfTeam: 200, pay: 1, indep: 80, region: "moore" },
    { address: "0xkid", note: "孙", selfTeam: 80, pay: 1, indep: 80, region: "moore" },
    { address: "0xother", note: "另一棵", selfTeam: 10, pay: 1, indep: 10, region: "tp" },
  ];
  const ref = referrerMapFromRows([
    { address: "0xroot", referrer: "" },
    { address: "0xbig", referrer: "0xroot" },
    { address: "0xsmall", referrer: "0xroot" },
    { address: "0xkid", referrer: "0xmid" },
    { address: "0xmid", referrer: "0xbig" },
    { address: "0xother", referrer: "" },
  ]);
  const ordered = sortNotedTree(rows, ref).map((r) => r.note + ":" + r.treeDepth);
  assert.deepEqual(ordered, ["根:0", "大:1", "孙:2", "小:1", "另一棵:0"]);
  const rec = { date: "2026-11-30", rows, totals: { paying: { indep: 270, pay: 5 } } };
  const text = formatSettleText(rec, { ref });
  const names = text.split("\n").filter((l) => /独立业绩/.test(l) && !l.includes("合计") && !l.includes("小计")).map((l) => l.trim().replace(/^L\d+\s+/, "").split(/\s+/)[0]);
  assert.deepEqual(names, ["另一棵", "根", "大", "孙", "小"]); // region order: TP then Moore, tree order within each
});

test("SETTLE_FIRST_DAY is 2026-11-27; cumulative sums days and is appended to the text", () => {
  assert.equal(SETTLE_FIRST_DAY, "2026-11-27");
  const day2 = {
    date: "2026-12-01",
    totals: { paying: { indep: 100, pay: 20 } },
    rows: [
      { note: "赵姐", region: "moore", address: "0xa", indep: 80, pay: 16, selfTeam: 16230 },
      { note: "天意", region: "tp", address: "0xd", indep: 20, pay: 4, selfTeam: 130 },
    ],
  };
  const cum = accumulatePaying({ "2026-11-30": rec, "2026-12-01": day2 }, { from: SETTLE_FIRST_DAY, to: "2026-12-01" });
  assert.equal(cum.from, "2026-11-30");
  assert.equal(cum.to, "2026-12-01");
  assert.equal(cum.totals.paying.indep, 28060);
  assert.equal(cum.totals.paying.pay, 5612);
  const zhao = cum.rows.find((r) => r.note === "赵姐");
  assert.equal(zhao.indep, 16230);
  assert.equal(zhao.pay, 3246);
  const text = formatSettleText(day2, { cumulative: cum });
  assert.match(text, /^TP 每日结算 · 2026-12-01/);
  assert.match(text, /累计结算 · 2026-11-30 至 2026-12-01/);
  assert.match(text, /从结算首日 2026-11-27 起至当日的已定格合计（北京时间）/);
  assert.match(text, /合计（应结算）\s+独立业绩 28,060\.00\s+应结算 5,612\.00/);
  const dailyOnly = formatSettleText(day2);
  assert.equal(dailyOnly.includes("累计结算"), false);
});

test("first period 11-27 through 11-30 combines into one cumulative starting point", () => {
  const days = {
    "2026-11-27": { date: "2026-11-27", totals: { paying: { indep: 0, pay: 0 } }, rows: [{ note: "赵姐", region: "moore", address: "0xa", indep: 0, pay: 0, selfTeam: 1 }] },
    "2026-11-28": { date: "2026-11-28", totals: { paying: { indep: 10, pay: 2 } }, rows: [{ note: "赵姐", region: "moore", address: "0xa", indep: 10, pay: 2, selfTeam: 2 }] },
    "2026-11-29": { date: "2026-11-29", totals: { paying: { indep: 100, pay: 20 } }, rows: [{ note: "赵姐", region: "moore", address: "0xa", indep: 100, pay: 20, selfTeam: 3 }] },
    "2026-11-30": rec,
  };
  const first = accumulatePaying(days, { from: SETTLE_FIRST_DAY, to: "2026-11-30" });
  assert.equal(first.from, "2026-11-27");
  assert.equal(first.to, "2026-11-30");
  assert.equal(first.totals.paying.indep, 28070);
  assert.equal(first.totals.paying.pay, 5614);
  const later = {
    date: "2026-12-01",
    totals: { paying: { indep: 5, pay: 1 } },
    rows: [{ note: "赵姐", region: "moore", address: "0xa", indep: 5, pay: 1, selfTeam: 4 }],
  };
  const cum = accumulatePaying({ ...days, "2026-12-01": later }, { from: SETTLE_FIRST_DAY, to: "2026-12-01" });
  assert.equal(cum.totals.paying.indep, 28075);
  const text = formatSettleText(later, { cumulative: cum });
  assert.match(text, /TP 每日结算 · 2026-12-01/);
  assert.match(text, /累计结算 · 2026-11-27 至 2026-12-01/);
});

test("only 一级 is pushed: 二级/三级 roll up into nearest 一级 of the same team; root is not 一级", () => {
  const root = "0x91af615af7eb28370b1e419cce75ab55f1094437";
  const r = {
    date: "2026-12-01",
    totals: { paying: { indep: 6000, pay: 1200 } },
    rows: [
      { note: "薛总", region: "tp", address: "0x1", indep: 1000, pay: 200, selfTeam: 5000 },
      { note: "二级：CK", region: "tp", address: "0x2", indep: 2000, pay: 400, selfTeam: 4000 },
      { note: "三级：Steve", region: "tp", address: "0x3", indep: 1000, pay: 200, selfTeam: 1000 },
      { note: "二级：孤儿", region: "moore", address: "0x4", indep: 2000, pay: 400, selfTeam: 2000 },
    ],
  };
  const ref = new Map([["0x1", root], ["0x2", "0x1"], ["0x3", "0x2"], ["0x4", root]]);
  const t = formatSettleText(r, { ref, notesNow: { [root]: "一级根" } });
  assert.match(t, /L1 薛总\s+独立业绩 4,000\.00\s+应结算 800\.00/);
  assert.doesNotMatch(t, /CK|Steve/);
  assert.match(t, /二级：孤儿/);
  assert.match(t, /合计（应结算）\s+独立业绩 6,000\.00\s+应结算 1,200\.00/);
});

test("结算文字末尾单独附预售理财（大区累计/当日），不参与应结算；0 明说 0，取不到明说暂未取到", () => {
  const withP = formatSettleText(rec, { presale: { cumUsd: 16400, dayUsd: 5200, dayOrders: 10, rows: [
    { name: "Moore团队", cumUsd: 13300, dayUsd: 2200, dayOrders: 8 },
    { name: "TP团队", cumUsd: 3100, dayUsd: 3000, dayOrders: 2 },
    { name: "公司账号", excludeFromTotal: true, cumUsd: 0, dayUsd: 0, dayOrders: 0 },
  ] } });
  assert.match(withP, /【预售理财 · 单独统计，不参与应结算】/);
  assert.match(withP, /合计\s+累计 16,400\.00 U\s+当日新增 5,200\.00 U（10 笔）/);
  assert.match(withP, /Moore团队\s+累计 13,300\.00 U\s+当日新增 2,200\.00 U（8 笔）/);
  assert.match(withP, /公司账号（不计入合计）\s+累计 0\.00 U/);
  // 应结算合计不受预售理财影响
  assert.match(withP, /合计（应结算）\s+独立业绩 27,960\.00\s+应结算 5,592\.00/);
  const zero = formatSettleText(rec, { presale: { cumUsd: 0, dayUsd: 0, dayOrders: 0, rows: [] } });
  assert.match(zero, /合计\s+累计 0\.00 U\s+当日新增 0\.00 U（0 笔）/);
  const na = formatSettleText(rec);
  assert.match(na, /预售理财：暂未取到（单独统计，不参与应结算）/);
});

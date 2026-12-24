import test from "node:test";
import assert from "node:assert/strict";
import {
  runPresaleDepositWatch,
  renderPresaleDeposits,
  newPresaleDeposits,
  PRESALE_STATE_KEY,
  MAX_LINES,
} from "../src/presale-deposit-watch.mjs";

const memLock = (init) => {
  const m = new Map(init ? [[PRESALE_STATE_KEY, JSON.stringify(init)]] : []);
  return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); } };
};

const item = (id, amountUsd, extra = {}) => ({
  id: String(id),
  orderId: `DEP-${id}`,
  address: "0x1234567890abcdef1234567890abcdef12345678",
  amountUsd: String(amountUsd),
  time: `2026-12-24 21:${String(id % 60).padStart(2, "0")}:00`,
  date: "2026-12-24",
  source: "普通理财",
  status: "释放中",
  ...extra,
});

test("first run only initializes state without sending historical orders", async () => {
  const lock = memLock();
  const sent = [];
  const r = await runPresaleDepositWatch({
    lock,
    fetchFeed: async () => ({ updatedAt: "2026-12-24 21:30:00", items: [item(10, 300), item(9, 100)] }),
    send: async (t) => { sent.push(t); return { ok: true }; },
  });
  assert.equal(r.skipped, "initialized");
  assert.equal(r.lastNumId, 10);
  assert.equal(sent.length, 0);
});

test("sends only new valid presale deposits oldest-first, skips void orders, then advances", async () => {
  const lock = memLock({ lastNumId: 10, seenIds: ["10"] });
  const sent = [];
  const feed = {
    updatedAt: "2026-12-24 21:36:00",
    items: [
      item(13, 500, { status: "已撤销" }),
      item(12, 1000, { source: "预售包", time: "2026-12-24 21:35:00" }),
      item(11, 300, { source: "普通理财", time: "2026-12-24 21:31:00" }),
      item(10, 300, { time: "2026-12-24 21:20:00" }),
      item(8, 200, { time: "2026-12-24 21:10:00" }),
    ],
  };
  const r = await runPresaleDepositWatch({
    lock,
    fetchFeed: async () => feed,
    send: async (t) => { sent.push(t); return { ok: true }; },
  });
  assert.equal(r.sent, true);
  assert.equal(r.count, 2);
  const text = sent[0];
  assert.match(text, /^预售理财入金通知：新增 2 笔，合计 1,300 U/);
  assert.match(text, /普通理财 1 笔 300 U；预售包 1 笔 1,000 U/);
  assert.ok(text.indexOf("DEP-11") < text.indexOf("DEP-12"));
  assert.doesNotMatch(text, /DEP-13/);
  assert.doesNotMatch(text, /\|---/);
  assert.match(text, /数据时间：北京 12-24 21:36/);

  const again = await runPresaleDepositWatch({
    lock,
    fetchFeed: async () => feed,
    send: async (t) => { sent.push(t); return { ok: true }; },
  });
  assert.equal(again.skipped, "no-new");
  assert.equal(sent.length, 1);
});

test("send failure does not advance state so next run retries", async () => {
  const lock = memLock({ lastNumId: 10, seenIds: ["10"] });
  const r = await runPresaleDepositWatch({
    lock,
    fetchFeed: async () => ({ items: [item(11, 300), item(10, 100)] }),
    send: async () => ({ ok: false, description: "tg err" }),
  });
  assert.equal(r.error, "send-failed");
  assert.equal(JSON.parse(lock.m.get(PRESALE_STATE_KEY)).lastNumId, 10);
});

test("fetch failure returns error without throwing", async () => {
  const r = await runPresaleDepositWatch({
    lock: memLock({ lastNumId: 10, seenIds: ["10"] }),
    fetchFeed: async () => { throw new Error("timeout"); },
    send: async () => ({ ok: true }),
  });
  assert.equal(r.error, "fetch-failed");
});

test("long batch caps lines at MAX_LINES and reports hidden count", () => {
  const items = Array.from({ length: MAX_LINES + 4 }, (_, i) => item(100 + i, 100));
  const { fresh } = newPresaleDeposits({ items }, { lastNumId: 50, seenIds: [] });
  const text = renderPresaleDeposits(fresh, {});
  assert.match(text, /新增 34 笔，合计 3,400 U/);
  assert.match(text, /更早的 4 笔没有逐条列出/);
  assert.equal(text.split("\n").filter((l) => l.startsWith("北京 ")).length, MAX_LINES);
});

test("non-numeric fallback ids are deduplicated via seenIds", () => {
  const feed = { items: [{ id: "csv-abc", address: "0x1111111111111111111111111111111111111111", amountUsd: "250.0000", time: "2026-12-24 21:00:00", source: "预售包", status: "释放中" }] };
  assert.equal(newPresaleDeposits(feed, { lastNumId: 10, seenIds: ["csv-abc"] }).fresh.length, 0);
  assert.equal(newPresaleDeposits(feed, { lastNumId: 10, seenIds: [] }).fresh.length, 1);
});

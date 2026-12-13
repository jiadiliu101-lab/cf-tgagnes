import test from "node:test";
import assert from "node:assert/strict";
import { runDepositWatch, renderDeposits, newDeposits, labelDeposits, STATE_KEY, MAX_LINES, LABEL_MAX_FETCH } from "../src/deposit-watch.mjs";

const memLock = (init) => { const m = new Map(init ? [[STATE_KEY, JSON.stringify(init)]] : []); return { m, get: async k => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); } }; };
// 2026-12-12 11:00 UTC = 北京 19:00
const T = 1797073200;
const feed = (tx) => ({ generatedAt: T + 600, dataCutTime: T + 540, count: tx.length, tx });
const dep = (block, logIndex, extra = {}) => ({ block, logIndex, time: T + block, type: "subscribe", typeCn: "新合约·认购入金", address: "0x1234567890abcdef1234567890abcdef12345678", amount: 10, tx: "0x" + block, ...extra });

test("first run only records the newest, sends nothing", async () => {
  const lock = memLock(); const sent = [];
  const r = await runDepositWatch({ lock, fetchFeed: async () => feed([dep(5, 0), dep(4, 1)]), send: async t => { sent.push(t); return { ok: true }; } });
  assert.equal(r.skipped, "initialized");
  assert.equal(sent.length, 0);
  assert.equal(JSON.parse(lock.m.get(STATE_KEY)).block, 5);
});

test("sends only deposits after the saved position, oldest first, then advances", async () => {
  const lock = memLock({ block: 4, logIndex: 1 }); const sent = [];
  const tx = [dep(6, 0, { type: "node", typeCn: "新合约·绑定合约入金(1000U)", amount: 1000 }), dep(5, 2), dep(4, 3), dep(4, 1), dep(3, 0)];
  const r = await runDepositWatch({ lock, fetchFeed: async () => feed(tx), send: async t => { sent.push(t); return { ok: true }; } });
  assert.equal(r.sent, true); assert.equal(r.count, 3);
  const text = sent[0];
  assert.match(text, /^入金通知：新增 3 笔，合计 1,020 U/);
  assert.match(text, /认购 2 笔 20 U；1000U股东 1 笔 1,000 U/);
  assert.ok(text.indexOf("｜认购｜10 U") < text.indexOf("｜1000U股东｜1,000 U"));
  assert.match(text, /0x1234…5678/);
  assert.match(text, /数据截至 北京 12-12 19:09/);
  assert.deepEqual(JSON.parse(lock.m.get(STATE_KEY)).block, 6);
  const again = await runDepositWatch({ lock, fetchFeed: async () => feed(tx), send: async t => { sent.push(t); return { ok: true }; } });
  assert.equal(again.skipped, "no-new"); assert.equal(sent.length, 1);
});

test("send failure keeps the position so the next run retries", async () => {
  const lock = memLock({ block: 1, logIndex: 0 });
  const r = await runDepositWatch({ lock, fetchFeed: async () => feed([dep(2, 0)]), send: async () => ({ ok: false, description: "x" }) });
  assert.equal(r.error, "send-failed");
  assert.equal(JSON.parse(lock.m.get(STATE_KEY)).block, 1);
});

test("fetch failure does not throw", async () => {
  const r = await runDepositWatch({ lock: memLock({ block: 1, logIndex: 0 }), fetchFeed: async () => { throw new Error("deposits 404"); }, send: async () => ({ ok: true }) });
  assert.equal(r.error, "fetch-failed");
});

test("long batch lists the newest lines and counts the rest", () => {
  const fresh = Array.from({ length: MAX_LINES + 5 }, (_, i) => dep(10 + i, 0));
  const text = renderDeposits(fresh, {});
  assert.match(text, /新增 35 笔，合计 350 U/);
  assert.match(text, /更早的 5 笔没有逐条列出/);
  assert.equal(text.split("\n").filter(l => l.startsWith("北京 ")).length, MAX_LINES);
});

test("manual back-office node is labelled", () => {
  const text = renderDeposits([dep(2, 0, { type: "node", manual: true, typeCn: "新合约·后台录入股东(资金直付基金会)", amount: 1000 })], {});
  assert.match(text, /后台录入股东｜1,000 U/);
});

test("gap flag when the saved position fell out of a full feed", () => {
  const tx = Array.from({ length: 500 }, (_, i) => dep(1000 - i, 0));
  const { fresh, gap } = newDeposits({ tx, count: 500 }, { block: 1, logIndex: 0 });
  assert.equal(fresh.length, 500); assert.equal(gap, true);
  assert.match(renderDeposits(fresh, { gap }), /可能还有更早的/);
});

const A = n => "0x" + String(n).padStart(40, "0");

test("labels: own note wins, else nearest noted upline as 伞下, else none", async () => {
  const notes = { [A(1)]: "张三", [A(20)]: "李四", [A(30)]: "王五" };
  const recs = { [A(2)]: { uplines: [A(10), A(20), A(30)] }, [A(3)]: { uplines: [A(10)] } };
  const fetched = [];
  const labels = await labelDeposits([dep(1, 0, { address: A(1) }), dep(2, 0, { address: A(2) }), dep(3, 0, { address: A(3) }), dep(4, 0, { address: A(404) })], {
    getNotes: async () => notes, getRec: async a => { fetched.push(a); return recs[a] || null; },
  });
  assert.equal(labels.get(A(1)), "张三");
  assert.equal(labels.get(A(2)), "伞下 李四");
  assert.equal(labels.has(A(3)), false);
  assert.equal(labels.has(A(404)), false);
  assert.ok(!fetched.includes(A(1)), "has own note: no file fetch");
});

test("labels: uppercase addresses match, same address fetched once, fetch count capped", async () => {
  let n = 0;
  const list = Array.from({ length: LABEL_MAX_FETCH + 5 }, (_, i) => dep(i, 0, { address: A(100 + i) }));
  list.push(dep(99, 0, { address: A(100).toUpperCase().replace("0X", "0x") }));
  await labelDeposits(list, { getNotes: async () => ({ [A(7)]: "x" }), getRec: async () => { n++; return { uplines: [A(7)] }; } });
  assert.equal(n, LABEL_MAX_FETCH);
});

test("labels: notes or file failure never blocks the notice", async () => {
  assert.equal((await labelDeposits([dep(1, 0)], { getNotes: async () => { throw new Error("x"); }, getRec: async () => ({}) })).size, 0);
  const l = await labelDeposits([dep(1, 0)], { getNotes: async () => ({}), getRec: async () => { throw new Error("y"); } });
  assert.equal(l.size, 0);
});

test("notice shows the label after the address; end to end through runDepositWatch", async () => {
  const lock = memLock({ block: 1, logIndex: 0 }); const sent = [];
  const addr = dep(2, 0).address;
  await runDepositWatch({
    lock, fetchFeed: async () => feed([dep(2, 0), dep(3, 0, { address: A(5) })]), send: async t => { sent.push(t); return { ok: true }; },
    getNotes: async () => ({ [addr]: "张三", [A(9)]: "李四" }), getRec: async () => ({ uplines: [A(9)] }),
  });
  assert.match(sent[0], /0x1234…5678｜张三\n/);
  assert.match(sent[0], /0x0000…0005｜伞下 李四\n/);
  const plain = renderDeposits([dep(2, 0)], {});
  assert.doesNotMatch(plain, /伞下/);
});

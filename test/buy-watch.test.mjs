import test from 'node:test';
import assert from 'node:assert/strict';
import { runBuyWatch, summarizeOpen, renderAlert } from '../src/tp-buy-watch.mjs';
import { isDailyReportCron, isSettleCron } from '../src/tp-settle-push.mjs';

const G = 1094000000000000000n;
const orders = [
  { status: 'open', token: 'TP', priceRaw: '1094000000000000000', amount: 20, filledAmount: 0 },
  { status: 'partial', token: 'TP', priceRaw: '1100000000000000000', amount: 50, filledAmount: 10 },
  { status: 'open', token: 'TP', priceRaw: '1045000000000000000', amount: 500, filledAmount: 0 }, // 低于指导价，不算
  { status: 'filled', token: 'TP', priceRaw: '1094000000000000000', amount: 30, filledAmount: 30 },
];
const memLock = () => { const m = new Map(); return { get: async k => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, m }; };

test('只算出价不低于指导价、仍在挂的剩余量', () => {
  const s = summarizeOpen(orders, G);
  assert.equal(s.count, 2); assert.equal(s.remaining, 60);
});

test('低于门槛只提醒一次，补回后再低于会再提醒', async () => {
  const lock = memLock(); const sent = [];
  let cur = orders;
  const deps = { lock, threshold: 100, fetchCore: async () => ({ buyOrders: cur, generatedAt: 1796388031 }), readGuide: async () => G, send: async t => { sent.push(t); return { ok: true }; } };
  assert.equal((await runBuyWatch(deps)).sent, true);
  assert.equal((await runBuyWatch(deps)).skipped, 'already-alerted');
  cur = [...orders, { status: 'open', token: 'TP', priceRaw: '1094000000000000000', amount: 100, filledAmount: 0 }];
  assert.equal((await runBuyWatch(deps)).skipped, 'ok');
  cur = orders;
  assert.equal((await runBuyWatch(deps)).sent, true);
  assert.equal(sent.length, 2);
  assert.match(sent[0], /指导价：1\.094 U/); assert.match(sent[0], /2 张，剩余 60 TP（低于 100 TP）/);
});

test('发送失败不记状态，下次重试', async () => {
  const lock = memLock();
  const deps = { lock, threshold: 100, fetchCore: async () => ({ buyOrders: orders }), readGuide: async () => G, send: async () => ({ ok: false, description: 'x' }) };
  assert.equal((await runBuyWatch(deps)).error, 'send-failed');
  assert.equal(lock.m.size, 0);
});

test('*/10 cron：日报/结算在北京 00:00-01:10 窗口内重试（16:00-16:50、17:10 UTC）', () => {
  const at = (h, m) => ({ cron: '*/10 * * * *', scheduledTime: Date.UTC(2026, 11, 4, h, m) });
  for (const [h, m, want] of [[16, 0, true], [16, 10, true], [16, 20, true], [16, 30, true], [16, 40, true], [16, 50, true], [17, 0, false], [17, 10, true], [17, 20, false], [15, 50, false], [8, 0, false]]) {
    assert.equal(isDailyReportCron(at(h, m)), want, `${h}:${m}`);
    assert.equal(isSettleCron(at(h, m)), want, `${h}:${m}`);
  }
  assert.equal(isDailyReportCron({ cron: '0 16 * * *' }), true);
  assert.equal(isDailyReportCron({ cron: '3 16 * * *' }), true);
  assert.equal(isSettleCron({ cron: '3 16 * * *' }), true);
  assert.equal(isDailyReportCron({ cron: '5 * * * *' }), false);
  const at2 = (h, m) => ({ cron: '*/2 * * * *', scheduledTime: Date.UTC(2026, 11, 4, h, m) });
  for (const [h, m, want] of [[16, 0, true], [16, 2, false], [16, 6, true], [16, 10, true], [16, 20, true], [16, 30, true], [16, 32, false], [17, 10, true], [8, 0, false]]) {
    assert.equal(isDailyReportCron(at2(h, m)), want, `*/2 ${h}:${m}`);
    assert.equal(isSettleCron(at2(h, m)), want, `*/2 ${h}:${m}`);
  }
});

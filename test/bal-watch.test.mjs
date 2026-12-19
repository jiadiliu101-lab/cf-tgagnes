import test from 'node:test';
import assert from 'node:assert/strict';
import { runBalWatch, readBalances, renderAlert, isBalOnlyCron, WATCHES } from '../src/bal-watch.mjs';

const memLock = () => { const m = new Map(); return { get: async k => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, m }; };
const W = WATCHES[0];

test('监控地址和门槛', () => {
  assert.equal(W.addr, '0x0100Fd03B9adF535F04a8fE95A8fFd4bE8584873');
  assert.equal(W.usdtMin, 200); assert.equal(W.bnbMin, undefined); // BNB 不触发提醒（2026-12-20 用户确认）
});

test('读余额：BNB 用 getBalance，USDT 用 balanceOf', async () => {
  const calls = [];
  const fetchFn = async (url, o) => {
    const b = JSON.parse(o.body); calls.push(b);
    const v = b.method === 'eth_getBalance' ? 4000000000000000n : 150500000000000000000n;
    return { json: async () => ({ result: '0x' + v.toString(16).padStart(64, '0') }) };
  };
  const r = await readBalances(W.addr, fetchFn);
  assert.deepEqual(r, { bnb: 0.004, usdt: 150.5 });
  const c = calls.find(x => x.method === 'eth_call');
  assert.equal(c.params[0].to, '0x55d398326f99059fF775485246999027B3197955');
  assert.equal(c.params[0].data, '0x70a08231' + '0'.repeat(24) + '0100fd03b9adf535f04a8fe95a8ffd4be8584873');
});

test('第一个节点失败换下一个', async () => {
  let n = 0;
  const fetchFn = async () => { n++; if (n === 1) throw new Error('down'); return { json: async () => ({ result: '0x0' }) }; };
  const r = await readBalances(W.addr, fetchFn);
  assert.deepEqual(r, { bnb: 0, usdt: 0 });
});

test('USDT 够：不提醒（BNB 再低也不提醒）', async () => {
  const sent = [];
  const r = await runBalWatch({ lock: memLock(), read: async () => ({ usdt: 200, bnb: 0.0001 }), send: async t => { sent.push(t); return { ok: true }; } });
  assert.equal(sent.length, 0); assert.equal(r[0].skipped, 'ok');
});

test('USDT 低：提醒一次；充回后再低于再提醒；BNB 变低不另外提醒', async () => {
  const lock = memLock(); const sent = [];
  let bal = { usdt: 199.5, bnb: 0.01 };
  const deps = { lock, read: async () => bal, send: async t => { sent.push(t); return { ok: true }; } };
  assert.equal((await runBalWatch(deps))[0].sent, true);
  assert.match(sent[0], /USDT：199\.5（低于 200）/); assert.match(sent[0], /BNB：0\.01$/m);
  assert.equal((await runBalWatch(deps))[0].skipped, 'already-alerted');
  bal = { usdt: 199, bnb: 0.004 };
  assert.equal((await runBalWatch(deps))[0].skipped, 'already-alerted'); // BNB 低不触发
  assert.equal(sent.length, 1);
  bal = { usdt: 300, bnb: 0.01 };
  assert.equal((await runBalWatch(deps))[0].skipped, 'ok');
  bal = { usdt: 50, bnb: 0.01 };
  assert.equal((await runBalWatch(deps))[0].sent, true);
  assert.equal(sent.length, 2);
});

test('发送失败不记状态，下次重试；读失败不发', async () => {
  const lock = memLock();
  const r = await runBalWatch({ lock, read: async () => ({ usdt: 1, bnb: 1 }), send: async () => ({ ok: false, description: 'x' }) });
  assert.equal(r[0].error, 'send-failed'); assert.equal(lock.m.size, 0);
  const sent = [];
  const r2 = await runBalWatch({ lock, read: async () => { throw new Error('rpc'); }, send: async t => { sent.push(t); return { ok: true }; } });
  assert.equal(r2[0].error, 'read-failed'); assert.equal(sent.length, 0);
});

test('提醒文本', () => {
  const t = renderAlert(W, { usdt: 1234.567, bnb: 0.0031 }, { usdt: false, bnb: true });
  assert.equal(t, '⚠️ 地址余额不足（BSC）\n0x0100Fd03B9adF535F04a8fE95A8fFd4bE8584873\nUSDT：1,234.57\nBNB：0.0031');
});

test('提醒带查到时间（北京）', () => {
  const t = renderAlert(W, { usdt: 2.71, bnb: 0.003294 }, { usdt: true, bnb: true }, Date.UTC(2026, 11, 11, 8, 12));
  assert.match(t, /USDT：2\.71（低于 200）\nBNB：0\.003294\n查到时间：北京 12-11 16:12$/);
});

test('连续读不到：第 5 次私聊一次，读到后恢复，再连续失败再提醒', async () => {
  const lock = memLock(); const sent = [];
  let fail = true;
  const deps = { lock, read: async () => { if (fail) throw new Error('rpc'); return { usdt: 500, bnb: 0.01 }; }, send: async t => { sent.push(t); return { ok: true }; } };
  for (let i = 1; i <= 4; i++) assert.equal((await runBalWatch(deps))[0].fails, i);
  assert.equal(sent.length, 0);
  assert.equal((await runBalWatch(deps))[0].failAlertSent, true);
  assert.match(sent[0], /读不到链上余额/); assert.match(sent[0], /已连续 5 次/);
  await runBalWatch(deps); await runBalWatch(deps);
  assert.equal(sent.length, 1); // 只提醒一次
  fail = false;
  assert.equal((await runBalWatch(deps))[0].skipped, 'ok');
  assert.deepEqual(JSON.parse(lock.m.get('balwatch:state'))['0x0100fd03b9adf535f04a8fe95a8ffd4be8584873'], { usdt: false, bnb: false, fails: 0, failAlerted: false });
  fail = true;
  for (let i = 0; i < 5; i++) await runBalWatch(deps);
  assert.equal(sent.length, 2);
});

test('读失败不影响已提醒状态：恢复后同一个低余额不重复提醒', async () => {
  const lock = memLock(); const sent = [];
  let mode = 'low';
  const deps = { lock, read: async () => { if (mode === 'fail') throw new Error('rpc'); return { usdt: 2.71, bnb: 0.003 }; }, send: async t => { sent.push(t); return { ok: true }; } };
  await runBalWatch(deps); assert.equal(sent.length, 1);
  mode = 'fail'; await runBalWatch(deps); await runBalWatch(deps);
  mode = 'low'; assert.equal((await runBalWatch(deps))[0].skipped, 'already-alerted');
  assert.equal(sent.length, 1);
});

test('旧格式状态 {usdt,bnb} 照常认：已提醒的不重发', async () => {
  const lock = memLock(); const sent = [];
  await lock.put('balwatch:state', JSON.stringify({ '0x0100fd03b9adf535f04a8fe95a8ffd4be8584873': { usdt: true, bnb: true } }));
  const r = await runBalWatch({ lock, read: async () => ({ usdt: 2.71, bnb: 0.003 }), send: async t => { sent.push(t); return { ok: true }; } });
  assert.equal(r[0].skipped, 'already-alerted'); assert.equal(sent.length, 0);
});

test('*/2 cron：非整 10 分钟只查余额，整 10 分钟跑全部', () => {
  const at = m => ({ cron: '*/2 * * * *', scheduledTime: Date.UTC(2026, 11, 20, 8, m) });
  for (const m of [2, 4, 6, 8, 12, 58]) assert.equal(isBalOnlyCron(at(m)), true, `${m}`);
  for (const m of [0, 10, 20, 30, 40, 50]) assert.equal(isBalOnlyCron(at(m)), false, `${m}`);
  assert.equal(isBalOnlyCron({ cron: '3 16 * * *', scheduledTime: Date.UTC(2026, 11, 20, 16, 3) }), false);
  assert.equal(isBalOnlyCron({ cron: '*/10 * * * *', scheduledTime: Date.UTC(2026, 11, 20, 8, 2) }), false);
});

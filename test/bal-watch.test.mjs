import test from 'node:test';
import assert from 'node:assert/strict';
import { runBalWatch, readBalances, renderAlert, WATCHES } from '../src/bal-watch.mjs';

const memLock = () => { const m = new Map(); return { get: async k => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, m }; };
const W = WATCHES[0];

test('监控地址和门槛', () => {
  assert.equal(W.addr, '0x0100Fd03B9adF535F04a8fE95A8fFd4bE8584873');
  assert.equal(W.usdtMin, 200); assert.equal(W.bnbMin, 0.005);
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

test('都够：不提醒', async () => {
  const sent = [];
  const r = await runBalWatch({ lock: memLock(), read: async () => ({ usdt: 200, bnb: 0.005 }), send: async t => { sent.push(t); return { ok: true }; } });
  assert.equal(sent.length, 0); assert.equal(r[0].skipped, 'ok');
});

test('USDT 低：提醒一次；充回后再低于再提醒；BNB 后来也低时再提醒', async () => {
  const lock = memLock(); const sent = [];
  let bal = { usdt: 199.5, bnb: 0.01 };
  const deps = { lock, read: async () => bal, send: async t => { sent.push(t); return { ok: true }; } };
  assert.equal((await runBalWatch(deps))[0].sent, true);
  assert.match(sent[0], /USDT：199\.5（低于 200）/); assert.match(sent[0], /BNB：0\.01$/m);
  assert.equal((await runBalWatch(deps))[0].skipped, 'already-alerted');
  bal = { usdt: 199, bnb: 0.004 };
  assert.equal((await runBalWatch(deps))[0].sent, true); // BNB 新低于
  assert.match(sent[1], /BNB：0\.004（低于 0\.005）/);
  bal = { usdt: 300, bnb: 0.01 };
  assert.equal((await runBalWatch(deps))[0].skipped, 'ok');
  bal = { usdt: 50, bnb: 0.01 };
  assert.equal((await runBalWatch(deps))[0].sent, true);
  assert.equal(sent.length, 3);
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
  assert.equal(t, '⚠️ 地址余额不足（BSC）\n0x0100Fd03B9adF535F04a8fE95A8fFd4bE8584873\nUSDT：1,234.57\nBNB：0.0031（低于 0.005）');
});

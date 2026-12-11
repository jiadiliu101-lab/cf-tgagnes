import test from 'node:test';
import assert from 'node:assert/strict';
import { BotStore } from '../src/index.js';

// 假 Durable Object 存储 + 假 fetch（链上节点 / Telegram）
function fakeStore() {
  const m = new Map(); let alarm = null;
  return {
    m, get alarm() { return alarm; },
    storage: {
      get: async k => m.get(k), put: async (k, v) => { m.set(k, v); }, delete: async k => m.delete(k),
      setAlarm: async t => { alarm = t; }, getAlarm: async () => alarm,
    },
  };
}
function withFetch(bal, fn) {
  const orig = globalThis.fetch; const tg = [];
  globalThis.fetch = async (url, o) => {
    if (String(url).includes('api.telegram.org')) { tg.push(JSON.parse(o.body).text); return { ok: true, json: async () => ({ ok: true }) }; }
    const b = JSON.parse(o.body);
    const v = b.method === 'eth_getBalance' ? BigInt(Math.round(bal.bnb * 1e6)) * 10n ** 12n : BigInt(Math.round(bal.usdt * 1e6)) * 10n ** 12n;
    return { json: async () => ({ result: '0x' + v.toString(16).padStart(64, '0') }) };
  };
  return fn(tg).finally(() => { globalThis.fetch = orig; });
}
const env = { HOST_TG_BOT_TOKEN: 't', ALLOWED_CHAT_ID: '1' };
const req = p => new Request('https://store' + p, { method: 'POST', body: '{}' });

test('cron 只排闹钟：第一次马上排，闹钟每 2 分钟查一次', async () => {
  const s = fakeStore(); const store = new BotStore({ storage: s.storage }, env);
  const before = Date.now();
  const r = await (await store.fetch(req('/balwatch/arm'))).json();
  assert.equal(r.rearmed, true);
  assert.ok(s.alarm >= before && s.alarm <= Date.now() + 500);
  await withFetch({ usdt: 2.71, bnb: 0.003294 }, async tg => {
    await store.alarm();
    assert.equal(tg.length, 1); assert.match(tg[0], /地址余额不足/);
    const next = s.m.get('balwatch:nextAt');
    assert.ok(next - Date.now() > 110_000 && next - Date.now() <= 120_000);
    assert.equal(s.alarm, next);
    await store.alarm(); // 还没到时间：不查
    assert.equal(tg.length, 1);
    s.m.set('balwatch:nextAt', Date.now() - 1); // 到时间：查，但同一个低余额不重复发
    await store.alarm();
    assert.equal(tg.length, 1);
  });
});

test('闹钟正常时 cron 不重排；闹钟停了超过 10 分钟 cron 重新排', async () => {
  const s = fakeStore(); const store = new BotStore({ storage: s.storage }, env);
  s.m.set('balwatch:nextAt', Date.now() + 60_000); s.m.set('balwatch:lastRunAt', Date.now() - 60_000);
  assert.equal((await (await store.fetch(req('/balwatch/arm'))).json()).rearmed, false);
  s.m.set('balwatch:nextAt', Date.now() - 11 * 60_000); s.m.set('balwatch:lastRunAt', Date.now() - 13 * 60_000);
  assert.equal((await (await store.fetch(req('/balwatch/arm'))).json()).rearmed, true);
  assert.ok(s.m.get('balwatch:nextAt') <= Date.now());
});

test('没排过闹钟时，别的闹钟触发也不查余额', async () => {
  const s = fakeStore(); const store = new BotStore({ storage: s.storage }, env);
  await withFetch({ usdt: 1, bnb: 0 }, async tg => { await store.alarm(); assert.equal(tg.length, 0); });
});

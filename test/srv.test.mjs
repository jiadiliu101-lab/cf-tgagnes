import test from "node:test";
import assert from "node:assert/strict";
import { _kvCodec, kvDump, kvLoad, srvGate, srvKey, handleSrv, timingSafeStrEq } from "../src/srv.mjs";
import { parseCron, cronMatches } from "../server/bots/cron.mjs";

function memStorage(init = {}) {
  const m = new Map(Object.entries(init));
  return {
    m,
    async list(o = {}) {
      const keys = [...m.keys()].sort().filter((k) => !o.startAfter || k > o.startAfter).slice(0, o.limit || 1e9);
      return new Map(keys.map((k) => [k, m.get(k)]));
    },
    async put(obj) { for (const [k, v] of Object.entries(obj)) m.set(k, v); },
  };
}

test("键值导出再导入，内容原样（含 Date / Map / 字节）", async () => {
  const src = memStorage({ "tpq:grant:-100": { root: "0xabc", note: "x", at: new Date(5) }, "jobs": [1, 2], "m": new Map([["a", 1]]), "b": new Uint8Array([1, 2, 255]), "s": "str", "$t": { $t: "x" } });
  const dst = memStorage();
  let after = null, pages = 0;
  do {
    const page = JSON.parse(JSON.stringify(await kvDump(src, { after, limit: 2 })));
    await kvLoad(dst, page);
    after = page.next; pages++;
  } while (after);
  assert.equal(pages, 3);
  assert.deepEqual([...dst.m.keys()].sort(), [...src.m.keys()].sort());
  for (const [k, v] of src.m) assert.deepEqual(dst.m.get(k), v, k);
});

test("编码：普通对象里有 $t 字段也能还原", () => {
  const v = { $t: "date", v: "not a date", extra: 1 };
  assert.deepEqual(_kvCodec.dec(JSON.parse(JSON.stringify(_kvCodec.enc(v)))), v);
  const v2 = { $t: "date", v: "2020" };
  assert.deepEqual(_kvCodec.dec(JSON.parse(JSON.stringify(_kvCodec.enc(v2)))), v2);
});

function gateHarness(healthSeq) {
  let st = null; const calls = [];
  let i = 0;
  const fetchImpl = async (url, init) => {
    calls.push(String(url));
    if (String(url).startsWith("https://srv/health")) {
      const h = healthSeq[Math.min(i++, healthSeq.length - 1)];
      if (h === "down") throw new Error("down");
      return new Response(JSON.stringify(h));
    }
    return new Response(JSON.stringify({ ok: true }));
  };
  const env = { SRV_HEALTH_URL: "https://srv/health", SRV_SELF_ORIGIN: "https://cf.example", T: "123:abc", S: "sec", N: "999:n" };
  const run = () => srvGate(env, { worker: "w", bots: [{ token: "T", secret: "S", path: "/webhook" }], gate: { get: async () => st, put: async (v) => { st = v; } }, notifyToken: "N", ownerId: "1", fetchImpl });
  return { run, calls, state: () => st };
}
const up = (active, bots = { a: { worker: "w", stopped: "" } }) => ({ ok: true, host: { active: { w: active }, bots } });

test("没设 SRV_HEALTH_URL：照常，不访问任何地方", async () => {
  let called = false;
  assert.equal(await srvGate({}, { worker: "w", bots: [], gate: { get: async () => { called = true; }, put: async () => {} }, fetchImpl: async () => { called = true; } }), true);
  assert.equal(called, false);
});

test("服务器没接管：照常跑", async () => {
  const g = gateHarness([up(false)]);
  assert.equal(await g.run(), true);
});

test("服务器接管中：Cloudflare 不做事；连不上两次仍不动，第三次切回并提醒，之后照常跑", async () => {
  const g = gateHarness([up(true), "down", "down", "down", "down"]);
  assert.equal(await g.run(), false);
  assert.equal(await g.run(), false);
  assert.equal(await g.run(), false);
  assert.equal(g.calls.some((u) => u.includes("setWebhook")), false);
  assert.equal(await g.run(), true);
  assert.equal(g.calls.filter((u) => u.includes("/bot123:abc/setWebhook")).length, 1);
  assert.equal(g.calls.filter((u) => u.includes("/bot999:n/sendMessage")).length, 1);
  assert.equal(await g.run(), true);
  assert.equal(g.calls.filter((u) => u.includes("setWebhook")).length, 1, "只切一次");
});

test("切回后服务器恢复但机器人已停下：Cloudflare 继续跑；人工重新接管后 Cloudflare 停", async () => {
  const g = gateHarness([up(true), "down", "down", "down", up(true, { a: { worker: "w", stopped: "webhook" } }), up(true)]);
  for (let i = 0; i < 4; i++) await g.run();
  assert.equal(await g.run(), true);
  assert.equal(await g.run(), false);
  assert.equal(g.state().takenOver, 0);
});

test("派生密钥稳定", async () => {
  assert.equal(await srvKey("tp-srv-v1:", "x"), await srvKey("tp-srv-v1:", "x"));
  assert.notEqual(await srvKey("tp-srv-v1:", "x"), await srvKey("tp-srv-v1:", "y"));
});

test("handleSrv：/srv/export 默认关闭；空密钥拒绝", async () => {
  assert.equal(timingSafeStrEq("", ""), false);
  const key = await srvKey("tp-srv-v1:", "tok");
  const req = (op, k = key) => new Request("https://w.test/srv/export", { method: "POST", headers: { "x-srv-key": k }, body: JSON.stringify({ op }) });
  const r1 = await handleSrv(req("secrets"), { SECRET_A: "s" }, { token: "tok", store: null });
  assert.equal(r1.status, 403);
  assert.deepEqual(await r1.json(), { error: "export disabled" });
  const r2 = await handleSrv(req("secrets", ""), { SRV_ALLOW_EXPORT: "1", SECRET_A: "s" }, { token: "tok", store: null });
  assert.equal(r2.status, 403);
  const r3 = await handleSrv(req("secrets"), { SRV_ALLOW_EXPORT: "1", SECRET_A: "s" }, { token: "tok", store: null });
  assert.equal(r3.status, 200);
  assert.deepEqual(await r3.json(), { secrets: { SRV_ALLOW_EXPORT: "1", SECRET_A: "s" } });
});

test("cron 匹配和 Cloudflare 写法一致", () => {
  const t = (e, s) => cronMatches(parseCron(e), new Date(s));
  assert.equal(t("*/10 * * * *", "2026-12-18T10:20:00Z"), true);
  assert.equal(t("*/10 * * * *", "2026-12-18T10:21:00Z"), false);
  assert.equal(t("3 16 * * *", "2026-12-18T16:03:00Z"), true);
  assert.equal(t("0 1-15 * * *", "2026-12-18T15:00:00Z"), true);
  assert.equal(t("0 1-15 * * *", "2026-12-18T16:00:00Z"), false);
  assert.equal(t("5,20,35,50 0-3 * * *", "2026-12-19T00:35:00Z"), true);
});

// 服务器查询服务 + Worker「先问服务器，失败退回本地」。
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { makeHandler, cleanStrings, safeEqual } from "../server/tpq-server.mjs";
import { handleAgnesQueryUpdate, grantStore, clearCutsCache, clearJsonCache, NO_PERM } from "../src/tpquery.js";
import { remoteQuery, tpqRemoteConfig } from "../src/tpq-remote.js";
import { STR_ZH } from "../src/csrelay.js";

const h = (n) => "0x" + n.toString(16).padStart(40, "0");
const ROOT = h(0xa1), MID = h(0xa2), L1 = h(0xa3), UNDER_L1 = h(0xa4), OUTSIDE = h(0xb1);
const recs = {
  [ROOT]: { address: ROOT, uplines: [], teamCount: 4, teamDepth: 3, personalUsdt: 10, teamUsdt: 3000, personalSubUsdt: 10, personalNodeUsdt: 0, teamSubUsdt: 0, teamNodeUsdt: 3000 },
  [MID]: { address: MID, uplines: [ROOT], teamCount: 2, teamDepth: 2, personalUsdt: 1000, teamUsdt: 2000, personalSubUsdt: 0, personalNodeUsdt: 1000, teamSubUsdt: 0, teamNodeUsdt: 2000 },
  [L1]: { address: L1, uplines: [MID, ROOT], teamCount: 1, teamDepth: 1, personalUsdt: 1000, teamUsdt: 1000, personalSubUsdt: 0, personalNodeUsdt: 1000, teamSubUsdt: 0, teamNodeUsdt: 1000 },
  [UNDER_L1]: { address: UNDER_L1, uplines: [L1, MID, ROOT], teamCount: 0, teamDepth: 0, personalUsdt: 1000, teamUsdt: 0, personalSubUsdt: 0, personalNodeUsdt: 1000, teamSubUsdt: 0, teamNodeUsdt: 0 },
  [OUTSIDE]: { address: OUTSIDE, uplines: [], teamCount: 0, teamDepth: 0, personalUsdt: 5, teamUsdt: 0 },
};
const NOTES = { [L1]: { note: "张三" } };

const realFetch = globalThis.fetch;
let dashFetches = 0;
let remote = null; // (url, init) => Response，用来模拟 Worker 调服务器
globalThis.fetch = async (url, init) => {
  const s = String(url);
  if (s.startsWith("http://127.0.0.1")) return realFetch(url, init);
  const u = new URL(s);
  if (u.host === "tpq.test") return remote(u, init);
  dashFetches++;
  if (u.pathname === "/api/notes") return new Response(JSON.stringify({ notes: NOTES }));
  const m = u.pathname.match(/^\/bot\/a\/(0x[0-9a-f]{40})\.json$/);
  if (m && recs[m[1]]) return new Response(JSON.stringify(recs[m[1]]));
  return new Response("<html>", { status: 200 });
};

const KEY = "k".repeat(32);
const denv = { TP_DASHBOARD_URL: "https://dash.test", TP_NOTES_TOKEN: "t" };

async function withServer(fn) {
  const srv = http.createServer(makeHandler({ key: KEY, env: denv }));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + srv.address().port;
  try { await fn(base); } finally { srv.close(); }
}
const post = (base, body, key = KEY) => realFetch(base + "/tpq/query", { method: "POST", headers: { "content-type": "application/json", "x-tpq-key": key }, body: JSON.stringify(body) });

test("server: health is open, query needs the key", async () => {
  await withServer(async (base) => {
    assert.deepEqual(await (await realFetch(base + "/tpq/health")).json(), { ok: true });
    assert.equal((await post(base, { mode: "owner", addr: ROOT }, "wrong")).status, 401);
    assert.equal((await post(base, { mode: "owner", addr: "0x12" })).status, 400);
    assert.equal((await realFetch(base + "/other")).status, 404);
  });
});

test("server: owner and group queries match the bot's own rules", async () => {
  clearCutsCache(); clearJsonCache();
  await withServer(async (base) => {
    const own = await (await post(base, { mode: "owner", addr: OUTSIDE })).json();
    assert.match(own.text, /个人入金/);
    const g = (addr) => post(base, { mode: "group", addr, roots: [ROOT], S: STR_ZH }).then((r) => r.json());
    assert.match((await g(MID)).text, /个人入金/);
    assert.equal((await g(L1)).text, NO_PERM, "first-level tag is cut");
    assert.equal((await g(UNDER_L1)).text, NO_PERM, "under a first-level tag is cut");
    assert.equal((await g(OUTSIDE)).text, NO_PERM, "outside the root");
    const card = (await g(ROOT)).text;
    assert.match(card, /个人入金/);
    assert.match(card, /大区/);
  });
});

test("server: strings are sanitised", () => {
  const S = cleanStrings({ noPerm: "x".repeat(500), failed: "ok", evil: "y" });
  assert.equal(S.noPerm, STR_ZH.noPerm);
  assert.equal(S.failed, "ok");
  assert.equal(S.evil, undefined);
  assert.equal(safeEqual("a", "ab"), false);
  assert.equal(safeEqual("", ""), false);
});

// ---------- Worker 侧 ----------
const OWNER = "6911005579";
const GID = "-1005804730608";
function mkDeps() {
  const mem = new Map([["tpq:x:cfg:settings", { texts: { prefix: "" } }]]); // 旧测试逐字比对回复：关掉开场白（开场白另有测试）
  const storage = { get: async (k) => mem.get(k), put: async (k, v) => { mem.set(k, JSON.parse(JSON.stringify(v))); }, delete: async (k) => mem.delete(k), list: async ({ prefix }) => new Map([...mem].filter(([k]) => k.startsWith(prefix))) };
  const sent = [];
  return { sent, store: (p, b) => grantStore(storage, p, b), tg: async (method, payload) => { sent.push({ method, ...payload }); return { ok: true }; } };
}
let uid = 500;
const gmsg = (text) => ({ update_id: 1, message: { message_id: 9, chat: { id: Number(GID), type: "supergroup", title: "Test01" }, from: { id: ++uid, is_bot: false, first_name: "x" }, text } });
const dm = (text) => ({ update_id: 1, message: { message_id: 9, chat: { id: Number(OWNER), type: "private" }, from: { id: Number(OWNER), is_bot: false, first_name: "o" }, text } });
const wenv = (extra = {}) => ({ ALLOWED_CHAT_ID: OWNER, TELEGRAM_BOT_TOKEN: "111222333:FAKE", TP_DASHBOARD_URL: "https://dash.test", ...extra });

test("remote config: https url + key required; AGPROXY_KEY works as the key", () => {
  assert.equal(tpqRemoteConfig({}), null);
  assert.equal(tpqRemoteConfig({ TPQ_SERVER_URL: "http://x.test", TPQ_SERVER_KEY: "k" }), null);
  assert.deepEqual(tpqRemoteConfig({ TPQ_SERVER_URL: "https://x.test/", AGPROXY_KEY: "k" }), { url: "https://x.test", key: "k" });
});

test("worker: group query uses the server's answer (server + 1 address-file check)", async () => {
  clearCutsCache(); clearJsonCache();
  const d = mkDeps();
  await d.store("/tpq/grant/put", { grant: { chatId: GID, title: "Test01", roots: [ROOT], root: ROOT, at: 1 } });
  let seen = null;
  remote = async (u, init) => { seen = { path: u.pathname, key: init.headers["x-tpq-key"], body: JSON.parse(init.body) }; return new Response(JSON.stringify({ text: "REMOTE-CARD" })); };
  dashFetches = 0;
  const r = await handleAgnesQueryUpdate(gmsg(MID), wenv({ TPQ_SERVER_URL: "https://tpq.test", TPQ_SERVER_KEY: KEY }), d);
  assert.equal(r, "group:answered");
  assert.equal(d.sent.at(-1).text, "REMOTE-CARD\n预售理财：暂未取到（单独统计，不计入总业绩）\n今日新增预售理财：暂未取到");
  assert.equal(dashFetches, 1, "只多取一次地址文件，确认地址存在");
  assert.equal(seen.path, "/tpq/query");
  assert.equal(seen.key, KEY);
  assert.deepEqual(seen.body.roots, [ROOT]);
  assert.equal(seen.body.mode, "group");
});

test("worker: server error / timeout falls back to local computation", async () => {
  clearCutsCache(); clearJsonCache();
  const d = mkDeps();
  await d.store("/tpq/grant/put", { grant: { chatId: GID, title: "Test01", roots: [ROOT], root: ROOT, at: 1 } });
  remote = async () => new Response("boom", { status: 500 });
  await handleAgnesQueryUpdate(gmsg(MID), wenv({ TPQ_SERVER_URL: "https://tpq.test", TPQ_SERVER_KEY: KEY }), d);
  assert.match(d.sent.at(-1).text, /个人入金/);
  remote = async () => { throw new Error("network"); };
  await handleAgnesQueryUpdate(gmsg(L1), wenv({ TPQ_SERVER_URL: "https://tpq.test", TPQ_SERVER_KEY: KEY }), d);
  assert.equal(d.sent.at(-1).text, NO_PERM, "fallback still applies the first-level cut");
});

test("worker: no server configured → never calls it", async () => {
  clearCutsCache(); clearJsonCache();
  const d = mkDeps();
  await d.store("/tpq/grant/put", { grant: { chatId: GID, title: "Test01", roots: [ROOT], root: ROOT, at: 1 } });
  let called = 0;
  remote = async () => { called++; return new Response("{}"); };
  await handleAgnesQueryUpdate(gmsg(MID), wenv(), d);
  assert.equal(called, 0);
  assert.match(d.sent.at(-1).text, /个人入金/);
});

test("worker: owner DM uses the server, falls back on failure", async () => {
  clearCutsCache(); clearJsonCache();
  const d = mkDeps();
  remote = async () => new Response(JSON.stringify({ text: "OWNER-REMOTE" }));
  await handleAgnesQueryUpdate(dm(OUTSIDE), wenv({ TPQ_SERVER_URL: "https://tpq.test", TPQ_SERVER_KEY: KEY }), d);
  assert.equal(d.sent.at(-1).text, "OWNER-REMOTE\n预售理财：暂未取到（单独统计，不计入总业绩）\n今日新增预售理财：暂未取到");
  remote = async () => new Response("x", { status: 503 });
  await handleAgnesQueryUpdate(dm(OUTSIDE), wenv({ TPQ_SERVER_URL: "https://tpq.test", TPQ_SERVER_KEY: KEY }), d);
  assert.match(d.sent.at(-1).text, /个人入金/);
});

test("remoteQuery returns null on oversize / non-string replies", async () => {
  const env = { TPQ_SERVER_URL: "https://tpq.test", TPQ_SERVER_KEY: KEY };
  assert.equal(await remoteQuery(env, {}, { fetchImpl: async () => new Response(JSON.stringify({ text: "x".repeat(5000) })) }), null);
  assert.equal(await remoteQuery(env, {}, { fetchImpl: async () => new Response(JSON.stringify({ text: 5 })) }), null);
});

test("worker /tpq/bundle: needs AGPROXY_KEY; empty placeholder → 404", async () => {
  const { default: worker } = await import("../src/index.js");
  const req = (key) => new Request("https://w.test/tpq/bundle", { headers: key ? { "x-tpq-key": key } : {} });
  assert.equal((await worker.fetch(req(), { AGPROXY_KEY: "secret-123" }, {})).status, 403);
  assert.equal((await worker.fetch(req("nope"), { AGPROXY_KEY: "secret-123" }, {})).status, 403);
  assert.equal((await worker.fetch(req("x"), {}, {})).status, 403, "no key configured → always forbidden");
  assert.equal((await worker.fetch(req("secret-123"), { AGPROXY_KEY: "secret-123" }, {})).status, 404);
});

test("worker /tpq/notes: needs AGPROXY_KEY, forwards the Worker's own notes key", async () => {
  const { default: worker } = await import("../src/index.js");
  const saved = globalThis.fetch;
  let seenHeader = null, seenUrl = null;
  globalThis.fetch = async (url, init) => { seenUrl = String(url); seenHeader = init.headers["X-Edit-Token"]; return new Response(JSON.stringify({ notes: { a: "b" } })); };
  try {
    const req = (key) => new Request("https://w.test/tpq/notes", { headers: key ? { "x-tpq-key": key } : {} });
    const env = { AGPROXY_KEY: "secret-123", TP_NOTES_TOKEN: "notes-tok", TP_DASHBOARD_URL: "https://dash.test" };
    assert.equal((await worker.fetch(req(), env, {})).status, 403);
    assert.equal((await worker.fetch(req("nope"), env, {})).status, 403);
    const r = await worker.fetch(req("secret-123"), env, {});
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { notes: { a: "b" } });
    assert.equal(seenUrl, "https://dash.test/api/notes");
    assert.equal(seenHeader, "notes-tok");
  } finally { globalThis.fetch = saved; }
});

test("tpquery reads notes from TP_NOTES_URL with x-tpq-key when set (server without notes token)", async () => {
  const { loadNotes } = await import("../src/tpquery.js");
  clearJsonCache();
  const saved = globalThis.fetch;
  let seen = null;
  globalThis.fetch = async (url, init) => { seen = { url: String(url), key: init.headers["x-tpq-key"], tok: init.headers["X-Edit-Token"] }; return new Response(JSON.stringify({ notes: { [ROOT]: { note: "根" } } })); };
  try {
    const n = await loadNotes({ TP_DASHBOARD_URL: "https://dash.test", TP_NOTES_URL: "https://w.test/tpq/notes", TP_NOTES_URL_KEY: "kk" });
    assert.equal(n[ROOT], "根");
    assert.deepEqual(seen, { url: "https://w.test/tpq/notes", key: "kk", tok: undefined });
  } finally { globalThis.fetch = saved; clearJsonCache(); }
});

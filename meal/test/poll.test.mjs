import test from "node:test";
import assert from "node:assert/strict";
import { pollTick, PER_RUN } from "../src/poll.mjs";

const env = { POLL_UNTIL: "2026-12-19T00:05:00Z", TG_BOT_TOKEN: "x", WEBHOOK_URL: "https://w.example/tg", WEBHOOK_SECRET: "s" };
const before = Date.parse("2026-12-18T12:00:00Z"), after = Date.parse("2026-12-19T00:06:00Z");
function fakeApi({ hooked = false, updates = [] } = {}) {
  const calls = [];
  const api = async (m, b) => {
    calls.push([m, b]);
    if (m === "getWebhookInfo") return { ok: true, result: { url: hooked ? "https://w.example/tg" : "" } };
    if (m === "getUpdates") return { ok: true, result: b.offset ? [] : updates.slice(0, b.limit) };
    return { ok: true };
  };
  return { api, calls };
}

test("没配 POLL_UNTIL 就什么都不做", async () => {
  const { api, calls } = fakeApi();
  assert.deepEqual(await pollTick({ env: { TG_BOT_TOKEN: "x" }, now: before, api, deliver: async () => {}, log() {} }), { skipped: "off" });
  assert.equal(calls.length, 0);
});

test("到期前：删 webhook（不丢排队）、按顺序交给账本、再确认", async () => {
  const ups = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ update_id: 100 + n, message: { text: "t" + n } }));
  const { api, calls } = fakeApi({ hooked: true, updates: ups });
  const got = [];
  const r = await pollTick({ env, now: before, api, deliver: async (u) => got.push(u.update_id), log() {} });
  assert.deepEqual(got, [101, 102, 103, 104, 105].slice(0, PER_RUN));
  assert.equal(r.delivered, PER_RUN);
  const del = calls.find(([m]) => m === "deleteWebhook");
  assert.equal(del[1].drop_pending_updates, false);
  const confirm = calls.filter(([m]) => m === "getUpdates")[1];
  assert.equal(confirm[1].offset, 100 + PER_RUN + 1);
  assert.ok(!calls.some(([m]) => m === "setWebhook"));
});

test("到期前、没有 webhook、没有新消息：不确认也不设 webhook", async () => {
  const { api, calls } = fakeApi();
  const r = await pollTick({ env, now: before, api, deliver: async () => { throw new Error("no"); }, log() {} });
  assert.equal(r.delivered, 0);
  assert.deepEqual(calls.map(([m]) => m), ["getWebhookInfo", "getUpdates"]);
});

test("到期后：把 webhook 原样设回，只设一次，不再取消息", async () => {
  const a = fakeApi();
  const r = await pollTick({ env, now: after, api: a.api, deliver: async () => { throw new Error("no"); }, log() {} });
  assert.deepEqual(r, { restored: true });
  const set = a.calls.find(([m]) => m === "setWebhook")[1];
  assert.deepEqual(set, { url: "https://w.example/tg", secret_token: "s", allowed_updates: ["message"], drop_pending_updates: false });
  assert.ok(!a.calls.some(([m]) => m === "getUpdates"));
  const b = fakeApi({ hooked: true });
  assert.deepEqual(await pollTick({ env, now: after, api: b.api, deliver: async () => {}, log() {} }), { skipped: "webhook-back" });
  assert.deepEqual(b.calls.map(([m]) => m), ["getWebhookInfo"]);
});

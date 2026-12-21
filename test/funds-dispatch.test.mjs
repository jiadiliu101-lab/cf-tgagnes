import test from "node:test";
import assert from "node:assert/strict";
import { isFundsDispatchCron, runFundsDispatch } from "../src/funds-dispatch.mjs";

test("北京时间22:00触发", () => {
  assert.equal(isFundsDispatchCron({ scheduledTime: Date.UTC(2026, 11, 20, 14, 0) }), true);
  assert.equal(isFundsDispatchCron({ scheduledTime: Date.UTC(2026, 11, 20, 14, 2) }), false);
  assert.equal(isFundsDispatchCron({ scheduledTime: Date.UTC(2026, 11, 20, 12, 0) }), false);
});

test("没配令牌不触发", async () => {
  const r = await runFundsDispatch({}, async () => { throw new Error("不应调用"); });
  assert.equal(r.ok, false);
});

test("204算成功", async () => {
  const r = await runFundsDispatch({ GH_DISPATCH_TOKEN: "x" }, async () => ({ status: 204, text: async () => "" }));
  assert.equal(r.ok, true);
});

import { isAirdropDispatchCron, runAirdropDispatch } from "../src/funds-dispatch.mjs";

test("北京时间00:10触发空投清单云端发送（排在内部汇总和结算图之后）", () => {
  assert.equal(isAirdropDispatchCron({ scheduledTime: Date.UTC(2026, 11, 22, 16, 10) }), true);
  assert.equal(isAirdropDispatchCron({ scheduledTime: Date.UTC(2026, 11, 22, 16, 0) }), false);
  assert.equal(isAirdropDispatchCron({ scheduledTime: Date.UTC(2026, 11, 22, 14, 0) }), false);
});

test("空投触发带 send_telegram=true 和 send_only=all", async () => {
  let url = "", body = null;
  const r = await runAirdropDispatch({ GH_DISPATCH_TOKEN: "x" }, async (u, o) => { url = u; body = JSON.parse(o.body); return { status: 204 }; });
  assert.equal(r.ok, true);
  assert.match(url, /airdrop-snapshot\.yml\/dispatches$/);
  assert.deepEqual(body, { ref: "main", inputs: { send_telegram: true, send_only: "all" } });
});

test("空投触发没配令牌不调用", async () => {
  const r = await runAirdropDispatch({}, async () => { throw new Error("不应调用"); });
  assert.equal(r.ok, false);
});

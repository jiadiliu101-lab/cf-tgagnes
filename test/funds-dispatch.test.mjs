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

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { STATE_KEY as DASH } from "../src/dash-watch.mjs";
import { STATE_KEY as DEP } from "../src/deposit-watch.mjs";
import { STATE_KEY as BUY } from "../src/tp-buy-watch.mjs";
import { PRESALE_STATE_KEY as PRESALE_DEP } from "../src/presale-deposit-watch.mjs";

// 回归：reportLockKey 白名单漏了 dashwatch:state，看板监控存不进状态（storeCall 400 bad-key），12-13 才发现。
test("every cron watcher's state key is allowed by the store lock whitelist", () => {
  const src = fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("function reportLockKey"), src.indexOf("async function runTpBuyWatch"));
  for (const k of [DASH, DEP, BUY, PRESALE_DEP, "balwatch:state"]) assert.ok(fn.includes(`"${k}"`), k + " missing from reportLockKey");
});

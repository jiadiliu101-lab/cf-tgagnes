import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import { parseQaIntent, keywordIntent, understand, formatAnswer, sumRange, answerDashQuestion } from "../src/dash-qa.js";
import { handleAgnesQueryUpdate } from "../src/tpquery.js";

// 看板 2026-12-09 03:00（北京）真实数据生成的 qa-stats（看板 lib/qa-stats.mjs）
const S = JSON.parse(fs.readFileSync(new URL("./fixtures/qa-stats-2026-12-09.json", import.meta.url)));
const TODAY = "2026-12-09";
const fakeGen = (json) => async () => ({ text: typeof json === "string" ? json : JSON.stringify(json) });

test("解析 Gemini 返回：过滤未知指标、overview 展开、日期单边补齐", () => {
  assert.deepEqual(parseQaIntent('好的 {"kind":"data","metrics":["sold","xx"],"contract":"new","from":"2026-12-08","to":null}'),
    { kind: "data", metrics: ["sold"], contract: "new", from: "2026-12-08", to: "2026-12-08" });
  const o = parseQaIntent('{"kind":"data","metrics":["overview"],"contract":"zz"}');
  assert.equal(o.contract, "all");
  assert.ok(o.metrics.includes("total") && o.metrics.includes("sold"));
  assert.equal(parseQaIntent("不是 JSON"), null);
  assert.equal(parseQaIntent('{"kind":"chat"}'), null);
});

test("关键词兜底", () => {
  assert.deepEqual(keywordIntent("新合约出售TP多少").metrics, ["sold"]);
  assert.equal(keywordIntent("新合约出售TP多少").contract, "new");
  assert.deepEqual(keywordIntent("还有多少求购单未成交").metrics, ["buyOpen"]);
  assert.equal(keywordIntent("你好"), null);
});

test("日期以代码解析为准，Gemini 不可用时走关键词", async () => {
  const env = { GEMINI_API_KEY: "x" };
  const it = await understand(env, "新合约昨天卖出多少TP", TODAY, fakeGen({ kind: "data", metrics: ["sold"], contract: "all", from: "2026-01-01", to: "2026-01-01" }));
  assert.deepEqual(it, { kind: "data", metrics: ["sold"], contract: "new", from: "2026-12-08", to: "2026-12-08" });
  const it2 = await understand(env, "新合约昨天卖出多少TP", TODAY, async () => ({ error: { status: 429 } }));
  assert.equal(it2.from, "2026-12-08"); assert.deepEqual(it2.metrics, ["sold"]);
  const it3 = await understand({}, "旧合约累计认购", TODAY);
  assert.deepEqual(it3, { kind: "data", metrics: ["sub"], contract: "old", from: null, to: null });
});

test("真实数据：新合约卖出 TP（累计 = 看板 buyOrderStats.filledAmount 12,954.875568）", () => {
  assert.equal(Math.round(sumRange(S, "new", null, null).s.buyFillTp * 1e3) / 1e3, 12954.876);
  const t = formatAnswer(S, { kind: "data", metrics: ["sold"], contract: "new", from: null, to: null });
  assert.match(t, /^📊 新合约 · 求购市场卖出 TP/);
  assert.match(t, /今日（12-09，截至 03:00）：450 TP · 1 笔 · 卖方收到 509.85 U · 手续费 22.5 TP/);
  assert.match(t, /累计（11-28 起）：12,954\.8756 TP · 678 笔/);
  assert.match(t, /数据截至北京 2026-12-09 03:00/);
  const y = formatAnswer(S, { kind: "data", metrics: ["sold"], contract: "new", from: "2026-12-08", to: "2026-12-08" });
  assert.match(y, /12-08：3,824\.9308 TP/);
});

test("真实数据：合计 = 看板全部页总业绩 383,660，带新旧拆分", () => {
  const t = formatAnswer(S, { kind: "data", metrics: ["total"], contract: "all", from: null, to: null });
  assert.match(t, /累计（11-28 起）：383,660 U/);
  assert.match(t, /新合约 288,520 U，旧合约 95,140 U/);
});

test("超出范围 / 当前值", () => {
  assert.match(formatAnswer(S, { kind: "data", metrics: ["sub"], contract: "all", from: "2026-12-20", to: "2026-12-21" }), /还没有数据/);
  assert.match(formatAnswer(S, { kind: "data", metrics: ["sub"], contract: "all", from: "2026-11-01", to: "2026-11-29" }), /看板数据从 2026-11-28 开始/);
  assert.match(formatAnswer(S, { kind: "data", metrics: ["buyOpen"], contract: "new" }), /未成交求购单（当前）：51 笔 · 剩余 2,180\.5615 TP/);
});

test("answerDashQuestion：命令 / 地址 / 无关话题不处理", async () => {
  const env = { GEMINI_API_KEY: "x" };
  assert.equal(await answerDashQuestion(env, "/help"), null);
  assert.equal(await answerDashQuestion(env, "0x" + "1".repeat(40) + " 业绩"), null);
  assert.equal(await answerDashQuestion(env, "今天天气怎么样", { gen: fakeGen({ kind: "other", metrics: [] }), stats: S }), null);
  const a = await answerDashQuestion(env, "新合约一共卖出多少TP", { gen: fakeGen({ kind: "data", metrics: ["sold"], contract: "new" }), stats: S });
  assert.match(a, /累计（11-28 起）：12,954\.8756 TP/);
});

test("只回主人私聊：陌生人私聊、群里都不走看板问答", async () => {
  const env = { ALLOWED_CHAT_ID: "6911005579" };
  const sent = []; let asked = 0;
  const deps = {
    tg: async (m, p) => { sent.push([m, p]); return { ok: true, result: { id: 1, username: "TT996_bot" } }; },
    store: async (path) => (path.endsWith("/list") ? { seen: [], grants: [] } : {}),
    llm: async () => null,
    dashQa: async () => { asked++; return "ANSWER"; },
    dashQaHint: "HINT",
  };
  const dm = (from, text) => ({ message: { chat: { id: from, type: "private" }, from: { id: from }, text } });
  assert.equal(await handleAgnesQueryUpdate(dm(123, "新合约卖出多少TP"), env, deps), "dm:not-owner");
  assert.equal(asked, 0);
  assert.equal(await handleAgnesQueryUpdate({ message: { chat: { id: -100, type: "supergroup" }, from: { id: 6911005579 }, text: "新合约卖出多少TP" } }, env, deps), "group:unauthorized");
  assert.equal(asked, 0);
  assert.equal(await handleAgnesQueryUpdate(dm(6911005579, "新合约卖出多少TP"), env, deps), "dm:dash-qa");
  assert.equal(asked, 1);
  assert.ok(sent.some(([m, p]) => m === "sendMessage" && p.text === "ANSWER"));
  deps.dashQa = async () => null;
  assert.equal(await handleAgnesQueryUpdate(dm(6911005579, "你好"), env, deps), "dm:dash-qa-hint");
  assert.ok(sent.some(([m, p]) => m === "sendMessage" && p.text === "HINT"));
});

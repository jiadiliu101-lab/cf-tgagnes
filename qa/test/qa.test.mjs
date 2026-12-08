import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import { parseQaIntent, keywordIntent, understand, formatAnswer, sumRange, answerDashQuestion } from "../src/dash-qa.js";
import { handleUpdate, HELP, CHAT_FAILED, CHAT_SYSTEM, stripMd, splitText } from "../src/bot.mjs";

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
  assert.equal(keywordIntent("业绩排行前十是谁"), null);
  assert.equal(keywordIntent("日报去掉TP到账那行"), null);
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
  assert.match(t, /累计（11-30 起）：12,954\.8756 TP · 678 笔/);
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
  assert.match(formatAnswer(S, { kind: "data", metrics: ["sub"], contract: "new", from: "2026-11-29", to: "2026-11-29" }), /还没有数据|看板数据从 2026-11-30 开始/);
  assert.match(formatAnswer(S, { kind: "data", metrics: ["buyOpen"], contract: "new" }), /未成交求购单（当前）：51 笔 · 剩余 2,180\.5615 TP/);
});

test("answerDashQuestion：命令 / 地址 / 无关话题不处理", async () => {
  const env = { GEMINI_API_KEY: "x" };
  assert.equal(await answerDashQuestion(env, "/help"), null);
  assert.equal(await answerDashQuestion(env, "0x" + "1".repeat(40) + " 业绩"), null);
  assert.equal(await answerDashQuestion(env, "今天天气怎么样", { gen: fakeGen({ kind: "other", metrics: [] }), stats: S }), null);
  assert.equal(await answerDashQuestion(env, "你好", { gen: fakeGen({ kind: "other", metrics: [] }), stats: S }), null);
  const a = await answerDashQuestion(env, "新合约一共卖出多少TP", { gen: fakeGen({ kind: "data", metrics: ["sold"], contract: "new" }), stats: S });
  assert.match(a, /累计（11-30 起）：12,954\.8756 TP/);
});

test("像数据问题但答不了（排行）→ Gemini 说 other → null", async () => {
  assert.equal(await answerDashQuestion({ GEMINI_API_KEY: "x" }, "业绩排行前十是谁", { gen: fakeGen({ kind: "other", metrics: [] }), stats: S }), null);
});

test("机器人：只回主人私聊；群里、别人私聊不回；地址指去 @TT996_bot", async () => {
  const env = { OWNER_ID: "6911005579" };
  const sent = [];
  const deps = { send: async (c, t) => { sent.push([c, t]); }, typing: async () => {}, answer: async () => "ANSWER" };
  const dm = (id, text) => ({ message: { chat: { id, type: "private" }, from: { id }, text } });
  assert.equal(await handleUpdate(dm(123, "新合约卖出多少TP"), env, deps), "dm:not-owner");
  assert.equal(await handleUpdate({ message: { chat: { id: -100, type: "supergroup" }, from: { id: 6911005579 }, text: "新合约卖出多少TP" } }, env, deps), "ignored:group");
  assert.equal(await handleUpdate({ message: { chat: { id: 6911005579, type: "private" }, from: { id: 1, is_bot: true }, text: "x" } }, env, deps), "ignored");
  assert.equal(sent.length, 0);
  assert.equal(await handleUpdate(dm(6911005579, "新合约卖出多少TP"), env, deps), "answered");
  assert.deepEqual(sent.pop(), ["6911005579", "ANSWER"]);
  assert.equal(await handleUpdate(dm(6911005579, "/help"), env, deps), "help");
  assert.equal(sent.pop()[1], HELP);
  assert.equal(await handleUpdate(dm(6911005579, "0x" + "a".repeat(40)), env, deps), "addr");
  assert.match(sent.pop()[1], /@TT996_bot/);
});

test("机器人：其他任何问题交给 Gemini 直接回答；回复某条消息时带上那条；失败有提示", async () => {
  const env = { OWNER_ID: "6911005579" };
  const sent = []; const calls = [];
  const deps = {
    send: async (c, t) => { sent.push(t); }, typing: async () => {},
    answer: async () => null,
    chat: async (e, o) => { calls.push(o); return { text: "## 标题\n- 第一点\n**重点**" }; },
  };
  const dm = (text, extra = {}) => ({ message: { chat: { id: 6911005579, type: "private" }, from: { id: 6911005579 }, text, ...extra } });
  assert.equal(await handleUpdate(dm("帮我写一首关于秋天的诗"), env, deps), "chat");
  assert.equal(sent.pop(), "标题\n· 第一点\n重点"); // 去掉 Markdown
  assert.equal(calls[0].system, CHAT_SYSTEM);
  assert.deepEqual(calls[0].history, []);
  // 对机器人的回复点「回复」→ 带上那条
  await handleUpdate(dm("再短一点", { reply_to_message: { from: { id: 1, is_bot: true }, text: "上一首诗" } }), env, deps);
  assert.deepEqual(calls[1].history, [{ role: "model", text: "上一首诗" }]);
  // 地址 + 问题：不拦，交给回答
  assert.equal(await handleUpdate(dm("0x" + "a".repeat(40) + " 这是什么链的地址格式"), env, deps), "chat");
  // Gemini 失败
  deps.chat = async () => ({ error: { status: 429 } });
  assert.equal(await handleUpdate(dm("你好"), env, deps), "chat-failed");
  assert.equal(sent.pop(), CHAT_FAILED);
  // 看板数字问题仍走看板问答，不调用聊天
  deps.answer = async () => "ANSWER"; const n = calls.length;
  assert.equal(await handleUpdate(dm("新合约卖出多少TP"), env, deps), "answered");
  assert.equal(calls.length, n);
  assert.match(CHAT_SYSTEM, /不要编造/);
});

test("长回答分段、单段不超过 3900 字", () => {
  const parts = splitText(("一".repeat(100) + "\n").repeat(100));
  assert.ok(parts.length >= 3);
  assert.ok(parts.every((p) => p.length <= 3900));
  assert.equal(stripMd("**a** `b`"), "a b");
});

test("机器人：没配 OWNER_ID 谁都不回", async () => {
  const deps = { send: async () => {}, answer: async () => "x" };
  const dm = (text) => ({ message: { chat: { id: 6911005579, type: "private" }, from: { id: 6911005579 }, text } });
  assert.equal(await handleUpdate(dm("x"), {}, deps), "dm:not-owner");
});

test("Worker：webhook 密钥不对返回 401", async () => {
  const { default: w } = await import("../src/index.js");
  const r = await w.fetch(new Request("https://x/tg", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "bad" }, body: "{}" }), { WEBHOOK_SECRET: "good" }, { waitUntil() {} });
  assert.equal(r.status, 401);
  const ok = await w.fetch(new Request("https://x/tg", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "good" }, body: "{}" }), { WEBHOOK_SECRET: "good" }, { waitUntil() {} });
  assert.equal(ok.status, 200);
});

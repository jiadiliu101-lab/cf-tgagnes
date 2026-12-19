import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import { parseQaIntent, keywordIntent, understand, formatAnswer, sumRange, answerDashQuestion } from "../src/dash-qa.js";
import { handleUpdate, HELP, CHAT_FAILED, CHAT_SYSTEM, stripMd, splitText, COMMANDS } from "../src/bot.mjs";
import { parseOwnerQuery, formatRegions, formatRefresh, formatAirdrop, fetchOwnerQuery } from "../src/owner-queries.mjs";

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

// ---- 主人只读查询：/daqu /shuaxin /kongtou（数字为 2026-12-20 北京 04:03 看板真实数据摘录）----

const REGIONS = {
  generatedAt: 1797710534,
  segments: [
    { id: "tp", name: "TP团队", live: { indepUsdt: 107000, indepSubUsdt: 15000, indepNodeUsdt: 92000, indepRegs: 1466, indepNodeCount: 92, indepWithdraw: 19891.830669, indepPendingUsdt: 269.670097 }, period: { indepUsdt: 0, indepRegs: 0 } },
    { id: "moore", name: "Moore团队", live: { indepUsdt: 531170, indepSubUsdt: 46170, indepNodeUsdt: 485000, indepRegs: 3810, indepNodeCount: 485, indepWithdraw: 99389.013485, indepPendingUsdt: 6304.73441 }, period: { indepUsdt: 2010, indepRegs: 2 } },
  ],
};

test("只读查询：命令和一句话都能认出，其他问题不抢", () => {
  assert.equal(parseOwnerQuery("/daqu"), "regions");
  assert.equal(parseOwnerQuery("/shuaxin"), "refresh");
  assert.equal(parseOwnerQuery("/kongtou"), "airdrop");
  assert.equal(parseOwnerQuery("大区数据"), "regions");
  assert.equal(parseOwnerQuery("看板刷新时间"), "refresh");
  assert.equal(parseOwnerQuery("空投清单生成了吗"), "airdrop");
  assert.equal(parseOwnerQuery("新合约今天卖出多少TP"), null);
  assert.equal(parseOwnerQuery("/help"), null);
  assert.deepEqual(COMMANDS.map(([c]) => c), ["help", "daqu", "shuaxin", "kongtou"]);
  assert.match(HELP, /\/daqu/);
});

test("只读查询：大区数据纯文字、无表格，提现率对得上", () => {
  const t = formatRegions(REGIONS);
  assert.match(t, /TP团队/);
  assert.match(t, /累计业绩 107,000 U/);
  assert.match(t, /提现率 18\.59%/);
  assert.match(t, /Moore团队/);
  assert.match(t, /累计业绩 531,170 U/);
  assert.match(t, /提现率 18\.71%/);
  assert.match(t, /今日新增业绩 2,010 U，新注册 2 个/);
  assert.match(t, /数据生成时间：北京 2026-12-20 04:02/);
  assert.ok(!t.includes("|"));
  assert.match(formatRegions({ segments: [] }), /查不到/);
  assert.match(formatRegions(null), /查不到/);
});

test("只读查询：刷新时间纯文字，查不到如实说", () => {
  const st = { lastOkAt: 1797710599, dataCutAt: 1797710430, lastStatus: "success", failStreak: 0, limitWarn: "" };
  const t = formatRefresh(st, 1797710599 + 5 * 60);
  assert.match(t, /最后一次成功刷新：北京 2026-12-20 04:03（5 分钟前）/);
  assert.match(t, /链上数据截止：北京 2026-12-20 04:00/);
  assert.match(t, /连续失败 0 次/);
  assert.ok(!t.includes("|"));
  assert.match(formatRefresh(null), /查不到/);
  assert.match(formatRefresh({}), /查不到/);
});

test("只读查询：空投清单已生成 / 还没生成 / 查不到", () => {
  const index = { days: ["2026-12-19", "2026-12-20"], latest: "2026-12-20" };
  const latest = { date: "2026-12-20", snapshot: "北京时间 2026-12-20 00:00", count: 49, total: "89.339" };
  const t = formatAirdrop(index, latest, "2026-12-20");
  assert.match(t, /今日（2026-12-20）空投清单已生成/);
  assert.match(t, /地址 49 个，合计 89\.339 TP/);
  assert.ok(!t.includes("|"));
  assert.match(formatAirdrop(index, null, "2026-12-21"), /还没有生成。最新一份是 2026-12-20/);
  assert.match(formatAirdrop(null, null, "2026-12-20"), /查不到/);
});

test("只读查询：只发 GET，接口失败回查不到不编数字", async () => {
  const calls = [];
  const okFetch = async (url, opts) => {
    calls.push([url, opts]);
    const body = url.includes("regions.json") ? REGIONS
      : url.includes("refresh-status") ? { lastOkAt: 1797710599, dataCutAt: 1797710430, lastStatus: "success", failStreak: 0 }
      : url.includes("index.json") ? { latest: "2026-12-20" }
      : { date: "2026-12-20", count: 49, total: "89.339" };
    return { ok: true, status: 200, json: async () => body };
  };
  const nowMs = Date.UTC(2026, 11, 19, 20, 8); // 北京 2026-12-20 04:08
  assert.match(await fetchOwnerQuery({}, "regions", { fetch: okFetch, nowMs }), /TP团队/);
  assert.match(await fetchOwnerQuery({}, "refresh", { fetch: okFetch, nowMs }), /04:03/);
  assert.match(await fetchOwnerQuery({}, "airdrop", { fetch: okFetch, nowMs }), /已生成/);
  assert.ok(calls.every(([, opts]) => !opts || !opts.method || opts.method === "GET"));
  const failFetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
  for (const kind of ["regions", "refresh", "airdrop"]) {
    assert.match(await fetchOwnerQuery({}, kind, { fetch: failFetch, nowMs }), /查不到/);
  }
});

test("只读查询：只有主人私聊能触发，别人和群里不回、不查数", async () => {
  const env = { OWNER_ID: "6911005579" };
  const sent = [];
  let queried = 0;
  const deps = {
    send: async (c, t) => { sent.push(t); }, typing: async () => {},
    answer: async () => "ANSWER",
    ownerQuery: async (e, kind) => { queried++; return "Q:" + kind; },
  };
  const dm = (id, text) => ({ message: { chat: { id, type: "private" }, from: { id }, text } });
  assert.equal(await handleUpdate(dm(123, "/daqu"), env, deps), "dm:not-owner");
  assert.equal(await handleUpdate({ message: { chat: { id: -100, type: "supergroup" }, from: { id: 6911005579 }, text: "/daqu" } }, env, deps), "ignored:group");
  assert.equal(sent.length, 0);
  assert.equal(queried, 0);
  assert.equal(await handleUpdate(dm(6911005579, "/daqu"), env, deps), "owner-query:regions");
  assert.equal(await handleUpdate(dm(6911005579, "看板刷新时间"), env, deps), "owner-query:refresh");
  assert.equal(await handleUpdate(dm(6911005579, "/kongtou"), env, deps), "owner-query:airdrop");
  assert.deepEqual(sent, ["Q:regions", "Q:refresh", "Q:airdrop"]);
});

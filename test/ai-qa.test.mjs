import test from "node:test";
import assert from "node:assert/strict";
import { parseDates, parseIntent, hasExtraText, periodForAddrMsg, aiEnabledFor, OFFTOPIC_REPLY, ASK_ADDR_REPLY } from "../src/ai-qa.js";
import { checkRange, periodDelta, formatPeriod, periodError, clearSnapCache, SNAP_FIRST } from "../src/tpq-period.js";
import { handleAgnesQueryUpdate, grantStore } from "../src/tpquery.js";

const TODAY = "2026-12-06"; // 星期日
const A = "0x67da98ba1cf366375a2613a656c89c6d466fc1d9";

test("parseDates：常见中文 / 英文时间说法", () => {
  const p = (t) => parseDates(t, TODAY);
  assert.deepEqual(p("昨天新增多少"), { from: "2026-12-05", to: "2026-12-05" });
  assert.deepEqual(p("前天"), { from: "2026-12-04", to: "2026-12-04" });
  assert.deepEqual(p("今天业绩"), { from: TODAY, to: TODAY });
  assert.deepEqual(p("12月3日"), { from: "2026-12-03", to: "2026-12-03" });
  assert.deepEqual(p("12月1日到12月5日新增"), { from: "2026-12-01", to: "2026-12-05" });
  assert.deepEqual(p("12-03 的业绩"), { from: "2026-12-03", to: "2026-12-03" });
  assert.deepEqual(p("12.3"), { from: "2026-12-03", to: "2026-12-03" });
  assert.deepEqual(p("2026-12-02"), { from: "2026-12-02", to: "2026-12-02" });
  assert.deepEqual(p("12月3日以来"), { from: "2026-12-03", to: TODAY });
  assert.deepEqual(p("最近7天"), { from: "2026-11-30", to: TODAY });
  assert.deepEqual(p("近三天"), { from: "2026-12-04", to: TODAY });
  assert.deepEqual(p("本周"), { from: "2026-11-30", to: TODAY });
  assert.deepEqual(p("上周"), { from: "2026-11-23", to: "2026-11-29" });
  assert.deepEqual(p("本月"), { from: "2026-12-01", to: TODAY });
  assert.deepEqual(p("上个月"), { from: "2026-11-01", to: "2026-11-30" });
  assert.deepEqual(p("yesterday"), { from: "2026-12-05", to: "2026-12-05" });
  assert.deepEqual(p("last 3 days"), { from: "2026-12-04", to: TODAY });
  assert.equal(p(A + " 伞下多少"), null, "地址里的数字不能当成日期");
  assert.equal(p("业绩多少"), null);
  assert.deepEqual(p("12月31日"), { from: "2025-12-31", to: "2025-12-31" }, "还没到的月日按去年算");
});

test("parseIntent：只接受合法 JSON 和三种类型", () => {
  assert.deepEqual(parseIntent('{"type":"perf","from":"2026-12-01","to":"2026-12-03"}'), { type: "perf", from: "2026-12-01", to: "2026-12-03" });
  assert.deepEqual(parseIntent('好的 {"type":"other","from":null,"to":null}'), { type: "other", from: null, to: null });
  assert.deepEqual(parseIntent('{"type":"perf","from":"2026-12-02","to":null}'), { type: "perf", from: "2026-12-02", to: "2026-12-02" });
  assert.equal(parseIntent('{"type":"hack"}'), null);
  assert.equal(parseIntent("不是 JSON"), null);
  assert.equal(parseIntent(null), null);
});

test("hasExtraText / aiEnabledFor", () => {
  assert.equal(hasExtraText(A), false);
  assert.equal(hasExtraText("@TT996_bot " + A + " ？"), false);
  assert.equal(hasExtraText(A + " 昨天"), true);
  assert.equal(aiEnabledFor({}, true), false, "没配置 = 关闭");
  assert.equal(aiEnabledFor({ AI_QA: "owner" }, true), true);
  assert.equal(aiEnabledFor({ AI_QA: "owner" }, false), false);
  assert.equal(aiEnabledFor({ AI_QA: "all" }, false), true);
});

test("periodForAddrMsg：能认出时间就不调 AI；只发地址返回 null；认不出时问 AI", async () => {
  const now = Date.parse("2026-12-06T04:00:00Z"); // 北京 12-06 12:00
  const noLlm = { llm: async () => { throw new Error("不应调用 AI"); } };
  assert.equal(await periodForAddrMsg(noLlm, A, now), null);
  assert.deepEqual(await periodForAddrMsg(noLlm, A + " 昨天新增多少", now), { from: "2026-12-05", to: "2026-12-05" });
  let calls = 0;
  const llm = { llm: async () => { calls++; return '{"type":"perf","from":"2026-12-04","to":"2026-12-04"}'; } };
  assert.deepEqual(await periodForAddrMsg(llm, A + " ayer cuánto", now), { from: "2026-12-04", to: "2026-12-04" });
  assert.equal(calls, 1);
  const other = { llm: async () => '{"type":"other","from":null,"to":null}' };
  assert.equal(await periodForAddrMsg(other, A + " 这是谁", now), null, "不是业绩问题 → 照旧回卡片");
});

test("checkRange：未来、太早、太长、颠倒", () => {
  const now = Date.parse("2026-12-06T04:00:00Z");
  assert.equal(checkRange("2026-12-07", "2026-12-07", now).reason, "future");
  assert.equal(checkRange(SNAP_FIRST, "2026-12-01", now).reason, "too-early");
  assert.equal(checkRange("2026-11-28", "2026-12-06", now).ok, true);
  assert.deepEqual(checkRange("2026-12-05", "2026-12-01", now), { ok: true, from: "2026-12-01", to: "2026-12-05", today: TODAY });
  assert.equal(checkRange("2026-02-30", "2026-03-01", now).reason, "bad-date");
});

const row = (addr, o) => ({ address: addr, personalUsdt: 0, personalSubUsdt: 0, personalNodeUsdt: 0, personalNodeCount: 0, teamUsdt: 0, teamSubUsdt: 0, teamNodeUsdt: 0, teamNodeCount: 0, teamCount: 0, ...o });
function fakeSnaps(map) {
  return async (url) => {
    const d = String(url).match(/snapshots\/(\d{4}-\d{2}-\d{2})\.json/)?.[1];
    if (!d || !map[d]) return new Response("<html>", { status: 200 });
    return new Response(JSON.stringify({ date: d, rows: map[d] }));
  };
}

test("periodDelta：定格快照相减；今天用最新地址文件；缺快照报 no-snap", async () => {
  clearSnapCache();
  const snaps = {
    "2026-12-03": [row(A, { personalUsdt: 10, personalSubUsdt: 10, teamUsdt: 1000, teamSubUsdt: 200, teamNodeUsdt: 800, teamNodeCount: 1, teamCount: 50 })],
    "2026-12-04": [row(A, { personalUsdt: 10, personalSubUsdt: 10, teamUsdt: 3100, teamSubUsdt: 300, teamNodeUsdt: 2800, teamNodeCount: 3, teamCount: 60 })],
    "2026-12-05": [row(A, { personalUsdt: 1010, personalSubUsdt: 10, personalNodeUsdt: 1000, personalNodeCount: 1, teamUsdt: 3150, teamSubUsdt: 350, teamNodeUsdt: 2800, teamNodeCount: 3, teamCount: 63 })],
  };
  const live = row(A, { personalUsdt: 1010, personalSubUsdt: 10, personalNodeUsdt: 1000, personalNodeCount: 1, teamUsdt: 4170, teamSubUsdt: 370, teamNodeUsdt: 3800, teamNodeCount: 4, teamCount: 70 });
  const deps = { base: "https://dash.test", fetchImpl: fakeSnaps(snaps), getAddr: async () => live, now: Date.parse("2026-12-06T04:00:00Z") };
  const y = await periodDelta(A, "2026-12-05", "2026-12-05", deps);
  assert.equal(y.ok, true); assert.equal(y.live, false);
  assert.deepEqual([y.delta.personalUsdt, y.delta.personalNodeUsdt, y.delta.teamUsdt, y.delta.teamSubUsdt, y.delta.teamCount], [1000, 1000, 50, 50, 3]);
  const r = await periodDelta(A, "2026-12-04", "2026-12-05", deps);
  assert.deepEqual([r.delta.teamUsdt, r.delta.teamNodeUsdt, r.delta.teamNodeCount, r.delta.teamCount], [2150, 2000, 2, 13]);
  const t = await periodDelta(A, TODAY, TODAY, deps);
  assert.equal(t.live, true); assert.equal(t.delta.teamUsdt, 1020); assert.equal(t.delta.teamNodeUsdt, 1000);
  const miss = await periodDelta(A, "2026-12-02", "2026-12-02", deps);
  assert.deepEqual([miss.ok, miss.reason, miss.date], [false, "no-snap", "2026-12-02"]);
  const txt = formatPeriod(A, y);
  assert.match(txt, /昨天 2026-12-05（北京时间 00:00–24:00，定格数据）/);
  assert.match(txt, /个人新增：1,000 U（1000U股东 1,000 \+ 认购 0）/);
  assert.match(txt, /伞下新增：50 U（1000U股东 0 \+ 认购 50）/);
  assert.match(txt, /新增股东：1 个/);
  assert.match(txt, /伞下新增注册：3 人/);
  assert.match(formatPeriod(A, r), /共 2 天/);
  assert.match(periodError({ reason: "too-early" }), /2026-11-28/);
});

// ---- 群里的整条流程 ----
const OWNER = "6911005579";
const GID = "-1001234567890";
const ROOT = "0x" + "a".repeat(40);
const OUT = "0x" + "b".repeat(40);
const REC = { address: ROOT, referrer: null, uplines: [], teamCount: 1, personalUsdt: 100, teamUsdt: 1000, teamNodeUsdt: 800, teamSubUsdt: 200 };
function mk({ llm, period } = {}) {
  const mem = new Map([["tpq:x:cfg:settings", { texts: { prefix: "" } }]]); let mid = 100; // 旧测试逐字比对回复：关掉开场白（开场白另有测试）
  const storage = { get: async (k) => mem.get(k), put: async (k, v) => { mem.set(k, JSON.parse(JSON.stringify(v ?? null))); }, delete: async (k) => mem.delete(k), list: async ({ prefix }) => new Map([...mem].filter(([k]) => k.startsWith(prefix))) };
  const sent = []; const periodCalls = [];
  globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === "/tpq/query") {
      const b = JSON.parse(init.body); periodCalls.push(b);
      return new Response(JSON.stringify(period ? period(b) : { text: "📅 结果", ok: true }));
    }
    if (u.pathname === "/api/notes") return new Response(JSON.stringify({ notes: {} }));
    if (u.pathname === "/bot/a/" + ROOT + ".json" || u.pathname === "/bot/a/" + OUT + ".json") return new Response(JSON.stringify(REC));
    return new Response("<html>");
  };
  return {
    sent, periodCalls,
    store: (p, b) => grantStore(storage, p, b),
    tg: async (method, p) => {
      if (method === "getMe") return { ok: true, result: { id: 111222333, username: "TT996_bot", is_bot: true, first_name: "Agnes" } };
      sent.push({ method, ...p }); return { ok: true, result: { message_id: ++mid } };
    },
    llm: async (s, u) => (llm ? llm(s, u) : null),
  };
}
const env = (mode) => ({ ALLOWED_CHAT_ID: OWNER, TELEGRAM_BOT_TOKEN: "111222333:FAKE", TP_DASHBOARD_URL: "https://dash.test", TPQ_SERVER_URL: "https://tpq.test", AGPROXY_KEY: "k".repeat(20), AI_QA: mode });
const gm = (from, text, extra = {}) => ({ update_id: 1, message: { message_id: 5, chat: { id: Number(GID), type: "supergroup", title: "测试群" }, from: { id: from, is_bot: false, first_name: "Tom" }, text, ...extra } });
const at = (from, text) => gm(from, "@TT996_bot " + text, { entities: [{ type: "mention", offset: 0, length: 10 }] });
async function grant(d) { await d.store("/tpq/grant/put", { grant: { chatId: GID, title: "测试群", root: ROOT, at: 1 } }); }
const zh = (s, u) => (/Identify the language/.test(s) ? "Chinese" : null);

test("群：地址 + 昨天 → 按时间段回答（带本群根地址给服务器）", async () => {
  const d = mk({ llm: zh }); await grant(d);
  const r = await handleAgnesQueryUpdate(at(Number(OWNER), ROOT + " 昨天新增多少"), env("owner"), d);
  assert.equal(r, "group:ai-period");
  assert.equal(d.periodCalls[0].mode, "period");
  assert.deepEqual(d.periodCalls[0].roots, [ROOT]);
  assert.equal(d.sent.at(-1).text, "📅 结果");
});

test("群：不在本群范围的地址 → 只回「领导，这个地址不在本群的查询范围内哦。」，不给数字", async () => {
  const d = mk({ llm: zh, period: () => ({ text: "", scope: false }) }); await grant(d);
  const r = await handleAgnesQueryUpdate(at(Number(OWNER), OUT + " 昨天新增多少"), env("owner"), d);
  assert.equal(r, "group:ai-period-out-of-scope");
  const inGroup = d.sent.filter((m) => m.method === "sendMessage" && String(m.chat_id) === GID);
  assert.equal(inGroup.length, 1);
  assert.equal(inGroup[0].text, "领导，这个地址不在本群的查询范围内哦。");
});

test("群：没注册的地址 → 回「查无此地址」，不说「不在范围」，也不调用服务器", async () => {
  const NOPE = "0x" + "c".repeat(40);
  for (const text of [NOPE + " 昨天新增多少", NOPE]) {
    const d = mk({ llm: zh }); await grant(d);
    const r = await handleAgnesQueryUpdate(at(Number(OWNER), text), env("owner"), d);
    assert.equal(r, "group:not-found");
    const inGroup = d.sent.filter((m) => m.method === "sendMessage" && String(m.chat_id) === GID);
    assert.equal(inGroup.length, 1);
    assert.equal(inGroup[0].text, "领导，查无此地址，请核对地址是否正确哦。");
    assert.equal(d.periodCalls.length, 0);
  }
});

test("群：AI_QA=owner 时普通成员的「地址 + 昨天」照旧回卡片，不走 AI", async () => {
  const d = mk({ llm: zh }); await grant(d);
  const r = await handleAgnesQueryUpdate(at(555, ROOT + " 昨天新增多少"), env("owner"), d);
  assert.notEqual(r, "group:ai-period");
  assert.equal(d.periodCalls.filter((b) => b.mode === "period").length, 0);
});

test("群：@机器人 无关话题 → 回「这个问题我需要思考一下！」并转给主人", async () => {
  const d = mk({ llm: (s, u) => (/问题分类器/.test(s) ? '{"type":"other","from":null,"to":null}' : zh(s, u)) }); await grant(d);
  const r = await handleAgnesQueryUpdate(at(555, "今天天气怎么样"), env("all"), d);
  assert.equal(r, "group:ai-offtopic-forward");
  const inGroup = d.sent.filter((m) => m.method === "sendMessage" && String(m.chat_id) === GID);
  assert.equal(inGroup.length, 1); assert.equal(inGroup[0].text, OFFTOPIC_REPLY);
  assert.ok(d.sent.some((m) => String(m.chat_id) === OWNER && /无关话题/.test(m.text)), "转给主人");
});

test("群：@机器人 问业绩但没写地址 → 请对方补地址", async () => {
  const d = mk({ llm: (s, u) => (/问题分类器/.test(s) ? '{"type":"perf","from":"2026-12-05","to":"2026-12-05"}' : zh(s, u)) }); await grant(d);
  const r = await handleAgnesQueryUpdate(at(555, "我昨天新增多少"), env("all"), d);
  assert.equal(r, "group:ai-ask-addr");
  assert.equal(d.sent.at(-1).text, ASK_ADDR_REPLY);
});

test("群：未授权群仍然完全沉默（AI 也不调用）", async () => {
  let called = 0;
  const d = mk({ llm: () => { called++; return '{"type":"other"}'; } });
  const r = await handleAgnesQueryUpdate(at(555, "今天天气怎么样"), env("all"), d);
  assert.equal(r, "group:unauthorized");
  assert.equal(called, 0);
  assert.equal(d.sent.filter((m) => String(m.chat_id) === GID).length, 0, "群里不回复（只有原有的新群通知发给主人）");
});

test("群：没 @ 也没回复机器人的「地址 + 昨天」不走 AI，照旧回卡片", async () => {
  let called = 0;
  const d = mk({ llm: (s, u) => { if (/问题分类器/.test(s)) called++; return zh(s, u); } }); await grant(d);
  const r = await handleAgnesQueryUpdate(gm(Number(OWNER), ROOT + " 昨天新增多少"), env("all"), d);
  assert.equal(r, "group:answered");
  assert.equal(d.periodCalls.filter((b) => b.mode === "period").length, 0);
  assert.equal(called, 0);
});

test("群：回复机器人的消息（没 @）也走 AI：无关话题 → 思考一下 + 转主人", async () => {
  const d = mk({ llm: (s, u) => (/问题分类器/.test(s) ? '{"type":"other","from":null,"to":null}' : zh(s, u)) }); await grant(d);
  const msg = gm(555, "今天天气怎么样", { reply_to_message: { message_id: 1, from: { id: 111222333, is_bot: true, username: "TT996_bot" }, text: "prev" } });
  const r = await handleAgnesQueryUpdate(msg, env("all"), d);
  assert.equal(r, "group:ai-offtopic-forward");
  assert.ok(d.sent.some((m) => String(m.chat_id) === GID && m.text === OFFTOPIC_REPLY));
});

test("群：回复机器人的「地址 + 昨天」也按时间段回答", async () => {
  const d = mk({ llm: zh }); await grant(d);
  const msg = gm(Number(OWNER), ROOT + " 昨天新增多少", { reply_to_message: { message_id: 1, from: { id: 111222333, is_bot: true, username: "TT996_bot" }, text: "prev" } });
  assert.equal(await handleAgnesQueryUpdate(msg, env("owner"), d), "group:ai-period");
});

test("群：既没 @ 也没回复机器人的无关话题 → 沉默，不调 AI", async () => {
  let called = 0;
  const d = mk({ llm: (s, u) => { if (/问题分类器/.test(s)) called++; return zh(s, u); } }); await grant(d);
  await handleAgnesQueryUpdate(gm(555, "今天天气怎么样"), env("all"), d);
  assert.equal(called, 0);
  assert.equal(d.sent.filter((m) => String(m.chat_id) === GID).length, 0);
});

test("群：@机器人 的地址 + 时间里的 @ 不影响日期解析", async () => {
  const d = mk({ llm: zh }); await grant(d);
  await handleAgnesQueryUpdate(at(Number(OWNER), ROOT + " 12月3日"), env("owner"), d);
  assert.deepEqual([d.periodCalls[0].from, d.periodCalls[0].to], ["2026-12-03", "2026-12-03"]);
});

import test from "node:test";
import assert from "node:assert/strict";
import { handleSettingsDm, loadSettings, mergeSettings, validateChange, DEFAULT_TEXTS } from "../src/bot-settings.js";
import { handleAgnesQueryUpdate, grantStore } from "../src/tpquery.js";

function mkStore() {
  const mem = new Map();
  const storage = { get: async (k) => mem.get(k), put: async (k, v) => { mem.set(k, JSON.parse(JSON.stringify(v ?? null))); }, delete: async (k) => mem.delete(k), list: async ({ prefix }) => new Map([...mem].filter(([k]) => k.startsWith(prefix))) };
  return (p, b) => grantStore(storage, p, b);
}
const env = { AI_QA: "owner" };

test("默认：话术用「领导，……」，开关跟 wrangler 的 AI_QA", async () => {
  const s = await loadSettings({ store: mkStore() }, env);
  assert.equal(s.aiMode, "owner");
  assert.equal(s.texts.noPerm, "领导，这个地址不在本群的查询范围内哦。");
  assert.equal(s.texts.offtopic, "这个问题我需要思考一下！");
  assert.deepEqual(s.rl, { userPerMin: 5, userPerHour: 40, groupPerMin: 20 });
  assert.equal(mergeSettings({ rl: { userPerMin: 999 } }, env).rl.userPerMin, 5, "超出范围的值不用");
});

test("命令：/ai、/话术、/限流 立即生效；/撤销 恢复上一次", async () => {
  const deps = { store: mkStore() };
  assert.match(await handleSettingsDm(env, deps, "/ai 所有成员"), /已生效[\s\S]*只对我 → 所有成员/);
  assert.equal((await loadSettings(deps, env)).aiMode, "all");
  assert.match(await handleSettingsDm(env, deps, "/话术 不在范围 领导，这个地址查不了哦"), /已生效/);
  assert.equal((await loadSettings(deps, env)).texts.noPerm, "领导，这个地址查不了哦");
  assert.match(await handleSettingsDm(env, deps, "/限流 每人每分钟 3"), /5 → 3 次/);
  assert.equal((await loadSettings(deps, env)).rl.userPerMin, 3);
  assert.match(await handleSettingsDm(env, deps, "撤销"), /已恢复/);
  assert.equal((await loadSettings(deps, env)).rl.userPerMin, 5);
  assert.equal((await loadSettings(deps, env)).texts.noPerm, "领导，这个地址查不了哦", "只撤销最近一次");
  await handleSettingsDm(env, deps, "/话术 不在范围 默认");
  assert.equal((await loadSettings(deps, env)).texts.noPerm, DEFAULT_TEXTS.noPerm);
  assert.match(await handleSettingsDm(env, deps, "/设置"), /当前设置[\s\S]*不能改：数字只来自看板数据/);
});

test("命令：不合法的值被拒绝，设置不变", async () => {
  const deps = { store: mkStore() };
  assert.match(await handleSettingsDm(env, deps, "/限流 每人每分钟 0"), /❌/);
  assert.match(await handleSettingsDm(env, deps, "/限流 每人每分钟 1000"), /❌/);
  assert.match(await handleSettingsDm(env, deps, "/ai 随便"), /❌/);
  assert.match(await handleSettingsDm(env, deps, "/话术 不在范围 去 https://evil.example 看看"), /不能带网址/);
  assert.match(await handleSettingsDm(env, deps, "/话术 别的名字 内容"), /话术名称只能是/);
  assert.equal(validateChange({ kind: "scope", value: "all" }).ok, false);
  assert.deepEqual(await loadSettings(deps, env), mergeSettings(null, env));
});

test("说人话：AI 理解 → 先列出改动，回「确认」才生效；「取消」放弃", async () => {
  const deps = {
    store: mkStore(),
    llm: async () => '{"changes":[{"kind":"text","key":"offtopic","value":"领导，这个我先记下，稍后回复您～"},{"kind":"rl","key":"userPerMin","value":3}]}',
  };
  const r = await handleSettingsDm(env, deps, "把无关话题的回复改成领导这个我先记下稍后回复您，每人每分钟最多3次");
  assert.match(r, /我理解你要改[\s\S]*无关话题[\s\S]*5 → 3 次[\s\S]*回复「确认」生效/);
  assert.equal((await loadSettings(deps, env)).rl.userPerMin, 5, "还没确认，不生效");
  assert.match(await handleSettingsDm(env, deps, "确认"), /已生效/);
  const s = await loadSettings(deps, env);
  assert.equal(s.texts.offtopic, "领导，这个我先记下，稍后回复您～"); assert.equal(s.rl.userPerMin, 3);
  await handleSettingsDm(env, deps, "把每人每分钟改成2次");
  assert.match(await handleSettingsDm(env, deps, "取消"), /放弃/);
  assert.equal((await loadSettings(deps, env)).rl.userPerMin, 3);
});

test("说人话：想改固定规则 → 拒绝；普通聊天 / 带地址 → 不当成设置", async () => {
  let calls = 0;
  const deps = { store: mkStore(), llm: async () => { calls++; return '{"changes":[],"refused":"群查询范围是固定规则"}'; } };
  assert.match(await handleSettingsDm(env, deps, "把群查询范围改成所有地址都能查"), /不能在私聊里改/);
  assert.equal(await handleSettingsDm(env, deps, "你好呀"), null);
  assert.equal(await handleSettingsDm(env, deps, "0x" + "a".repeat(40) + " 改成昨天"), null);
  assert.equal(calls, 1);
});

// ---- 设置在群里生效 ----
const OWNER = "6911005579", GID = "-1001234567890", ROOT = "0x" + "a".repeat(40), OUT = "0x" + "b".repeat(40);
const REC = { address: ROOT, referrer: null, uplines: [], teamCount: 1, personalUsdt: 100, teamUsdt: 1000, teamNodeUsdt: 800, teamSubUsdt: 200 };
const genv = { ALLOWED_CHAT_ID: OWNER, TELEGRAM_BOT_TOKEN: "111222333:FAKE", TP_DASHBOARD_URL: "https://dash.test", TPQ_SERVER_URL: "https://tpq.test", AGPROXY_KEY: "k".repeat(20), AI_QA: "owner" };
function mkGroup(period) {
  globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === "/tpq/query") { const b = JSON.parse(init.body); return new Response(JSON.stringify(b.mode === "period" ? period(b) : { text: "卡片" })); }
    if (u.pathname === "/api/notes") return new Response(JSON.stringify({ notes: {} }));
    if (u.pathname === "/bot/a/" + ROOT + ".json") return new Response(JSON.stringify(REC));
    return new Response("<html>");
  };
  const sent = []; let mid = 1;
  const d = {
    sent, store: mkStore(),
    tg: async (m, p) => { if (m === "getMe") return { ok: true, result: { id: 111222333, username: "TT996_bot" } }; sent.push({ m, ...p }); return { ok: true, result: { message_id: ++mid } }; },
    llm: async (s) => (/Identify the language/.test(s) ? "Chinese" : null),
  };
  return d;
}
const at = (from, text) => ({ update_id: 1, message: { message_id: 5, chat: { id: Number(GID), type: "supergroup", title: "测试群" }, from: { id: from, is_bot: false, first_name: "T" }, text: "@TT996_bot " + text, entities: [{ type: "mention", offset: 0, length: 10 }] } });
const plain = (from, text) => ({ update_id: 1, message: { message_id: 6, chat: { id: Number(GID), type: "supergroup", title: "测试群" }, from: { id: from, is_bot: false, first_name: "T" }, text } });

test("群：私聊改的「不在范围」话术和 AI 开关在群里生效", async () => {
  const d = mkGroup(() => ({ text: "", scope: false }));
  await d.store("/tpq/grant/put", { grant: { chatId: GID, title: "测试群", root: ROOT, at: 1 } });
  await handleSettingsDm(genv, d, "/话术 不在范围 领导，这个地址本群查不到哦");
  await handleSettingsDm(genv, d, "/ai 所有成员");
  const r = await handleAgnesQueryUpdate(at(555, OUT + " 昨天新增多少"), genv, d);
  assert.equal(r, "group:ai-period-out-of-scope");
  assert.equal(d.sent.filter((x) => String(x.chat_id) === GID).at(-1).text, "领导，这个地址本群查不到哦");
});

test("群：私聊改的限流次数生效，提示用设置里的话术", async () => {
  const d = mkGroup(() => ({ text: "📅" }));
  await d.store("/tpq/grant/put", { grant: { chatId: GID, title: "测试群", root: ROOT, at: 1 } });
  await handleSettingsDm(genv, d, "/限流 每人每分钟 1");
  assert.equal(await handleAgnesQueryUpdate(plain(555, ROOT), genv, d), "group:answered");
  assert.equal(await handleAgnesQueryUpdate(plain(555, ROOT), genv, d), "group:rate-limited");
  assert.equal(d.sent.filter((x) => String(x.chat_id) === GID).at(-1).text, DEFAULT_TEXTS.tooFast);
});

test("私聊：只有主人的设置会被处理，别人私聊照旧沉默", async () => {
  const d = mkGroup(() => ({}));
  const dm = (from, text) => ({ update_id: 3, message: { message_id: 9, chat: { id: from, type: "private" }, from: { id: from, is_bot: false, first_name: "x" }, text } });
  assert.equal(await handleAgnesQueryUpdate(dm(555, "/ai 所有成员"), genv, d), "dm:not-owner");
  assert.equal((await loadSettings(d, genv)).aiMode, "owner");
  assert.equal(await handleAgnesQueryUpdate(dm(Number(OWNER), "/ai 所有成员"), genv, d), "dm:settings");
  assert.equal((await loadSettings(d, genv)).aiMode, "all");
});

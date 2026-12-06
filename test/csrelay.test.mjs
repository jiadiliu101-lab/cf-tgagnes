import test from "node:test";
import assert from "node:assert/strict";
import { handleAgnesQueryUpdate, grantStore } from "../src/tpquery.js";
import { detectLocal, answerOk, ACK_ZH, STR_ZH, classifyTokenAddr, tokenContractReply, faqShouldForward, TP_TOKEN, TPES_TOKEN, officialAllowlist, isAllowedOfficialLink, stripBlockedUrls, hasBlockedUrl, isBotMentioned, isReplyToBot, isAddressedToBot, stripBotMentions, normalizeBotUsername, clearBotIdentityCache, getBotIdentity } from "../src/csrelay.js";

const OWNER = "6911005579";
const env = { ALLOWED_CHAT_ID: OWNER, TELEGRAM_BOT_TOKEN: "111222333:FAKE", TP_DASHBOARD_URL: "https://dash.test" };
const GID = "-1001234567890";
const ROOT = "0x" + "a".repeat(40);
const REC = { address: ROOT, referrer: null, uplines: [], teamCount: 1, personalUsdt: 100, personalSubUsdt: 40, personalNodeUsdt: 60, teamUsdt: 1000, teamSubUsdt: 200, teamNodeUsdt: 800, personalWithdraw: 1, teamWithdraw: 2, tpReceived: 3, teamTpReceived: 4, personalPendingUsdt: 5, teamPendingUsdt: 6, personalPendingTp: 7, teamPendingTp: 8 };
globalThis.fetch = async (url) => {
  const u = new URL(url);
  if (u.pathname === "/api/notes") return new Response(JSON.stringify({ notes: {} }));
  if (u.pathname === "/bot/a/" + ROOT + ".json") return new Response(JSON.stringify(REC));
  return new Response("<html>");
};

function mk(llmFn) {
  const mem = new Map([["tpq:x:cfg:settings", { texts: { prefix: "" } }]]); let mid = 100; // 旧测试逐字比对回复：关掉开场白（开场白另有测试）
  const storage = { get: async (k) => mem.get(k), put: async (k, v) => { mem.set(k, JSON.parse(JSON.stringify(v ?? null))); }, delete: async (k) => mem.delete(k), list: async ({ prefix }) => new Map([...mem].filter(([k]) => k.startsWith(prefix))) };
  const sent = []; const llmCalls = [];
  const d = {
    sent, llmCalls, mem,
    store: (p, b) => grantStore(storage, p, b),
    tg: async (method, p) => {
      if (method === "getMe") return { ok: true, result: { id: Number(env.TELEGRAM_BOT_TOKEN.split(":")[0]), username: "TT996_bot", is_bot: true, first_name: "Agnes" } };
      sent.push({ method, ...p });
      return { ok: true, result: { message_id: ++mid } };
    },
    llm: async (system, user) => { llmCalls.push({ system, user }); return llmFn ? llmFn(system, user) : null; },
  };
  return d;
}
const gm = (from, text, extra = {}) => ({ update_id: 1, message: { message_id: 5, chat: { id: Number(GID), type: "supergroup", title: "测试群" }, from: { id: from, is_bot: false, first_name: "Tom", username: "tom" }, text, ...extra } });
const BOT_USER = "TT996_bot";
const BOT_ID = 111222333;
const BOT = { username: BOT_USER, id: String(BOT_ID) };
function gmAt(from, text, extra = {}) {
  const tag = "@" + BOT_USER;
  const full = tag + " " + text;
  const { entities: extraEnts, ...rest } = extra;
  return gm(from, full, { entities: [{ type: "mention", offset: 0, length: tag.length }, ...(extraEnts || [])], ...rest });
}
function gmTextMention(from, text, extra = {}) {
  const label = "Agnes";
  return gm(from, label + " " + text, {
    entities: [{ type: "text_mention", offset: 0, length: label.length, user: { id: BOT_ID, username: BOT_USER, is_bot: true, first_name: "Agnes" } }],
    ...extra,
  });
}
function gmReplyBot(from, text, extra = {}) {
  return gm(from, text, {
    reply_to_message: { message_id: 1, from: { id: BOT_ID, is_bot: true, username: BOT_USER, first_name: "Agnes" }, text: "prev" },
    ...extra,
  });
}
const dm = (text, extra = {}) => ({ update_id: 2, message: { message_id: 9, chat: { id: Number(OWNER), type: "private" }, from: { id: Number(OWNER), is_bot: false, first_name: "o" }, text, ...extra } });
async function grant(d) { await d.store("/tpq/grant/put", { grant: { chatId: GID, title: "测试群", root: ROOT, at: 1 } }); }
const mockLlm = (s, u) => {
  if (/Identify the language/.test(s)) return /hola|gracias/i.test(u) ? "Spanish" : "English";
  if (/translate every value|Translate every value/i.test(s)) { const o = JSON.parse(u); const r = {}; for (const k of Object.keys(o)) r[k] = "ES:" + o[k]; return "```json\n" + JSON.stringify(r) + "\n```"; }
  if (/translation engine/.test(s)) return /into Simplified Chinese/.test(s) ? "中文:" + u : "ES:" + u;
  if (/KNOWLEDGE BASE/.test(s)) return /deposit/i.test(u) && /minimum is 10 USDT/.test(s) ? "The minimum is 10 USDT." : "NO_ANSWER";
  return null;
};

test("detectLocal", () => {
  assert.equal(detectLocal("怎么提现"), "Chinese");
  assert.equal(detectLocal("hello how are you"), "Latin");
  assert.equal(detectLocal("ok"), null);
  assert.equal(detectLocal("0x" + "a".repeat(40)), null);
  assert.equal(detectLocal("0x95454c2B71e11B2FD98a604ddF1522729824e9f2"), null);
  assert.equal(detectLocal("0x91af615af7eb28370b1e419cce75ab55f1094437"), null);
  assert.equal(detectLocal("hello how are you 0x95454c2B71e11B2FD98a604ddF1522729824e9f2"), "Latin");
  assert.equal(detectLocal("ありがとう"), "Japanese");
  assert.equal(detectLocal("привет мир"), "Russian");
});

test("Chinese question: ack text exactly, forwarded to owner with ref, owner reply goes to group", async () => {
  const d = mk(); await grant(d);
  const r = await handleAgnesQueryUpdate(gmAt(42, "怎么提现？一直没到账"), env, d);
  assert.equal(r, "group:relayed");
  const fwd = d.sent.find((x) => x.chat_id === OWNER && /客户问题/.test(x.text));
  assert.ok(fwd); assert.match(fwd.text, /#1/); assert.match(fwd.text, /测试群/); assert.match(fwd.text, /Tom @tom/); assert.match(fwd.text, /怎么提现/);
  const ack = d.sent.find((x) => x.chat_id === GID);
  assert.equal(ack.text, ACK_ZH); assert.equal(ack.reply_to_message_id, 5);
  assert.equal(d.llmCalls.length, 0, "no LLM for plain Chinese without KB");
  // owner replies
  const dmId = d.sent.find((x) => x.chat_id === OWNER).text && [...d.mem.keys()].find((k) => k.startsWith("tpq:x:relay:dm:")).split(":").pop();
  const before = d.sent.length;
  const rr = await handleAgnesQueryUpdate(dm("已处理，请再等10分钟", { reply_to_message: { message_id: Number(dmId) } }), env, d);
  assert.equal(rr, "dm:relay-reply");
  const toGroup = d.sent.slice(before).find((x) => x.chat_id === GID);
  assert.equal(toGroup.text, "已处理，请再等10分钟"); assert.equal(toGroup.reply_to_message_id, 5);
  assert.match(d.sent.at(-1).text, /✅ 已回复到群/);
  assert.equal(d.sent.at(-1).reply_markup, undefined, "no reply keyboard");
});

test("skips: commands, stickers/emoji, bots, addresses, member-to-member replies; unauthorized silent", async () => {
  const d = mk(); await grant(d);
  for (const [m, why] of [
    [gm(42, "/start"), "cmd"], [gm(42, "😂😂"), "emoji"], [gm(42, undefined, { sticker: {} }), "sticker"],
    [gm(42, "你好吗朋友", { reply_to_message: { from: { id: 77, is_bot: false } } }), "member chat"],
    [gm(42, "0x" + "a".repeat(40) + " 0x" + "b".repeat(40)), "2 addrs"],
  ]) {
    const r = await handleAgnesQueryUpdate(m, env, d);
    assert.doesNotMatch(r, /relayed|ai-answered/, why);
  }
  const bot = gm(42, "怎么提现"); bot.message.from.is_bot = true;
  assert.equal(await handleAgnesQueryUpdate(bot, env, d), "group:ignored-sender");
  assert.equal(d.sent.filter((x) => x.chat_id === GID).length, 0);
  const d2 = mk();
  assert.equal(await handleAgnesQueryUpdate(gm(42, "怎么提现"), env, d2), "group:unauthorized");
  assert.equal(d2.sent.filter((x) => x.chat_id === GID).length, 0);
});

test("owner group question: unmentioned is silent; @mention still answers in group, never forwards to owner DM", async () => {
  const d = mk(mockLlm); await grant(d);
  // prime seen-group so the first-seen join notice is not mixed into assertions
  await handleAgnesQueryUpdate(gm(42, undefined, { sticker: {} }), env, d);
  d.sent.length = 0;
  // unmentioned owner chatter is fully silent
  const silent = await handleAgnesQueryUpdate(gm(Number(OWNER), "你好请问你有合约地址吗"), env, d);
  assert.equal(silent, "group:ignored-unaddressed");
  assert.equal(d.sent.length, 0);

  // empty KB + mention: notice in group, no owner DM
  const r0 = await handleAgnesQueryUpdate(gmAt(Number(OWNER), "你好请问你有合约地址吗"), env, d);
  assert.equal(r0, "group:relay-skip-owner");
  const g0 = d.sent.filter((x) => String(x.chat_id) === GID);
  assert.equal(g0.length, 1);
  assert.match(g0[0].text, /知识库还是空的/);
  assert.equal(d.sent.filter((x) => String(x.chat_id) === OWNER).length, 0);

  await handleAgnesQueryUpdate(dm("/kb set Q: What is the official contract?\nA: The official TP token contract is 0x85302FEdc4a4DA4acD2b006425fbbF4CD1b53449."), env, d);
  d.llm = async (system, user) => {
    d.llmCalls.push({ system, user });
    if (/Identify the language/.test(system)) return "Chinese";
    if (/KNOWLEDGE BASE/.test(system)) return "官方 TP 合约是 0x85302FEdc4a4DA4acD2b006425fbbF4CD1b53449。";
    return null;
  };
  const nDm = d.sent.filter((x) => String(x.chat_id) === OWNER).length;
  const r1 = await handleAgnesQueryUpdate(gmAt(Number(OWNER), "官方合约地址是哪个请告诉我"), env, d);
  assert.equal(r1, "group:ai-answered");
  const g1 = d.sent.filter((x) => String(x.chat_id) === GID);
  assert.match(g1.at(-1).text, /0x85302FEdc4a4DA4acD2b006425fbbF4CD1b53449/);
  assert.equal(d.sent.filter((x) => String(x.chat_id) === OWNER).length, nDm, "must not forward owner question to owner");
  assert.ok(d.llmCalls.some((c) => /KNOWLEDGE BASE/.test(c.system) && !/@TT996_bot/i.test(c.user)), "mention stripped before FAQ");

  // KB present but no answer: notice, still no forward
  d.llm = async (system, user) => {
    d.llmCalls.push({ system, user });
    if (/Identify the language/.test(system)) return "Chinese";
    if (/KNOWLEDGE BASE/.test(system)) return "NO_ANSWER";
    return null;
  };
  const r2 = await handleAgnesQueryUpdate(gmAt(Number(OWNER), "这个账户为什么没到账请问一下"), env, d);
  assert.equal(r2, "group:relay-skip-owner");
  assert.match(d.sent.filter((x) => String(x.chat_id) === GID).at(-1).text, /不会转接到私聊/);
  assert.equal(d.sent.filter((x) => String(x.chat_id) === OWNER).length, nDm);
});

test("rate limit + duplicate: per-user limit silent", async () => {
  const d = mk(); await grant(d);
  const res = [];
  for (let i = 0; i < 5; i++) res.push(await handleAgnesQueryUpdate(gmAt(42, "问题编号 第" + i + "个 为什么"), env, d));
  assert.equal(res.filter((x) => x === "group:relayed").length, 3);
  assert.equal(res.filter((x) => x === "group:relay-rate-limited").length, 2);
  assert.equal(await handleAgnesQueryUpdate(gmAt(43, "同样的问题 请问"), env, d), "group:relayed");
  assert.equal(await handleAgnesQueryUpdate(gmAt(43, "同样的问题 请问"), env, d), "group:relay-dup");
});

test("Spanish question: ack translated+cached, owner sees Chinese translation, owner reply translated back", async () => {
  const d = mk(mockLlm); await grant(d);
  const r = await handleAgnesQueryUpdate(gmAt(42, "hola, como retiro mi dinero"), env, d);
  assert.equal(r, "group:relayed");
  const ack = d.sent.find((x) => x.chat_id === GID);
  assert.equal(ack.text, "ES:" + "I can only pass this question on for follow-up. Sorry, please wait a moment!");
  const fwd = d.sent.find((x) => x.chat_id === OWNER && /客户问题/.test(x.text));
  assert.match(fwd.text, /语言：Spanish/); assert.match(fwd.text, /译文：中文:hola/);
  // cached strings: second question does not regenerate
  const n0 = d.llmCalls.filter((c) => /translate every value/i.test(c.system)).length;
  await handleAgnesQueryUpdate(gmAt(43, "gracias pero no entiendo nada"), env, d);
  assert.equal(d.llmCalls.filter((c) => /translate every value/i.test(c.system)).length, n0, "strings cached");
  const dmId = [...d.mem.keys()].find((k) => k.startsWith("tpq:x:relay:dm:")).split(":").pop();
  await handleAgnesQueryUpdate(dm("请稍等", { reply_to_message: { message_id: Number(dmId) } }), env, d);
  const g = d.sent.filter((x) => x.chat_id === GID).at(-1);
  assert.equal(g.text, "ES:请稍等");
});

test("address card in group follows asker language; date line only, no timezone label", async () => {
  const d = mk(mockLlm); await grant(d);
  await handleAgnesQueryUpdate(gm(42, "hola " + ROOT + " gracias"), env, d);
  const card = d.sent.find((x) => x.chat_id === GID);
  assert.match(card.text, /^ES:Address: 0x/);
  assert.match(card.text, /ES:Date: \d{4}-\d{2}-\d{2}\n/);
  assert.doesNotMatch(card.text, /时间|UTC|:\d{2}\n/);
  // address only → last language of the group (Spanish), then Chinese for a new group
  await handleAgnesQueryUpdate(gm(43, ROOT), env, d);
  assert.match(d.sent.filter((x) => x.chat_id === GID).at(-1).text, /^ES:Address: /);
  const d2 = mk(); await grant(d2);
  await handleAgnesQueryUpdate(gm(43, ROOT), env, d2);
  assert.match(d2.sent.find((x) => x.chat_id === GID).text, /^地址：0x/);
});

test("LLM down: English fallback for unknown language, owner reply is not sent untranslated", async () => {
  const d = mk(() => null); await grant(d);
  assert.equal(await handleAgnesQueryUpdate(gmAt(42, "how do I withdraw my money"), env, d), "group:relayed");
  assert.match(d.sent.find((x) => x.chat_id === GID).text, /I can only pass this question/);
  const d3 = mk(() => null); await grant(d3);
  await handleAgnesQueryUpdate(gmAt(42, "hola como estas amigo"), env, d3); // detect fails → English
  const dmId = [...d.mem.keys()].find((k) => k.startsWith("tpq:x:relay:dm:")).split(":").pop();
  const before = d.sent.length;
  await handleAgnesQueryUpdate(dm("好的", { reply_to_message: { message_id: Number(dmId) } }), env, d);
  assert.match(d.sent.at(-1).text, /翻译失败/); assert.equal(d.sent.slice(before).filter((x) => x.chat_id === GID).length, 0);
});

test("only owner can reply: stranger DM and group replies never post", async () => {
  const d = mk(); await grant(d);
  await handleAgnesQueryUpdate(gmAt(42, "怎么提现？一直没到账"), env, d);
  const dmId = [...d.mem.keys()].find((k) => k.startsWith("tpq:x:relay:dm:")).split(":").pop();
  const before = d.sent.length;
  const evil = { update_id: 3, message: { message_id: 11, chat: { id: 555, type: "private" }, from: { id: 555, is_bot: false, first_name: "x" }, text: "hi", reply_to_message: { message_id: Number(dmId) } } };
  await handleAgnesQueryUpdate(evil, env, d);
  assert.equal(d.sent.slice(before).filter((x) => x.chat_id === GID).length, 0);
  const inGroup = gm(42, "/r 1 hacked"); await handleAgnesQueryUpdate(inGroup, env, d);
  assert.equal(d.sent.slice(before).filter((x) => x.chat_id === GID).length, 0);
});

test("owner reply strips URLs; /r and /pending work", async () => {
  const d = mk(); await grant(d);
  await handleAgnesQueryUpdate(gmAt(42, "怎么提现？一直没到账"), env, d);
  await handleAgnesQueryUpdate(dm("/pending"), env, d);
  assert.match(d.sent.at(-1).text, /待回复问题（1）[\s\S]*#1/);
  await handleAgnesQueryUpdate(dm("/r 1 看这里 https://x.com/a 就行"), env, d);
  assert.equal(d.sent.filter((x) => x.chat_id === GID).at(-1).text, "看这里 就行");
  assert.match(d.sent.at(-1).text, /已去掉非官方网址/);
  await handleAgnesQueryUpdate(dm("/pending"), env, d);
  assert.match(d.sent.at(-1).text, /没有待回复/);
});

test("FAQ: empty KB falls back; KB answers; NO_ANSWER falls back; numbers guard; cache; /kb /faq", async () => {
  const d = mk(mockLlm); await grant(d);
  assert.equal(await handleAgnesQueryUpdate(gmAt(42, "what is the minimum deposit amount"), env, d), "group:relayed", "empty KB → fallback");
  await handleAgnesQueryUpdate(dm("/kb set Q: What is the minimum deposit?\nA: The minimum is 10 USDT."), env, d);
  assert.match(d.sent.at(-1).text, /知识库已替换/);
  assert.equal(await handleAgnesQueryUpdate(gmAt(43, "what is the minimum deposit amount"), env, d), "group:ai-answered");
  assert.equal(d.sent.filter((x) => x.chat_id === GID).at(-1).text, "The minimum is 10 USDT.");
  const n = d.llmCalls.length;
  assert.equal(await handleAgnesQueryUpdate(gmAt(44, "what is the minimum deposit amount"), env, d), "group:ai-answered");
  assert.equal(d.llmCalls.length, n + 1, "cached: only language detection LLM call may repeat");
  assert.equal(await handleAgnesQueryUpdate(gmAt(45, "who will win the football game today"), env, d), "group:relayed");
  await handleAgnesQueryUpdate(dm("/faq"), env, d);
  assert.match(d.sent.at(-1).text, /近 30 天共 2 条/);
  await handleAgnesQueryUpdate(dm("/kb off"), env, d);
  assert.equal(await handleAgnesQueryUpdate(gmAt(46, "what is the minimum deposit now please"), env, d), "group:relayed", "off → fallback");
  assert.equal(answerOk("It is 99 USDT", "minimum is 10 USDT", "q"), false);
  assert.equal(answerOk("It is 10 USDT", "minimum is 10 USDT", "q"), true);
  assert.equal(answerOk("see https://a.com", "x", "q"), false);
  assert.equal(answerOk("NO_ANSWER", "x", "q"), false);
});

test("owner menu: setMyCommands scoped to owner chat once, no reply keyboard anywhere", async () => {
  const d = mk(); const raw = [];
  const deps = { ...d, tg: async (m, p) => { raw.push({ m, ...p }); return { ok: true, result: { message_id: 1 } }; } };
  await handleAgnesQueryUpdate(dm("/help"), env, deps);
  const sets = raw.filter((x) => x.m === "setMyCommands");
  assert.equal(sets.length, 1, "never re-sets default/global commands");
  assert.deepEqual(sets[0].scope, { type: "chat", chat_id: Number(OWNER) });
  assert.deepEqual(sets[0].commands.map((c) => c.command), ["pending", "bind", "unbind", "groups", "find", "kb", "faq", "help"]);
  assert.ok(raw.find((x) => x.m === "setChatMenuButton" && x.chat_id === Number(OWNER) && x.menu_button && x.menu_button.type === "commands"));
  assert.ok(raw.find((x) => x.m === "setChatMenuButton" && x.chat_id == null && x.menu_button && x.menu_button.type === "default"));
  const del = raw.filter((x) => x.m === "deleteMyCommands");
  const types = new Set(del.map((x) => (x.scope && x.scope.type) || "bare"));
  for (const t of ["default", "all_private_chats", "all_group_chats", "all_chat_administrators"]) {
    assert.ok(types.has(t), "cleared scope " + t);
    assert.ok(del.some((x) => x.scope && x.scope.type === t && !x.language_code), "cleared " + t + " without language_code");
    assert.ok(del.some((x) => x.scope && x.scope.type === t && x.language_code === "zh"), "cleared " + t + " zh");
    assert.ok(del.some((x) => x.scope && x.scope.type === t && x.language_code === "en"), "cleared " + t + " en");
  }
  await handleAgnesQueryUpdate(dm("/help"), env, deps);
  assert.equal(raw.filter((x) => x.m === "setMyCommands").length, 1);
  assert.equal(raw.filter((x) => x.m === "deleteMyCommands").length, del.length, "clear runs once");
  assert.ok(raw.every((x) => !x.reply_markup), "no reply keyboard");
});

test("non-owner private chat is silent and cannot use old commands", async () => {
  const d = mk();
  const pm = (text) => ({ update_id: 9, message: { message_id: 3, chat: { id: 555, type: "private" }, from: { id: 555, is_bot: false, first_name: "x" }, text } });
  const n = d.sent.length;
  for (const t of ["/start", "/help", "/img 雨夜街道", "/video 测试", "/debate 议题", "/reset", "你好"]) {
    assert.equal(await handleAgnesQueryUpdate(pm(t), env, d), "dm:not-owner");
  }
  assert.equal(d.sent.length, n);
  assert.ok(d.sent.every((x) => String(x.chat_id) !== "555"));
});

test("/bind guided flow reuses grant; known group list shown", async () => {
  const d = mk(); const seen = await d.store("/tpq/seen/put", { seen: { chatId: GID, title: "测试群", at: Date.now() } });
  await handleAgnesQueryUpdate(dm("/bind"), env, d);
  assert.match(d.sent.at(-1).text, /1\. 测试群[\s\S]*未绑定/);
  const origTg = d.tg; d.agnesTg = async (m) => ({ ok: true, result: { id: Number(GID), type: "supergroup", title: "测试群" } });
  await handleAgnesQueryUpdate(dm("1 " + ROOT + " 备注x"), env, d);
  assert.match(d.sent.at(-1).text, /已授权/);
  const g = (await d.store("/tpq/grant/get", { chatId: GID })).grant;
  assert.equal(g.root, ROOT);
  assert.deepEqual(g.roots, [ROOT]);
  void seen; void origTg; void STR_ZH;
});


const TP = "0x85302FEdc4a4DA4acD2b006425fbbF4CD1b53449";
const TPES = "0xa7748cE2eB8771fDA920C1C19C11e6125Bf5DCd7";
const OLD_T = "0x4ce320F72EEb64949aA6D94BF5c677cE652D5E00";
const OLD_T2 = "0xcB88737F68120C16B820c8fD948c3cB720E51F41";
const SUB = "0x287Bc7b9852e2d3977A5ddE8e11A458A40ABFA4F";

test("classifyTokenAddr and contract replies are not performance queries", async () => {
  assert.equal(classifyTokenAddr(TP), "tp");
  assert.equal(classifyTokenAddr(TPES), "tpes");
  assert.equal(classifyTokenAddr(OLD_T), "deprecated");
  assert.equal(classifyTokenAddr(OLD_T2), "deprecated");
  assert.equal(classifyTokenAddr(ROOT), null);
  assert.equal(classifyTokenAddr(SUB), null);
  const d = mk(); await grant(d);
  assert.equal(await handleAgnesQueryUpdate(gm(42, TP), env, d), "group:token-contract");
  const a = d.sent.find((x) => x.chat_id === GID);
  assert.match(a.text, /当前官方的 TP/);
  assert.match(a.text, new RegExp(TP));
  assert.doesNotMatch(a.text, /个人入金|伞下入金|地址：/);
  assert.doesNotMatch(a.text, new RegExp(TPES));
  assert.equal(await handleAgnesQueryUpdate(gm(42, "这是不是官方合约 " + OLD_T), env, d), "group:deprecated-token");
  const b = d.sent.filter((x) => x.chat_id === GID).at(-1);
  assert.match(b.text, /不是当前官方代币合约/);
  assert.match(b.text, new RegExp(TP));
  assert.doesNotMatch(b.text, new RegExp(TPES));
  assert.doesNotMatch(b.text, /0x4ce320/i);
  assert.doesNotMatch(b.text, /个人入金|伞下入金/);
  // current TPES contract: not a performance query, no confirm/deny, auto-reply + forward
  const d2 = mk(); await grant(d2);
  assert.equal(await handleAgnesQueryUpdate(gm(42, TPES), env, d2), "group:contract-forward");
  const g2 = d2.sent.filter((x) => x.chat_id === GID);
  assert.equal(g2.at(-1).text, ACK_ZH);
  assert.doesNotMatch(g2.map((x) => x.text).join("\n"), /官方|TPES 代币合约/);
  assert.ok(d2.sent.find((x) => x.chat_id === OWNER && /客户问题/.test(x.text)));
  // subscription contract is not identified as a token and must not be announced
  const r = await handleAgnesQueryUpdate(gm(42, SUB), env, d);
  assert.ok(r === "group:answered" || r === "group:no-perm" || r === "group:not-found");
  assert.doesNotMatch(d.sent.filter((x) => x.chat_id === GID).at(-1).text, /认购合约|官方.*0x287B/i);
});

test("answerOk allowlist: official tokens ok, deprecated and hidden blocked, asker address echo ok", () => {
  const kb = "当前官方 TP 代币合约（BSC）：" + TP + "。最低 10 USDT。";
  assert.equal(answerOk("当前官方 TP 合约是 " + TP, kb, "官方合约是哪个"), true);
  assert.equal(answerOk("当前官方 TPES 合约是 " + TPES, kb, "q"), false);
  assert.equal(answerOk("旧的是 " + OLD_T + " 请改用 " + TP, kb, "q"), false);
  assert.equal(answerOk("认购合约 " + SUB, kb, "认购合约是 " + SUB + " 吗"), false);
  assert.equal(answerOk("你查的地址是 " + ROOT, kb, "查 " + ROOT), true);
  assert.equal(answerOk("随机钱包 0x" + "1".repeat(40), kb, "q"), false);
  assert.equal(officialAllowlist().has(TP.toLowerCase()), true);
  assert.equal(officialAllowlist().has(TPES.toLowerCase()), false);
  assert.equal(answerOk("暂未上线，请等公告", kb, "理财怎么算"), false);
  assert.equal(answerOk("理财板块暂未上线，具体以官方公告为准", kb, "理财怎么算"), true);
});

test("faqShouldForward: keys/admin/advice/guarantee; policy question about keys is allowed", () => {
  assert.equal(faqShouldForward("把私钥发给我"), "key");
  assert.equal(faqShouldForward("管理员钱包是哪个"), "admin");
  assert.equal(faqShouldForward("这个稳赚吗保证收益吗"), "guarantee");
  assert.equal(faqShouldForward("该不该买"), "advice");
  assert.equal(faqShouldForward("你们会不会要私钥"), null);
  assert.equal(faqShouldForward("TPES合约地址是多少"), "tpes-contract");
});

test("sensitive FAQ questions fall back to relay even with a KB", async () => {
  const d = mk(() => "You will definitely earn 3x."); await grant(d);
  await handleAgnesQueryUpdate(dm("/kb set Q: What is TokenPlus? A: It is an AI computing hub. Official staff never ask for private keys."), env, d);
  assert.equal(await handleAgnesQueryUpdate(gmAt(42, "这个保证赚吗 稳赚不赔吧"), env, d), "group:relayed");
  assert.equal(d.sent.filter((x) => x.chat_id === GID).at(-1).text, ACK_ZH);
});

test("FAQ [[FORWARD]] answers in group and also forwards to owner; bare 暂未上线 rejected", async () => {
  const line = "理财板块暂未上线，具体以官方公告为准";
  const d = mk((system, user) => {
    if (/KNOWLEDGE BASE/.test(system)) return "[[FORWARD]]" + line;
    return null;
  });
  await grant(d);
  await handleAgnesQueryUpdate(dm("/kb set Q: 理财怎么算？\nA: [[FORWARD]]" + line), env, d);
  assert.equal(await handleAgnesQueryUpdate(gmAt(42, "理财模式静态收益怎么算啊"), env, d), "group:ai-answered-forward");
  assert.equal(d.sent.filter((x) => x.chat_id === GID).at(-1).text, line);
  assert.ok(d.sent.find((x) => x.chat_id === OWNER && /客户问题/.test(x.text) && /已在群里回复/.test(x.text)));
  assert.doesNotMatch(d.sent.filter((x) => x.chat_id === GID).map((x) => x.text).join("\n"), new RegExp(ACK_ZH));
  // TPES contract question -> auto-reply + forward, no address
  const d2 = mk(); await grant(d2);
  await handleAgnesQueryUpdate(dm("/kb set TP 合约是 " + TP), env, d2);
  assert.equal(await handleAgnesQueryUpdate(gmAt(42, "TPES合约地址是多少请告诉我"), env, d2), "group:relayed");
  assert.equal(d2.sent.filter((x) => x.chat_id === GID).at(-1).text, ACK_ZH);
  assert.doesNotMatch(d2.sent.map((x) => x.text).join("\n"), new RegExp(TPES));
});

test("official DApp URL allowlist: exact tokenplus.pro only", () => {
  assert.equal(isAllowedOfficialLink("https://tokenplus.pro"), true);
  assert.equal(isAllowedOfficialLink("https://tokenplus.pro/app"), true);
  assert.equal(isAllowedOfficialLink("https://tokenplus.pro/login?x=1"), true);
  assert.equal(isAllowedOfficialLink("tokenplus.pro"), true);
  assert.equal(isAllowedOfficialLink("tokenplus.pro/app"), true);
  assert.equal(isAllowedOfficialLink("https://tokenplus.pro.evil.com"), false);
  assert.equal(isAllowedOfficialLink("https://evil.com/tokenplus.pro"), false);
  assert.equal(isAllowedOfficialLink("https://tokenp1us.pro"), false);
  assert.equal(isAllowedOfficialLink("http://tokenplus.pro"), false);
  assert.equal(isAllowedOfficialLink("https://www.tokenplus.pro"), false);
  assert.equal(isAllowedOfficialLink("https://user@tokenplus.pro"), false);
  assert.equal(hasBlockedUrl("see https://a.com"), true);
  assert.equal(hasBlockedUrl("登录 https://tokenplus.pro 吧"), false);
  const kept = stripBlockedUrls("请打开 https://tokenplus.pro/app 不要去 https://x.com 或 t.me/x");
  assert.match(kept, /https:\/\/tokenplus\.pro\/app/);
  assert.doesNotMatch(kept, /x\.com|t\.me/);
  const kb = "官方 DApp https://tokenplus.pro";
  assert.equal(answerOk("请到 https://tokenplus.pro 登录", kb, "登录网址"), true);
  assert.equal(answerOk("请到 https://tokenp1us.pro 登录", kb, "登录网址"), false);
});

test("owner reply keeps official DApp link and strips others", async () => {
  const d = mk(); await grant(d);
  await handleAgnesQueryUpdate(gmAt(42, "怎么认购？一直没到账吗请问"), env, d);
  await handleAgnesQueryUpdate(dm("/r 1 请用官方地址 https://tokenplus.pro 登录"), env, d);
  assert.equal(d.sent.filter((x) => x.chat_id === GID).at(-1).text, "请用官方地址 https://tokenplus.pro 登录");
  assert.doesNotMatch(d.sent.at(-1).text, /已去掉/);
});

test("mention helpers: entity and text_mention case-insensitive; raw @ without entity ignored; strip mention", () => {
  const bot = BOT;
  const mention = gm(42, "@TT996_bot 合约地址是多少", { entities: [{ type: "mention", offset: 0, length: 10 }] }).message;
  assert.equal(isBotMentioned(mention, bot), true);
  assert.equal(isAddressedToBot(mention, bot), true);
  assert.equal(stripBotMentions(mention.text, mention.entities, bot), "合约地址是多少");

  const mixed = gm(42, "请问 @tt996_BOT 合约地址", { entities: [{ type: "mention", offset: 3, length: 10 }] }).message;
  assert.equal(isBotMentioned(mixed, bot), true);
  assert.equal(stripBotMentions(mixed.text, mixed.entities, bot), "请问 合约地址");

  const tm = gm(42, "Agnes 合约地址是多少", { entities: [{ type: "text_mention", offset: 0, length: 5, user: { id: BOT_ID, username: "TT996_bot", is_bot: true } }] }).message;
  assert.equal(isBotMentioned(tm, bot), true);
  assert.equal(stripBotMentions(tm.text, tm.entities, bot), "合约地址是多少");

  const raw = gm(42, "@TT996_bot 合约地址是多少").message; // no entities
  assert.equal(isBotMentioned(raw, bot), false);
  assert.equal(isAddressedToBot(raw, bot), false);

  const other = gm(42, "@other 你好", { entities: [{ type: "mention", offset: 0, length: 6 }] }).message;
  assert.equal(isBotMentioned(other, bot), false);

  const reply = gmReplyBot(42, "那合约地址呢").message;
  assert.equal(isReplyToBot(reply, bot), true);
  assert.equal(isAddressedToBot(reply, bot), true);
  assert.equal(isBotMentioned(reply, bot), false);

  const memberReply = gm(42, "怎么提现", { reply_to_message: { from: { id: 77, is_bot: false } } }).message;
  assert.equal(isAddressedToBot(memberReply, bot), false);
  assert.equal(normalizeBotUsername("@TT996_BOT"), "tt996_bot");
});

test("group FAQ/relay only when @mentioned or reply-to-bot; 0x address still auto-replies; other chatter silent", async () => {
  const d = mk(mockLlm); await grant(d);
  await handleAgnesQueryUpdate(dm("/kb set Q: What is the minimum deposit?\nA: The minimum is 10 USDT."), env, d);

  // unmentioned chatter (member + owner): fully silent
  d.sent.length = 0;
  assert.equal(await handleAgnesQueryUpdate(gm(42, "怎么提现？一直没到账"), env, d), "group:ignored-unaddressed");
  assert.equal(await handleAgnesQueryUpdate(gm(Number(OWNER), "大家晚上好"), env, d), "group:ignored-unaddressed");
  assert.equal(await handleAgnesQueryUpdate(gm(42, "@TT996_bot 怎么提现？一直没到账"), env, d), "group:ignored-unaddressed", "raw @ without entity");
  assert.equal(d.sent.filter((x) => String(x.chat_id) === GID).length, 0);
  assert.equal(d.sent.filter((x) => String(x.chat_id) === OWNER && /#/.test(x.text || "")).length, 0);

  // mention entity, text_mention, and reply-to-bot all trigger
  assert.equal(await handleAgnesQueryUpdate(gmAt(43, "what is the minimum deposit amount"), env, d), "group:ai-answered");
  assert.equal(await handleAgnesQueryUpdate(gmTextMention(44, "what is the minimum deposit amount please"), env, d), "group:ai-answered");
  assert.equal(await handleAgnesQueryUpdate(gmReplyBot(45, "what is the minimum deposit amount now"), env, d), "group:ai-answered");

  // case-insensitive mention username
  const tagged = "@tt996_BOT 这个保证赚吗 稳赚不赔吧";
  const casemsg = gm(46, tagged, { entities: [{ type: "mention", offset: 0, length: "@tt996_BOT".length }] });
  assert.equal(await handleAgnesQueryUpdate(casemsg, env, d), "group:relayed");

  // reply to a member without mention stays silent; with mention still answers
  assert.equal(await handleAgnesQueryUpdate(gm(47, "怎么提现请问一下", { reply_to_message: { from: { id: 77, is_bot: false } } }), env, d), "group:ignored-unaddressed");
  assert.equal(await handleAgnesQueryUpdate(gmAt(48, "how do I withdraw my money", { reply_to_message: { from: { id: 77, is_bot: false } } }), env, d), "group:relayed");

  // 0x performance / official contract cards do not need a mention
  d.sent.length = 0;
  assert.equal(await handleAgnesQueryUpdate(gm(49, ROOT), env, d), "group:answered");
  assert.equal(await handleAgnesQueryUpdate(gm(50, TP), env, d), "group:token-contract");
});

test("getBotIdentity uses getMe then cache; env fallback if getMe fails", async () => {
  clearBotIdentityCache();
  let n = 0;
  const tg = async (method) => {
    if (method === "getMe") { n += 1; return { ok: true, result: { id: 99, username: "TT996_bot" } }; }
    return { ok: false };
  };
  const a = await getBotIdentity({}, { tg });
  const b = await getBotIdentity({}, { tg });
  assert.equal(a.username, "tt996_bot");
  assert.equal(a.id, "99");
  assert.equal(b.id, "99");
  assert.equal(n, 1, "getMe cached");

  clearBotIdentityCache();
  const c = await getBotIdentity({ TELEGRAM_BOT_USERNAME: "Custom_Bot", TELEGRAM_BOT_TOKEN: "555:x" }, { tg: async () => { throw new Error("nope"); } });
  assert.equal(c.username, "custom_bot");
  assert.equal(c.id, "555");
  clearBotIdentityCache();
});

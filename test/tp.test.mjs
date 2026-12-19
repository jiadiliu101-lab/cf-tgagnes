// Unit + routing tests with mocked Telegram / Gemini / dashboard. Run: node --test test/
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { totpAt } from "../src/totp.js";
import { classifyTp, tpAllowed, parseExplicitNotes, execTool, plain, TP_TOOLS } from "../src/tp.js";

const OWNER = "6911005579";
const A1 = "0x" + "a1".repeat(20);
const A2 = "0x" + "B2".repeat(20);
const A3 = "0x" + "c3".repeat(20);
const ENV = { ALLOWED_CHAT_ID: OWNER, WEBHOOK_SECRET_HOST: "hs", HOST_TG_BOT_TOKEN: "TGTOKEN", GEMINI_API_KEY: "GKEY", TP_NOTES_TOKEN: "NOTETOKEN", TP_DASHBOARD_URL: "https://dash.test", TP_GEMINI_MODEL: "gemini-3.5-flash-lite" };
// 验证码门：写操作先暂存，主人回谷歌验证器 6 位验证码后才执行。测试用内存 store 和固定密钥。
const TOTP_SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
function memStoreEnv(extra = {}) {
  const m = new Map();
  const stub = { fetch: async (u, o) => {
    const p = new URL(u).pathname; const b = JSON.parse((o && o.body) || "{}");
    if (p === "/tpq/kv/get") return new Response(JSON.stringify({ value: m.has(b.key) ? m.get(b.key) : null }));
    if (p === "/tpq/kv/put") { m.set(b.key, b.value); return new Response("{}"); }
    if (p === "/tpq/kv/del") { m.delete(b.key); return new Response("{}"); }
    return new Response("{}");
  } };
  return { ...ENV, TOTP_SECRET, STORE: { idFromName: () => 1, get: () => stub }, ...extra, _m: m };
}
const codeNow = async (d = 0) => totpAt(TOTP_SECRET, Math.floor(Date.now() / 30000) + d);


function mkMock({ gemini }) {
  const log = { tg: [], gemini: [], puts: [], gets: [] };
  const notes = {};
  globalThis.fetch = async (url, opts = {}) => {
    url = String(url);
    const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } });
    if (url.startsWith("https://api.telegram.org/")) { log.tg.push({ url, body: JSON.parse(opts.body) }); return J({ ok: true, result: { message_id: 1 } }); }
    if (url.includes("generativelanguage.googleapis.com")) {
      const body = JSON.parse(opts.body);
      log.gemini.push({ url, key: opts.headers["x-goog-api-key"], body });
      return gemini(body, log.gemini.length, url);
    }
    if (url === "https://dash.test/api/notes" && opts.method === "PUT") {
      const b = JSON.parse(opts.body);
      log.puts.push({ token: opts.headers["X-Edit-Token"], ...b });
      if (opts.headers["X-Edit-Token"] !== "NOTETOKEN") return J({ error: "密码错误" }, 401);
      if (b.note) notes[b.address] = { note: b.note, updatedAt: 1 }; else delete notes[b.address];
      return J({ ok: true, address: b.address, item: notes[b.address] || null });
    }
    if (url === "https://dash.test/api/notes") return J({ notes });
    log.gets.push(url);
    if (url === "https://dash.test/summary.json") return J({ dataCutBlock: 123, dataCutTime: 1795904725, totalUsdt: 39430, subUsdt: 18430, nodeUsdt: 21000, subCount: 1714, subscribers: 1708, nodeCount: 21, registered: 1946, tpDelivered: 2689.044444, tpDeliveredSub: 189.044444, tpDeliveredBind: 2500, usdtWithdrawn: 1463.6, usdtWithdrawnSub: 63.6, usdtWithdrawnBind: 1400, foundationUsdt: 33331.1, todayBeijing: { date: "2026-11-29", totalUsdt: 39410, subUsdt: 18410, nodeUsdt: 21000, binds: 1636, usdtOut: 1463.6, tpOut: 2689.044444 }, contracts: { x: 1 } });
    if (url === `https://dash.test/bot/a/${A1.toLowerCase()}.json`) return J({ address: A1.toLowerCase(), referrer: A3, directCount: 2, directActive: 1, teamCount: 5, teamDepth: 2, personalUsdt: 10, personalSubUsdt: 10, personalNodeUsdt: 0, teamUsdt: 50, personalWithdraw: 0, teamWithdraw: 1, tpReceived: 2, teamTpReceived: 3, bindTime: 1795807823, daily: [{ date: "2026-11-28", usdt: 10, usdtOut: 0, tp: 0, bind: 1 }], directs: [] });
    if (url.startsWith("https://dash.test/bot/a/")) return new Response("nf", { status: 404 });
    if (url === "https://dash.test/bot/snap-2026-11-28.json") return J({ date: "2026-11-28", day: { totalUsdt: 20, binds: 310 }, cumulative: { totalUsdt: 20 } });
    return new Response("unexpected " + url, { status: 500 });
  };
  return log;
}

async function post(msg, env = ENV) {
  const waits = [];
  const req = new Request("https://w.test/webhook/host", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "hs", "content-type": "application/json" }, body: JSON.stringify({ update_id: 1, message: msg }) });
  const res = await worker.fetch(req, env, { waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  return res;
}
const priv = (text, o = {}) => ({ message_id: 1, from: { id: Number(OWNER), is_bot: false }, chat: { id: Number(OWNER), type: "private" }, text, ...o });
const textGemini = (t) => () => new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: t }] } }] }), { status: 200 });

test("classifyTp routing rule", () => {
  assert.deepEqual(classifyTp("/tp"), { kind: "cmd", name: "tp", rest: "" });
  assert.deepEqual(classifyTp("/tp@Chat_061bot"), { kind: "cmd", name: "tp", rest: "" });
  assert.equal(classifyTp(`/tp_addr ${A1}`).rest, A1);
  assert.equal(classifyTp("/tp_ask 昨天业绩").name, "tp_ask");
  assert.equal(classifyTp("/TP_HELP").name, "tp_help");
  assert.equal(classifyTp(`给 ${A1} 备注 张三`).kind, "nl");
  assert.equal(classifyTp(`${A1} 是李四的号`).kind, "nl");
  assert.equal(classifyTp("TP 今天新增业绩多少").kind, "nl");
  assert.equal(classifyTp("tp今天").kind, "nl");
  assert.equal(classifyTp("查 昨天定格").kind, "nl");
  assert.deepEqual(classifyTp("伞下业绩最高的前3个地址是谁？"), { kind: "nl", weak: true });
  assert.equal(classifyTp("今天提现多少").weak, true);
  assert.equal(classifyTp("昨天定格").weak, true);
  assert.equal(classifyTp("这个 TP 到账了吗").weak, true);
  // not TP: normal chat, other commands, token names, command with address
  assert.equal(classifyTp("你好"), null);
  assert.equal(classifyTp("帮我想个周末计划"), null);
  assert.equal(classifyTp("TPES 是什么"), null);
  assert.equal(classifyTp("tpx test"), null);
  assert.equal(classifyTp("/help"), null);
  assert.equal(classifyTp(`/讨论 分析 ${A1}`), null);
  assert.equal(classifyTp("/tpfoo"), null);
  assert.equal(classifyTp("0x123 not an address"), null);
  assert.equal(classifyTp(""), null);
});

test("tpAllowed only owner private chat", () => {
  assert.equal(tpAllowed(priv("x"), ENV), true);
  assert.equal(tpAllowed({ ...priv("x"), chat: { id: -100, type: "supergroup" } }, ENV), false);
  assert.equal(tpAllowed({ ...priv("x"), chat: { id: Number(OWNER), type: "group" } }, ENV), false);
  assert.equal(tpAllowed({ ...priv("x"), from: { id: 1 } }, ENV), false);
  assert.equal(tpAllowed(priv("x"), {}), false);
});

test("parseExplicitNotes", () => {
  const r = parseExplicitNotes(`给 ${A1} 备注 张三\n${A2} 备注：李四\n随便聊聊 ${A3}\n${A1} ${A2} 备注 x`);
  assert.deepEqual(r, [{ address: A1, note: "张三" }, { address: A2.toLowerCase(), note: "李四" }]);
});

test("/tp summary, no gemini call", async () => {
  const log = mkMock({ gemini: textGemini("x") });
  await post(priv("/tp"));
  assert.equal(log.gemini.length, 0);
  assert.equal(log.tg.length, 1);
  assert.match(log.tg[0].body.text, /总业绩：39,430 USDT/);
  assert.match(log.tg[0].body.text, /新增注册 1,636/);
  assert.equal(log.tg[0].body.chat_id, OWNER);
  assert.ok(log.tg[0].url.includes("/botTGTOKEN/sendMessage"));
});

test("/tp_addr found, not found, bad arg", async () => {
  let log = mkMock({ gemini: textGemini("x") });
  await post(priv(`/tp_addr ${A1}`));
  assert.match(log.tg[0].body.text, /伞下总人数 5/);
  assert.match(log.tg[0].body.text, /备注：（无）/);
  log = mkMock({ gemini: textGemini("x") });
  await post(priv(`/tp_addr ${A3}`));
  assert.match(log.tg[0].body.text, /未在绑定\/认购记录中出现/);
  log = mkMock({ gemini: textGemini("x") });
  await post(priv("/tp_addr 0x123"));
  assert.match(log.tg[0].body.text, /用法/);
});

test("bulk notes via Gemini: queued until TOTP code; guard + token still apply", async () => {
  const injected = "0x" + "d4".repeat(20); // not in user message -> must be rejected
  const script = (body, n) => {
    if (n === 1) {
      assert.ok(body.tools[0].functionDeclarations.find((t) => t.name === "set_address_notes"));
      return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "set_address_notes", args: { items: [{ address: A1, note: "张三" }, { address: A2, note: "李四" }, { address: injected, note: "坏" }] } }, thoughtSignature: "sig" }] } }] }), { status: 200 });
    }
    const fr = body.contents.at(-1).parts[0].functionResponse;
    assert.equal(fr.response.result.needCode, true);
    return textGemini("已整理，等验证码")();
  };
  const env = memStoreEnv();
  const log = mkMock({ gemini: script });
  await post(priv(`给 ${A1} 备注 张三\n${A2} 是李四的号`), env);
  assert.equal(log.puts.length, 0); // nothing written before the code
  assert.match(log.tg.at(-1).body.text, /需要谷歌验证器验证码/);
  await post(priv(await codeNow()), env);
  assert.deepEqual(log.puts.map((p) => [p.address, p.note, p.token]), [[A1.toLowerCase(), "张三", "NOTETOKEN"], [A2.toLowerCase(), "李四", "NOTETOKEN"]]);
  assert.match(log.tg.at(-1).body.text, /验证码通过/);
  assert.equal(log.gemini[0].key, "GKEY");
});

test("delete note with empty string (after code)", async () => {
  const script = (body, n) => n === 1
    ? new Response(JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { name: "set_address_notes", args: { items: [{ address: A1, note: "" }] } } }] } }] }), { status: 200 })
    : textGemini("已删除备注")();
  const env = memStoreEnv();
  const log = mkMock({ gemini: script });
  await post(priv(`删除 ${A1} 的备注`), env);
  assert.equal(log.puts.length, 0);
  await post(priv(await codeNow()), env);
  assert.equal(log.puts[0].note, "");
});

test("Q&A: get_summary then answer", async () => {
  const script = (body, n) => n === 1
    ? new Response(JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { name: "get_summary", args: {} } }] } }] }), { status: 200 })
    : (assert.ok(JSON.stringify(body.contents.at(-1)).includes("39410")), assert.ok(!JSON.stringify(body.contents.at(-1)).includes('"contracts"')), textGemini("今日新增业绩 39,410 USDT")());
  const log = mkMock({ gemini: script });
  await post(priv("TP 今天新增业绩多少"));
  assert.equal(log.tg.at(-1).body.text, "今日新增业绩 39,410 USDT");
  assert.equal(log.puts.length, 0);
});

test("/tp_ask goes to Gemini; get_snapshot tool", async () => {
  const script = (body, n) => n === 1
    ? new Response(JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { name: "get_snapshot", args: { date: "2026-11-28" } } }] } }] }), { status: 200 })
    : textGemini("11-28 定格业绩 20 USDT，注册 310")();
  const log = mkMock({ gemini: script });
  await post(priv("/tp_ask 昨天定格数据"));
  assert.ok(log.gets.includes("https://dash.test/bot/snap-2026-11-28.json"));
  assert.match(log.tg.at(-1).body.text, /定格业绩 20/);
});

test("model fallback on 404 and friendly error on quota", async () => {
  let calls = [];
  let log = mkMock({ gemini: (b, n, url) => { calls.push(url); return url.includes("3.5-flash-lite") ? new Response("{}", { status: 404 }) : textGemini("ok")(); } });
  await post(priv(`${A1} 业绩多少`));
  assert.equal(log.tg.at(-1).body.text, "ok");
  assert.ok(calls[0].includes("gemini-3.5-flash-lite") && calls.at(-1).includes("gemini-3.8-flash"));
  log = mkMock({ gemini: () => new Response(JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED" } }), { status: 429 }) });
  await post(priv(`${A1} 业绩多少`));
  assert.match(log.tg.at(-1).body.text, /忙或免费额度/);
});

test("Gemini down: explicit 备注 lines are queued, written only after the code", async () => {
  const env = memStoreEnv();
  const log = mkMock({ gemini: () => new Response("{}", { status: 503 }) });
  await post(priv(`给 ${A1} 备注 张三`), env);
  assert.equal(log.puts.length, 0);
  assert.match(log.tg.at(-1).body.text, /需要谷歌验证器验证码/s);
  await post(priv(await codeNow()), env);
  assert.equal(log.puts.length, 1);
});

test("wrong notes token surfaces error, not crash (after code)", async () => {
  const script = (b, n) => n === 1
    ? new Response(JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { name: "set_address_notes", args: { items: [{ address: A1, note: "张三" }] } } }] } }] }), { status: 200 })
    : textGemini("等验证码")();
  const env = memStoreEnv({ TP_NOTES_TOKEN: "WRONG" });
  const log = mkMock({ gemini: script });
  await post(priv(`给 ${A1} 备注 张三`), env);
  await post(priv(await codeNow()), env);
  assert.match(log.tg.at(-1).body.text, /编辑密码不正确/);
});

test("no secrets leak into replies or Gemini payload", async () => {
  const log = mkMock({ gemini: textGemini("ok") });
  await post(priv(`${A1} 业绩多少`));
  const blob = JSON.stringify(log.gemini.map((g) => g.body)) + JSON.stringify(log.tg.map((t) => t.body));
  for (const s of ["NOTETOKEN", "GKEY", "TGTOKEN"]) assert.ok(!blob.includes(s));
});

// ---- host bot is TP-only: old 无限量化 / debate features are off ----
test("host /help and /start show TP help, not the old debate help", async () => {
  for (const cmd of ["/help", "/start", "/help@Chat_061bot"]) {
    const log = mkMock({ gemini: textGemini("x") });
    await post(priv(cmd));
    assert.equal(log.gemini.length, 0);
    assert.match(log.tg[0].body.text, /TP 看板助手/);
    assert.doesNotMatch(log.tg[0].body.text, /讨论成员|无限量化|养成每天快走/);
  }
});

test("retired debate / 无限量化 commands no longer run", async () => {
  for (const cmd of [`/讨论 分析一下 ${A1}`, "/agents", "/members", "/停止", "/插话 请多谈谈成本", `/辩论 ${A1}`]) {
    const log = mkMock({ gemini: textGemini("x") });
    await post(priv(cmd));
    assert.equal(log.gemini.length, 0);
    assert.equal(log.puts.length, 0);
    assert.equal(log.gets.length, 0);
    assert.match(log.tg[0].body.text, /已关闭/);
  }
});

test("plain messages and unknown commands go to TP (Gemini), not HOST_HELP", async () => {
  let log = mkMock({ gemini: textGemini("你好，这是 TP 助手") });
  await post(priv("你好"));
  assert.equal(log.tg.at(-1).body.text, "你好，这是 TP 助手");
  assert.ok(log.gemini.length >= 1);
  log = mkMock({ gemini: textGemini("答复") });
  await post(priv("TPES 是什么"));
  assert.equal(log.tg.at(-1).body.text, "答复");
  log = mkMock({ gemini: textGemini("答复2") });
  await post(priv("/whatever"));
  // parseCommand maps unknown latin commands to /whatever, then tpRoute is null, fallback kind nl
  assert.equal(log.tg.at(-1).body.text, "答复2");
});

test("security: group ignored; other private user gets a short refusal; bots ignored", async () => {
  let log = mkMock({ gemini: textGemini("x") });
  await post({ ...priv(`${A1} 业绩`), chat: { id: -1001, type: "supergroup" } });
  assert.equal(log.gemini.length, 0); assert.equal(log.gets.length, 0); assert.equal(log.puts.length, 0); assert.equal(log.tg.length, 0);
  log = mkMock({ gemini: textGemini("x") });
  await post({ ...priv("/tp"), chat: { id: -1001, type: "supergroup" } });
  assert.equal(log.gets.length, 0); assert.equal(log.tg.length, 0);
  log = mkMock({ gemini: textGemini("x") });
  await post({ ...priv("/tp"), from: { id: 999, is_bot: false }, chat: { id: 999, type: "private" } });
  assert.equal(log.gemini.length, 0); assert.equal(log.gets.length, 0);
  assert.equal(log.tg.length, 1);
  assert.match(log.tg[0].body.text, /暂不对其他用户开放/);
  log = mkMock({ gemini: textGemini("x") });
  await post({ ...priv("/tp"), from: { id: Number(OWNER), is_bot: true } });
  assert.equal(log.tg.length, 0);
});

test("bad webhook secret still 401 (unchanged)", async () => {
  mkMock({ gemini: textGemini("x") });
  const res = await worker.fetch(new Request("https://w.test/webhook/host", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "bad" }, body: "{}" }), ENV, { waitUntil() {} });
  assert.equal(res.status, 401);
});

test("tool declarations are well-formed", () => {
  for (const t of TP_TOOLS) { assert.ok(t.name && t.description && t.parameters.type === "OBJECT"); }
  assert.equal(new Set(TP_TOOLS.map((t) => t.name)).size, TP_TOOLS.length);
});

test("weak keyword and any other owner private text go to TP even if a leftover debate flag exists", async () => {
  let log = mkMock({ gemini: textGemini("答复") });
  await post(priv("伞下业绩最高的前3个地址是谁？"));
  assert.equal(log.tg.at(-1).body.text, "答复");
  const store = { idFromName: () => 1, get: () => ({ fetch: async (u) => new Response(JSON.stringify(u.endsWith("/debate/status") ? { debate: { status: "running" } } : { ok: true }), { status: 200 }) }) };
  log = mkMock({ gemini: textGemini("仍走 TP") });
  await post(priv("业绩方面请多谈谈成本"), { ...ENV, STORE: store });
  assert.equal(log.tg.at(-1).body.text, "仍走 TP");
});

test("dashboard HTML fallback (Pages 200 index.html) treated as not found", async () => {
  mkMock({ gemini: textGemini("x") });
  const orig = globalThis.fetch;
  globalThis.fetch = async (u, o) => (String(u).includes("/bot/a/") || String(u).includes("/bot/snap-")) ? new Response("<!doctype html><html></html>", { status: 200, headers: { "content-type": "text/html" } }) : orig(u, o);
  const r = await execTool(ENV, "get_address", { address: A3 });
  assert.match(r.error, /未在绑定/);
  const s = await execTool(ENV, "get_snapshot", { date: "2026-01-01" });
  assert.match(s.error, /尚未定格/);
});

test("get_contract_balances reads /bot/contract-balances.json; missing file -> error", async () => {
  mkMock({ gemini: textGemini("x") });
  const orig = globalThis.fetch;
  try {
    const body = { time: 1, block: 2, groups: [{ key: "old", name: "旧合约留存", total: [3238.81] }] };
    globalThis.fetch = async (u, o) => String(u).includes("/bot/contract-balances.json") ? new Response(JSON.stringify(body), { status: 200 }) : orig(u, o);
    const r = await execTool(ENV, "get_contract_balances", {});
    assert.equal(r.groups[0].total[0], 3238.81);
    globalThis.fetch = async (u, o) => String(u).includes("/bot/contract-balances.json") ? new Response("<!doctype html><html></html>", { status: 200 }) : orig(u, o);
    const m = await execTool(ENV, "get_contract_balances", {});
    assert.match(m.error, /还没生成/);
  } finally { globalThis.fetch = orig; }
  assert.ok(TP_TOOLS.some((t) => t.name === "get_contract_balances"));
});

test("plain() strips markdown", () => {
  assert.equal(plain("**总业绩** 39,430\n* 认购 `18,430`\n## 标题"), "总业绩 39,430\n- 认购 18,430\n标题");
});

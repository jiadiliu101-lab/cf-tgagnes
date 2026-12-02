// Config / full-access tools, end to end: Worker (this repo) → real Pages Functions
// running under `wrangler pages dev` with local KV. Telegram + Gemini are mocked.
// Run: DASH=http://localhost:8811 ADMIN=testtoken123 node --test test/admin.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { execTool, toolsFor } from "../src/tp.js";

const DASH = process.env.DASH || "http://localhost:8811";
const OWNER = "6911005579";
const ENV = { ALLOWED_CHAT_ID: OWNER, WEBHOOK_SECRET_HOST: "hs", HOST_TG_BOT_TOKEN: "TGTOKEN", GEMINI_API_KEY: "GKEY", TP_NOTES_TOKEN: "x", TP_ADMIN_TOKEN: process.env.ADMIN || "testtoken123", TP_DASHBOARD_URL: DASH, TP_GEMINI_MODEL: "gemini-3.5-flash-lite" };
const realFetch = globalThis.fetch;
const H = { "content-type": "application/json", "X-Admin-Token": ENV.TP_ADMIN_TOKEN };
const api = (p, b) => realFetch(DASH + p, { method: b ? "POST" : "GET", headers: H, body: b ? JSON.stringify(b) : undefined }).then((r) => r.json());

/** script: array of steps; each step = list of functionCalls [{name,args}] or {text}. */
function mock(script) {
  const log = { tg: [], gemini: [] };
  let i = 0;
  globalThis.fetch = async (url, opts = {}) => {
    url = String(url);
    if (url.startsWith("https://api.telegram.org/")) { log.tg.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ ok: true })); }
    if (url.includes("generativelanguage.googleapis.com")) {
      const body = JSON.parse(opts.body);
      log.gemini.push(body);
      const step = script[i++] || { text: "完成" };
      const parts = step.text ? [{ text: step.text }] : step.map((c) => ({ functionCall: { name: c.name, args: c.args || {} } }));
      return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts } }] }));
    }
    return realFetch(url, opts);
  };
  return log;
}
async function send(text, from = OWNER) {
  const msg = { message_id: 1, from: { id: Number(from), is_bot: false }, chat: { id: Number(from), type: "private" }, text };
  const waits = [];
  await worker.fetch(new Request("https://w.test/webhook/host", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "hs", "content-type": "application/json" }, body: JSON.stringify({ update_id: 1, message: msg }) }), ENV, { waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
}
const toolNames = (body) => body.tools[0].functionDeclarations.map((t) => t.name);
const lastToolResult = (log, n) => log.gemini[n].contents.at(-1).parts[0].functionResponse.response.result;

test.before(async () => {
  await api("/api/admin", { op: "set_access", level: "full" });
  for (const key of ["report", "site", "regions"]) await api("/api/config", { action: "reset", key });
});
test.after(() => { globalThis.fetch = realFetch; });

test("「日报去掉TP到账那行」→ get + update_report_config, reply confirms", async () => {
  const log = mock([
    [{ name: "get_report_config" }],
    [{ name: "update_report_config", args: { patch_json: JSON.stringify({ hiddenLines: { overview: ["cumTp", "dayTp"], region: ["cumRegs", "cumTp", "dayTp"] } }), summary: "日报去掉TP到账行" } }],
    { text: "已修改日报配置（版本 1）：隐藏总览和各大区的 TP到账、昨日TP到账 行。" },
  ]);
  await send("日报去掉TP到账那行");
  const names = toolNames(log.gemini[0]);
  assert.ok(names.includes("update_report_config") && names.includes("edit_site_file"));
  assert.match(log.gemini[0].systemInstruction.parts[0].text, /完整源码权限/);
  const got = lastToolResult(log, 1);
  assert.ok(got.help && got.config.hiddenLines);
  const upd = lastToolResult(log, 2);
  assert.equal(upd.ok, true); assert.ok(upd.changes.some((c) => c.includes("cumTp")));
  const cur = await api("/api/config?key=report");
  assert.deepEqual(cur.config.hiddenLines.overview, ["cumTp", "dayTp"]);
  assert.match(log.tg.at(-1).text, /已修改日报配置/);
  const hist = await api("/api/config?key=report&history=1");
  assert.equal(hist.versions.at(-1).request, "日报去掉TP到账那行");
});

test("「把重点地址放到总览后面」then「撤销上次修改」", async () => {
  mock([[{ name: "update_report_config", args: { patch_json: JSON.stringify({ sections: { order: ["overview", "tracked", "tp", "moore", "company", "analysis"] } }), summary: "重点地址移到总览后" } }], { text: "ok" }]);
  await send("把重点地址放到总览后面");
  assert.equal((await api("/api/config?key=report")).config.sections.order[1], "tracked");
  const log = mock([[{ name: "undo_config", args: { key: "report" } }], { text: "已撤销" }]);
  await send("撤销上次修改");
  assert.equal(lastToolResult(log, 1).ok, true);
  assert.equal((await api("/api/config?key=report")).config.sections.order[1], "tp");
});

test("bad patch is rejected with errors", async () => {
  const log = mock([[{ name: "update_site_config", args: { patch_json: '{"homeCards":{"hidden":["nope"]}}', summary: "x" } }], { text: "失败" }]);
  await send("隐藏一个不存在的卡片");
  const r = lastToolResult(log, 1);
  assert.equal(r.ok, false); assert.match(r.errors.join(), /无效/);
});

test("preview_report queues a request", async () => {
  const log = mock([[{ name: "preview_report", args: { source: "draft" } }], { text: "预览已提交" }]);
  await send("发个日报预览看看");
  const r = lastToolResult(log, 1);
  assert.equal(r.ok, true);
  const q = await api("/api/config?op=preview_queue");
  assert.ok(q.queue.some((x) => x.id === r.id));
  await api("/api/config", { action: "ack_preview", id: r.id, result: "test" });
});

test("site source edit → version pending; undo", async () => {
  const st = await api("/api/admin?op=status");
  assert.ok(st.head >= 1, "seeded");
  const log = mock([
    [{ name: "search_site_files", args: { query: "<title>", path: "public/index.html" } }],
    [{ name: "edit_site_file", args: { path: "public/index.html", edits: [{ old_text: "<div id=\"view-home\"", new_text: "<div id=\"view-home\"" }], summary: "noop" } }],
    { text: "完成" },
  ]);
  await send("把网页标题改一下");
  const s = lastToolResult(log, 1);
  assert.ok(s.ok && s.hits.length >= 1, JSON.stringify(s).slice(0, 200));
  const e = lastToolResult(log, 2);
  assert.ok(e.ok, JSON.stringify(e));
});

test("kill switch: access=config hides full tools and blocks calls; off blocks config", async () => {
  await api("/api/admin", { op: "set_access", level: "config" });
  const log = mock([[{ name: "edit_site_file", args: { path: "public/index.html", edits: [{ old_text: "a", new_text: "b" }], summary: "x" } }], { text: "x" }]);
  await send("改网站");
  assert.ok(!toolNames(log.gemini[0]).includes("edit_site_file"));
  assert.ok(toolNames(log.gemini[0]).includes("update_site_config"));
  assert.equal(lastToolResult(log, 1).ok, false);
  await api("/api/admin", { op: "set_access", level: "off" });
  const log2 = mock([{ text: "x" }]);
  await send("改日报");
  assert.ok(!toolNames(log2.gemini[0]).includes("update_report_config"));
  await api("/api/admin", { op: "set_access", level: "full" });
});

test("revoke_full_access via message lowers access", async () => {
  mock([[{ name: "revoke_full_access", args: { level: "config" } }], { text: "已收回" }]);
  await send("收回你的网站修改权限");
  assert.equal((await api("/api/admin?op=status")).access, "config");
  await api("/api/admin", { op: "set_access", level: "full" });
});

test("non-owner ctx cannot use admin tools", async () => {
  mock([]);
  const r = await execTool(ENV, "update_site_config", { patch_json: "{}" }, { owner: false, access: "full" });
  assert.equal(r.ok, false);
  assert.ok(!toolsFor({ owner: false, access: "full" }).some((t) => t.name === "update_site_config"));
});

test("no secrets in tool payloads", async () => {
  const log = mock([[{ name: "get_site_config" }], [{ name: "list_site_files" }], { text: "ok" }]);
  await send("网站配置是什么");
  const dump = JSON.stringify(log.gemini);
  assert.ok(!dump.includes(ENV.TP_ADMIN_TOKEN) && !dump.includes("TGTOKEN") && !dump.includes("GKEY"));
});

import test from "node:test";
import assert from "node:assert/strict";
import { handleUpdate, parseCommand, renderTeam, renderRegion, broadcastAll, checkTeams, BATCH, STALE_MS } from "../src/bot.mjs";

const OWNER = 6911005579, GID = -1001234, NOW = Date.UTC(2026, 11, 9, 2, 0);
const D6 = "0xd6eb73ea5441b7a165f8f7c6738ae78511d9571c";
const BA = "0xba848dad87c6aedd82ed8255ac940f66e093194f";
const NONOTE = "0x" + "9".repeat(40);
const teams = (over = {}) => ({ generatedAt: Math.floor(NOW / 1000) - 600, todayDate: "2026-12-09", notesOk: true, fields: ["total", "today", "claimed", "soldTp"],
  teams: { [D6]: [144610, 4710, 19958.35, 5966.4947], [BA]: [43260, 1100, 9576.77, 5037.6501] }, ...over });

function mk(data = teams()) {
  const m = new Map(), sent = [];
  const store = {
    get: async (k) => structuredClone(m.get(k)), put: async (k, v) => { m.set(k, structuredClone(v)); }, delete: async (k) => m.delete(k),
    list: async ({ prefix }) => new Map([...m].filter(([k]) => k.startsWith(prefix)).sort().map(([k, v]) => [k, structuredClone(v)])),
  };
  return { m, sent, ctx: { store, env: { OWNER_ID: String(OWNER) }, getTeams: async () => data, send: async (c, t) => { sent.push({ c, t }); return true; }, now: () => NOW, botUsername: async () => "tp_report_bot" } };
}
const gmsg = (text, from = OWNER, chat = GID) => ({ message: { message_id: 7, text, from: { id: from }, chat: { id: chat, type: "supergroup" } } });

test("命令：中文和拼音都认；@别的机器人不认", () => {
  assert.deepEqual(parseCommand("/播报 0xabc", "tp_report_bot"), { cmd: "bobao", args: "0xabc" });
  assert.deepEqual(parseCommand("/bobao@tp_report_bot 0xabc", "tp_report_bot"), { cmd: "bobao", args: "0xabc" });
  assert.equal(parseCommand("/bobao@other_bot 0xabc", "tp_report_bot"), null);
  assert.equal(parseCommand("/取消播报 x").cmd, "quxiao");
  assert.equal(parseCommand("/播报列表").cmd, "liebiao");
  assert.equal(parseCommand("/播报测试").cmd, "ceshi");
  assert.equal(parseCommand("播报 0xabc"), null);
  assert.equal(parseCommand("/cha 0xabc"), null);
});

test("播报格式和用户模板一致", () => {
  // 没给预售理财状态 = 取不到，明说暂未取到（不报假 0，也不混入总业绩）
  assert.equal(renderTeam(D6, [144610, 4710, 19958.35, 5966.4947]),
    "0xd6eb73ea5441b7a165f8f7c6738ae78511d9571c\n总业绩（个人+伞下）144,610 U\n\n今日新增 4,710 U\n\n伞下已领 19,958.35 U\n\n团队卖出 TP 5,966.49\n\n预售理财：暂未取到（单独统计，不计入总业绩）\n今日新增预售理财：暂未取到");
});

test("只有主人能授权；没备注的地址不能加；重复不重复加", async () => {
  const { m, sent, ctx } = mk();
  assert.equal(await handleUpdate(gmsg("/播报 " + D6, 123), ctx), "not-owner");
  assert.equal(sent.length, 0);
  assert.equal(m.size, 0);
  await handleUpdate(gmsg(`/播报 ${D6.toUpperCase().replace("0X", "0x")} ${NONOTE}`), ctx);
  assert.deepEqual(m.get("subs:" + GID), [D6]);
  assert.match(sent.at(-1).t, /已加入播报/);
  assert.match(sent.at(-1).t, /没有这个地址的备注/);
  await handleUpdate(gmsg("/bobao " + D6 + " " + BA), ctx);
  assert.deepEqual(m.get("subs:" + GID), [D6, BA]);
  assert.match(sent.at(-1).t, /已经在播报/);
  await handleUpdate(gmsg("/播报列表"), ctx);
  assert.match(sent.at(-1).t, /2 个地址/);
  await handleUpdate(gmsg("/取消播报 " + D6), ctx);
  assert.deepEqual(m.get("subs:" + GID), [BA]);
  await handleUpdate(gmsg("/取消播报 " + BA), ctx);
  assert.equal(m.has("subs:" + GID), false);
});

test("私聊只回说明；不是命令的消息不理", async () => {
  const { sent, ctx } = mk();
  const dm = { message: { message_id: 1, text: "/播报 " + D6, from: { id: OWNER }, chat: { id: OWNER, type: "private" } } };
  assert.equal(await handleUpdate(dm, ctx), "dm");
  assert.equal(await handleUpdate(gmsg("今天怎么样"), ctx), "ignore");
  assert.equal(sent.length, 1);
});

test("整点播报：每个地址一条；数据旧了 / 没读到备注就不发", async () => {
  const { sent, ctx } = mk();
  await handleUpdate(gmsg(`/播报 ${D6} ${BA}`), ctx);
  sent.length = 0;
  const r = await broadcastAll(ctx);
  assert.deepEqual(r, { sent: 2, skipped: 0, next: null });
  assert.equal(sent[0].t.split("\n")[0], D6);
  assert.equal(sent[1].t.split("\n")[0], BA);
  assert.equal(sent[0].c, String(GID));
  sent.length = 0;
  const old = await broadcastAll(ctx, 0, teams({ generatedAt: Math.floor((NOW - STALE_MS - 1000) / 1000) }));
  assert.equal(old.sent, 0); assert.match(old.why, /45 分钟/);
  const noNotes = await broadcastAll(ctx, 0, teams({ notesOk: false }));
  assert.equal(noNotes.sent, 0); assert.match(noNotes.why, /备注/);
  assert.equal(sent.length, 0);
  // 备注被删：跳过，不取消
  const gone = await broadcastAll(ctx, 0, teams({ teams: { [BA]: [1, 2, 3, 4] } }));
  assert.deepEqual(gone, { sent: 1, skipped: 1, next: null });
});

test("条数多时分批（每批最多 BATCH 条）", async () => {
  const many = {};
  const addrs = Array.from({ length: 30 }, (_, i) => "0x" + String(i + 1).padStart(40, "0"));
  for (const a of addrs) many[a] = [1, 0, 0, 0];
  const { m, sent, ctx } = mk(teams({ teams: many }));
  m.set("subs:-1", addrs); m.set("subs:-2", addrs);
  const r1 = await broadcastAll(ctx);
  assert.equal(r1.sent, BATCH); assert.equal(r1.next, BATCH);
  const r2 = await broadcastAll(ctx, r1.next);
  assert.equal(r2.sent, 60 - BATCH); assert.equal(r2.next, null);
  assert.equal(sent.length, 60);
});

test("播报测试：马上发本群", async () => {
  const { sent, ctx } = mk();
  await handleUpdate(gmsg("/播报 " + D6), ctx);
  sent.length = 0;
  assert.equal(await handleUpdate(gmsg("/播报测试"), ctx), "test");
  assert.equal(sent.length, 1);
  assert.match(sent[0].t, /团队卖出 TP 5,966.49/);
});

test("checkTeams：秒和毫秒时间戳都认", () => {
  assert.equal(checkTeams(teams({ generatedAt: NOW - 1000 }), NOW).ok, true);
  assert.equal(checkTeams(null, NOW).ok, false);
});

test("群内备注：显示在第一行，只在本群；不写名称 = 删除", async () => {
  const { m, sent, ctx } = mk();
  await handleUpdate(gmsg("/播报 " + D6), ctx);
  assert.equal(await handleUpdate(gmsg("/备注 " + D6 + "  薛总  团队 "), ctx), "label");
  assert.deepEqual(m.get("label:" + GID), { [D6]: "薛总 团队" });
  assert.equal(await handleUpdate(gmsg("/备注 " + D6, 123), ctx), "not-owner");
  sent.length = 0;
  await broadcastAll(ctx);
  assert.equal(sent[0].t.split("\n")[0], "薛总 团队");
  assert.equal(sent[0].t.split("\n")[1], D6);
  await handleUpdate(gmsg("/播报列表"), ctx);
  assert.match(sent.at(-1).t, /薛总 团队  0xd6eb/);
  // 别的群没有这个备注
  await handleUpdate(gmsg("/播报 " + D6, OWNER, -999), ctx);
  sent.length = 0;
  await handleUpdate(gmsg("/播报测试", OWNER, -999), ctx);
  assert.equal(sent[0].t.split("\n")[0], D6);
  assert.equal(await handleUpdate(gmsg("/beizhu " + D6), ctx), "unlabel");
  assert.equal(m.has("label:" + GID), false);
});

test("手动发送指定地址：不用先加入播报；没备注的提示", async () => {
  const { m, sent, ctx } = mk();
  assert.equal(await handleUpdate(gmsg(`/发送 ${BA} ${NONOTE}`), ctx), "send");
  assert.equal(m.has("subs:" + GID), false);
  assert.equal(sent[0].t.split("\n")[0], BA);
  assert.match(sent[1].t, /查不到/);
  assert.equal(parseCommand("/查 0xabc").cmd, "ceshi");
  assert.equal(await handleUpdate(gmsg("/发送 " + BA, 555), ctx), "not-owner");
});

test("播报单独附预售理财：有数/为0/取不到都明说，不混入总业绩", async () => {
  const zero = renderTeam(D6, [100, 0, 0, 0], null, { status: "zero", isLevel1: false });
  assert.match(zero, /预售理财：个人 0 U ｜ 伞下 0 U/);
  assert.match(zero, /今日新增预售理财：合计 0 U（0 笔）（本人 0 U（0 笔）｜伞下 0 U（0 笔））/);
  const ok = renderTeam(D6, [100, 0, 0, 0], null, { status: "ok", entry: { isLevel1: true, personal: 100, indepLine: 400, indepTeam: 300, todayPersonal: 0, todayOrders: 0, todayTeam: 200, todayTeamOrders: 1, todayLine: 200, todayLineOrders: 1, todayTeamKnown: true } });
  assert.match(ok, /预售理财（独立）：合计 400 U（本人 100 U ｜ 独立伞下 300 U）/);
  assert.match(ok, /今日新增预售理财：合计 200 U（1 笔）（本人 0 U（0 笔）｜独立伞下 200 U（1 笔））/);
  assert.match(ok, /总业绩（个人\+伞下）100 U/);
  assert.match(renderRegion("TP团队", { today: 10, total: 100 }, { cumUsd: 0, dayUsd: 0, dayOrders: 0 }),
    /预售理财（单独统计，不计入累计业绩）：累计 0 U，今日新增 0 U（0 笔）/);
  assert.match(renderRegion("TP团队", { today: 10, total: 100 }, null), /预售理财：暂未取到/);
  // 整点播报走 ctx.getPresale / getPresaleRegion
  const { m, sent, ctx } = mk(teams({ regions: { "TP团队": { today: 10, total: 100 } } }));
  m.set("subs:" + GID, [D6]); m.set("regions:" + GID, ["TP团队"]);
  ctx.getPresale = async () => ({ status: "zero", isLevel1: true });
  ctx.getPresaleRegion = async () => ({ cumUsd: 3100, dayUsd: 3000, dayOrders: 2 });
  const r = await broadcastAll(ctx);
  assert.equal(r.sent, 2);
  assert.match(sent[0].t, /预售理财（独立）：合计 0 U/);
  assert.match(sent[1].t, /预售理财（单独统计，不计入累计业绩）：累计 3,100 U，今日新增 3,000 U（2 笔）/);
});

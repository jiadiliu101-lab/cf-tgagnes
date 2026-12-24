// 业绩播报机器人：命令处理 + 播报（不依赖 Cloudflare，方便单元测试）。
// ctx = { store: {get, put, delete, list}, getTeams(), send(chatId, text, replyTo?), env, now() 毫秒 }
// 存储：subs:<群ID> = [地址…]（按授权顺序）
// 数据：看板 teams.json = { generatedAt, todayDate, notesOk, fields:[total,today,claimed,soldTp], teams:{地址:[…]} }
// 预售理财单独统计、不混入总业绩：ctx.getPresale(地址) 回 presale-client 的状态（ok/zero/unavailable），
// ctx.getPresaleRegion(大区名) 回 {cumUsd, dayUsd, dayOrders} 或 null（取不到）。为 0 明说 0，取不到明说暂未取到。
import { appendPresaleLines } from "../../src/presale-client.mjs";

export const COMMANDS = [
  ["bobao", "加入播报：/bobao 地址（可多个）"],
  ["quxiao", "取消播报：/quxiao 地址"],
  ["liebiao", "本群在播报的地址"],
  ["ceshi", "马上发一次：/ceshi（全部）或 /ceshi 地址"],
  ["beizhu", "群内备注：/beizhu 地址 名称（不写名称 = 删除）"],
  ["bobaoqu", "加入大区播报：/bobaoqu TP团队"],
  ["quxiaoqu", "取消大区播报：/quxiaoqu TP团队"],
  ["help", "使用说明"],
];
const ALIAS = { "播报大区": "bobaoqu", "取消播报大区": "quxiaoqu", "播报": "bobao", "取消播报": "quxiao", "播报列表": "liebiao", "播报测试": "ceshi", "发送": "ceshi", "查": "ceshi", "备注": "beizhu", "帮助": "help", start: "help" };

export const HELP = [
  "业绩播报机器人（只有主人能操作）",
  "/播报 地址 — 加入本群播报（或 /bobao，可一次写多个地址）",
  "/取消播报 地址 — 取消（或 /quxiao）",
  "/播报列表 — 本群在播报的地址（或 /liebiao）",
  "/发送 — 马上发一次本群全部（或 /播报测试、/ceshi）",
  "/发送 地址 — 马上发这几个地址（可多个，不用先加入播报）",
  "/备注 地址 名称 — 本群显示的名称（只在本群用，和看板备注无关）；/备注 地址 不写名称 = 删除",
  "/播报大区 TP团队 — 加入大区播报（TP团队/Moore团队/公司账号）",
  "/取消播报大区 TP团队 — 取消大区播报",
  "/发送 TP团队 — 马上发一次大区",
  "",
  "北京 09:00–23:00 每个整点，每个地址发一条：总业绩、今日新增、伞下已领、团队卖出 TP（按备注去重，和看板一致），并单独附预售理财（不计入总业绩；为 0 显示 0，取不到显示暂未取到）。",
].join("\n");

const ADDR_RE = /0x[0-9a-fA-F]{40}/g;
const MAX_PER_CHAT = 40;
export const STALE_MS = 45 * 60 * 1000; // 看板数据超过 45 分钟没更新就不发

export function parseCommand(text, botUsername) {
  const s = String(text || "").trim();
  const m = s.match(/^\/([^\s@]+)(?:@(\S+))?(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  if (m[2] && botUsername && m[2].toLowerCase() !== String(botUsername).toLowerCase()) return null;
  const raw = m[1];
  const cmd = ALIAS[raw] || raw.toLowerCase();
  if (!COMMANDS.some(([c]) => c === cmd)) return null;
  return { cmd, args: (m[3] || "").trim() };
}

const fmt = (n, d = 2) => Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: d });

/** 一条播报（和用户给的模板一致）。v = [total, today, claimed, soldTp]；label = 本群备注（有就放第一行）。
 *  presaleState = presale-client 状态；没给/取不到都明说暂未取到，为 0 明说 0。 */
export function renderTeam(addr, v, label, presaleState) {
  const base = [
    ...(label ? [label] : []),
    addr,
    `总业绩（个人+伞下）${fmt(v[0])} U`,
    "",
    `今日新增 ${fmt(v[1])} U`,
    "",
    `伞下已领 ${fmt(v[2])} U`,
    "",
    `团队卖出 TP ${fmt(v[3])}`,
  ].join("\n");
  return appendPresaleLines(base + "\n", presaleState || { status: "unavailable" });
}

export const REGION_NAMES = ["TP团队", "Moore团队", "公司账号"];
/** 大区播报。presale = {cumUsd, dayUsd, dayOrders} 或 null（暂未取到）；为 0 明说 0。 */
export function renderRegion(name, v, presale) {
  const lines = [name, `今日新增 ${fmt(v.today)} U`, "", `累计业绩 ${fmt(v.total)} U`, ""];
  if (!presale) lines.push("预售理财：暂未取到（单独统计，不计入累计业绩）");
  else lines.push(`预售理财（单独统计，不计入累计业绩）：累计 ${fmt(presale.cumUsd)} U，今日新增 ${fmt(presale.dayUsd)} U（${fmt(presale.dayOrders, 0)} 笔）`);
  return lines.join("\n");
}

async function presaleStateFor(ctx, addr) {
  if (!ctx.getPresale) return { status: "unavailable" };
  try { return (await ctx.getPresale(addr)) || { status: "unavailable" }; }
  catch { return { status: "unavailable" }; }
}
async function presaleRegionFor(ctx, name) {
  if (!ctx.getPresaleRegion) return null;
  try { return (await ctx.getPresaleRegion(name)) || null; }
  catch { return null; }
}
const regionKey = (chatId) => "regions:" + chatId;
async function getRegionSubs(store, chatId) { return (await store.get(regionKey(chatId))) || []; }
async function setRegionSubs(store, chatId, list) {
  if (list.length) await store.put(regionKey(chatId), list); else await store.delete(regionKey(chatId));
}
const subsKey = (chatId) => "subs:" + chatId;
const labelKey = (chatId) => "label:" + chatId;
async function getLabels(store, chatId) { return (await store.get(labelKey(chatId))) || {}; }
const MAX_LABEL = 30;
async function getSubs(store, chatId) { return (await store.get(subsKey(chatId))) || []; }
async function setSubs(store, chatId, list) {
  if (list.length) await store.put(subsKey(chatId), list); else await store.delete(subsKey(chatId));
}

/** 看板数据是否能用：读到备注、45 分钟内更新过。返回 {ok, teams, why} */
export function checkTeams(data, nowMs) {
  if (!data || typeof data !== "object") return { ok: false, why: "看板数据读取失败" };
  if (!data.notesOk && !(data.regions && Object.keys(data.regions).length)) return { ok: false, why: "看板这一轮没读到备注" };
  const gen = Number(data.generatedAt) || 0;
  const genMs = gen > 1e12 ? gen : gen * 1000;
  if (!genMs || nowMs - genMs > STALE_MS) return { ok: false, why: "看板数据超过 45 分钟没更新" };
  return { ok: true, teams: data.notesOk ? (data.teams || {}) : {}, regions: data.regions || {} };
}

/** 处理一条 Telegram update。只有主人发的命令才处理，其他人一律不理。返回处理结果字符串（测试用）。 */
export async function handleUpdate(update, ctx) {
  const msg = update && update.message;
  if (!msg || !msg.text) return "ignore";
  const p = parseCommand(msg.text, await (ctx.botUsername ? ctx.botUsername() : null));
  if (!p) return "ignore";
  const owner = String(ctx.env.OWNER_ID || "");
  if (!owner || String(msg.from && msg.from.id) !== owner) return "not-owner";
  const chatId = msg.chat.id;
  const reply = (t) => ctx.send(chatId, t, msg.message_id);
  const isGroup = msg.chat.type === "group" || msg.chat.type === "supergroup";

  if (p.cmd === "help") { await reply(HELP); return "help"; }
  if (!isGroup) { await reply("请在要播报的群里发这个命令。\n\n" + HELP); return "dm"; }

  if (p.cmd === "liebiao") {
    const list = await getSubs(ctx.store, chatId);
    const lb = await getLabels(ctx.store, chatId);
    const rlist = await getRegionSubs(ctx.store, chatId);
    const parts = [];
    if (list.length) parts.push(`本群播报 ${list.length} 个地址（北京 09:00–23:00 每个整点）：\n` + list.map((a) => lb[a] ? `${lb[a]}  ${a}` : a).join("\n"));
    if (rlist.length) parts.push("本群播报大区：\n" + rlist.join("\n"));
    await reply(parts.length ? parts.join("\n\n") : "本群还没有播报的地址。发 /播报 地址 加入，或 /播报大区 TP团队。");
    return "list";
  }

  if (p.cmd === "bobao" || p.cmd === "quxiao") {
    const addrs = [...new Set((p.args.match(ADDR_RE) || []).map((a) => a.toLowerCase()))];
    if (!addrs.length) { await reply(p.cmd === "bobao" ? "格式：/播报 0x地址（可一次写多个）" : "格式：/取消播报 0x地址"); return "usage"; }
    let list = await getSubs(ctx.store, chatId);
    if (p.cmd === "quxiao") {
      const gone = addrs.filter((a) => list.includes(a));
      list = list.filter((a) => !addrs.includes(a));
      await setSubs(ctx.store, chatId, list);
      const miss = addrs.filter((a) => !gone.includes(a));
      await reply([gone.length ? "已取消播报：\n" + gone.join("\n") : "", miss.length ? "本群本来就没有播报：\n" + miss.join("\n") : ""].filter(Boolean).join("\n\n"));
      return "del";
    }
    const chk = checkTeams(await ctx.getTeams(), ctx.now());
    const known = chk.ok ? chk.teams : null;
    const added = [], noNote = [], dup = [];
    for (const a of addrs) {
      if (list.includes(a)) { dup.push(a); continue; }
      if (known && !known[a]) { noNote.push(a); continue; }
      if (list.length >= MAX_PER_CHAT) break;
      list.push(a); added.push(a);
    }
    await setSubs(ctx.store, chatId, list);
    const lines = [];
    if (added.length) lines.push("已加入播报（北京 09:00–23:00 每个整点）：\n" + added.join("\n"));
    if (dup.length) lines.push("已经在播报：\n" + dup.join("\n"));
    if (noNote.length) lines.push("看板没有这个地址的备注，不能播报：\n" + noNote.join("\n"));
    if (!known && added.length) lines.push("（" + chk.why + "，暂时没法核对备注，整点会再检查）");
    if (list.length >= MAX_PER_CHAT && added.length < addrs.length - dup.length - noNote.length) lines.push(`每个群最多 ${MAX_PER_CHAT} 个地址。`);
    await reply(lines.join("\n\n"));
    return "add";
  }

  if (p.cmd === "bobaoqu" || p.cmd === "quxiaoqu") {
    const names = REGION_NAMES.filter((n) => p.args.includes(n));
    if (!names.length) { await reply("格式：/播报大区 TP团队（可选 TP团队/Moore团队/公司账号）"); return "usage"; }
    let list = await getRegionSubs(ctx.store, chatId);
    if (p.cmd === "quxiaoqu") {
      list = list.filter((n) => !names.includes(n));
      await setRegionSubs(ctx.store, chatId, list);
      await reply("已取消大区播报：\n" + names.join("\n"));
      return "del-region";
    }
    const added = names.filter((n) => !list.includes(n));
    list = [...list, ...added];
    await setRegionSubs(ctx.store, chatId, list);
    await reply(added.length ? "已加入大区播报（北京 09:00–23:00 每个整点）：\n" + added.join("\n") : "已经在播报：\n" + names.join("\n"));
    return "add-region";
  }

  if (p.cmd === "beizhu") {
    const m = p.args.match(/^(0x[0-9a-fA-F]{40})\s*([\s\S]*)$/);
    if (!m) { await reply("格式：/备注 0x地址 名称（不写名称 = 删除本群备注）"); return "usage"; }
    const a = m[1].toLowerCase();
    const name = m[2].replace(/\s+/g, " ").trim().slice(0, MAX_LABEL);
    const lb = await getLabels(ctx.store, chatId);
    if (name) lb[a] = name; else delete lb[a];
    if (Object.keys(lb).length) await ctx.store.put(labelKey(chatId), lb); else await ctx.store.delete(labelKey(chatId));
    await reply(name ? `本群备注已保存：${name}\n${a}` : `已删除本群备注：\n${a}`);
    return name ? "label" : "unlabel";
  }

  if (p.cmd === "ceshi") {
    const regionNames = REGION_NAMES.filter((n) => p.args.includes(n));
    if (regionNames.length) {
      const chk = checkTeams(await ctx.getTeams(), ctx.now());
      if (!chk.ok) { await reply("现在发不了：" + chk.why); return "test"; }
      for (const n of regionNames) {
        if (chk.regions && chk.regions[n]) await ctx.send(chatId, renderRegion(n, chk.regions[n], await presaleRegionFor(ctx, n)));
        else await reply(n + " 暂时没有数据（看板还没输出大区数据）。");
      }
      return "send-region";
    }
    const only = [...new Set((p.args.match(ADDR_RE) || []).map((a) => a.toLowerCase()))];
    if (only.length) {
      const chk = checkTeams(await ctx.getTeams(), ctx.now());
      if (!chk.ok) { await reply("现在发不了：" + chk.why); return "test"; }
      const lb = await getLabels(ctx.store, chatId);
      const miss = [];
      for (const a of only.slice(0, 20)) {
        if (chk.teams[a]) await ctx.send(chatId, renderTeam(a, chk.teams[a], lb[a], await presaleStateFor(ctx, a))); else miss.push(a);
      }
      if (miss.length) await reply("看板没有这个地址的备注，查不到：\n" + miss.join("\n"));
      return "send";
    }
    const r = await broadcastChat(ctx, chatId);
    if (!r.sent && r.why) await reply("现在发不了：" + r.why);
    return "test";
  }
  return "ignore";
}

/** 给一个群发播报。返回 {sent, skipped, why} */
export async function broadcastChat(ctx, chatId, data) {
  const list = await getSubs(ctx.store, chatId);
  const rlist = await getRegionSubs(ctx.store, chatId);
  if (!list.length && !rlist.length) return { sent: 0, why: "本群还没有播报的地址" };
  const chk = checkTeams(data || await ctx.getTeams(), ctx.now());
  if (!chk.ok) return { sent: 0, why: chk.why };
  let sent = 0, skipped = 0;
  const lb = await getLabels(ctx.store, chatId);
  for (const a of list) {
    const v = chk.teams[a];
    if (!v) { skipped++; continue; } // 备注被删了：先不发，不自动取消
    const ok = await ctx.send(chatId, renderTeam(a, v, lb[a], await presaleStateFor(ctx, a)));
    if (ok !== false) sent++;
  }
  for (const n of rlist) {
    const v = chk.regions && chk.regions[n];
    if (!v) { skipped++; continue; }
    if ((await ctx.send(chatId, renderRegion(n, v, await presaleRegionFor(ctx, n)))) !== false) sent++;
  }
  return { sent, skipped };
}

export const BATCH = 40; // 每次调用最多发 40 条（免费套餐每次最多 50 个外部请求）

/** 整点播报：所有授权过的群，从第 from 条开始发最多 BATCH 条。返回 {sent, skipped, next|null, why?} */
export async function broadcastAll(ctx, from = 0, data) {
  const all = await ctx.store.list({ prefix: "subs:" });
  const jobs = [];
  for (const [k, v] of all) for (const a of v || []) jobs.push([k.slice(5), a]);
  const rall = await ctx.store.list({ prefix: "regions:" });
  for (const [k, v] of rall) for (const n of v || []) jobs.push([k.slice(8), "region:" + n]);
  const labels = new Map();
  if (!jobs.length) return { sent: 0, skipped: 0, next: null };
  const chk = checkTeams(data || await ctx.getTeams(), ctx.now());
  if (!chk.ok) return { sent: 0, skipped: 0, next: null, why: chk.why };
  let sent = 0, skipped = 0, i = from;
  for (; i < jobs.length && sent < BATCH; i++) {
    const [chatId, a] = jobs[i];
    if (a.startsWith("region:")) {
      const n = a.slice(7); const rv = chk.regions && chk.regions[n];
      if (!rv) { skipped++; continue; }
      if ((await ctx.send(chatId, renderRegion(n, rv, await presaleRegionFor(ctx, n)))) !== false) sent++;
      continue;
    }
    const v = chk.teams[a];
    if (!v) { skipped++; continue; } // 备注被删了：先不发，不自动取消
    if (!labels.has(chatId)) labels.set(chatId, await getLabels(ctx.store, chatId));
    if ((await ctx.send(chatId, renderTeam(a, v, labels.get(chatId)[a], await presaleStateFor(ctx, a)))) !== false) sent++;
  }
  return { sent, skipped, next: i < jobs.length ? i : null };
}

// 餐补客服机器人：命令处理（不依赖 Cloudflare，方便单元测试）。
// ctx = { store: {get, put, delete, list}, getData: async () => meal.json, send: async (text) => void, env, now: () => 秒 }
import { assess, assessText, buildIndex, isAddr, norm, short, fmtU, bj, TIER_USABLE } from "./rules.mjs";

export const COMMANDS = [
  ["cha", "查询地址：/cha 地址"],
  ["suo", "标记锁定 / 升档：/suo 地址 备注"],
  ["bx", "报销扣额度：/bx 地址 金额 备注"],
  ["ye", "额度和报销记录：/ye 地址"],
  ["chexiao", "撤销标记（无报销时）：/chexiao 地址"],
  ["jilu", "最近操作记录"],
  ["qunhao", "显示本群 ID"],
  ["help", "使用说明"],
];

const HELP = [
  "餐补核验机器人（第一版）",
  "规则：本人购买 1000U 股东；伞下每满 5 个净可用股东 = 1 档；每档 1000U，现开放 20% = 200U。",
  "净可用股东 = 伞下股东 − 已标记下级社区（整条截断）。标记后这条线归该地址，上级不能再算。",
  "",
  "/cha 地址 — 查询能标几档",
  "/suo 地址 备注 — 标记锁定（伞下增长后再发一次可升档）",
  "/bx 地址 金额 备注 — 报销，扣剩余额度",
  "/ye 地址 — 额度和报销记录",
  "/chexiao 地址 — 撤销标记（已有报销不能撤）",
  "/jilu — 最近 15 条操作",
  "/qunhao — 本群 ID",
].join("\n");

export function parseCommand(text) {
  const m = String(text || "").trim().match(/^\/([a-zA-Z_]+)(?:@\S+)?(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  return { cmd: m[1].toLowerCase(), args: (m[2] || "").trim() };
}

function allowedChats(env) {
  return String((env && env.ALLOWED_CHATS) || "").split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
}

function who(from) {
  if (!from) return "—";
  const n = [from.first_name, from.last_name].filter(Boolean).join(" ");
  return (n || from.username || String(from.id)) + (from.username ? ` @${from.username}` : "");
}

async function loadTags(store) {
  const m = new Map();
  const all = await store.list({ prefix: "tag:" });
  for (const [k, v] of all) m.set(k.slice(4), v);
  return m;
}

async function paidOf(store, addr) {
  const list = (await store.get("pay:" + addr)) || [];
  return { list, sum: Math.round(list.reduce((s, p) => s + (Number(p.amt) || 0), 0) * 100) / 100 };
}

async function addLog(store, entry) {
  const log = (await store.get("log")) || [];
  log.push(entry);
  if (log.length > 500) log.splice(0, log.length - 500);
  await store.put("log", log);
}

function dataLine(data) {
  return data && data.generatedAt ? "数据更新 " + bj(data.generatedAt) : "";
}

/** 处理一条 Telegram update。返回发送的文字（测试用）。 */
export async function handleUpdate(update, ctx) {
  const msg = update && (update.message || update.edited_message);
  if (!msg || !msg.text || update.edited_message) return null;
  const p = parseCommand(msg.text);
  if (!p) return null;
  const chatId = String(msg.chat && msg.chat.id);
  const reply = async (t) => { await ctx.send(t, msg); return t; };

  if (p.cmd === "qunhao") return reply(`本群 ID：${chatId}`);
  if (p.cmd === "help" || p.cmd === "start") return reply(HELP);
  if (!COMMANDS.some(([c]) => c === p.cmd)) return null;
  if (!allowedChats(ctx.env).includes(chatId)) return reply("本群未开通。把 /qunhao 显示的群 ID 发给管理员开通。");

  const { store } = ctx;
  const now = ctx.now ? ctx.now() : Math.floor(Date.now() / 1000);
  const parts = p.args.split(/\s+/).filter(Boolean);
  const addrArg = parts[0];

  if (p.cmd === "jilu") {
    const log = (await store.get("log")) || [];
    if (!log.length) return reply("还没有操作记录。");
    return reply("最近操作：\n" + log.slice(-15).reverse().map((e) =>
      `${bj(e.at)} ${e.byName} ${e.act} ${short(e.addr)}${e.text ? " " + e.text : ""}`).join("\n"));
  }

  if (!isAddr(addrArg)) return reply(`请带上地址，例如 /${p.cmd} 0x1234…（完整 42 位）`);
  const addr = norm(addrArg);

  const data = await ctx.getData();
  if (!data || !data.sh) return reply("数据暂时读取失败，请稍后再试。");
  const idx = buildIndex(data);
  const tags = await loadTags(store);
  const { list: pays, sum: paid } = await paidOf(store, addr);
  const r = assess(idx, addr, tags, { paid });
  const view = { cutText: dataLine(data).replace("数据更新 ", "") };

  if (p.cmd === "cha") return reply(assessText(r, view));

  if (p.cmd === "ye") {
    if (!r.tag) return reply(`${short(addr)} 未标记，没有额度。`);
    const L = [`地址 ${addr}`, `额度 ${r.lockedTiers} 档 × ${fmtU(TIER_USABLE)} = ${fmtU(r.quota)} U · 已报销 ${fmtU(paid)} · 剩余 ${fmtU(r.remaining)}`];
    if (r.tag.history && r.tag.history.length) L.push("标记记录：\n" + r.tag.history.map((h) => `${bj(h.at)} ${h.byName} ${h.from}→${h.to} 档${h.note ? " · " + h.note : ""}`).join("\n"));
    L.push(pays.length ? "报销记录：\n" + pays.map((x) => `${bj(x.at)} ${fmtU(x.amt)} U · ${x.byName}${x.note ? " · " + x.note : ""}`).join("\n") : "暂无报销。");
    return reply(L.join("\n"));
  }

  if (p.cmd === "suo") {
    if (!r.isShareholder) return reply(assessText(r, view));
    if (r.isRoot) return reply("根地址不参与餐补，不能标记。");
    const force = parts.includes("确认");
    const note = parts.slice(1).filter((x) => x !== "确认").join(" ");
    if (r.canLockTiers <= 0) return reply(assessText(r, view) + "\n\n没有可新增的档，未改动。");
    if (r.warn && !force) return reply(assessText(r, view) + `\n\n有单线集中提示。确认仍要标记请发：/suo ${addr} 确认${note ? " " + note : ""}`);
    const from = r.lockedTiers, to = r.tiers;
    const h = { at: now, by: msg.from && msg.from.id, byName: who(msg.from), from, to, members: r.members.length, note };
    const tag = r.tag
      ? { ...r.tag, tiers: to, members: r.members.length, history: [...(r.tag.history || []), h] }
      : { tiers: to, members: r.members.length, at: now, by: h.by, byName: h.byName, note, chat: chatId, history: [h] };
    await store.put("tag:" + addr, tag);
    await addLog(store, { at: now, byName: h.byName, act: from ? `升档 ${from}→${to}` : `标记 ${to} 档`, addr, text: note });
    const quota = to * TIER_USABLE;
    return reply(`✅ 已${from ? "升档" : "标记"} ${addr}\n${from ? `${from} 档 → ` : ""}${to} 档（净可用股东 ${r.members.length} 个）\n额度 ${fmtU(quota)} U · 已报销 ${fmtU(paid)} · 剩余 ${fmtU(Math.max(0, quota - paid))}\n这条线伞下从现在起归该地址，上级不能再算。`);
  }

  if (p.cmd === "chexiao") {
    if (!r.tag) return reply(`${short(addr)} 没有标记。`);
    if (pays.length) return reply(`${short(addr)} 已有 ${pays.length} 笔报销（${fmtU(paid)} U），不能撤销。`);
    await store.delete("tag:" + addr);
    await addLog(store, { at: now, byName: who(msg.from), act: `撤销标记（原 ${r.lockedTiers} 档）`, addr, text: parts.slice(1).join(" ") });
    return reply(`已撤销 ${addr} 的标记（原 ${r.lockedTiers} 档）。`);
  }

  if (p.cmd === "bx") {
    if (!r.tag) return reply(`${short(addr)} 未标记，不能报销。先 /cha 再 /suo。`);
    const amt = Number(parts[1]);
    if (!(amt > 0) || !/^\d+(\.\d{1,2})?$/.test(parts[1] || "")) return reply(`金额不对。格式：/bx ${short(addr)} 150 备注`);
    if (amt > r.remaining + 1e-9) return reply(`超出剩余额度：剩余 ${fmtU(r.remaining)} U，本次 ${fmtU(amt)} U。`);
    const note = parts.slice(2).join(" ");
    const rec = { at: now, amt, note, by: msg.from && msg.from.id, byName: who(msg.from), chat: chatId };
    await store.put("pay:" + addr, [...pays, rec]);
    await addLog(store, { at: now, byName: rec.byName, act: `报销 ${fmtU(amt)} U`, addr, text: note });
    return reply(`✅ 已报销 ${fmtU(amt)} U · ${addr}\n额度 ${fmtU(r.quota)} · 已报销 ${fmtU(paid + amt)} · 剩余 ${fmtU(Math.round((r.remaining - amt) * 100) / 100)}`);
  }
  return null;
}

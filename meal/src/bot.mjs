// 餐补客服查询机器人：命令处理（不依赖 Cloudflare，方便单元测试）。
// ctx = { store: {get, put, delete, list}, getData: async () => meal.json, send: async (text, msg) => void, env, now: () => 秒 }
// 存储：tag:<地址> = {tiers 报销时锁定的档数, at, byName}；pay:<地址> = [{date, amt, note, at, byName}]
import { assess, buildIndex, isAddr, norm, short, fmtU, bj, PER_TIER, TIER_TOTAL, TIER_USABLE } from "./rules.mjs";

export const COMMANDS = [
  ["cha", "查询地址：/cha 地址"],
  ["bx", "录入已报销：/bx 地址 金额 日期 备注"],
  ["chehui", "撤回该地址最后一笔报销：/chehui 地址"],
  ["qunhao", "显示本群 ID"],
  ["help", "使用说明"],
];

const HELP = [
  "餐补查询机器人",
  "/cha 地址 — 查询是否合格、去重购买股东、额度、已报销记录",
  "/bx 地址 金额 日期 备注 — 录入已报销金额，从可用额度里扣（日期如 2026-12-05 或 12-05，不写就是今天）",
  "/chehui 地址 — 录错时撤回该地址最后一笔报销",
  "",
  `规则：本人购买 1000U 股东；伞下去重购买股东每满 ${PER_TIER} 个 = 1 档，每档 ${fmtU(TIER_TOTAL)} U 业绩，开放 20% = ${fmtU(TIER_USABLE)} U 可用。`,
  "去重：下级地址已有报销时，它整条伞下不再算给上级。",
].join("\n");

export function parseCommand(text) {
  const m = String(text || "").trim().match(/^\/([a-zA-Z_]+)(?:@\S+)?(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  return { cmd: m[1].toLowerCase(), args: (m[2] || "").trim() };
}

const allowedChats = (env) => String((env && env.ALLOWED_CHATS) || "").split(/[,\s]+/).filter(Boolean);
const who = (f) => (f ? [f.first_name, f.last_name].filter(Boolean).join(" ") || f.username || String(f.id) : "—");
const todayBj = (sec) => bj(sec).slice(0, 10);

/** 日期：2026-12-05 / 2026.12.5 / 12-05 / 12/5 / 12月5日 / 12月5号。返回 YYYY-MM-DD 或 null。 */
export function parseDate(s, nowSec) {
  const t = String(s || "").trim();
  let y, mo, d, m;
  if ((m = t.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})[日号]?$/))) [y, mo, d] = [+m[1], +m[2], +m[3]];
  else if ((m = t.match(/^(\d{1,2})[-/.月](\d{1,2})[日号]?$/))) { y = +todayBj(nowSec).slice(0, 4); [mo, d] = [+m[1], +m[2]]; }
  else return null;
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const iso = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  return new Date(iso + "T00:00:00Z").toISOString().slice(0, 10) === iso ? iso : null;
}

async function loadTags(store) {
  const m = new Map();
  for (const [k, v] of await store.list({ prefix: "tag:" })) m.set(k.slice(4), v);
  return m;
}

function report(r, pays, data, allPays) {
  const L = ["地址 " + r.addr];
  if (!r.isShareholder) {
    L.push("❌ 不合格：本人没有购买 1000U 股东");
  } else if (r.isRoot) {
    L.push("❌ 根地址不参与餐补");
  } else {
    const ok = r.effTiers > 0;
    L.push(ok ? `✅ 合格：${r.effTiers} 档` : `❌ 不合格：去重购买股东不足 ${PER_TIER} 个，还差 ${PER_TIER - (r.members.length % PER_TIER)} 个`);
    L.push(`去重购买股东：${r.members.length} 个（${fmtU(r.members.length * 1000)} U）`);
    if (r.cut.length) {
      const n = r.cut.reduce((s, c) => s + c.count, 0);
      L.push(`已扣除下级已报销地址 ${r.cut.length} 个，共 ${n} 个股东：`);
      for (const c of r.cut.slice(0, 20)) {
        const ps = (allPays && allPays.get(c.addr)) || [];
        L.push(`· ${c.addr}\n  ${c.count} 个股东 · 已报销 ${fmtU(ps.reduce((s, x) => s + (Number(x.amt) || 0), 0))} U（${ps.map((x) => `${x.date} ${fmtU(x.amt)}U`).join("、") || "—"}）`);
      }
      if (r.cut.length > 20) L.push(`… 另有 ${r.cut.length - 20} 个`);
    }
    if (r.effTiers > r.tiers) L.push(`（报销时已锁定 ${r.lockedTiers} 档，不收回）`);
    L.push(`考核额度：${r.effTiers} 档（${fmtU(r.effTiers * TIER_TOTAL)} U 业绩）× 20% = ${fmtU(r.quota)} U`);
    L.push(`已报销：${fmtU(r.paid)} U　剩余可用：${fmtU(r.remaining)} U${r.paid > r.quota ? "　⚠️ 已超额 " + fmtU(r.paid - r.quota) + " U" : ""}`);
  }
  if (pays.length) L.push("报销记录：\n" + pays.map((p) => `${p.date}　${fmtU(p.amt)} U${p.note ? "　" + p.note : ""}`).join("\n"));
  else if (r.isShareholder && !r.isRoot) L.push("报销记录：无");
  if (data && data.generatedAt) L.push("链上数据更新 " + bj(data.generatedAt));
  return L.join("\n");
}

/** 处理一条 Telegram update，返回发送的文字（测试用）。 */
export async function handleUpdate(update, ctx) {
  const msg = update && update.message;
  if (!msg || !msg.text) return null;
  // 不接受私聊：私聊里发任何内容都不回复
  if (!msg.chat || msg.chat.type === "private") return null;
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
  if (!isAddr(parts[0])) return reply(`请带上完整地址，例如 /${p.cmd} 0x…（42 位）`);
  const addr = norm(parts[0]);

  const data = await ctx.getData();
  if (!data || !data.sh) return reply("链上数据暂时读取失败，请稍后再试。");
  const idx = buildIndex(data);
  const tags = await loadTags(store);
  const allPays = new Map();
  for (const [k, v] of await store.list({ prefix: "pay:" })) allPays.set(k.slice(4), v);
  const pays = allPays.get(addr) || [];
  const sum = (list) => Math.round(list.reduce((s, x) => s + (Number(x.amt) || 0), 0) * 100) / 100;
  let r = assess(idx, addr, tags, { paid: sum(pays) });

  if (p.cmd === "cha") return reply(report(r, pays, data, allPays));

  if (p.cmd === "bx") {
    if (!r.isShareholder || r.isRoot || r.effTiers <= 0) return reply("不能录入报销：\n" + report(r, pays, data, allPays));
    const amtS = parts[1] || "";
    const amt = Number(amtS);
    if (!/^\d+(\.\d{1,2})?$/.test(amtS) || !(amt > 0)) return reply(`金额不对。格式：/bx 地址 150 12-05 备注`);
    let date = todayBj(now), rest = parts.slice(2);
    if (rest.length) { const d = parseDate(rest[0], now); if (d) { date = d; rest = rest.slice(1); } }
    if (amt > r.remaining + 1e-9) return reply(`超出剩余可用额度：剩余 ${fmtU(r.remaining)} U，本次 ${fmtU(amt)} U，未录入。\n\n` + report(r, pays, data, allPays));
    const list = [...pays, { date, amt, note: rest.join(" "), at: now, byName: who(msg.from) }];
    await store.put("pay:" + addr, list);
    allPays.set(addr, list);
    // 第一次报销时锁定这条线和当前档数；之后档数只增不减
    await store.put("tag:" + addr, { ...(r.tag || { at: now, byName: who(msg.from) }), tiers: r.effTiers });
    tags.set(addr, { tiers: r.effTiers });
    r = assess(idx, addr, tags, { paid: sum(list) });
    return reply(`✅ 已录入：${date} 报销 ${fmtU(amt)} U\n\n` + report(r, list, data, allPays));
  }

  if (p.cmd === "chehui") {
    if (!pays.length) return reply(`${short(addr)} 没有报销记录。`);
    const last = pays[pays.length - 1];
    const list = pays.slice(0, -1);
    if (list.length) await store.put("pay:" + addr, list);
    else { await store.delete("pay:" + addr); await store.delete("tag:" + addr); tags.delete(addr); }
    r = assess(idx, addr, tags, { paid: sum(list) });
    return reply(`已撤回：${last.date} 报销 ${fmtU(last.amt)} U\n\n` + report(r, list, data, allPays));
  }
  return null;
}

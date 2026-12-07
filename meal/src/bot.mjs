// 餐补客服查询机器人：命令处理（不依赖 Cloudflare，方便单元测试）。
// ctx = { store: {get, put, delete, list}, getData, send(text, msg), env, now() 秒, botUsername() }
// 存储：tag:<地址> = {name, tiers, at, byName, history}；pay:<地址> = [{date, amt, note, at, byName}]
import { assess, ledger, buildIndex, isAddr, norm, fmtU, bj, r2, PER_TIER, TIER_TOTAL, TIER_USABLE } from "./rules.mjs";
import { LEVEL1 } from "./level1.mjs";

export const COMMANDS = [
  ["cha", "查询：/cha 地址"],
  ["yiji", "所有一级的额度汇总"],
  ["bz", "备注 / 命名：/bz 地址 名称，多个一行一个"],
  ["bx", "录入已报销：/bx 地址 金额 日期 备注"],
  ["chehui", "撤回最后一笔报销：/chehui 地址"],
  ["scbz", "删除备注（无报销、无下级备注时）：/scbz 地址"],
  ["help", "使用说明"],
];
const ALL = new Set([...COMMANDS.map(([c]) => c), "qunhao", "start"]);

const HELP = [
  "餐补查询机器人",
  "@机器人 地址 名称（或 /bz 地址 名称）— 一级：起社区名；其他地址：备注下级（必须在一级伞下）。再发一次可改名 / 升档。",
  "  多个地址一次发：每行一个「地址 名称」。",
  "/yiji — 一级合计：总额度、全线已报销、全线剩余",
  "/cha 地址 — 是否合格、去重购买股东、额度、报销记录、所属一级额度",
  "/bx 地址 金额 日期 备注 — 录入已报销（日期如 12-05，不写为今天），从该地址可用额度扣",
  "/chehui 地址 — 撤回该地址最后一笔报销",
  "/scbz 地址 — 删除备注（没有报销、没有下级备注时）；一级是删社区名",
  "",
  `规则：每满 ${PER_TIER} 个去重购买股东（${fmtU(TIER_TOTAL)} U）= 1 档，开放 20% = ${fmtU(TIER_USABLE)} U。`,
  `下级备注：本人购买 1000U 股东，伞下去重满 ${PER_TIER} 个；额度从上级里扣，最终归属一级。`,
].join("\n");

export function parseCommand(text, botUsername) {
  const s = String(text || "").trim();
  const m = s.match(/^\/([a-zA-Z_]+)(?:@(\S+))?(?:\s+([\s\S]*))?$/);
  if (m) {
    if (m[2] && botUsername && m[2].toLowerCase() !== botUsername.toLowerCase()) return null;
    return { cmd: m[1].toLowerCase(), args: (m[3] || "").trim() };
  }
  // @机器人 0x地址 名称（@ 可在任意位置）
  if (botUsername) {
    const at = new RegExp("@" + botUsername.replace(/[^A-Za-z0-9_]/g, "") + "\\b", "i");
    if (at.test(s)) return { cmd: "bz", args: s.replace(at, " ").replace(/[ \t]+/g, " ").trim() };
  }
  return null;
}

/** 日期：2026-12-05 / 2026.12.5 / 12-05 / 12/5 / 12月5日。返回 YYYY-MM-DD 或 null。 */
export function parseDate(s, nowSec) {
  const t = String(s || "").trim();
  let y, mo, d, m;
  if ((m = t.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})[日号]?$/))) [y, mo, d] = [+m[1], +m[2], +m[3]];
  else if ((m = t.match(/^(\d{1,2})[-/.月](\d{1,2})[日号]?$/))) { y = +bj(nowSec).slice(0, 4); [mo, d] = [+m[1], +m[2]]; }
  else return null;
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const iso = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  return new Date(iso + "T00:00:00Z").toISOString().slice(0, 10) === iso ? iso : null;
}

const allowedChats = (env) => String((env && env.ALLOWED_CHATS) || "").split(/[,\s]+/).filter(Boolean);
const who = (f) => (f ? [f.first_name, f.last_name].filter(Boolean).join(" ") || f.username || String(f.id) : "—");

async function loadAll(store, prefix) {
  const m = new Map();
  for (const [k, v] of await store.list({ prefix })) m.set(k.slice(prefix.length), v);
  return m;
}

const nameOf = (tags, a) => (tags.get(a) && tags.get(a).name) || "";
// 一级地址和名字群里不显示
const label = (r, tags, a) => (r.ledger.get(a) && r.ledger.get(a).isL1
  ? (r.names && r.names.get(a) ? `${r.names.get(a)}（一级）` : "一级")
  : `${nameOf(tags, a) || "未命名"} ${a}`);

/** 「0x地址 名称」可多行 / 多个：每遇到一个地址开始新的一条，后面的文字是名称。 */
export function parseEntries(args) {
  const out = [];
  for (const line of String(args || "").split(/\n+/)) {
    for (const tok of line.trim().split(/\s+/).filter(Boolean)) {
      if (isAddr(tok)) out.push({ addr: norm(tok), name: [] });
      else if (out.length) out[out.length - 1].name.push(tok);
    }
    if (out.length) out[out.length - 1].name.push("\n");
  }
  return out.map((e) => ({ addr: e.addr, name: e.name.join(" ").split("\n")[0].trim().slice(0, 40) }));
}

function report(r, tags, pays, data) {
  const L = ["地址 " + r.addr];
  if (r.isRoot) { L.push("❌ 根地址不参与餐补"); return L.join("\n"); }
  if (r.isL1) {
    const e = r.ledger.get(r.addr);
    L.push((r.names && r.names.get(r.addr) ? `一级：${r.names.get(r.addr)}` : "一级") + (r.isShareholder ? "" : "（本人没有购买股东）"));
    L.push(shLine(r));
    pushCut(L, r, tags);
    L.push(`总额度：${e.tiers} 档（${fmtU(e.tiers * TIER_TOTAL)} U 业绩）× 20% = ${fmtU(e.total)} U`);
    if (e.allocated) L.push(`分给下级备注：${fmtU(e.allocated)} U`);
    L.push(`一级本身已报销：${fmtU(e.ownPaid)} U　一级本身可用：${fmtU(Math.max(0, e.available))} U${e.available < 0 ? "　⚠️ 超额 " + fmtU(-e.available) + " U" : ""}`);
    L.push(`全线已报销 ${fmtU(e.linePaid)} U · 全线剩余 ${fmtU(e.lineRemaining)} U`);
    pushPays(L, pays, r.addr);
  } else {
    if (r.tag) L.push(`备注：${r.tag.name || "未命名"} · 下级（上级 ${label(r, tags, r.parent)}）`);
    if (!r.isShareholder) L.push("❌ 不合格：本人没有购买 1000U 股东");
    else if (!r.top) L.push("❌ 不在任何一级伞下");
    else {
      if (r.tag) L.push(`✅ 已备注 ${r.lockedTiers} 档`);
      else L.push(r.qualified ? "✅ 合格（还未备注）" : `❌ 不合格：本地址自己的购买股东 ${r.members} 个，不足 ${PER_TIER} 个`);
      L.push(shLine(r));
      pushCut(L, r, tags);
      if (r.tag) {
        const e = r.ledger.get(r.addr);
        L.push(`额度：${e.tiers} 档（${fmtU(e.tiers * TIER_TOTAL)} U 业绩）× 20% = ${fmtU(e.total)} U`);
        if (e.allocated) L.push(`分给下级备注：${fmtU(e.allocated)} U`);
        L.push(`本地址已报销：${fmtU(e.ownPaid)} U　本地址可用：${fmtU(Math.max(0, e.available))} U${e.available < 0 ? "　⚠️ 超额 " + fmtU(-e.available) + " U" : ""}`);
        pushPays(L, pays, r.addr);
      }
      if (r.canAddTiers > 0) {
        const from = `，从上级 ${label(r, tags, r.parent)} 扣`;
        L.push(r.tag ? `⬆️ 可升 ${r.canAddTiers} 档（+${fmtU(r.canAddTiers * TIER_USABLE)} U${from}），再备注一次即可`
                     : `可备注 ${r.canAddTiers} 档 = ${fmtU(r.canAddTiers * TIER_USABLE)} U${from}。发送：/bz ${r.addr} 名称`);
      }
      if (r.blockedByParent) L.push(`⚠️ 上级 ${label(r, tags, r.parent)} 可用额度只剩 ${fmtU(Math.max(0, r.parentAvail))} U，不够分出更多档`);
      const t = r.ledger.get(r.top);
      L.push(`所属一级：${r.names && r.names.get(r.top) ? r.names.get(r.top) + " · " : ""}总额度 ${fmtU(t.total)} U · 分给下级 ${fmtU(t.allocated)} U · 全线已报销 ${fmtU(t.linePaid)} U · 全线剩余 ${fmtU(t.lineRemaining)} U`);
    }
  }
  if (data && data.generatedAt) L.push("链上数据更新 " + bj(data.generatedAt));
  return L.join("\n");
}

// 伞下购买股东（不含本人、不含看板其他一级那条线）；有客服备注的下级时再拆开
function shLine(r) {
  const sub = r.pool - r.members;
  return sub > 0 ? `伞下购买股东 ${r.pool} 个，其中已备注下级 ${sub} 个，本地址自己 ${r.members} 个` : `伞下购买股东 ${r.pool} 个`;
}

function pushCut(L, r, tags) {
  if (r.cutL1.length) L.push(`伞下另有看板一级 ${r.cutL1.length} 个（共 ${r.cutL1.reduce((s, c) => s + c.count, 0)} 个股东），单独算额度，不计入本地址`);
  if (!r.cutTags.length) return;
  L.push(`客服已备注下级 ${r.cutTags.length} 个，共 ${r.cutTags.reduce((s, c) => s + c.count, 0)} 个股东：`);
  for (const c of r.cutTags.slice(0, 20)) {
    const e = r.ledger.get(c.addr);
    L.push(`· ${label(r, tags, c.addr)}\n  ${c.count} 个股东 · ${e.tiers} 档 ${fmtU(e.total)} U · 全线已报销 ${fmtU(e.linePaid)} U`);
  }
  if (r.cutTags.length > 20) L.push(`… 另有 ${r.cutTags.length - 20} 个`);
}

function pushPays(L, pays, a) {
  const list = pays.get(a) || [];
  L.push(list.length ? "报销记录：\n" + list.map((p) => `${p.date}　${fmtU(p.amt)} U${p.note ? "　" + p.note : ""}`).join("\n") : "报销记录：无");
}

/** 处理一条 Telegram update，返回发送的文字（测试用）。 */
export async function handleUpdate(update, ctx) {
  const msg = update && update.message;
  if (!msg || !msg.text) return null;
  if (!msg.chat || msg.chat.type === "private") return null; // 不接受私聊
  const p = parseCommand(msg.text, ctx.botUsername ? await ctx.botUsername() : null);
  if (!p || !ALL.has(p.cmd)) return null;
  const chatId = String(msg.chat.id);
  const reply = async (t) => { await ctx.send(t, msg); return t; };

  if (p.cmd === "qunhao") return reply(`本群 ID：${chatId}`);
  if (!allowedChats(ctx.env).includes(chatId)) return reply("本群未开通。把 /qunhao 显示的群 ID 发给管理员开通。");
  if (p.cmd === "help" || p.cmd === "start") return reply(HELP);

  const { store } = ctx;
  const now = ctx.now ? ctx.now() : Math.floor(Date.now() / 1000);
  if (p.cmd === "yiji") {
    const data = await ctx.getData();
    if (!data || !data.sh) return reply("链上数据暂时读取失败，请稍后再试。");
    const idx = buildIndex(data, ctx.level1 || LEVEL1, { l1NeedShareholder: !(ctx.env && ctx.env.L1_NO_SHAREHOLDER === "1") });
    const tags = await loadAll(store, "tag:");
    const L = ledger(idx, tags, await loadAll(store, "pay:"));
    const tops = [...L.values()].filter((e) => e.isL1);
    const sum = (k) => r2(tops.reduce((s, e) => s + e[k], 0));
    const n = tops.filter((e) => e.total > 0).length;
    const subs = [...L.values()].filter((e) => !e.isL1).length;
    const names = await loadAll(store, "l1name:");
    const named = tops.filter((e) => names.has(e.addr)).sort((a, b) => b.total - a.total)
      .map((e) => `· ${names.get(e.addr).name}：${e.tiers} 档 · 总额度 ${fmtU(e.total)} U · 分给下级 ${fmtU(e.allocated)} U · 全线已报销 ${fmtU(e.linePaid)} U · 全线剩余 ${fmtU(e.lineRemaining)} U`);
    return reply([
      ...(named.length ? ["已命名的一级：", ...named, ""] : []),
      `一级 ${tops.length} 个，其中有额度 ${n} 个`,
      `总额度 ${fmtU(sum("total"))} U · 分给下级备注 ${fmtU(sum("allocated"))} U（${subs} 个下级备注）`,
      `全线已报销 ${fmtU(sum("linePaid"))} U · 全线剩余 ${fmtU(sum("lineRemaining"))} U`,
      data.generatedAt ? "链上数据更新 " + bj(data.generatedAt) : "",
    ].filter(Boolean).join("\n"));
  }

  const data = await ctx.getData();
  if (!data || !data.sh) return reply("链上数据暂时读取失败，请稍后再试。");
  const idx = buildIndex(data, ctx.level1 || LEVEL1, { l1NeedShareholder: !(ctx.env && ctx.env.L1_NO_SHAREHOLDER === "1") });
  const tags = await loadAll(store, "tag:");
  const pays = await loadAll(store, "pay:");
  const names = await loadAll(store, "l1name:");
  const nm = new Map([...names].map(([a, v]) => [a, v.name]));
  const A = (a) => { const r = assess(idx, a, tags, pays); r.names = nm; return r; };
  const view = (a) => report(A(a), tags, pays, data);

  if (p.cmd === "bz") {
    const entries = parseEntries(p.args);
    if (!entries.length) return reply("格式：@机器人 0x地址 名称（多个地址一行一个）");
    const by = who(msg.from);
    const doBz = async ({ addr, name }) => {
      const r = A(addr);
      const s6 = addr.slice(0, 6) + "…" + addr.slice(-4);
      const fail = (why) => ({ line: `❌ ${s6} ${name}：${why}`, full: `未备注：${why}\n\n` + view(addr) });
      if (r.isL1) {
        if (!name) return fail("请写社区名");
        const old = names.get(addr);
        if (old && old.name === name) return fail("名字没有变化");
        const rec = { ...(old || { at: now, byName: by }), name, history: [...((old && old.history) || []), { at: now, byName: by, name }] };
        await store.put("l1name:" + addr, rec);
        names.set(addr, rec); nm.set(addr, name);
        const e = r.ledger.get(addr);
        const what = old ? `一级改名为「${name}」` : `一级已命名「${name}」`;
        return { line: `✅ ${s6} ${what} · 额度 ${fmtU(e.total)} U${r.isShareholder ? "" : "（本人非股东）"}`, full: `✅ ${what}\n\n` + view(addr) };
      }
      if (r.isRoot) return fail("根地址不参与餐补");
      if (!r.isShareholder) return fail("本人没有购买 1000U 股东");
      if (!r.top) return fail("不在任何一级伞下");
      if (!r.tag && !name) return fail("请在地址后面写名称");
      if (!r.tag && !r.qualified) return fail(`不合格，本地址自己的购买股东 ${r.members} 个，不足 ${PER_TIER} 个`);
      if (!r.tag && r.canAddTiers <= 0) return fail("上级可用额度不够分 1 档");
      const old = r.tag;
      const tiers = (old ? old.tiers : 0) + r.canAddTiers;
      const h = { at: now, byName: by, from: old ? old.tiers : 0, to: tiers, name: name || (old && old.name) || "" };
      if (old && !r.canAddTiers && (!name || name === old.name)) return fail("没有变化（没有可升的档）");
      const tag = { ...(old || { at: now, byName: by }), name: h.name, tiers, history: [...((old && old.history) || []), h] };
      await store.put("tag:" + addr, tag);
      tags.set(addr, tag);
      const what = !old ? `已备注下级「${h.name}」${tiers} 档` : r.canAddTiers ? `「${h.name}」已升档 ${h.from} → ${tiers} 档` : `下级已改名为「${h.name}」`;
      return { line: `✅ ${s6} ${what}`, full: `✅ ${what}\n\n` + view(addr) };
    };
    if (entries.length === 1) return reply((await doBz(entries[0])).full);
    const lines = [];
    for (const e of entries.slice(0, 50)) lines.push((await doBz(e)).line);
    return reply(`批量备注 ${Math.min(entries.length, 50)} 个：\n` + lines.join("\n") + (entries.length > 50 ? "\n一次最多 50 个，其余未处理" : ""));
  }

  const parts = p.args.split(/\s+/).filter(Boolean);
  const ai = parts.findIndex(isAddr);
  if (ai < 0) return reply(`请带上完整地址，例如 /${p.cmd} 0x…（42 位）`);
  const addr = norm(parts[ai]);
  const rest = parts.filter((_, i) => i !== ai);
  const r = A(addr);

  if (p.cmd === "cha") return reply(view(addr));

  if (p.cmd === "scbz") {
    if (r.isL1) {
      if (!names.has(addr)) return reply("这个一级没有社区名。");
      await store.delete("l1name:" + addr);
      nm.delete(addr);
      return reply(`已删除一级社区名「${names.get(addr).name}」（额度不变）。\n\n` + view(addr));
    }
    if (!r.tag) return reply("这个地址没有群里的备注。");
    const e = r.ledger.get(addr);
    if ((pays.get(addr) || []).length) return reply("已有报销记录，不能删除备注。");
    if (e.children.length) return reply(`下面还有 ${e.children.length} 个下级备注，不能删除。`);
    await store.delete("tag:" + addr);
    tags.delete(addr);
    return reply(`已删除备注「${r.tag.name || ""}」（原 ${r.tag.tiers} 档）。\n\n` + view(addr));
  }

  if (p.cmd === "bx") {
    if (!r.tag && !r.isL1) return reply("这个地址还没有备注，不能录入报销。先 @机器人 地址 名称 备注。\n\n" + view(addr));
    const amtS = rest[0] || "";
    const amt = Number(amtS);
    if (!/^\d+(\.\d{1,2})?$/.test(amtS) || !(amt > 0)) return reply("金额不对。格式：/bx 地址 150 12-05 备注");
    let date = bj(now).slice(0, 10), more = rest.slice(1);
    if (more.length) { const d = parseDate(more[0], now); if (d) { date = d; more = more.slice(1); } }
    const avail = r.ledger.get(addr).available;
    if (amt > avail + 1e-9) return reply(`超出本地址可用额度：可用 ${fmtU(Math.max(0, avail))} U，本次 ${fmtU(amt)} U，未录入。\n\n` + view(addr));
    const list = [...(pays.get(addr) || []), { date, amt: r2(amt), note: more.join(" "), at: now, byName: who(msg.from) }];
    await store.put("pay:" + addr, list);
    pays.set(addr, list);
    return reply(`✅ 已录入：${date} 报销 ${fmtU(amt)} U\n\n` + view(addr));
  }

  if (p.cmd === "chehui") {
    const list = pays.get(addr) || [];
    if (!list.length) return reply("这个地址没有报销记录。");
    const last = list[list.length - 1];
    const left = list.slice(0, -1);
    if (left.length) { await store.put("pay:" + addr, left); pays.set(addr, left); }
    else { await store.delete("pay:" + addr); pays.delete(addr); }
    return reply(`已撤回：${last.date} 报销 ${fmtU(last.amt)} U\n\n` + view(addr));
  }
  return null;
}

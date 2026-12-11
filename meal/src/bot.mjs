// 餐补客服查询机器人：命令处理（不依赖 Cloudflare，方便单元测试）。
// ctx = { store: {get, put, delete, list}, getData, send(text, msg), env, now() 秒, botUsername() }
// 存储：tag:<地址> = {name, tiers, at, byName, history}；pay:<地址> = [{date, amt, note, at, byName}]
// 这些存储格式不变；计算口径改动不会改写、清空已有的备注、报销和升档历史。
import { assess, ledger, buildIndex, diagLines, isAddr, norm, fmtU, bj, r2, PER_TIER, TIER_TOTAL, TIER_USABLE } from "./rules.mjs";
import { LEVEL1, EXTRA } from "./level1.mjs";

export const MSG_LIMIT = 4000; // Telegram 单条上限
const PAGE_BUDGET = 3700; // 分页时每页正文上限，留出页眉页脚

export const COMMANDS = [
  ["cha", "查询：/cha 地址"],
  ["yiji", "一级额度汇总；/yiji 1 起分页看社区明细"],
  ["bz", "添加备注：/bz 地址 名称（或 @机器人 地址 名称）"],
  ["bx", "录入已报销：/bx 地址 金额 日期 备注"],
  ["chehui", "撤回最后一笔报销：/chehui 地址"],
  ["scbz", "删除备注（无报销、无下级备注时）：/scbz 地址"],
  ["help", "使用说明"],
];
const ALL = new Set([...COMMANDS.map(([c]) => c), "qunhao", "start"]);

const HELP = [
  "餐补查询机器人",
  "@机器人 地址 名称（或 /bz 地址 名称）— 备注社区（必须在看板一级伞下）。再发一次可改名 / 升档。",
  "/yiji — 一级合计：总额度、社区划拨、全线已报销、全线剩余",
  "/yiji 1、/yiji 2 … — 分页看每个一级下面的社区树",
  "/cha 地址 — 是否股东、人数、档数、额度、报销记录、下级社区、所属一级",
  "/bx 地址 金额 日期 备注 — 录入已报销（日期如 12-05，不写为今天），从该地址可用额度扣",
  "/chehui 地址 — 撤回该地址最后一笔报销",
  "/scbz 地址 — 删除备注（没有报销、没有下级备注时）",
  "",
  `规则：每满 ${PER_TIER} 个购买股东（${fmtU(TIER_TOTAL)} U）= 1 档，开放 20% = ${fmtU(TIER_USABLE)} U。`,
  `一级额度按整条线算；社区：本人是股东，自身归属（不含本人、扣掉已备注下级社区整条）满 ${PER_TIER} 个 = 1 档，额度从最近上级里划拨。`,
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
    if (at.test(s)) return { cmd: "bz", args: s.replace(at, " ").replace(/\s+/g, " ").trim() };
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
// 12-09 用户要求：一级 / 独立额度也显示名字（看板备注）和地址
let NAMES = new Map();
const l1Label = (a) => (NAMES.get(a) ? `「${NAMES.get(a)}」${a}` : a);
const labelL = (L, tags, a) => (L.get(a) && L.get(a).isL1 ? (L.get(a).isExt ? "独立额度 " : "一级 ") + l1Label(a) : `${nameOf(tags, a) || "未命名"} ${a}`);
const label = (r, tags, a) => labelL(r.ledger, tags, a);
const rest5 = (n) => n % PER_TIER;

// 每次查询都写明在谁伞下
function pushLine(L, r) {
  const ln = r.line || {};
  if (!ln.l1 && !ln.ext) { if (!r.isRoot) L.push(r.isL1 && !r.isExt ? "上面没有其他一级" : "所在伞下：不在任何一级伞下"); return; }
  const parts = [];
  if (ln.l1) parts.push(`一级 ${l1Label(ln.l1)}`);
  if (ln.ext) parts.push(`独立额度 ${l1Label(ln.ext)}`);
  L.push((r.isL1 && !r.isExt ? "上级一级：" : "所在伞下：") + parts.join(" › "));
  if (r.isExt && ln.l1) L.push("（独立额度：这条线的股东已从该一级的额度里扣出）");
}

/** 一个社区在树里的一行：名称、地址、档数、额度、自己已报销、下级已划拨、全线已报销、全线剩余。 */
function nodeLine(Lg, tags, a) {
  const e = Lg.get(a);
  const warn = e.anomalies.length ? " ⚠️" : "";
  return `${nameOf(tags, a) || "未命名"} ${a}\n  ${e.tiers} 档 ${fmtU(e.total)} U · 自报 ${fmtU(e.ownPaid)} U · 下级划拨 ${fmtU(e.allocated)} U · 全线报 ${fmtU(e.linePaid)} U · 全线剩 ${fmtU(e.lineRemaining)} U${warn}`;
}

/** a 下面的社区树（不含 a 本人），按层缩进。返回行数组，每个社区一项。 */
export function treeLines(Lg, tags, a) {
  const out = [];
  const stack = [...(Lg.get(a) ? Lg.get(a).children : [])].reverse().map((c) => [c, 0]);
  const seen = new Set([a]);
  while (stack.length) {
    const [c, d] = stack.pop();
    if (seen.has(c)) continue;
    seen.add(c);
    const pad = "  ".repeat(d);
    out.push(pad + "· " + nodeLine(Lg, tags, c).replace(/\n {2}/g, "\n  " + pad));
    for (const k of [...Lg.get(c).children].reverse()) stack.push([k, d + 1]);
  }
  return out;
}

/** 把一组行塞进剩余字数；塞不下的给出提示。 */
function pushLimited(L, lines, budget, more) {
  let used = 0, n = 0;
  for (const s of lines) {
    if (used + s.length + 1 > budget) break;
    L.push(s); used += s.length + 1; n++;
  }
  if (n < lines.length) L.push(`… 另有 ${lines.length - n} 个${more}`);
}

function pushCounts(L, r) {
  L.push(`人数：伞下原始 ${r.pool} 个股东（不含本人${r.isL1 ? "和其他一级" : ""}）· 下级社区占用 ${r.occupied} 个 · 自身归属 ${r.members} 个`);
  L.push(`自身完整档位：${r.selfTiers} 档（自身归属每满 ${PER_TIER} 个 1 档${rest5(r.members) ? `，余 ${rest5(r.members)} 个不算档` : ""}）`);
}

function pushAnomalies(L, e) {
  for (const s of (e && e.anomalies) || []) L.push("⚠️ " + s);
}

function report(r, tags, pays, data) {
  const L = ["地址 " + r.addr];
  if (r.isRoot) { L.push("❌ 根地址不参与餐补"); return L.join("\n"); }
  pushLine(L, r);
  if (r.isL1) {
    const e = r.ledger.get(r.addr);
    L.push((r.isExt ? "独立额度（仍在上级伞下，额度单独算）" : "一级") + (r.isShareholder ? "" : "（本人没有购买股东）"));
    pushCounts(L, r);
    if (r.cutL1.length) L.push(`伞下另有一级 / 独立额度 ${r.cutL1.length} 个（共 ${r.cutL1.reduce((s, c) => s + c.count, 0)} 个股东），单独算额度，不计入本地址`);
    L.push(`总额度：${e.tiers} 档（${fmtU(e.tiers * TIER_TOTAL)} U 业绩）× 20% = ${fmtU(e.total)} U`);
    if (e.allocated) L.push(`分给下级备注：${fmtU(e.allocated)} U`);
    L.push(`${r.isExt ? "本地址" : "一级本身"}已报销：${fmtU(e.ownPaid)} U　${r.isExt ? "本地址" : "一级本身"}可用：${fmtU(Math.max(0, e.available))} U${e.available < 0 ? "　⚠️ 超额 " + fmtU(-e.available) + " U" : ""}`);
    L.push(`全线已报销 ${fmtU(e.linePaid)} U · 全线剩余 ${fmtU(e.lineRemaining)} U`);
    if (e.allocated && e.selfTiers * TIER_USABLE !== e.available) L.push(`（账本可用和自身完整档位不是一回事：自身 ${e.selfTiers} 档 = ${fmtU(e.selfTiers * TIER_USABLE)} U）`);
    pushAnomalies(L, e);
    pushPays(L, pays, r.addr);
    pushTree(L, r, tags);
  } else {
    const e = r.tag ? r.ledger.get(r.addr) : null;
    if (r.tag) L.push(`备注：${r.tag.name || "未命名"} · 下级（上级 ${r.parent ? label(r, tags, r.parent) : "无"}）`);
    L.push(r.isShareholder ? "本人：是购买股东" : "❌ 不合格：本人没有购买 1000U 股东");
    if (r.isShareholder && !r.top) L.push("❌ 不在任何一级伞下");
    pushCounts(L, r);
    if (r.isShareholder && r.top) {
      if (r.tag) L.push(`✅ 已备注 ${r.lockedTiers} 档`);
      else L.push(r.qualified ? "✅ 合格（还未备注）" : `❌ 不合格：自身归属股东 ${r.members} 个，不足 ${PER_TIER} 个`);
    }
    if (e) {
      L.push(`额度：${e.tiers} 档（${fmtU(e.tiers * TIER_TOTAL)} U 业绩）× 20% = ${fmtU(e.total)} U（当前资格 ${e.entitledTiers} 档）`);
      L.push(`下级已划拨：${fmtU(e.allocated)} U`);
      L.push(`本地址已报销：${fmtU(e.ownPaid)} U　本地址可用：${fmtU(Math.max(0, e.available))} U${e.available < 0 ? "　⚠️ 超额 " + fmtU(-e.available) + " U" : ""}`);
      L.push(`本线全线已报销 ${fmtU(e.linePaid)} U · 本线全线剩余 ${fmtU(e.lineRemaining)} U`);
      pushAnomalies(L, e);
      pushPays(L, pays, r.addr);
    }
    if (r.isShareholder && r.top) {
      if (r.canAddTiers > 0) {
        const from = `，从上级 ${label(r, tags, r.parent)} 扣`;
        L.push(r.tag ? `⬆️ 可升 ${r.canAddTiers} 档（+${fmtU(r.canAddTiers * TIER_USABLE)} U${from}），再备注一次即可`
                     : `可备注 ${r.newTiers} 档 = ${fmtU(r.newTiers * TIER_USABLE)} U${r.curTiers ? `（含已划给下级的 ${r.curTiers} 档，改从它这里过）` : ""}${from}。发送：/bz ${r.addr} 名称`);
      }
      if (r.blockedByParent) L.push(`⚠️ 上级 ${label(r, tags, r.parent)} 可用额度只剩 ${fmtU(Math.max(0, r.parentAvail))} U，不够分出更多档`);
    }
    pushTree(L, r, tags);
    if (r.top && r.ledger.get(r.top)) {
      const t = r.ledger.get(r.top);
      L.push(`所属一级：总额度 ${fmtU(t.total)} U · 分给下级 ${fmtU(t.allocated)} U · 全线已报销 ${fmtU(t.linePaid)} U · 全线剩余 ${fmtU(t.lineRemaining)} U`);
    }
  }
  if (data && data.generatedAt) L.push("链上数据更新 " + bj(data.generatedAt));
  return fit(L.join("\n"));
}

/** 下级社区递归明细（受单条字数限制，太长时提示用 /yiji 分页看）。 */
function pushTree(L, r, tags) {
  if (!r.cutTags.length) return;
  L.push(`客服已备注下级 ${r.cutTags.length} 个，共 ${r.occupied} 个股东：`);
  const lines = treeLines(r.ledger, tags, r.addr);
  if (!r.ledger.get(r.addr)) { // 还没备注的地址：只列直属下级（它们现在挂在上级下面）
    lines.length = 0;
    for (const c of r.cutTags) lines.push("· " + nodeLine(r.ledger, tags, c.addr) + `\n  占用 ${c.count} 个股东`);
  }
  const used = L.join("\n").length;
  pushLimited(L, lines, Math.max(400, PAGE_BUDGET - used - 300), "社区，发 /yiji 分页看全部");
}

function fit(s) {
  if (s.length <= MSG_LIMIT) return s;
  return s.slice(0, MSG_LIMIT - 30) + "\n…（太长已截断，发 /yiji 分页看）";
}

function pushPays(L, pays, a) {
  const list = pays.get(a) || [];
  if (!list.length) { L.push("报销记录：无"); return; }
  const rows = list.map((p) => `${p.date}　${fmtU(p.amt)} U${p.note ? "　" + p.note : ""}`);
  L.push("报销记录：");
  const shown = rows.slice(-30);
  if (rows.length > shown.length) L.push(`（共 ${rows.length} 笔，只显示最近 ${shown.length} 笔）`);
  L.push(...shown);
}

/** /yiji 分页：每个一级 / 独立额度一块（有额度、有社区或有报销的才列），块里是社区树。返回每页正文。 */
export function yijiPages(Lg, tags) {
  const tops = [...Lg.values()].filter((e) => e.isL1 && (e.total > 0 || e.children.length || e.ownPaid > 0))
    .sort((a, b) => b.children.length - a.children.length || b.total - a.total || (a.addr < b.addr ? -1 : 1));
  const blocks = tops.map((e) => [
    `【${e.isExt ? "独立额度" : "一级"} ${l1Label(e.addr)}】`,
    `总额度 ${fmtU(e.total)} U（${e.tiers} 档）· 自身归属 ${e.selfCount} 个 · 下级划拨 ${fmtU(e.allocated)} U · 自报 ${fmtU(e.ownPaid)} U · 全线报 ${fmtU(e.linePaid)} U · 全线剩 ${fmtU(e.lineRemaining)} U${e.anomalies.length ? " ⚠️" : ""}`,
    ...treeLines(Lg, tags, e.addr),
  ]);
  const orphans = (Lg.meta && Lg.meta.orphans) || [];
  if (orphans.length) blocks.push(["【⚠️ 找不到所属一级的备注（原账本保留）】", ...orphans.flatMap((a) => ["· " + nodeLine(Lg, tags, a), ...treeLines(Lg, tags, a).map((s) => "  " + s)])]);
  const pages = [];
  let cur = [], len = 0;
  const flush = () => { if (cur.length) pages.push(cur.join("\n")); cur = []; len = 0; };
  for (const b of blocks) {
    const text = b.join("\n");
    if (len && len + text.length + 1 > PAGE_BUDGET) flush();
    if (text.length <= PAGE_BUDGET) { cur.push(text); len += text.length + 1; continue; }
    for (const [i, s] of b.entries()) { // 单个一级太长：按行拆，续页带标题
      const piece = s.slice(0, PAGE_BUDGET - 200);
      if (len && len + piece.length + 1 > PAGE_BUDGET) flush();
      if (len === 0 && i > 0) { const h = b[0] + "（续）"; cur.push(h); len += h.length + 1; }
      cur.push(piece); len += piece.length + 1;
    }
  }
  flush();
  return pages;
}

/** 处理一条 Telegram update，返回发送的文字（测试用）。 */
export async function handleUpdate(update, ctx) {
  const msg = update && update.message;
  if (!msg || !msg.text) return null;
  if (!msg.chat || msg.chat.type === "private") return null; // 不接受私聊
  const p = parseCommand(msg.text, ctx.botUsername ? await ctx.botUsername() : null);
  if (!p || !ALL.has(p.cmd)) return null;
  const chatId = String(msg.chat.id);
  const reply = async (t) => { t = fit(t); await ctx.send(t, msg); return t; };

  if (p.cmd === "qunhao") return reply(`本群 ID：${chatId}`);
  if (!allowedChats(ctx.env).includes(chatId)) return reply("本群未开通。把 /qunhao 显示的群 ID 发给管理员开通。");
  if (p.cmd === "help" || p.cmd === "start") return reply(HELP);

  const { store } = ctx;
  if (ctx.getNames) { try { NAMES = (await ctx.getNames()) || new Map(); } catch { NAMES = new Map(); } } else NAMES = new Map();
  const now = ctx.now ? ctx.now() : Math.floor(Date.now() / 1000);
  const mkIdx = (data) => buildIndex(data, ctx.level1 || LEVEL1, { l1NeedShareholder: !(ctx.env && ctx.env.L1_NO_SHAREHOLDER === "1"), extra: ctx.extra || EXTRA });

  if (p.cmd === "yiji") {
    const data = await ctx.getData();
    if (!data || !data.sh) return reply("链上数据暂时读取失败，请稍后再试。");
    const idx = mkIdx(data);
    const tags = await loadAll(store, "tag:");
    const L = ledger(idx, tags, await loadAll(store, "pay:"));
    const pages = yijiPages(L, tags);
    const arg = p.args.trim();
    if (arg) {
      const n = /^\d+$/.test(arg) ? +arg : NaN;
      if (!pages.length) return reply("还没有可显示的社区明细。");
      if (!(n >= 1 && n <= pages.length)) return reply(`页码不对：共 ${pages.length} 页，发 /yiji 1 到 /yiji ${pages.length}。`);
      return reply(`社区明细 第 ${n}/${pages.length} 页\n\n${pages[n - 1]}${n < pages.length ? `\n\n下一页：/yiji ${n + 1}` : ""}`);
    }
    const tops = [...L.values()].filter((e) => e.isL1);
    const subs = [...L.values()].filter((e) => !e.isL1);
    const sum = (k) => r2(tops.reduce((s, e) => s + e[k], 0));
    const n = tops.filter((e) => e.total > 0).length;
    const orphanPaid = r2(L.meta.orphans.reduce((s, a) => s + L.get(a).linePaid, 0));
    return reply([
      `一级 ${tops.length} 个，其中有额度 ${n} 个`,
      `总额度 ${fmtU(sum("total"))} U · 分给下级备注 ${fmtU(sum("allocated"))} U（${subs.length} 个下级备注）`,
      `全线已报销 ${fmtU(sum("linePaid"))} U · 全线剩余 ${fmtU(sum("lineRemaining"))} U`,
      `社区备注 ${subs.length} 个，社区划拨总额度 ${fmtU(r2(subs.reduce((s, e) => s + e.total, 0)))} U（含多层社区之间的划拨）`,
      L.meta.orphans.length ? `⚠️ 找不到所属一级的备注 ${L.meta.orphans.length} 个，它们的报销 ${fmtU(orphanPaid)} U 不在上面的合计里` : "",
      ...diagLines(idx, L).map((s) => "⚠️ " + s),
      pages.length ? `社区明细共 ${pages.length} 页：发 /yiji 1${pages.length > 1 ? ` 到 /yiji ${pages.length}` : ""}` : "",
      data.generatedAt ? "链上数据更新 " + bj(data.generatedAt) : "",
    ].filter(Boolean).join("\n"));
  }

  const parts = p.args.split(/\s+/).filter(Boolean);
  const ai = parts.findIndex(isAddr);
  if (ai < 0) return reply(p.cmd === "bz" ? "格式：@机器人 0x地址 名称" : `请带上完整地址，例如 /${p.cmd} 0x…（42 位）`);
  const addr = norm(parts[ai]);
  const rest = parts.filter((_, i) => i !== ai);

  const data = await ctx.getData();
  if (!data || !data.sh) return reply("链上数据暂时读取失败，请稍后再试。");
  const idx = mkIdx(data);
  const tags = await loadAll(store, "tag:");
  const pays = await loadAll(store, "pay:");
  const view = () => report(assess(idx, addr, tags, pays), tags, pays, data);
  const r = assess(idx, addr, tags, pays);

  if (p.cmd === "cha") return reply(view());

  if (p.cmd === "bz") {
    const name = rest.join(" ").slice(0, 40);
    if (r.isL1) return reply((r.isExt ? "这是独立额度地址" : "这是一级地址") + "，不用备注。\n\n" + view());
    if (!r.isShareholder || r.isRoot || !r.top) return reply("未备注。\n" + view());
    if (!r.tag && !name) return reply(`请在地址后面写名称：@机器人 ${addr} 名称`);
    if (!r.tag && !r.qualified) return reply("未备注：不合格。\n" + view());
    if (!r.tag && r.canAddTiers <= 0) return reply("未备注：上级可用额度不够分 1 档。\n" + view());
    const by = who(msg.from);
    const old = r.tag;
    const tiers = old ? old.tiers + r.canAddTiers : r.newTiers; // 已有备注只会加档，不会因人数变少自动减档
    const h = { at: now, byName: by, from: old ? old.tiers : 0, to: tiers, name: name || (old && old.name) || "" };
    if (old && !r.canAddTiers && (!name || name === old.name)) return reply("没有变化（没有可升的档）。\n" + view());
    const tag = { ...(old || { at: now, byName: by }), name: h.name, tiers, history: [...((old && old.history) || []), h] };
    await store.put("tag:" + addr, tag);
    tags.set(addr, tag);
    const what = !old ? `已备注「${h.name}」${tiers} 档` : r.canAddTiers ? `已升档 ${h.from} → ${tiers} 档` : `已改名为「${h.name}」`;
    return reply(`✅ ${what}\n\n` + view());
  }

  if (p.cmd === "scbz") {
    if (!r.tag || r.isL1) return reply("这个地址没有群里的备注。");
    const e = r.ledger.get(addr);
    if ((pays.get(addr) || []).length) return reply("已有报销记录，不能删除备注。");
    if (e.children.length) return reply(`下面还有 ${e.children.length} 个下级备注，不能删除。`);
    await store.delete("tag:" + addr);
    tags.delete(addr);
    return reply(`已删除备注「${r.tag.name || ""}」（原 ${r.tag.tiers} 档）。\n\n` + view());
  }

  if (p.cmd === "bx") {
    if (!r.tag && !r.isL1) return reply("这个地址还没有备注，不能录入报销。先 @机器人 地址 名称 备注。\n\n" + view());
    const amtS = rest[0] || "";
    const amt = Number(amtS);
    if (!/^\d+(\.\d{1,2})?$/.test(amtS) || !(amt > 0)) return reply("金额不对。格式：/bx 地址 150 12-05 备注");
    let date = bj(now).slice(0, 10), more = rest.slice(1);
    if (more.length) { const d = parseDate(more[0], now); if (d) { date = d; more = more.slice(1); } }
    const avail = r.ledger.get(addr).available;
    if (amt > avail + 1e-9) return reply(`超出本地址可用额度：可用 ${fmtU(Math.max(0, avail))} U，本次 ${fmtU(amt)} U，未录入。\n\n` + view());
    const list = [...(pays.get(addr) || []), { date, amt: r2(amt), note: more.join(" "), at: now, byName: who(msg.from) }];
    await store.put("pay:" + addr, list);
    pays.set(addr, list);
    return reply(`✅ 已录入：${date} 报销 ${fmtU(amt)} U\n\n` + view());
  }

  if (p.cmd === "chehui") {
    const list = pays.get(addr) || [];
    if (!list.length) return reply("这个地址没有报销记录。");
    const last = list[list.length - 1];
    const left = list.slice(0, -1);
    if (left.length) { await store.put("pay:" + addr, left); pays.set(addr, left); }
    else { await store.delete("pay:" + addr); pays.delete(addr); }
    return reply(`已撤回：${last.date} 报销 ${fmtU(last.amt)} U\n\n` + view());
  }
  return null;
}

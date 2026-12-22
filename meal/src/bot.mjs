// 餐补客服查询机器人：命令处理（不依赖 Cloudflare，方便单元测试）。
// ctx = { store: {get, put, delete, list}, getData, getHealth?, getNames?, alert?, backupStatus?, send(text, msg), env, now() 秒, botUsername() }
// 存储（格式不变，升级不会改写、清空已有的备注、报销和升档历史）：
//   tag:<地址>    = {name, tiers, at, byName, history:[{at, byName, from, to, name, (新增) byId, parent, self, entitled}]}
//   pay:<地址>    = 有效报销 [{date, amt, note, at, byName, (新增) id, byId, chatId, updateId, l1, community, parent, status}]
//   rev:<地址>    = 撤回事件 [{id, at, byName, byId, chatId, updateId, index, record: 被撤回的那笔原样}]（2026-12-12 起，只追加）
//   deltag:<地址> = 删除备注存档 [{at, byName, byId, tag: 删除前的备注原样}]（只追加）
//   sys:seen      = 最近处理过的 Telegram update_id（防重复处理）
import { assess, ledger, buildIndex, diagLines, chainIssues, topL1, isAddr, norm, fmtU, bj, r2, PER_TIER, TIER_TOTAL, TIER_USABLE } from "./rules.mjs";
import { LEVEL1, EXTRA, OFF_PREFIX, offSetFrom, activeFrom } from "./level1.mjs";
import { planRetier, retierBlocks } from "./retier.mjs";
import { sourceState, sourceReport, validateData } from "./source.mjs";
import { audit, auditLines } from "./audit.mjs";
import { exportStore, restoreLock } from "./backup.mjs";

export const MSG_LIMIT = 4000; // Telegram 单条上限
const PAGE_BUDGET = 3700; // 分页时每页正文上限，留出页眉页脚
const DUP_WINDOW = 120; // 同一地址同日同额同备注 2 分钟内重复提交，视为重复
const SEEN_MAX = 500;

export const COMMANDS = [
  ["cha", "查询：/cha 地址（内容多时 /cha 地址 2 看第 2 页）"],
  ["yiji", "一级总览；/yiji 列表、/yiji 地址、/yiji 1 社区明细"],
  ["bz", "添加备注 / 升档（达标不自动升，再发一次）：/bz 地址 名称"],
  ["bx", "录入已报销：/bx 地址 金额 日期 备注"],
  ["chehui", "撤回最后一笔报销（留撤回记录）：/chehui 地址"],
  ["scbz", "删除备注（无报销、无下级备注时）：/scbz 地址"],
  ["bxcx", "报销查询：/bxcx 日期 或 /bxcx 地址 [日期]"],
  ["duizhang", "账本对账（只读）：/duizhang 或 /duizhang 地址"],
  ["tiaodang", "按新规则调档清单（只看不改）：/tiaodang 或 /tiaodang 地址"],
  ["shuju", "数据源状态（更新时间、失败次数）"],
  ["beifen", "备份状态：当前账本条数、金额、校验值"],
  ["help", "使用说明"],
];
// qxyiji / hfyiji 只给机器人主人，不放进命令菜单
const ALL = new Set([...COMMANDS.map(([c]) => c), "qunhao", "start", "qxyiji", "hfyiji"]);
const WRITES = new Set(["bz", "bx", "chehui", "scbz", "qxyiji", "hfyiji"]);

const HELP = [
  "餐补查询机器人",
  "@机器人 地址 名称（或 /bz 地址 名称）— 备注社区（必须在看板一级伞下）。再发一次可改名 / 升档。",
  "/yiji — 一级总览：一级 / 独立额度数量、总额度、划拨、报销、剩余、异常数量",
  "/yiji 列表 — 一级地址列表（每个一级的额度、人数、资格、报销）；/yiji 列表 2 下一页",
  "/yiji 地址 — 指定一级的完整社区树（逐层缩进）",
  "/yiji 1、/yiji 2 … — 全部社区明细分页",
  "/cha 地址 — 是否股东、人数、档数、额度、资格、报销记录、下级社区、所属一级（内容多时分页）",
  "/bx 地址 金额 日期 备注 — 录入已报销（日期如 12-05，不写为今天），从该地址可用额度扣",
  "/chehui 地址 — 撤回该地址最后一笔报销（原记录转入撤回记录，不删除）",
  "/scbz 地址 — 删除备注（没有报销、没有下级备注时；删除前的内容存档）",
  "/bxcx 12-05 — 某天全部报销；/bxcx 地址 — 某地址全部报销和撤回记录",
  "/duizhang — 账本对账（只读，不改账本）；/shuju — 数据源状态；/beifen — 备份状态",
  "私聊：只开给机器人主人；查询照常，写操作只试算、不记账（只有群里真实记账）",
  "（只限机器人主人）/qxyiji 地址 — 取消一级 / 独立额度，股东和额度算回上级一级；/hfyiji 地址 — 恢复",
  "/tiaodang — 按新规则调档清单：每个社区当前档数、应得档数、已报销、调整后余额（只看，不改账本）",
  "",
  `规则：每满 ${PER_TIER} 个购买股东（${fmtU(TIER_TOTAL)} U）= 1 档，开放 20% = ${fmtU(TIER_USABLE)} U。`,
  `一级额度按整条线去重股东算（不要求一级本人是股东）；社区：本人是股东，自身归属（不含本人、扣掉已备注下级社区整条）满 ${PER_TIER} 个 = 1 档，额度从最近上级里划拨。`,
  "升档：社区达标不会自动升档，要在群里再发一次 /bz 地址 名称 才会升（如 1→2 档，额度 1,000→2,000 U）。先 /cha 地址 可看还差几个股东、能不能升；上级可用额度不够时会提示，暂不能升。",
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

const privateUsers = (env) => String((env && env.OWNER_ID) || "").split(/[,\s]+/).filter((x) => /^\d+$/.test(x));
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

// ───────────── 分页：任何长内容都按页发，不截断 ─────────────

/** 按行切页；单行超长时硬切。返回每页正文。 */
export function paginate(text, budget = PAGE_BUDGET) {
  const pages = [];
  let cur = [], len = 0;
  const flush = () => { if (cur.length) pages.push(cur.join("\n")); cur = []; len = 0; };
  for (let line of String(text).split("\n")) {
    while (line.length > budget) { flush(); pages.push(line.slice(0, budget)); line = line.slice(budget); }
    if (len && len + line.length + 1 > budget) flush();
    cur.push(line); len += line.length + 1;
  }
  flush();
  return pages.length ? pages : [""];
}

/** 按块切页（块尽量不拆开），块之间空一行。 */
export function paginateBlocks(blocks, budget = PAGE_BUDGET) {
  const pages = [];
  let cur = [], len = 0;
  const flush = () => { if (cur.length) pages.push(cur.join("\n\n")); cur = []; len = 0; };
  for (const b of blocks) {
    if (b.length > budget) { flush(); pages.push(...paginate(b, budget)); continue; }
    if (len && len + b.length + 2 > budget) flush();
    cur.push(b); len += b.length + 2;
  }
  flush();
  return pages.length ? pages : [""];
}

/** 第 n 页的完整回复：只有 1 页时原样；多页时带页码和「下一页」命令。 */
export function pageOf(pages, n, cmd) {
  const N = pages.length;
  if (N <= 1) return pages[0];
  if (!(n >= 1 && n <= N)) return `页码不对：共 ${N} 页，发 ${cmd} 1 到 ${cmd} ${N}。`;
  return (n > 1 ? `（第 ${n}/${N} 页）\n` : "") + pages[n - 1] + (n < N ? `\n\n第 ${n}/${N} 页 · 下一页：${cmd} ${n + 1}` : `\n\n（第 ${N}/${N} 页，完）`);
}

// ───────────── /cha 报告 ─────────────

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

/** 社区递归明细（第三层）：每个社区 3 行，逐层缩进。 */
export function treeDetail(Lg, tags, a) {
  const out = [];
  const stack = [...(Lg.get(a) ? Lg.get(a).children : [])].reverse().map((c) => [c, 0]);
  const seen = new Set([a]);
  while (stack.length) {
    const [c, d] = stack.pop();
    if (seen.has(c)) continue;
    seen.add(c);
    const e = Lg.get(c), pad = "    ".repeat(d);
    const diff = e.tiers !== e.entitledTiers ? `（${e.tiers > e.entitledTiers ? "备注多" : "可升"} ${Math.abs(e.tiers - e.entitledTiers)} 档）` : "";
    out.push([
      `${pad}${"└".padStart(1)} ${nameOf(tags, c) || "未命名"} ${c}`,
      `${pad}  当前备注 ${e.tiers} 档 · 按人数推导 ${e.entitledTiers} 档${diff} · 自身归属 ${e.selfCount} 个（${e.ownTiers} 档）`,
      `${pad}  下级划拨 ${e.childTiers} 档 ${fmtU(e.allocated)} U · 自身已报销 ${fmtU(e.ownPaid)} U · 全线已报销 ${fmtU(e.linePaid)} U · 全线剩余 ${fmtU(e.lineRemaining)} U`,
      ...e.anomalies.map((s) => `${pad}  ⚠️ ${s}`),
    ].join("\n"));
    for (const k of [...e.children].reverse()) stack.push([k, d + 1]);
  }
  return out;
}

function pushCounts(L, r) {
  L.push(`人数：伞下原始 ${r.pool} 个股东（不含本人${r.isL1 ? "和其他一级" : ""}）· 下级社区占用 ${r.occupied} 个 · 自身归属 ${r.members} 个`);
  L.push(`自身完整档位：${r.selfTiers} 档（自身归属每满 ${PER_TIER} 个 1 档${rest5(r.members) ? `，余 ${rest5(r.members)} 个不算档` : ""}）`);
}

function pushAnomalies(L, e) {
  for (const s of (e && e.anomalies) || []) L.push("⚠️ " + s);
}

function report(r, tags, pays, data, extra = {}) {
  const L = ["地址 " + r.addr];
  if (r.isRoot) { L.push("❌ 根地址不参与餐补"); return L.join("\n"); }
  pushLine(L, r);
  if (r.isL1) {
    const e = r.ledger.get(r.addr);
    L.push((r.isExt ? "独立额度（仍在上级伞下，额度单独算）" : "一级") + (r.isShareholder ? "" : "（本人没有购买股东，不影响额度）"));
    pushCounts(L, r);
    if (r.cutL1.length) {
      // 12-12 用户要求：写出是哪个地址（名字 + 地址），不只给数量
      L.push(`伞下另有一级 / 独立额度 ${r.cutL1.length} 个（共 ${r.cutL1.reduce((s, c) => s + c.count, 0)} 个股东），单独算额度，不计入本地址：`);
      const MAXC = 10;
      for (const c of r.cutL1.slice(0, MAXC)) L.push(`　· ${c.isExt ? "独立额度" : "一级"} ${l1Label(c.addr)}（${c.count} 个股东）`);
      if (r.cutL1.length > MAXC) L.push(`　· 另有 ${r.cutL1.length - MAXC} 个，用 /yiji 地址 看完整社区树`);
    }
    L.push(`总额度：${e.tiers} 档（${fmtU(e.tiers * TIER_TOTAL)} U 业绩）× 20% = ${fmtU(e.total)} U`);
    L.push(e.qualified ? `计算：全线去重 ${e.lineCount} 个股东 ÷ ${PER_TIER} = ${e.countTiers} 档${rest5(e.lineCount) ? `（余 ${rest5(e.lineCount)} 个不算档）` : ""}；一级不要求本人是股东` : `资格：本人不是股东，按旧规则没有一级额度 · 按人数推导 ${e.countTiers} 档，实际 0 U`);
    if (e.allocated) L.push(`分给下级备注：${fmtU(e.allocated)} U`);
    L.push(`${r.isExt ? "本地址" : "一级本身"}已报销：${fmtU(e.ownPaid)} U　${r.isExt ? "本地址" : "一级本身"}可用：${fmtU(Math.max(0, e.available))} U${e.available < 0 ? "　⚠️ 超额 " + fmtU(-e.available) + " U" : ""}`);
    L.push(`全线已报销 ${fmtU(e.linePaid)} U · 全线剩余 ${fmtU(e.lineRemaining)} U`);
    if (e.allocated && e.selfTiers * TIER_USABLE !== e.available) L.push(`（账本可用和自身完整档位不是一回事：自身 ${e.selfTiers} 档 = ${fmtU(e.selfTiers * TIER_USABLE)} U）`);
    pushAnomalies(L, e);
    pushPays(L, pays, r.addr, extra.revs);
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
      L.push(`档数构成：自身归属 ${e.selfCount} 个 → ${e.ownTiers} 档 + 直属下级已备注 ${e.childTiers} 档 = 应得 ${e.entitledTiers} 档；已锁定 ${e.tiers} 档`);
      L.push(`下级已划拨：${fmtU(e.allocated)} U`);
      L.push(`本地址已报销：${fmtU(e.ownPaid)} U　本地址可用：${fmtU(Math.max(0, e.available))} U${e.available < 0 ? "　⚠️ 超额 " + fmtU(-e.available) + " U" : ""}`);
      L.push(`本线全线已报销 ${fmtU(e.linePaid)} U · 本线全线剩余 ${fmtU(e.lineRemaining)} U`);
      pushAnomalies(L, e);
      pushPays(L, pays, r.addr, extra.revs);
    } else if ((pays.get(r.addr) || []).length) pushPays(L, pays, r.addr, extra.revs);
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
  for (const c of extra.chain || []) L.push(`⚠️ 推荐关系异常：${c.addr} ${c.why}（涉及额度的操作暂停）`);
  if (data && data.generatedAt) L.push("链上数据更新 " + bj(data.generatedAt));
  if (extra.notice) L.push(extra.notice);
  return L.join("\n");
}

/** 下级社区递归明细（完整列出，/cha 分页）。 */
function pushTree(L, r, tags) {
  if (!r.cutTags.length) return;
  L.push(`客服已备注下级 ${r.cutTags.length} 个，共 ${r.occupied} 个股东：`);
  if (!r.ledger.get(r.addr)) { // 还没备注的地址：只列直属下级（它们现在挂在上级下面）
    for (const c of r.cutTags) L.push("· " + nodeLine(r.ledger, tags, c.addr) + `\n  占用 ${c.count} 个股东`);
    return;
  }
  L.push(...treeLines(r.ledger, tags, r.addr));
}

function fit(s) {
  if (s.length <= MSG_LIMIT) return s;
  return s.slice(0, MSG_LIMIT - 30) + "\n…（太长已截断，发 /yiji 分页看）";
}

function payRow(p) {
  return `${p.date}　${fmtU(p.amt)} U${p.note ? "　" + p.note : ""}${p.byName ? `　录入：${p.byName}` : ""}${p.at ? ` ${bj(p.at)}` : ""}`;
}

function pushPays(L, pays, a, revs) {
  const list = pays.get(a) || [];
  if (!list.length) L.push("报销记录：无");
  else {
    L.push(`报销记录（${list.length} 笔，合计 ${fmtU(r2(list.reduce((s, p) => s + (Number(p.amt) || 0), 0)))} U）：`);
    L.push(...list.map((p) => `${p.date}　${fmtU(p.amt)} U${p.note ? "　" + p.note : ""}`));
  }
  const rv = (revs && revs.get(a)) || [];
  if (rv.length) L.push(`撤回记录 ${rv.length} 条（/bxcx ${a} 看详情）`);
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
      for (const piece of paginate(s, PAGE_BUDGET - 200)) {
        if (len && len + piece.length + 1 > PAGE_BUDGET) flush();
        if (len === 0 && i > 0) { const h = b[0] + "（续）"; cur.push(h); len += h.length + 1; }
        cur.push(piece); len += piece.length + 1;
      }
    }
  }
  flush();
  return pages;
}

/** 第二层：一级地址列表（一级在前、独立额度单独一节），每个一级一块。 */
export function l1ListBlocks(Lg) {
  const block = (e, i) => [
    `${i}. ${l1Label(e.addr)}`,
    `   总额度 ${fmtU(e.total)} U（${e.tiers} 档）· 本人${e.isShareholder ? "是" : "不是"}股东（不影响额度）`,
    `   人数：全线 ${e.lineCount} · 自身归属 ${e.selfCount} · 下级占用 ${e.occupied} · 自身完整档位 ${e.selfTiers} 档`,
    `   下级划拨 ${fmtU(e.allocated)} U（${e.children.length} 个社区）· 自身已报销 ${fmtU(e.ownPaid)} U · 全线已报销 ${fmtU(e.linePaid)} U · 全线剩余 ${fmtU(e.lineRemaining)} U${e.anomalies.length ? " ⚠️" : ""}`,
  ].join("\n");
  const active = (e) => e.lineCount > 0 || e.children.length || e.ownPaid > 0;
  const sort = (a, b) => b.total - a.total || b.lineCount - a.lineCount || (a.addr < b.addr ? -1 : 1);
  const l1 = [...Lg.values()].filter((e) => e.isL1 && !e.isExt);
  const ext = [...Lg.values()].filter((e) => e.isExt);
  const blocks = [`【一级地址 ${l1.length} 个】`];
  const act = l1.filter(active).sort(sort);
  act.forEach((e, i) => blocks.push(block(e, i + 1)));
  const idle = l1.filter((e) => !active(e)).sort(sort);
  if (idle.length) blocks.push([`全线没有股东、没有报销的一级 ${idle.length} 个（额度 0 U）：`, ...idle.map((e, i) => `${act.length + i + 1}. ${l1Label(e.addr)}`)].join("\n"));
  blocks.push(`【独立额度 ${ext.length} 个】（单独算，不计入上面的一级）`);
  ext.sort(sort).forEach((e, i) => blocks.push(block(e, i + 1)));
  return blocks;
}

function overview(L, idx, data, st, auditRes, pagesN) {
  const tops = [...L.values()].filter((e) => e.isL1);
  const l1 = tops.filter((e) => !e.isExt), ext = tops.filter((e) => e.isExt);
  const subs = [...L.values()].filter((e) => !e.isL1);
  const sum = (k) => r2(tops.reduce((s, e) => s + e[k], 0));
  const orphanPaid = r2(L.meta.orphans.reduce((s, a) => s + L.get(a).linePaid, 0));
  const bad = auditRes ? auditRes.findings.filter((f) => f.level !== "info" && f.addr && L.has(f.addr) && !L.get(f.addr).isL1) : [];
  const badN = new Set(bad.map((f) => f.addr)).size;
  return [
    `一级 ${l1.length} 个，其中有额度 ${l1.filter((e) => e.total > 0).length} 个`,
    `总额度 ${fmtU(sum("total"))} U · 分给下级备注 ${fmtU(sum("allocated"))} U（${subs.length} 个下级备注）`,
    `全线已报销 ${fmtU(sum("linePaid"))} U · 全线剩余 ${fmtU(sum("lineRemaining"))} U`,
    `社区备注 ${subs.length} 个，社区划拨总额度 ${fmtU(r2(subs.reduce((s, e) => s + e.total, 0)))} U（含多层社区之间的划拨）`,
    `独立额度 ${ext.length} 个，总额度 ${fmtU(r2(ext.reduce((s, e) => s + e.total, 0)))} U（单独算，已含在上面的总额度里）`,
    `异常社区 ${badN} 个${badN ? "（/duizhang 看详情）" : ""}`,
    L.meta.orphans.length ? `⚠️ 找不到所属一级的备注 ${L.meta.orphans.length} 个，它们的报销 ${fmtU(orphanPaid)} U 不在上面的合计里` : "",
    ...diagLines(idx, L).map((s) => "⚠️ " + s),
    data.generatedAt ? "链上数据更新 " + bj(data.generatedAt) + (st && st.ageMin != null ? `（${st.ageMin} 分钟前）` : "") : "",
    st && st.notice ? st.notice : "",
    "",
    "/yiji 列表 — 一级地址列表 · /yiji 地址 — 某个一级的完整社区树",
    pagesN ? `社区明细共 ${pagesN} 页：发 /yiji 1${pagesN > 1 ? ` 到 /yiji ${pagesN}` : ""}` : "",
  ].filter((s, i, a) => s !== "" || (i > 0 && a[i - 1] !== "")).join("\n").trim();
}

// ───────────── 并发与重复保护 ─────────────

const LOCKS = new WeakMap();
/** 同一个存储上的命令逐条执行（生产里 Durable Object 本来也排队，这里再保险一次）。 */
function withLock(store, fn) {
  const prev = LOCKS.get(store) || Promise.resolve();
  const p = prev.then(fn, fn);
  LOCKS.set(store, p.then(() => {}, () => {}));
  return p;
}

/** 私聊用的试算存储：读的是真实账本，写只留在这次请求的内存里，请求结束就丢掉，不碰真实账本。 */
export function dryStore(base) {
  const over = new Map(), DEL = Symbol("del");
  const cp = (v) => (v === undefined ? v : structuredClone(v));
  return {
    dry: true,
    get: async (k) => (over.has(k) ? (over.get(k) === DEL ? undefined : cp(over.get(k))) : base.get(k)),
    put: async (k, v) => { over.set(k, cp(v)); },
    delete: async (k) => { over.set(k, DEL); return true; },
    list: async (opt = {}) => {
      const m = new Map(await base.list(opt));
      const pre = (opt && opt.prefix) || "";
      for (const [k, v] of over) if (k.startsWith(pre)) { if (v === DEL) m.delete(k); else m.set(k, cp(v)); }
      return new Map([...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    },
  };
}

/** Telegram 可能重发同一个 update（webhook 超时重试）：处理过的 update_id 直接忽略。返回 true = 重复。 */
async function seenBefore(store, id) {
  if (typeof id !== "number") return false;
  const s = (await store.get("sys:seen")) || [];
  if (s.includes(id)) return true;
  s.push(id);
  await store.put("sys:seen", s.slice(-SEEN_MAX));
  return false;
}

/** 处理一条 Telegram update，返回发送的文字（测试用）。 */
export function handleUpdate(update, ctx) {
  return withLock(ctx.store, () => handle(update, ctx));
}

async function handle(update, ctx) {
  const msg = update && update.message;
  if (!msg || !msg.text) return null;
  if (!msg.chat) return null;
  const isPrivate = msg.chat.type === "private";
  const p = parseCommand(msg.text, ctx.botUsername ? await ctx.botUsername() : null);
  if (!p || !ALL.has(p.cmd)) return null;
  const chatId = String(msg.chat.id);
  const dry = isPrivate && WRITES.has(p.cmd);
  const reply = async (t) => { t = fit((dry ? "【试算，未记账】\n" : "") + t); await ctx.send(t, msg); return t; };

  if (isPrivate) {
    // 12-12 用户要求：只有机器人主人（wrangler.toml 的 OWNER_ID，和本仓库其他机器人一样）能私聊触发，别人私聊没有反应。
    // 只有群里真实记账：私聊里的备注、升档、报销、撤回、删除备注只试算，不写账本。
    const uid = msg.from && msg.from.id != null ? String(msg.from.id) : "";
    if (!uid || !privateUsers(ctx.env).includes(uid)) return null;
    if (p.cmd === "qunhao") return reply(`这是私聊。你的 Telegram ID：${uid}`);
    if (p.cmd === "help" || p.cmd === "start") return reply(HELP + "\n\n私聊已开通：查询和群里一样；备注、报销等写操作只试算，不记账。");
  } else {
    if (p.cmd === "qunhao") return reply(`本群 ID：${chatId}` + (msg.from && msg.from.id != null ? `\n你的 Telegram ID：${msg.from.id}` : ""));
    if (!allowedChats(ctx.env).includes(chatId)) return reply("本群未开通。把 /qunhao 显示的群 ID 发给管理员开通。");
    if (p.cmd === "help" || p.cmd === "start") return reply(HELP);
  }

  const store = isPrivate ? dryStore(ctx.store) : ctx.store; // 私聊一律不落账
  if (await seenBefore(store, update.update_id)) return null;
  if (ctx.getNames) { try { NAMES = (await ctx.getNames()) || new Map(); } catch { NAMES = new Map(); } } else NAMES = new Map();
  const now = ctx.now ? ctx.now() : Math.floor(Date.now() / 1000);
  const env = ctx.env || {};
  const level1All = ctx.level1 || LEVEL1, extraAll = ctx.extra || EXTRA;
  const offNow = offSetFrom(await store.list({ prefix: OFF_PREFIX }));
  const { level1, extra: extraList } = activeFrom(offNow, level1All, extraAll); // 取消了的一级不算
  const mkIdx = (data) => buildIndex(data, level1, { extra: extraList }); // 一级不要求本人是股东（12-12 规则）

  const data = await ctx.getData();
  const health = ctx.getHealth ? (await ctx.getHealth()) || {} : {};
  const st = sourceState(data, { ...health, now, maxStaleMin: env.MEAL_MAX_STALE_MIN });
  if (!st.writable && ctx.alert) { try { await ctx.alert(st); } catch { /* 通知失败不影响回复 */ } }
  const lock = await restoreLock(store);
  const blockWrite = lock ? `数据恢复检查点显示上次恢复没有正常结束（${lock.state}，${lock.id}），账本暂停写入，等管理员核对` : !st.writable ? st.reasons.join("；") : "";

  if (p.cmd === "shuju") return reply(sourceReport(st, { ...health, maxStaleMin: env.MEAL_MAX_STALE_MIN }, data ? validateData(data).stats : null) + (lock ? `\n⚠️ ${blockWrite}` : ""));
  if (p.cmd === "beifen") {
    const b = await exportStore(store);
    const s = b.summary, x = b.stats;
    const last = ctx.backupStatus ? await ctx.backupStatus() : null;
    return reply([
      "当前账本（备份时会原样导出）：",
      `社区备注 ${s.tagCount} 条 · 档数合计 ${s.tiersTotal} · 升档历史 ${s.historyCount} 条`,
      `有效报销 ${s.payCount} 笔 ${fmtU(s.payTotal)} U · 撤回事件 ${x.revCount} 条 ${fmtU(x.revTotal)} U · 删除备注存档 ${x.deltagCount} 条`,
      `校验值 SHA-256：${b.checksum}`,
      last && last.key ? `最近一次自动备份：${last.at ? bj(last.at) : "—"} · ${last.key}` : "自动备份：未开启（需要管理员绑定独立存储）",
      lock ? `⚠️ ${blockWrite}` : "",
      "导出 / 恢复只能由管理员用管理密钥操作，群里不提供恢复命令。",
    ].filter(Boolean).join("\n"));
  }

  if (!data || !st.readable) return reply("链上数据暂时读取失败，请稍后再试。" + (st.reasons.length ? `\n（${st.reasons.join("；")}）` : ""));
  const idx = mkIdx(data);
  const tags = await loadAll(store, "tag:");
  const pays = await loadAll(store, "pay:");
  const revs = await loadAll(store, "rev:");

  if (p.cmd === "qxyiji" || p.cmd === "hfyiji") {
    const cancel = p.cmd === "qxyiji";
    const uid = msg.from && msg.from.id != null ? String(msg.from.id) : "";
    if (!uid || !privateUsers(env).includes(uid)) return reply("只有机器人主人能取消 / 恢复一级额度。");
    if (blockWrite) return reply("暂时不能改：" + blockWrite);
    const a0 = p.args.split(/\s+/).find(isAddr);
    if (!a0) return reply(`用法：/${p.cmd} 地址`);
    const a = norm(a0);
    if (!level1All.includes(a) && !extraAll.includes(a)) return reply(`${a} 不在一级 / 独立额度名单里，不用${cancel ? "取消" : "恢复"}。`);
    const key = OFF_PREFIX + a;
    const rec = (await store.get(key)) || { off: false, history: [] };
    if (cancel && rec.off) return reply(`${a} 的一级额度已经取消过了。要恢复用 /hfyiji ${a}`);
    if (!cancel && !rec.off) return reply(`${a} 现在就是一级 / 独立额度，不用恢复。`);
    const paid = (pays.get(a) || []).reduce((t, x) => t + (Number(x.amt) || 0), 0);
    if (cancel && (pays.get(a) || []).length) return reply(`${a} 名下有 ${(pays.get(a) || []).length} 笔报销共 ${fmtU(paid)} U。取消后这些报销没有地方挂，先不取消。要先撤回这些报销（/chehui），或者告诉管理员怎么处理。`);
    const offAfter = new Set(offNow);
    if (cancel) offAfter.add(a); else offAfter.delete(a);
    const after = activeFrom(offAfter, level1All, extraAll);
    const idxAfter = buildIndex(data, after.level1, { extra: after.extra });
    const Lb = ledger(idx, tags, pays), La = ledger(idxAfter, tags, pays);
    const upper = cancel ? topL1(idx, a) : topL1(idxAfter, a);
    const tiersOfL = (L, x) => (x && L.get(x) ? L.get(x).tiers : 0);
    const lineOfL = (L, x) => (x && L.get(x) ? L.get(x).lineCount : 0);
    const by = who(msg.from), byId = msg.from ? msg.from.id : null, updateId = update.update_id ?? null;
    const bookmark = !dry && ctx.bookmark ? await ctx.bookmark().catch(() => null) : null;
    rec.off = cancel;
    rec.history = [...(rec.history || []), { at: now, action: cancel ? "取消" : "恢复", byName: by, by: byId, chatId, updateId, bookmark,
      upper, upperFrom: tiersOfL(Lb, upper), upperTo: tiersOfL(La, upper), selfFrom: tiersOfL(Lb, a), selfTo: tiersOfL(La, a) }];
    await store.put(key, rec);
    const lines = [
      `${cancel ? "已取消" : "已恢复"}一级额度：${l1Label(a)}`,
      cancel ? `本地址原来 ${tiersOfL(Lb, a)} 档（${fmtU(tiersOfL(Lb, a) * TIER_USABLE)} U），取消后不再单独算额度。` : `本地址恢复为一级：全线 ${lineOfL(La, a)} 个股东 → ${tiersOfL(La, a)} 档（${fmtU(tiersOfL(La, a) * TIER_USABLE)} U）。`,
      upper ? `上级一级 ${l1Label(upper)}：全线 ${lineOfL(Lb, upper)} → ${lineOfL(La, upper)} 个股东，${tiersOfL(Lb, upper)} → ${tiersOfL(La, upper)} 档（${fmtU(tiersOfL(Lb, upper) * TIER_USABLE)} → ${fmtU(tiersOfL(La, upper) * TIER_USABLE)} U）` : "上面没有其他一级，股东不算给任何一级。",
      cancel ? "它下面的社区备注改由上级一级划拨，备注和档数不变。" : "",
      dry ? "" : `已写进账本历史，可以用 /${cancel ? "hfyiji" : "qxyiji"} ${a} 改回去。${bookmark ? "改动前的数据恢复点已记下。" : ""}`,
    ];
    return reply(lines.filter(Boolean).join("\n"));
  }

  if (p.cmd === "duizhang") {
    const args = p.args.split(/\s+/).filter(Boolean);
    const f = args.find(isAddr);
    const n = +(args.find((s) => /^\d+$/.test(s)) || 1);
    const res = audit(idx, tags, pays, revs, { level1, extra: extraList, now });
    const nm = (a) => nameOf(tags, a) || NAMES.get(a) || "";
    const blocks = auditLines(res, nm, f ? norm(f) : null);
    if (blocks.length === 1) blocks.push(f ? "这个地址没有发现异常。" : "没有发现异常。");
    return reply(pageOf(paginateBlocks(blocks), n, f ? `/duizhang ${norm(f)}` : "/duizhang"));
  }

  if (p.cmd === "tiaodang") {
    const args = p.args.split(/\s+/).filter(Boolean);
    const f = args.find(isAddr);
    const n = +(args.find((x) => /^\d+$/.test(x)) || 1);
    const plan = await planRetier(idx, tags, pays);
    const nm = (a) => nameOf(tags, a) || NAMES.get(a) || "";
    return reply(pageOf(paginateBlocks(retierBlocks(plan, nm, f ? norm(f) : null)), n, f ? `/tiaodang ${norm(f)}` : "/tiaodang"));
  }

  if (p.cmd === "yiji") {
    const L = ledger(idx, tags, pays);
    const pages = yijiPages(L, tags);
    const args = p.args.split(/\s+/).filter(Boolean);
    if (!args.length) return reply(overview(L, idx, data, st, audit(idx, tags, pays, revs, { level1, extra: extraList, now }), pages.length));
    if (/^(列表|list|lb)$/i.test(args[0])) {
      const n = +(args[1] || 1);
      return reply(pageOf(paginateBlocks(l1ListBlocks(L)), /^\d+$/.test(args[1] || "1") ? n : NaN, "/yiji 列表"));
    }
    if (isAddr(args[0])) {
      const a = norm(args[0]);
      const e = L.get(a);
      if (!e) return reply(`${a}\n不是一级、独立额度或已备注的社区。发 /cha ${a} 看它的人数和所在伞下。`);
      const head = e.isL1 ? l1ListBlocks(new Map([[a, e]]))[e.isExt ? 3 : 1].replace(/^1\. /, (e.isExt ? "独立额度 " : "一级 ")) : `社区 ${nameOf(tags, a) || "未命名"} ${a}\n` + treeDetail(new Map([["_", { children: [a] }], ...L]), tags, "_")[0].split("\n").slice(1).join("\n");
      const tree = treeDetail(L, tags, a);
      const blocks = [head, tree.length ? `下级社区 ${tree.length} 个（逐层缩进）：` : "下面没有已备注的社区。", ...tree];
      const n = +(args[1] || 1);
      return reply(pageOf(paginateBlocks(blocks), /^\d+$/.test(args[1] || "1") ? n : NaN, `/yiji ${a}`));
    }
    const n = /^\d+$/.test(args[0]) ? +args[0] : NaN;
    if (!pages.length) return reply("还没有可显示的社区明细。");
    if (!(n >= 1 && n <= pages.length)) return reply(`页码不对：共 ${pages.length} 页，发 /yiji 1 到 /yiji ${pages.length}。也可以发 /yiji 列表、/yiji 地址。`);
    return reply(`社区明细 第 ${n}/${pages.length} 页\n\n${pages[n - 1]}${n < pages.length ? `\n\n下一页：/yiji ${n + 1}` : ""}`);
  }

  if (p.cmd === "bxcx") return reply(payQuery(p.args, pays, revs, tags, now));

  const parts = p.args.split(/\s+/).filter(Boolean);
  const ai = parts.findIndex(isAddr);
  if (ai < 0) return reply(p.cmd === "bz" ? "格式：@机器人 0x地址 名称" : `请带上完整地址，例如 /${p.cmd} 0x…（42 位）`);
  const addr = norm(parts[ai]);
  const rest = parts.filter((_, i) => i !== ai);

  const chain = chainIssues(idx, addr);
  const extra = { revs, chain, notice: st.notice };
  const viewPages = () => paginate(report(assess(idx, addr, tags, pays), tags, pays, data, extra));
  const view = (n = 1) => pageOf(viewPages(), n, `/cha ${addr}`);
  const r = assess(idx, addr, tags, pays);

  if (p.cmd === "cha") {
    const n = rest.length && /^\d+$/.test(rest[0]) ? +rest[0] : 1;
    return reply(view(n));
  }

  if (WRITES.has(p.cmd) && lock) return reply(`未执行：${blockWrite}。\n\n` + view());
  const quotaBlocked = () => (!st.writable ? `数据源异常，只能查询（${st.reasons.join("；")}）` : chain.length ? `该地址的推荐关系异常（${chain.map((c) => `${c.addr} ${c.why}`).join("；")}），涉及额度的操作暂停` : "");
  const by = who(msg.from), byId = msg.from ? msg.from.id : null, updateId = update.update_id ?? null;

  if (p.cmd === "bz") {
    const name = rest.join(" ").slice(0, 40);
    if (r.isL1) return reply((r.isExt ? "这是独立额度地址" : "这是一级地址") + "，不用备注。\n\n" + view());
    if (r.isRoot) return reply("未备注：根地址不参与餐补。\n" + view());
    if (!r.isShareholder) return reply("未备注：本人不是购买股东，没有社区资格。\n" + view());
    if (!r.top) return reply("未备注：该地址不在任何一级伞下。\n" + view());
    if (!r.tag && !name) return reply(`请在地址后面写名称：@机器人 ${addr} 名称`);
    const old = r.tag;
    const changesQuota = !old || r.canAddTiers > 0;
    if (changesQuota && quotaBlocked()) return reply(`未备注：${quotaBlocked()}。\n\n` + view());
    if (!old && !r.qualified) return reply(`未备注：不合格（社区推荐人数不足 ${PER_TIER} 人：自身归属股东 ${r.members} 个，支点本人不计入，已备注下级的整条分支已扣除）。\n` + view());
    if (!old && r.canAddTiers <= 0) return reply(`未备注：上级可用额度不够分 1 档（上级 ${label(r, tags, r.parent)} 可用 ${fmtU(Math.max(0, r.parentAvail || 0))} U，1 档需要 ${fmtU(TIER_USABLE)} U）。\n` + view());
    if (old && !r.canAddTiers && (!name || name === old.name)) {
      const why = r.tiersNow <= r.curTiers ? `该社区已备注 ${r.lockedTiers} 档，按人数应得 ${r.tiersNow} 档，没有升档资格` : `按人数可升 ${r.tiersNow - r.curTiers} 档，但上级 ${label(r, tags, r.parent)} 可用额度只剩 ${fmtU(Math.max(0, r.parentAvail || 0))} U，没有足够的完整档位`;
      return reply(`没有变化（没有可升的档）：${why}。\n` + view());
    }
    const tiers = old ? old.tiers + r.canAddTiers : r.newTiers; // 已有备注只会加档，不会因人数变少自动减档
    const h = { at: now, byName: by, byId, from: old ? old.tiers : 0, to: tiers, name: name || (old && old.name) || "", parent: r.parent, self: r.members, entitled: r.tiersNow, updateId };
    const tag = { ...(old || { at: now, byName: by, byId }), name: h.name, tiers, history: [...((old && old.history) || []), h] };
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
    const arch = (await store.get("deltag:" + addr)) || [];
    arch.push({ at: now, byName: by, byId, chatId, updateId, tag: r.tag });
    await store.put("deltag:" + addr, arch);
    await store.delete("tag:" + addr);
    tags.delete(addr);
    return reply(`已删除备注「${r.tag.name || ""}」（原 ${r.tag.tiers} 档，删除前的内容已存档）。\n\n` + view());
  }

  if (p.cmd === "bx") {
    if (!r.tag && !r.isL1) return reply("这个地址还没有备注，不能录入报销。先 @机器人 地址 名称 备注。\n\n" + view());
    if (quotaBlocked()) return reply(`未录入：${quotaBlocked()}。\n\n` + view());
    const amtS = rest[0] || "";
    const amt = Number(amtS);
    if (!/^\d+(\.\d{1,2})?$/.test(amtS) || !(amt > 0)) return reply("金额不对（必须大于 0，最多两位小数）。格式：/bx 地址 150 12-05 备注");
    let date = bj(now).slice(0, 10), more = rest.slice(1);
    if (more.length) { const d = parseDate(more[0], now); if (d) { date = d; more = more.slice(1); } }
    const note = more.join(" ").slice(0, 100);
    const list = pays.get(addr) || [];
    const dup = list.find((x) => x.date === date && Number(x.amt) === r2(amt) && String(x.note || "") === note && Number(x.at) && now - Number(x.at) <= DUP_WINDOW);
    if (dup) return reply(`未录入：${DUP_WINDOW / 60} 分钟内已录入过同一笔（${date} ${fmtU(amt)} U${note ? " " + note : ""}，录入人 ${dup.byName || "—"}），防止重复提交。确实是另一笔，请在备注里写明区别再发。`);
    const avail = r.ledger.get(addr).available;
    if (amt > avail + 1e-9) return reply(`超出本地址可用额度：可用 ${fmtU(Math.max(0, avail))} U，本次 ${fmtU(amt)} U，未录入。\n\n` + view());
    const rec = { id: `bx-${now}-${addr.slice(2, 8)}-${list.length + 1}`, date, amt: r2(amt), note, at: now, byName: by, byId, chatId, updateId, l1: r.isL1 ? addr : r.top, community: r.tag ? addr : null, parent: r.isL1 ? null : r.parent, status: "ok" };
    const next = [...list, rec];
    await store.put("pay:" + addr, next);
    pays.set(addr, next);
    return reply(`✅ 已录入：${date} 报销 ${fmtU(amt)} U（记录号 ${rec.id}）\n\n` + view());
  }

  if (p.cmd === "chehui") {
    const list = pays.get(addr) || [];
    if (!list.length) return reply("这个地址没有报销记录。");
    const last = list[list.length - 1];
    const left = list.slice(0, -1);
    const rv = [...(revs.get(addr) || []), { id: `rev-${now}-${addr.slice(2, 8)}-${(revs.get(addr) || []).length + 1}`, at: now, byName: by, byId, chatId, updateId, index: list.length - 1, record: last }];
    await store.put("rev:" + addr, rv); // 先写撤回事件，原记录完整保存在事件里
    revs.set(addr, rv);
    if (left.length) { await store.put("pay:" + addr, left); pays.set(addr, left); }
    else { await store.delete("pay:" + addr); pays.delete(addr); }
    return reply(`已撤回：${last.date} 报销 ${fmtU(last.amt)} U（原记录已转入撤回记录，可用 /bxcx ${addr} 查看）\n\n` + view());
  }
  return null;
}

/** /bxcx：按日期查全部报销，或按地址查（可加日期）。撤回事件一起列出。 */
export function payQuery(args, pays, revs, tags, now) {
  const parts = String(args || "").split(/\s+/).filter(Boolean);
  const a = parts.find(isAddr);
  const dS = parts.find((s) => !isAddr(s) && !/^\d+$/.test(s));
  const page = +(parts.find((s) => /^\d+$/.test(s) && s.length < 4) || 1);
  const date = dS ? parseDate(dS, now) : null;
  if (dS && !date) return "日期不对。例如：/bxcx 12-05 或 /bxcx 0x地址 12-05";
  if (!a && !date) return "格式：/bxcx 12-05（某天全部报销）或 /bxcx 0x地址 [日期]";
  const rows = [], rrows = [];
  let total = 0, rtotal = 0;
  const addrs = a ? [norm(a)] : [...new Set([...pays.keys(), ...revs.keys()])].sort();
  for (const x of addrs) {
    for (const p of pays.get(x) || []) if (!date || p.date === date) { rows.push(`${a ? "" : `${nameOf(tags, x) || "—"} ${x}\n  `}${payRow(p)}${p.id ? `　#${p.id}` : ""}`); total += Number(p.amt) || 0; }
    for (const r of revs.get(x) || []) if (!date || (r.record && r.record.date === date)) { rrows.push(`${a ? "" : `${x}\n  `}撤回 ${payRow(r.record || {})}　撤回人 ${r.byName || "—"} ${bj(r.at)}`); rtotal += Number(r.record && r.record.amt) || 0; }
  }
  const head = `${a ? `地址 ${norm(a)}` : ""}${date ? ` ${date}` : ""}`.trim() + `：有效报销 ${rows.length} 笔 ${fmtU(r2(total))} U · 撤回 ${rrows.length} 笔 ${fmtU(r2(rtotal))} U`;
  const text = [head, ...rows, ...(rrows.length ? ["撤回记录：", ...rrows] : [])].join("\n");
  return pageOf(paginate(text), page, `/bxcx ${parts.filter((s) => !/^\d+$/.test(s) || s.length >= 4).join(" ")}`);
}

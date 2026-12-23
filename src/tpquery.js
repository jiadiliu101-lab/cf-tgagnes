/**
 * Agnes (@TT996_bot) = TP 只读查询机器人（2026-12-01 起不再有任何开发/服务器/实盘权限）。
 *  - 群：只有被主人授权并绑定根地址的群才回复；只对含 0x 地址的消息查询，
 *        所有命令（含主人的 /grant、/q 等）一律忽略。一个群可绑多个根地址；地址是任一根自身或其伞下即可查。
 *        若多个根都覆盖该地址，用最近的那一个。查询范围是已绑定根的伞下（任意深度），但碰到伞下的一级备注地址就切断：
 *        该一级地址本身及其伞下都查不到（二级/三级备注不切断；与根备注相同的不切断）。
 *        绑在较下层的根，只能查该根自己的伞下，不能往上查。
 *  - 授权管理：仅主人在 @TT996_bot 私聊用 /grant /bind /unbind /rebind /bindall /unbindall /revoke /grants /groups（必须带群ID）。/bindall 开通的群全查不限范围。
 *        @Chat_061bot 不再处理这些命令。
 *  - 未授权群：不回复任何查询；被拉进来或首次见到时私信主人群名和群ID。
 *  - 私聊：只有主人（from.id == ALLOWED_CHAT_ID）可查任意地址、管理授权；其他人保持沉默。
 * 授权数据存在 Durable Object BotStore（同一个 Worker，两个机器人共用）。
 */

import {
  STR_ZH, detectLocal, resolveLang, getStrings, stripBlockedUrls, classifyTokenAddr, replyTokenContract, relayGroupMessage, handleOwnerReply, handleRCommand, pendingList, ensureOwnerMenu, handleKbCommand, faqReport,
  translate, isZh, getBotIdentity, isAddressedToBot,
} from "./csrelay.js";
import { remoteQuery, remotePeriod } from "./tpq-remote.js";
import { aiEnabledFor, periodForAddrMsg } from "./ai-qa.js";
import { runDailyReportCron, storeLock } from "./tp-daily-report.mjs";
import { loadSettings, handleSettingsDm, localText, withPrefix } from "./bot-settings.js";
import { appendPresaleToCard } from "./presale-client.mjs";

const UA = "Mozilla/5.0 (compatible; cf-tgagnes-tpq/1.0)";
const ADDR_G = /0x[0-9a-fA-F]{40}/g;
const ADDR_FULL = /^0x[0-9a-fA-F]{40}$/;
export const MAX_ROOTS = 30;

/** 读出授权里的根地址列表。兼容只有 legacy g.root 的旧记录。 */
export function grantRoots(g) {
  if (!g) return [];
  const raw = Array.isArray(g.roots) && g.roots.length ? g.roots : (g.root ? [g.root] : []);
  const out = [];
  const seen = new Set();
  for (const a of raw) {
    const s = String(a || "").toLowerCase();
    if (!ADDR_FULL.test(s) || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= MAX_ROOTS) break;
  }
  return out;
}

export function normalizeGrant(g) {
  if (!g) return null;
  const roots = grantRoots(g);
  const all = g.all === true;
  if (!roots.length && !all) return null;
  const chatId = String(g.chatId || "");
  const out = { ...g, chatId, roots, root: roots[0] || null };
  if (all) out.all = true; else delete out.all;
  return out;
}

export function isAllGrant(g) { return !!(g && g.all === true); }

/** 从参数里连续取出 0x 地址，其余当作备注。 */
export function parseRootArgs(args) {
  const addrs = [];
  const seen = new Set();
  let i = 0;
  const list = Array.isArray(args) ? args : [];
  for (; i < list.length; i++) {
    const a = String(list[i] || "").toLowerCase();
    if (!ADDR_FULL.test(a)) break;
    if (!seen.has(a)) { seen.add(a); addrs.push(a); }
  }
  const note = list.slice(i).join(" ").slice(0, 60);
  return { addrs, note };
}

function formatRootsList(roots, all = false) {
  const rs = grantRoots({ roots });
  if (all) return "全查（不限范围）" + (rs.length ? "\n   " + (rs.length === 1 ? "根地址 " + rs[0] : "根地址 " + rs.length + " 个\n   " + rs.join("\n   ")) : "");
  if (!rs.length) return "未绑定根地址";
  if (rs.length === 1) return "根地址 " + rs[0];
  return "根地址 " + rs.length + " 个\n   " + rs.join("\n   ");
}
const DEFAULT_BASE = "https://tp-dashboard-aeg.pages.dev";
export const NO_PERM = STR_ZH.noPerm; // 默认话术，私聊 /设置 可改
const MAX_HOPS = 40; // uplines 每个文件最多 10 层，最多再追 40 个文件
export const RL_USER_PER_MIN = 5;
export const RL_GROUP_PER_MIN = 20;
export const RL_USER_PER_HOUR = 40;

/**
 * 备注以「二级」「三级」或 L2/L3 开头（可跟冒号、横线、空格等，大小写不敏感）视为下级标签。
 * 推荐写法：二级（谦哥）：张三（半角括号、冒号变体亦可）。括号内是声称的一级标签，仅供看板核对。
 * 其余有内容的备注一律为一级。一级标签会切断群查询范围（见 cutByFirstLevel），也用于大区/小区展示。
 */
const LOWER_RE = /^(?:二级|三级|l2|l3)(?![0-9a-z])/i;
const STRUCTURED_RE = /^(二级|三级|l2|l3)(?![0-9a-z])\s*[（(]\s*([^（）()]+?)\s*[）)]\s*[:：\-—–]?\s*(.*)$/i;

export function parseNoteLabel(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const m = s.match(STRUCTURED_RE);
  if (m) {
    const tag = m[1].toLowerCase();
    const level = tag === "三级" || tag === "l3" ? 3 : 2;
    const claimedParent = m[2].trim();
    const name = (m[3] || "").trim();
    return { raw: s, level, levelLabel: level === 3 ? "三级" : "二级", claimedParent: claimedParent || null, name };
  }
  if (LOWER_RE.test(s)) {
    const tag = s.match(/^(二级|三级|l2|l3)/i)[1].toLowerCase();
    const level = tag === "三级" || tag === "l3" ? 3 : 2;
    return { raw: s, level, levelLabel: level === 3 ? "三级" : "二级", claimedParent: null, name: s };
  }
  return { raw: s, level: 1, levelLabel: "一级", claimedParent: null, name: s };
}

export function isLowerLevelLabel(label) {
  const p = parseNoteLabel(label);
  return !!(p && p.level >= 2);
}

export function isFirstLevelLabel(label) {
  const p = parseNoteLabel(label);
  return !!(p && p.level === 1);
}

// 群查询规则说明（一级标签切断访问）。不要再把这段发到任何群；授权/绑定/入群都不发群公告。
export const AGNES_GROUP_HELP =
  "TP 地址查询（只读）\n" +
  "直接发送一个 0x 地址即可查询：个人/伞下的入金、已领取、待领取（不必 @）。\n" +
  "问项目问题请 @本机器人 或「回复」机器人的消息；未 @ 的普通聊天不会回复、也不会转接。@ 可以写在句子中间或末尾，避免只发一个 @TT996_bot 被 Telegram 当成不可用命令。\n" +
  "若直接发地址没有回复：把本机器人设为群管理员，或在 @BotFather 对 @TT996_bot 执行 /setprivacy → Disable，再把机器人移出后重新拉进本群。\n" +
  "只能查询本群已绑定的任一根地址自身或其伞下的地址，深度不限；伞下的一级标签地址及其伞下不能查（二级/三级标签不影响）。一个群可以绑定多个根地址。若绑的是较下层的地址，只能查它自己的伞下，不能往上查。";

export const AGNES_DM_HELP =
  "Agnes 现在是 TP 只读查询机器人。\n" +
  "私聊（仅你）：直接发 0x 地址，查询任意地址。\n" +
  "群里：直接发 0x 地址即可查业绩（不必 @）。问项目问题需要 @本机器人 或回复机器人的消息，才会 FAQ 解答或回复「反馈中」并转给你；未 @ 的普通聊天（包括你自己发的）完全不回。成员只能查本群已绑定的任一根地址自身或其伞下（深度不限），碰到伞下的一级标签地址就切断：该地址及其伞下查不到（二级/三级标签不影响）。若绑的是较下层的地址，不能往上查。一个群可以绑定多个根地址。\n" +
  "授权管理只在本机器人私聊（必须带群ID）：\n" +
  "/groups  查看已知群（群名、群ID、已绑的全部根地址）\n" +
  "/grant 群ID 0x根地址 [更多根地址] [备注]  授权群并绑定根地址（已授权则追加）\n" +
  "/bind 群ID 0x根地址 [更多根地址]  给群追加根地址；不带参数会列出群，再回复「序号 0x根地址」\n" +
  "/unbind 群ID 0x根地址  解绑其中一个根地址（解绑最后一个会同时撤销授权）\n" +
  "/rebind 群ID 0x新根地址 [更多根地址]  改绑，用新的根地址列表替换全部\n" +
  "/bindall 群ID  开通全查（群里可查任意地址，不限范围）\n" +
  "/unbindall 群ID  关闭全查（恢复按根地址范围）\n" +
  "/revoke 群ID [退群]  撤销授权（加「退群」让 Agnes 同时退出）\n" +
  "/grants  查看全部授权（含全部根地址）\n" +
  "群ID：把 @TT996_bot 拉进群后，会私信你群名和群ID；也可用 /groups 查看。\n" +
  "\n客服转接（侧边菜单 Menu 里也有）：\n" +
  "/pending  待回复问题\n" +
  "/bind  绑定群根地址（可一次多个）\n" +
  "/unbind  解绑一个根地址\n" +
  "/groups  已绑定的群\n" +
  "/find  查地址（直接发 0x 地址也行）\n" +
  "/设置  查看 / 修改 AI 问答开关、群里回复话术、限流（也可以直接说，例如「把不在范围的回复改成……」，回「确认」生效、「撤销」恢复）\n" +
  "/kb  知识库（AI 只按你提供的资料自动答疑，没把握就走「反馈中」转给你）；/faq 看 AI 已答记录\n" +
  "群里成员 @本机器人 或回复机器人消息提出的非地址问题，我会先按知识库回答；答不上再回复「此问题我只能反馈中，抱歉请稍等！」（按对方语言）并转到这里。对转发的那条消息点「回复」写答案，我会发回群里（自动翻译成对方语言）。也可用 /r 编号 内容。\n" +
  "开发、服务器、实盘相关命令已从 Agnes 移除，请用 @Nvidia_0bot。";

export const GRANT_HELP =
  "群授权（仅 @TT996_bot 私聊，必须带群ID；一个群最多 30 个根地址）：\n" +
  "  /groups  查看已知群（群名、群ID、已绑的全部根地址）\n" +
  "  /grant 群ID或@群用户名 0x根地址 [更多根地址] [备注]  授权并绑定（已授权则追加）\n" +
  "  /bind 群ID或@群用户名 0x根地址 [更多根地址]  追加根地址\n" +
  "  /unbind 群ID或@群用户名 0x根地址 [更多根地址]  解绑指定根地址\n" +
  "  /rebind 群ID或@群用户名 0x新根地址 [更多根地址]  用新列表替换全部根地址\n" +
  "  /bindall 群ID或@群用户名  开通全查（不限范围）\n" +
  "  /unbindall 群ID或@群用户名  关闭全查\n" +
  "  /revoke 群ID或@群用户名 [退群]\n" +
  "  /grants  查看全部授权\n" +
  "群ID：把 @TT996_bot 拉进群后，会私信你群名和群ID；也可发 /groups。";

// ---------------- helpers ----------------

const f = (n, d = 2) => (n == null || n === "" || isNaN(Number(n)) ? "-" : Number(n).toLocaleString("en-US", { maximumFractionDigits: d }));
const bj = (ts) => (ts ? new Date((ts + 8 * 3600) * 1000).toISOString().replace("T", " ").slice(0, 16) : "-");
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function base(env) {
  return String(env.TP_DASHBOARD_URL || DEFAULT_BASE).replace(/\/+$/, "");
}

export function ownerId(env) {
  return String(env.ALLOWED_CHAT_ID || "");
}

export function isOwner(msg, env) {
  const o = ownerId(env);
  return !!o && String(msg?.from?.id ?? "") === o && !msg?.from?.is_bot;
}

export function agnesBotId(env) {
  return String(env.TELEGRAM_BOT_TOKEN || "").split(":")[0];
}

// 免费套餐一次请求最多 50 次子请求：同一地址/今日文件 60 秒内只取一次（isolate 内存缓存）。
// fetch 同时带 cf.cacheTtl 60（边缘缓存，不另占子请求）。5xx 不缓存；抛错不写入 isolate。
const jsonCache = new Map();
let JSON_CACHE_TTL = 60 * 1000;
let JSON_CACHE_MAX = 400;
const jsonInflight = new Map(); // 同一地址并发请求只拉一次
/** 查询服务器（常驻进程）用更大的缓存；Worker 保持默认。 */
export function setJsonCacheLimits({ ttlMs, max } = {}) {
  if (Number(ttlMs) > 0) JSON_CACHE_TTL = Number(ttlMs);
  if (Number(max) > 0) JSON_CACHE_MAX = Number(max);
}
let notesCache = { at: 0, data: null, ok: false };
export function clearJsonCache() {
  jsonCache.clear();
  notesCache = { at: 0, data: null, ok: false };
}

async function getJson(env, path, ttl = 60) {
  if (path.startsWith("/bot/a/") || path === "/bot/today.json") {
    const k = base(env) + path;
    const hit = jsonCache.get(k);
    if (hit && Date.now() - hit.at < JSON_CACHE_TTL) return hit.v;
    if (jsonInflight.has(k)) return jsonInflight.get(k);
    const p = getJsonRaw(env, path, ttl);
    jsonInflight.set(k, p);
    let v;
    try { v = await p; } finally { jsonInflight.delete(k); }
    if (jsonCache.size >= JSON_CACHE_MAX) jsonCache.delete(jsonCache.keys().next().value);
    jsonCache.set(k, { at: Date.now(), v });
    return v;
  }
  return getJsonRaw(env, path, ttl);
}

async function getJsonRaw(env, path, ttl = 60) {
  const h = { "user-agent": UA, accept: "application/json" };
  if (path.startsWith("/api/") && env.TP_NOTES_TOKEN) h["X-Edit-Token"] = env.TP_NOTES_TOKEN; // 备注接口已加锁
  const edgeTtl = path.startsWith("/api/") ? 0 : ttl;
  const r = await fetch(base(env) + path, {
    headers: h,
    cf: {
      cacheTtl: edgeTtl,
      cacheTtlByStatus: edgeTtl ? { "200-299": edgeTtl, "404": edgeTtl, "500-599": 0 } : { "200-599": 0 },
    },
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("dashboard " + r.status);
  const t = await r.text();
  if (/^\s*</.test(t)) return null; // Pages 对缺失文件回 index.html
  try { return JSON.parse(t); } catch { throw new Error("bad json"); }
}

export async function getAddr(env, addr) {
  return getJson(env, "/bot/a/" + addr.toLowerCase() + ".json");
}

async function getNotes(env) {
  try {
    return await getNotesOrThrow(env);
  } catch { return {}; }
}

/**
 * 展开 rec.uplines：每个文件最多 10 个上级，不够就取第 10 个的文件继续往上。
 * 遇到 stopAt / stopSet 里任意地址就停（先匹配 stopAt，再匹配 stopSet）。
 * 这样 31 层只需 4 次取文件（本地址 + 3 次续跳），不必一层一次。
 */
export async function collectUplines(env, rec, { stopAt, stopSet, maxHops = MAX_HOPS } = {}) {
  const stops = stopSet instanceof Set ? stopSet : (stopSet ? new Set([...stopSet].map((x) => String(x).toLowerCase())) : null);
  const stop = stopAt ? String(stopAt).toLowerCase() : "";
  const chain = [];
  let cur = rec;
  for (let hop = 0; hop <= maxHops && cur; hop++) {
    const ups = (cur.uplines || []).map((x) => String(x).toLowerCase());
    for (const u of ups) {
      chain.push(u);
      if (stop && u === stop) return { chain, found: true, root: u, complete: true };
      if (stops && stops.has(u)) return { chain, found: true, root: u, complete: true };
    }
    if (ups.length < 10) return { chain, found: false, complete: true };
    cur = await getAddr(env, ups[ups.length - 1]);
  }
  return { chain, found: false, complete: false };
}

/** 地址的上级链（从直接上级开始）。遇到 stopAt（根地址）就停，返回 {chain, found}。 */
export async function upChain(env, rec, stopAt) {
  const r = await collectUplines(env, rec, { stopAt });
  return { chain: r.chain, found: r.found, complete: r.complete };
}

/** 沿上级链向上走，遇到 stopSet 里任意地址就停（最近的那个）。 */
export async function upChainAny(env, rec, stopSet) {
  const r = await collectUplines(env, rec, { stopSet });
  return { chain: r.chain, found: r.found, root: r.root, complete: r.complete };
}

/**
 * 在多个根里选出覆盖该地址的最近根：地址本身是根，或沿上级链遇到的第一个根。
 * 不在任何根伞下则返回 null。
 */
export async function pickQueryRoot(env, addr, roots) {
  const rs = grantRoots({ roots });
  addr = String(addr || "").toLowerCase();
  if (!rs.length || !ADDR_FULL.test(addr)) return null;
  if (rs.includes(addr)) return addr;
  const rec = await getAddr(env, addr);
  if (!rec) return null;
  const r = await upChainAny(env, rec, new Set(rs));
  return r.found ? r.root : null;
}

/** 子备注：最近的有备注祖先（含自己）+ 层数，例如 公司1、公司2。limitIdx 之外的祖先不使用。 */
export function subLabel(addr, chain, notes, limitIdx = Infinity) {
  if (notes[addr]) return notes[addr];
  for (let i = 0; i < chain.length && i <= limitIdx; i++) {
    const n = notes[chain[i]];
    if (n) return n + (i + 1);
  }
  return "";
}

function tokenLine(usdt, tp) {
  return `USDT ${f(usdt)} ｜ TP ${f(tp, 4)}`;
}

/** 业务日（北京时间 UTC+8 切日），只显示日期，不带时间和时区文字。 */
export function businessDate(now = Date.now()) {
  return new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

export function formatQuery(a, S = STR_ZH, date) {
  const sep = S === STR_ZH || /[\u3040-\u30ff\u4e00-\u9fff]/.test(S.addr || "") ? "：" : ": ";
  const tok = (usdt, tp) => `USDT ${f(usdt)} ｜ TP ${f(tp, 4)}`;
  const brk = (t, n, s2) => `${S.total} ${f(t)} U（${S.node} ${f(n)} + ${S.sub} ${f(s2)}）`;
  const d = date || a.todayDate || businessDate();
  const lines = [
    `${S.addr}${sep}${a.address}`,
    `${S.date}${sep}${d}`,
    `${S.personalIn}${sep}${brk(a.personalUsdt, a.personalNodeUsdt, a.personalSubUsdt)}`,
    `${S.personalClaimed}${sep}${tok(a.personalWithdraw, a.tpReceived)}`,
    `${S.personalPending}${sep}${tok(a.personalPendingUsdt, a.personalPendingTp)}`,
    `${S.teamIn}${sep}${brk(a.teamUsdt, a.teamNodeUsdt, a.teamSubUsdt)}`,
    a.daquNodeUsdt != null && a.daquSubUsdt != null
      ? `${S.daqu}${sep}${brk(a.daquUsdt, a.daquNodeUsdt, a.daquSubUsdt)}`
      : `${S.daqu}${sep}${f(a.daquUsdt)} U`,
    a.xiaoquNodeUsdt != null && a.xiaoquSubUsdt != null
      ? `${S.xiaoqu}${sep}${brk(a.xiaoquUsdt, a.xiaoquNodeUsdt, a.xiaoquSubUsdt)}`
      : `${S.xiaoqu}${sep}${f(a.xiaoquUsdt)} U`,
  ];
  if (a.todayUmbrellaUsdt != null && a.todayUmbrellaUsdt !== "") lines.push(`${S.todayIn}${sep}${f(a.todayUmbrellaUsdt)} U`);
  if (a.todayUmbrellaReg != null && a.todayUmbrellaReg !== "") lines.push(`${S.todayReg}${sep}${f(a.todayUmbrellaReg, 0)} ${S.people}`);
  lines.push(`${S.teamClaimed}${sep}${tok(a.teamWithdraw, a.teamTpReceived)}`);
  lines.push(`${S.teamPending}${sep}${tok(a.teamPendingUsdt, a.teamPendingTp)}`);
  return lines.join("\n");
}

let todayCache = { at: 0, data: null };
export function clearTodayCache() {
  todayCache = { at: 0, data: null };
  for (const k of [...jsonCache.keys()]) {
    if (String(k).includes("/bot/today.json")) jsonCache.delete(k);
  }
}

async function getToday(env) {
  if (todayCache.data && Date.now() - todayCache.at < JSON_CACHE_TTL) return todayCache.data;
  try {
    const j = await getJson(env, "/bot/today.json", 60);
    if (j && typeof j === "object") { todayCache = { at: Date.now(), data: j }; return j; }
  } catch { /* 缺文件或出错时用旧缓存，不把错误写成成功 */ }
  return todayCache.data;
}

/** 附上今日伞下入金/注册及看板业务日。字段缺失则不加，查询不失败。 */
export async function attachToday(env, rec) {
  if (!rec) return rec;
  const out = { ...rec };
  const addr = String(rec.address || "").toLowerCase();
  let file = null;
  try { file = await getToday(env); } catch { file = null; }
  const row = file && file.addresses && (file.addresses[addr] || file.addresses[String(rec.address || "")]);
  if (out.todayUmbrellaUsdt == null && row && row.todayUmbrellaUsdt != null) out.todayUmbrellaUsdt = row.todayUmbrellaUsdt;
  if (out.todayUmbrellaReg == null && row && row.todayUmbrellaReg != null) out.todayUmbrellaReg = row.todayUmbrellaReg;
  const d = file && file.todayBeijing && file.todayBeijing.date;
  if (d && /^\d{4}-\d{2}-\d{2}$/.test(String(d))) out.todayDate = String(d);
  return out;
}

const CUT_PAIRS = [
  ["teamUsdt", "personalUsdt", "teamUsdt"],
  ["teamSubUsdt", "personalSubUsdt", "teamSubUsdt"],
  ["teamNodeUsdt", "personalNodeUsdt", "teamNodeUsdt"],
  ["teamWithdraw", "personalWithdraw", "teamWithdraw"],
  ["teamTpReceived", "tpReceived", "teamTpReceived"],
  ["teamPendingUsdt", "personalPendingUsdt", "teamPendingUsdt"],
  ["teamPendingTp", "personalPendingTp", "teamPendingTp"],
];

function cutMetrics(rec) {
  if (!rec) return {};
  const m = { address: String(rec.address || "").toLowerCase() };
  for (const [, p, t] of CUT_PAIRS) {
    m[p] = Number(rec[p]) || 0;
    m[t] = Number(rec[t]) || 0;
  }
  return m;
}

/** 从查询对象的伞下数字里扣掉切断点（及其伞下）的个人+伞下。 */
export function subtractCuts(rec, cuts) {
  const out = { ...rec };
  for (const [dest, p, t] of CUT_PAIRS) {
    let s = Number(out[dest]) || 0;
    for (const c of cuts || []) s -= (Number(c[p]) || 0) + (Number(c[t]) || 0);
    out[dest] = s;
  }
  return out;
}

/** 顶层切断点：不位于另一个切断点之下。 */
export function maximalCuts(cands) {
  const set = new Set((cands || []).map((c) => c.address));
  return (cands || []).filter((c) => !(c.chain || []).some((u) => set.has(u)));
}

/** 大区 = Σ(个人+伞下) of nearest labelled descendants. 小区 = 伞下 − 大区. 伞下 = 大区 + 小区. */
export function daquUsdt(descendants) {
  let s = 0;
  for (const c of descendants || []) s += (Number(c.personalUsdt) || 0) + (Number(c.teamUsdt) || 0);
  return s;
}

/** 小区 = 伞下 − Σ(个人+伞下) of nearest labelled descendants. Same as dashboard PR #28. */
export function xiaoquUsdt(teamUsdt, descendants) {
  return (Number(teamUsdt) || 0) - daquUsdt(descendants);
}

/**
 * 该地址伞下最近一层备注地址（一级和「二级/三级（X）：Y」都算，与看板重点地址相同）。
 * 嵌在更近备注之下的标签不重复扣除。
 */
export async function nearestLabelledDescendants(env, addr, notes, ancestorSet) {
  addr = String(addr || "").toLowerCase();
  const cands = [];
  const self = await getAddr(env, addr).catch(() => null);
  // 完整上级链（不只文件里截断的 10 个）：祖先不必再取文件；旁支用「先碰到祖先就停」避免沿 31 层链一路跳。
  let ancestors = ancestorSet;
  if (!ancestors) {
    const walked = self ? await collectUplines(env, self) : { chain: [] };
    ancestors = new Set(walked.chain || []);
  }
  ancestors = ancestors instanceof Set ? new Set(ancestors) : new Set(ancestors || []);
  ancestors.add(addr);
  const selfTeam = self && Number.isFinite(Number(self.teamCount)) && self.teamCount != null ? Number(self.teamCount) : null;
  const selfDepth = self && Number.isFinite(Number(self.teamDepth)) && self.teamDepth != null ? Number(self.teamDepth) : null;
  // 每个备注地址独立判断；Worker 默认逐个（并发 1），查询服务器设置 env.TPQ_CONCURRENCY 并行。
  const check = async (naddr) => {
    if (naddr === addr || ancestors.has(naddr)) return null;
    const rec = await getAddr(env, naddr);
    if (!rec) return null;
    if (selfTeam != null && rec.teamCount != null && Number.isFinite(Number(rec.teamCount)) && Number(rec.teamCount) >= selfTeam) return null;
    if (selfDepth != null && rec.teamDepth != null && Number.isFinite(Number(rec.teamDepth)) && Number(rec.teamDepth) >= selfDepth && selfDepth > 0) return null;
    const ups = (rec.uplines || []).map((x) => String(x).toLowerCase());
    const idx = ups.indexOf(addr);
    if (idx >= 0) return { address: naddr, chain: ups.slice(0, idx + 1), ...cutMetrics(rec) };
    // 前 10 个上级已碰到本地址的祖先，却没碰到本地址：是旁支/堂兄，不必再 hop。
    if (ups.some((u) => ancestors.has(u))) return null;
    // 后代最多在 teamDepth 层内。深度 ≤ 10 时必然出现在本文件 uplines 里，没有就不是后代。
    if (selfDepth != null && selfDepth > 0 && selfDepth <= 10) return null;
    const cap = selfDepth != null && selfDepth > 0 ? Math.max(1, Math.ceil(selfDepth / 10)) : 4;
    const r = await collectUplines(env, rec, { stopAt: addr, stopSet: ancestors, maxHops: cap });
    return r.found && r.root === addr ? { address: naddr, chain: r.chain, ...cutMetrics(rec) } : null;
  };
  const list = Object.keys(notes || {});
  const found = new Array(list.length).fill(null);
  const conc = Math.max(1, Math.min(32, Number(env && env.TPQ_CONCURRENCY) || 1));
  let next = 0;
  const run = async () => { while (next < list.length) { const i = next++; found[i] = await check(list[i]); } };
  await Promise.all(Array.from({ length: Math.min(conc, list.length || 1) }, run));
  for (const c of found) if (c) cands.push(c);
  return maximalCuts(cands);
}

const isNum = (v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));

/**
 * 大区 / 小区（2026-12-05 用户定的规则）：
 *   大区 = 业绩最大的一条直推线（该直推本人 + 其伞下），随业绩变化自动切换；
 *   小区 = 伞下 − 大区（其余直推线之和）；
 *   只有 1 个直推（一条线下去）时整个伞下都是大区、小区 0；没有直推时大区、小区都为 0。
 * 只用地址文件里的 directs（看板已按 个人+伞下 从大到小排好，最多 50 条，最大那条一定在内）和 directsTotal。
 * 小区再拆 1000U股东 + 认购；两项有负数或相加不等于小区合计时不拆。
 */
export function bigLegSplit(rec) {
  const directs = Array.isArray(rec && rec.directs) ? rec.directs : [];
  const total = isNum(rec && rec.directsTotal) ? Number(rec.directsTotal) : directs.length;
  const out = { daquUsdt: 0, xiaoquUsdt: 0, bigLeg: null };
  const splitOk = isNum(rec && rec.teamNodeUsdt) && isNum(rec && rec.teamSubUsdt);
  if (total < 1 || !directs.length) {
    if (splitOk) { out.daquNodeUsdt = 0; out.daquSubUsdt = 0; out.xiaoquNodeUsdt = 0; out.xiaoquSubUsdt = 0; }
    return out;
  }
  let best = null, bestV = -Infinity;
  for (const d of directs) {
    const v = (Number(d && d.personalUsdt) || 0) + (Number(d && d.teamUsdt) || 0);
    if (v > bestV) { bestV = v; best = d; }
  }
  out.daquUsdt = bestV;
  out.xiaoquUsdt = (Number(rec.teamUsdt) || 0) - bestV;
  out.bigLeg = String((best && best.address) || "").toLowerCase() || null;
  if (splitOk) {
    const legNode = (Number(best.personalNodeUsdt) || 0) + (Number(best.teamNodeUsdt) || 0);
    const legSub = bestV - legNode;
    // 大区也拆 1000U股东 + 认购（该直推线的股东金额；认购 = 线业绩 − 股东）。
    if (legNode > -0.005 && legSub > -0.005) { out.daquNodeUsdt = legNode; out.daquSubUsdt = legSub; }
    const xn = Number(rec.teamNodeUsdt) - legNode;
    const xs = Number(rec.teamSubUsdt) - legSub;
    if (xn > -0.005 && xs > -0.005 && Math.abs(xn + xs - out.xiaoquUsdt) < 0.01) {
      out.xiaoquNodeUsdt = xn;
      out.xiaoquSubUsdt = xs;
    }
  }
  return out;
}

/** 给查询卡片附上大区 / 小区（不再按备注团队计算，也不需要额外请求）。参数保持兼容。 */
export async function attachXiaoqu(env, rec, notes, ancestorSet) {
  return { ...rec, ...bigLegSplit(rec) };
}

export function notesSig(notes) {
  return Object.keys(notes || {}).sort().map((k) => k + "=" + notes[k]).join("\n");
}

/** 有标签且与根标签不同（空白不算标签）。 */
export function isOtherLabel(label, rootLabel) {
  const a = String(label || "").trim();
  if (!a) return false;
  return a !== String(rootLabel || "").trim();
}

/** 地址自身或上级链上是否碰到切断点。 */
export function blockedByCuts(addr, chain, cuts) {
  const set = new Set((cuts || []).map((c) => c.address));
  if (set.has(addr)) return true;
  return (chain || []).some((u) => set.has(u));
}

/** 落在 address 伞下的顶层切断点。 */
export function cutsUnder(addr, root, cuts) {
  if (addr === root) return cuts || [];
  return (cuts || []).filter((c) => c.address === addr || (c.chain || []).includes(addr));
}

export function formatCutsSummary(scope) {
  if (!scope) return "";
  const { rootLabel, cuts, labelledExcluded } = scope;
  const top = cuts || [];
  const n = labelledExcluded != null ? labelledExcluded : top.length;
  const names = top.map((c) => c.label || c.address.slice(0, 10));
  const rootBit = rootLabel ? "根标签「" + rootLabel + "」" : "根地址无标签";
  if (!n && !top.length) return rootBit + "，伞下无其他一级标签（查询范围是整个根伞下）";
  return rootBit + "，伞下一级标签地址 " + n + " 个（顶层 " + top.length + " 个" + (names.length ? "：" + names.join("、") : "") + "；这些地址及其伞下本群查不到）";
}

const cutsCache = new Map();
export function clearCutsCache() {
  cutsCache.clear();
  jsonCache.clear();
  notesCache = { at: 0, data: null, ok: false };
}
const CUTS_TTL = 60 * 1000;
const NOTES_TTL = 60 * 1000;

/**
 * 收集根地址伞下的「一级标签」（备注不以「二级」「三级」或 L2/L3 开头），供 /grants 说明和大区/小区使用。
 * 这些一级标签会切断群查询范围。
 */
export async function loadScope(env, root) {
  root = String(root || "").toLowerCase();
  const notes = await getNotesOrThrow(env);
  const sig = notesSig(notes);
  const hit = cutsCache.get(root);
  if (hit && hit.sig === sig && Date.now() - hit.at < CUTS_TTL) return hit.scope;
  const rootLabel = notes[root] || "";
  const cands = [];
  for (const [addr, label] of Object.entries(notes)) {
    if (addr === root || !isFirstLevelLabel(label)) continue;
    if (rootLabel && String(label).trim() === String(rootLabel).trim()) continue; // 与根同标签不切断
    const rec = await getAddr(env, addr);
    if (!rec) continue;
    const r = await upChain(env, rec, root);
    if (!r.found) continue;
    cands.push({ address: addr, label, chain: r.chain, ...cutMetrics(rec) });
  }
  const cuts = maximalCuts(cands);
  const scope = { root, rootLabel, cuts, labelledExcluded: cands.length, notes };
  cutsCache.set(root, { at: Date.now(), sig, scope });
  return scope;
}

export async function loadNotes(env) { return getNotesOrThrow(env); }

async function getNotesOrThrow(env) {
  if (notesCache.ok && Date.now() - notesCache.at < NOTES_TTL) return notesCache.data;
  const h = { "user-agent": UA, accept: "application/json" };
  if (env.TP_NOTES_TOKEN) h["X-Edit-Token"] = env.TP_NOTES_TOKEN;
  // 查询服务器没有备注密钥：经 Worker 的 /tpq/notes 读（TP_NOTES_URL + x-tpq-key）。
  if (env.TP_NOTES_URL && env.TP_NOTES_URL_KEY) h["x-tpq-key"] = env.TP_NOTES_URL_KEY;
  // 备注带鉴权头，不用边缘 Cache API，只做 isolate 60 秒缓存；出错不写入。
  const r = await fetch(env.TP_NOTES_URL || (base(env) + "/api/notes"), { headers: h, cf: { cacheTtl: 0 } });
  if (!r.ok) throw new Error("notes " + r.status);
  const t = await r.text();
  if (/^\s*</.test(t)) throw new Error("notes html");
  const j = JSON.parse(t);
  const out = {};
  for (const [k, v] of Object.entries((j && j.notes) || {})) {
    const note = typeof v === "string" ? v : v && (v.note ?? v.text ?? v.label);
    if (note) out[k.toLowerCase()] = String(note);
  }
  notesCache = { at: Date.now(), data: out, ok: true };
  return out;
}

/**
 * 群查询的一级切断：被查地址自身，或它与根之间（不含根）任一上级带一级备注，就不在本群范围内。
 * 与根备注相同的一级备注视为根自己团队，不切断。二级/三级备注不切断。
 */
export function cutByFirstLevel(addr, chain, root, notes) {
  addr = String(addr || "").toLowerCase();
  root = String(root || "").toLowerCase();
  if (addr === root) return false;
  const rootLabel = String((notes || {})[root] || "").trim();
  const hits = (a) => {
    const n = String((notes || {})[a] || "").trim();
    return !!n && n !== rootLabel && isFirstLevelLabel(n);
  };
  if (hits(addr)) return true;
  for (const u of chain || []) {
    if (u === root) break;
    if (hits(u)) return true;
  }
  return false;
}

/** 和 scopedQuery 同一套范围规则（根伞下 + 一级切断），只回答「能不能查」。给 AI 业绩问答用。 */
export async function inScope(env, addr, root) {
  addr = String(addr || "").toLowerCase();
  root = String(root || "").toLowerCase();
  const rec = await getAddr(env, addr);
  if (!rec) return false;
  let chain = [];
  if (addr !== root) {
    const r = await upChain(env, rec, root);
    if (!r.found) return false;
    chain = r.chain;
  }
  const notes = await getNotesOrThrow(env);
  return !cutByFirstLevel(addr, chain, root, notes);
}

/** 群里按已绑定根的伞下查询；碰到伞下的一级备注地址就切断（该地址及其伞下都查不到）。 */
export async function scopedQuery(env, addr, root, S = STR_ZH) {
  addr = addr.toLowerCase();
  root = root.toLowerCase();
  const rec = await getAddr(env, addr);
  if (!rec) return S.noPerm; // 群里查无此地址在 handleGroup 里先回了「查无此地址」；这里只兜底
  let chain = [];
  if (addr !== root) {
    const r = await upChain(env, rec, root);
    if (!r.found) return S.noPerm; // 不在该根伞下（包括在根的上方）
    chain = r.chain;
  }
  const notes = await getNotesOrThrow(env);
  if (cutByFirstLevel(addr, chain, root, notes)) return S.noPerm;
  // 把已走过的完整上级链传给小区计算，避免再对每个备注地址沿深层链 hop。
  const ancestorSet = new Set([addr, ...chain]);
  return formatQuery(await attachToday(env, await attachXiaoqu(env, rec, notes, ancestorSet)), S);
}

/** 主人私聊：不限范围。 */
export async function ownerQuery(env, addr) {
  addr = addr.toLowerCase();
  const rec = await getAddr(env, addr);
  if (!rec) return "没找到这个地址（还没绑定或数据未更新）。";
  return formatQuery(await attachToday(env, await attachXiaoqu(env, rec)));
}

// ---------------- DO 存储：授权与限流 ----------------

const gKey = (id) => "tpq:grant:" + String(id);

export async function grantStore(storage, path, body) {
  if (path === "/tpq/grant/get") {
    const raw = (await storage.get(gKey(body.chatId))) || null;
    const g = normalizeGrant(raw);
    if (g && raw && (!Array.isArray(raw.roots) || (raw.root || null) !== g.root || raw.all !== g.all || String((raw.roots || []).join(",")) !== g.roots.join(","))) {
      await storage.put(gKey(g.chatId), g);
    }
    return { grant: g };
  }
  if (path === "/tpq/grant/put") {
    const g = normalizeGrant(body.grant || {});
    if (!g || !/^-?\d{5,20}$/.test(String(g.chatId || ""))) return { ok: false, error: "bad" };
    await storage.put(gKey(g.chatId), g);
    return { ok: true };
  }
  if (path === "/tpq/grant/del") {
    const had = !!(await storage.get(gKey(body.chatId)));
    await storage.delete(gKey(body.chatId));
    return { ok: true, had };
  }
  if (path === "/tpq/grant/list") {
    const m = await storage.list({ prefix: "tpq:grant:" });
    const grants = [];
    for (const raw of m.values()) {
      const g = normalizeGrant(raw);
      if (!g) continue;
      if (raw && (!Array.isArray(raw.roots) || (raw.root || null) !== g.root || raw.all !== g.all || String((raw.roots || []).join(",")) !== g.roots.join(","))) {
        await storage.put(gKey(g.chatId), g);
      }
      grants.push(g);
    }
    return { grants };
  }
  if (path === "/tpq/rl") {
    // body: {keys:[{k, limit, win}]}; 全部未超限才计数
    const now = Date.now();
    const keys = Array.isArray(body.keys) ? body.keys.slice(0, 4) : [];
    const states = [];
    for (const { k, limit, win } of keys) {
      const key = "tpq:rl:" + String(k).slice(0, 80);
      const arr = ((await storage.get(key)) || []).filter((t) => now - t < win);
      states.push({ key, arr, limit, win });
    }
    if (states.some((s) => s.arr.length >= s.limit)) return { ok: false };
    for (const s of states) { s.arr.push(now); await storage.put(s.key, s.arr.slice(-200)); }
    return { ok: true };
  }
  if (path.startsWith("/tpq/kv/")) {
    const P = "tpq:x:";
    const k = P + String(body.key || body.prefix || "").slice(0, 100);
    if (path === "/tpq/kv/get") return { value: (await storage.get(k)) ?? null };
    if (path === "/tpq/kv/put") { await storage.put(k, body.value ?? null); return { ok: true }; }
    if (path === "/tpq/kv/del") { await storage.delete(k); return { ok: true }; }
    if (path === "/tpq/kv/incr") { const v = ((await storage.get(k)) || 0) + 1; await storage.put(k, v); return { value: v }; }
    if (path === "/tpq/kv/list") {
      const m = await storage.list({ prefix: k });
      return { items: [...m].map(([kk, v]) => [kk.slice(P.length), v]) };
    }
  }
  if (path === "/tpq/once") {
    // 节流：同一 key 在 ttl 内只放行一次
    const key = "tpq:once:" + String(body.key).slice(0, 80);
    const last = (await storage.get(key)) || 0;
    if (Date.now() - last < (Number(body.ttl) || 3600000)) return { ok: false };
    await storage.put(key, Date.now());
    return { ok: true };
  }
  if (path === "/tpq/seen/put") {
    const s = body.seen || {};
    if (!/^-?\d{5,20}$/.test(String(s.chatId || ""))) return { ok: false, error: "bad" };
    const key = seenKey(s.chatId);
    const old = (await storage.get(key)) || {};
    await storage.put(key, {
      chatId: String(s.chatId),
      title: s.title != null ? String(s.title).slice(0, 128) : (old.title || ""),
      username: s.username != null ? String(s.username).slice(0, 64) : (old.username || ""),
      left: !!s.left,
      firstAt: old.firstAt || s.at || Date.now(),
      lastAt: s.at || Date.now(),
    });
    return { ok: true, first: !old.firstAt };
  }
  if (path === "/tpq/seen/list") {
    const m = await storage.list({ prefix: "tpq:seen:" });
    return { seen: [...m.values()] };
  }
  return { error: "not-found" };
}

const seenKey = (id) => "tpq:seen:" + String(id);

// ---------------- Agnes 更新处理 ----------------

/** 从群消息里取出要查询的地址；不是查询格式返回 null。群文本只当数据，不当指令。 */
export function parseGroupQuery(text, botUser = "TT996_bot", entities = []) {
  const raw = String(text || "").trim();
  if (!raw || raw.length > 500) return null;
  // 群里不处理任何命令（含 /q、/grant、/help），只从普通消息里取地址。
  if (raw.startsWith("/")) return null;
  const addrs = uniqueAddrs(raw);
  if (addrs.length !== 1) return null;
  void botUser; void entities;
  return { addr: addrs[0] };
}

function uniqueAddrs(s) {
  return [...new Set(String(s || "").match(ADDR_G) || [])].map((a) => a.toLowerCase());
}

function isForwardedOrVia(msg) {
  return !!(msg.forward_origin || msg.forward_from || msg.forward_from_chat || msg.forward_sender_name || msg.forward_date || msg.via_bot || msg.is_automatic_forward);
}

/** Telegram「保持匿名」的管理员发群消息时，from 是 GroupAnonymousBot，并带 sender_chat。 */
export const ANON_ADMIN_ID = 1087968824;
export function isAnonymousAdmin(msg) {
  if (!msg || !msg.sender_chat) return false;
  const f = msg.from || {};
  return Number(f.id) === ANON_ADMIN_ID || String(f.username || "").toLowerCase() === "groupanonymousbot";
}

function who(u) {
  if (!u) return "-";
  return [u.first_name, u.last_name].filter(Boolean).join(" ") + (u.username ? " @" + u.username : "") + " (" + u.id + ")";
}

function inStatuses(status) {
  return status === "member" || status === "administrator" || status === "restricted";
}

/** 发给非主人的文字：去掉非官方网址/域名/看板字样；仅保留官方 DApp https://tokenplus.pro。 */
export function publicText(t) {
  return stripBlockedUrls(String(t || ""))
    .replace(/看板/g, "数据")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function plainPayload(p) {
  const out = { ...p, text: publicText(p.text), link_preview_options: { is_disabled: true }, disable_web_page_preview: true };
  delete out.parse_mode; delete out.reply_markup; delete out.entities;
  return out;
}

async function rememberGroup(deps, chat, { left = false } = {}) {
  const chatId = String(chat.id ?? "");
  if (!/^-?\d{5,20}$/.test(chatId)) return null;
  return deps.store("/tpq/seen/put", {
    seen: { chatId, title: chat.title || "", username: chat.username || "", left, at: Date.now() },
  }).catch(() => null);
}

async function notifyOwnerJoin(env, deps, chat, chatId, from, { granted = false } = {}) {
  // 备用 Worker（wrangler.backup.toml）设 TPQ_QUIET_JOIN=1：授权没搬过来，不给主人逐群发「未授权群」私信。
  if (String(env.TPQ_QUIET_JOIN || "") === "1") return false;
  const ok = await deps.store("/tpq/once", { key: "join:" + chatId, ttl: 3600000 }).catch(() => ({ ok: true }));
  if (!ok || !ok.ok) return false;
  const html =
    (granted ? "Agnes 被拉进一个<b>已授权</b>的群：\n" : "Agnes 被拉进一个<b>未授权</b>的群（群里不会回复任何查询）：\n") +
    "群名：" + esc(chat.title) + "\n" +
    "群ID：<code>" + esc(chatId) + "</code>\n" +
    (chat.username ? "用户名：@" + esc(chat.username) + "\n" : "") +
    "拉入人：" + esc(who(from)) + "\n\n" +
    (granted ? "已授权，群成员直接发 0x 地址即可查询。" : (
      "要授权，请私聊 @TT996_bot 复制下面这行，把 0x根地址 换成要绑定的地址：\n" +
      "<code>/grant " + esc(chatId) + " 0x根地址 " + esc(String(chat.title || "").replace(/\s+/g, "").slice(0, 20)) + "</code>\n" +
      "也可发 /groups 查看已知群ID。"
    ));
  await deps.tg("sendMessage", { chat_id: ownerId(env), text: html, parse_mode: "HTML" });
  return true;
}

async function handleMyChatMember(m, env, deps) {
  const chat = m.chat || {};
  const group = chat.type === "group" || chat.type === "supergroup";
  if (!group) return "ignored:my-chat-member-non-group";
  const chatId = String(chat.id ?? "");
  const wasIn = inStatuses(m.old_chat_member && m.old_chat_member.status);
  const nowIn = inStatuses(m.new_chat_member && m.new_chat_member.status);
  if (!wasIn && nowIn) {
    await rememberGroup(deps, chat);
    const g = (await deps.store("/tpq/grant/get", { chatId })).grant;
    await notifyOwnerJoin(env, deps, chat, chatId, m.from, { granted: !!g });
    return g ? "group:joined-authorized" : "group:joined-unauthorized";
  }
  if (wasIn && !nowIn) {
    await rememberGroup(deps, chat, { left: true });
    return "group:left";
  }
  await rememberGroup(deps, chat);
  return "group:member-update";
}

/**
 * Agnes 的唯一入口（替代原 handleUpdate）。deps: { tg(method,payload), store(path,body) }
 */
export async function handleAgnesQueryUpdate(update, env, rawDeps) {
  // 给非主人的消息一律过滤；只有发到主人私聊的消息原样发
  const deps = {
    ...rawDeps,
    tg: async (method, payload) => {
      if (method !== "sendMessage") return rawDeps.tg(method, payload);
      const toOwner = String(payload.chat_id) === ownerId(env);
      if (!toOwner && /^-/.test(String(payload.chat_id)) && typeof payload.text === "string") {
        // 群里的每条回复加开场白（私聊 /设置 里的「开场白」，可关闭）；外语按本群最近的语言翻译并缓存
        try {
          const cfg = await loadSettings(rawDeps, env);
          if (cfg.texts.prefix) {
            // 用本群这次提问识别出的语言（resolveLang 每次提问都会记下）；没有就中文
            const last = await rawDeps.store("/tpq/kv/get", { key: "lang:" + payload.chat_id }).catch(() => null);
            const lang = (last && last.value) || "Chinese";
            const pre = await localText(rawDeps, lang, cfg.texts.prefix, translate).catch(() => cfg.texts.prefix);
            payload = { ...payload, text: withPrefix(pre, payload.text) };
          }
        } catch { /* 开场白失败不影响正文 */ }
      }
      return rawDeps.tg(method, toOwner ? { ...payload, link_preview_options: { is_disabled: true }, disable_web_page_preview: true } : plainPayload(payload));
    },
  };

  if (update.my_chat_member) return handleMyChatMember(update.my_chat_member, env, deps);

  const msg = update.message;
  if (!msg) return "ignored:no-message";
  const chat = msg.chat || {};
  const chatId = String(chat.id ?? "");
  const group = chat.type === "group" || chat.type === "supergroup";

  if (!group) {
    if (chat.type !== "private" || msg.from?.is_bot) return "ignored:non-private";
    if (!isOwner(msg, env) || chatId !== ownerId(env)) {
      // 陌生私聊保持沉默：不回菜单、不解释功能，也不响应 /img /video /debate 等旧命令。
      return "dm:not-owner";
    }
    const text = String(msg.text || "").trim();
    const say = (t) => deps.tg("sendMessage", { chat_id: chatId, text: t, disable_web_page_preview: true });
    await ensureOwnerMenu(env, { ...deps, rawTg: rawDeps.tg });

    // 客服转接：对转发的问题点「回复」→ 发回群里
    if (msg.reply_to_message) {
      const r = await handleOwnerReply(env, deps, msg);
      if (r) { await say(r); return "dm:relay-reply"; }
    }
    if (/^\/r(@\w+)?(\s|$)/i.test(text)) { await say(await handleRCommand(env, deps, text)); return "dm:relay-r"; }
    if (/^\/kb(@\w+)?(\s|$)/i.test(text)) { for (const t of await handleKbCommand(deps, text)) await say(t); return "dm:kb"; }
    if (/^\/faq(@\w+)?\s*$/i.test(text)) { await say(await faqReport(deps)); return "dm:faq"; }
    if (/^\/pending(@\w+)?\s*$/i.test(text)) { await say(await pendingList(deps)); return "dm:pending"; }
    if (/^\/(start|help|menu)(@\w+)?\s*$/i.test(text)) { await say(AGNES_DM_HELP); return "dm:owner-help"; }
    const rd = text.match(/^\/重发日报(?:@\w+)?\s+(\d{4}-\d{2}-\d{2})\s*$/);
    if (rd) {
      await say("正在重发 " + rd[1] + " 内部日报…");
      const lock = env.TP_REPORT_KV ? null : storeLock((path, body) => deps.store(path, body));
      const r = await runDailyReportCron(null, env, { lock, forceDate: rd[1], force: true });
      await say(r.ok ? ("已重发 " + rd[1] + " 内部日报（截图机器人私聊）。") : ("重发失败：" + (r.error || r.skipped || "未知")));
      return "dm:resend-report";
    }

    // /find：查地址
    const fm = text.match(/^\/find(?:@\w+)?(?:\s+([\s\S]*))?$/i);
    if (fm && !(fm[1] || "").match(ADDR_G)) { await say("请发送要查询的 0x 地址（直接发地址也行）。"); return "dm:find-prompt"; }

    // /bind：引导绑定群根地址（追加，可一次多个；改绑用 /rebind，解绑用 /unbind）
    const bm = text.match(/^\/bind(?:@\w+)?(?:\s+([\s\S]*))?$/i);
    const flowTxt = !bm && !text.startsWith("/") ? text : "";
    const flow = flowTxt && /^\s*(\d{1,3}|-?\d{5,20}|@\w{4,64})\s+0x[0-9a-fA-F]{40}/.test(flowTxt)
      ? (await deps.store("/tpq/kv/get", { key: "flow:bind" }).catch(() => null)) : null;
    if (bm || (flow && flow.value && Date.now() - flow.value.at < 15 * 60000)) {
      const args = ((bm ? bm[1] : flowTxt) || "").trim().split(/\s+/).filter(Boolean);
      if (!args.length) {
        const seen = (await deps.store("/tpq/seen/list", {})).seen || [];
        const grants = (await deps.store("/tpq/grant/list", {})).grants || [];
        const by = new Map(grants.map((x) => [String(x.chatId), x]));
        const ids = [...new Set([...seen.filter((x) => !x.left).map((x) => String(x.chatId)), ...grants.map((x) => String(x.chatId))])];
        if (!ids.length) { await say("还没有见过任何群。把 @TT996_bot 拉进群后我会私信你群名和群ID。"); return "dm:bind-empty"; }
        await deps.store("/tpq/kv/put", { key: "flow:bind", value: { ids, at: Date.now() } });
        const rows = ids.map((id, i) => {
          const sn = seen.find((x) => String(x.chatId) === id) || {};
          const g = by.get(id);
          const rs = g ? grantRoots(g) : [];
          const bound = g && isAllGrant(g) ? "\n   全查（不限范围）" + (rs.length ? "，已绑定 " + rs.length + " 个根地址" : "") : (!rs.length ? "\n   未绑定" : (rs.length === 1 ? "\n   已绑定 " + rs[0] : "\n   已绑定 " + rs.length + " 个\n   " + rs.join("\n   ")));
          return (i + 1) + ". " + ((g && g.title) || sn.title || "(无群名)") + "  " + id + bound;
        });
        await say("🔗 绑定群根地址（可一次写多个）\n" + rows.join("\n") + "\n\n请直接回复：序号 0x根地址 [更多根地址] [备注]\n例如：1 0x1234…（追加根地址；改绑请用 /rebind，解绑请用 /unbind）");
        return "dm:bind-list";
      }
      let ref = args[0];
      if (/^\d{1,3}$/.test(ref)) {
        const fl = (await deps.store("/tpq/kv/get", { key: "flow:bind" }).catch(() => null));
        const id = fl && fl.value && fl.value.ids && fl.value.ids[Number(ref) - 1];
        if (!id) { await say("序号不对，请先发 /bind 查看群列表。"); return "dm:bind-badidx"; }
        ref = id;
      }
      await handleGrantAdmin(env, "/bind " + [ref, ...args.slice(1)].join(" "), {
        reply: say, store: deps.store, agnesTg: rawDeps.agnesTg || rawDeps.tg,
      });
      await deps.store("/tpq/kv/del", { key: "flow:bind" }).catch(() => {});
      return "dm:bind";
    }
    if (await handleGrantAdmin(env, text, {
      reply: (t) => deps.tg("sendMessage", { chat_id: chatId, text: t, disable_web_page_preview: true }),
      store: deps.store,
      agnesTg: rawDeps.agnesTg || rawDeps.tg,
    })) return "dm:grant-admin";
    const st = await handleSettingsDm(env, deps, text).catch(() => null);
    if (st) { await say(st); return "dm:settings"; }
    const addrs = [...new Set((text.match(ADDR_G) || []).map((a) => a.toLowerCase()))].slice(0, 5);
    if (addrs.length === 1 && aiEnabledFor(env, true, (await loadSettings(deps, env)).aiMode)) {
      const pr = await periodForAddrMsg(deps, text).catch(() => null);
      if (pr) {
        const res = await remotePeriod(env, { addr: addrs[0], from: pr.from, to: pr.to });
        await say(res && res.text ? res.text : "查询失败，请稍后再试。");
        return "dm:owner-ai-period";
      }
    }
    if (addrs.length) {
      for (const a of addrs) {
        let out = await remoteQuery(env, { mode: "owner", addr: a });
        let isCard = !!out && !out.startsWith("没找到") && !out.startsWith("查询失败");
        if (!out) {
          try { out = await ownerQuery(env, a); isCard = !out.startsWith("没找到"); } catch { out = "查询失败，请稍后再试。"; isCard = false; }
        }
        if (isCard) out = await appendPresaleToCard(env, a, out, { isZh: true });
        await deps.tg("sendMessage", { chat_id: chatId, text: out, disable_web_page_preview: true });
      }
      return "dm:owner-query";
    }
    await deps.tg("sendMessage", { chat_id: chatId, text: AGNES_DM_HELP });
    return "dm:owner-help";
  }

  // ---- 群 ----
  const meId = agnesBotId(env);
  // 群升级为超级群：授权跟着迁移
  if (msg.migrate_to_chat_id) {
    const g = (await deps.store("/tpq/grant/get", { chatId })).grant;
    if (g) {
      await deps.store("/tpq/grant/put", { grant: { ...g, chatId: String(msg.migrate_to_chat_id), migratedFrom: chatId } });
      await deps.store("/tpq/grant/del", { chatId });
    }
    await rememberGroup(deps, { id: msg.migrate_to_chat_id, title: chat.title, username: chat.username });
    return "group:migrated";
  }
  const added = (msg.new_chat_members || []).some((u) => String(u.id) === meId) || msg.group_chat_created || msg.supergroup_chat_created;
  if (added) {
    await rememberGroup(deps, chat);
    const g = (await deps.store("/tpq/grant/get", { chatId })).grant;
    await notifyOwnerJoin(env, deps, chat, chatId, msg.from, { granted: !!g });
    return g ? "group:joined-authorized" : "group:joined-unauthorized";
  }
  if (msg.left_chat_member && String(msg.left_chat_member.id) === meId) {
    await rememberGroup(deps, chat, { left: true });
    return "group:service";
  }
  if (msg.left_chat_member || msg.new_chat_title || msg.pinned_message) {
    if (msg.new_chat_title) await rememberGroup(deps, chat);
    return "group:service";
  }
  // 匿名管理员带 sender_chat，且 from 是 GroupAnonymousBot：仍允许查地址。其他机器人、频道身份发言仍忽略。
  if (!msg.from) return "group:ignored-sender";
  if (msg.from.is_bot && !isAnonymousAdmin(msg)) return "group:ignored-sender";
  if (msg.sender_chat && !isAnonymousAdmin(msg)) return "group:ignored-sender";
  if (isForwardedOrVia(msg)) return "group:ignored-forward";

  const rec = await rememberGroup(deps, chat);
  if (rec && rec.first) {
    const g0 = (await deps.store("/tpq/grant/get", { chatId })).grant;
    await notifyOwnerJoin(env, deps, chat, chatId, msg.from, { granted: !!(g0) });
  }

  const g = (await deps.store("/tpq/grant/get", { chatId })).grant;
  if (!g) return "group:unauthorized"; // 未授权群：完全沉默（主人查询也一样）

  const q = parseGroupQuery(msg.text || msg.caption || "", "TT996_bot", msg.entities || msg.caption_entities || []);
  if (q) {
    const tk = classifyTokenAddr(q.addr);
    if (tk) return replyTokenContract(env, deps, chatId, msg, tk);
  }
  if (!q) {
    // 命令一律沉默；不含地址的消息：仅当 @本机器人或回复机器人时才 FAQ /「反馈中」转接，其余沉默。
    try { return await relayGroupMessage(env, deps, msg, g, isOwner(msg, env)); } catch { return "group:relay-error"; }
  }

  const uid = String(msg.from.id);
  const qtext = msg.text || msg.caption || "";
  const cfg = await loadSettings(deps, env);
  if (!isOwner(msg, env)) {
    const rl = await deps.store("/tpq/rl", {
      keys: [
        { k: "u:" + uid, limit: cfg.rl.userPerMin, win: 60000 },
        { k: "uh:" + uid, limit: cfg.rl.userPerHour, win: 3600000 },
        { k: "g:" + chatId, limit: cfg.rl.groupPerMin, win: 60000 },
      ],
    }).catch(() => ({ ok: false }));
    if (!rl.ok) {
      const once = await deps.store("/tpq/once", { key: "rlwarn:" + chatId + ":" + uid, ttl: 120000 }).catch(() => ({ ok: false }));
      // 限流提示不调用 LLM：只用本地语言判断 + 已缓存的译文
      const ll = detectLocal(qtext);
      const SL = await getStrings({ ...deps, llm: null }, ll && ll !== "Latin" ? ll : "Chinese");
      // 限流提示不调用 LLM：中文直接用设置里的话术，其他语言只用已缓存的译文
      const tooFast = (await localText(deps, ll && ll !== "Latin" ? ll : "Chinese", cfg.texts.tooFast, null, { noLlm: true }).catch(() => null)) || SL.tooFast;
      if (once.ok) await deps.tg("sendMessage", { chat_id: chatId, text: tooFast, reply_to_message_id: msg.message_id, allow_sending_without_reply: true });
      return "group:rate-limited";
    }
  }

  const lg = await resolveLang(deps, chatId, qtext);
  const S0 = await getStrings(deps, lg.lang);
  // 群里的「不在范围 / 查询失败 / 太频繁」用私聊设置里的话术（默认「领导，……」），外语自动翻译并缓存
  const loc = (zh) => localText(deps, lg.lang, zh, translate).catch(() => zh);
  const S = { ...S0, noPerm: await loc(cfg.texts.noPerm), failed: await loc(cfg.texts.failed), tooFast: await loc(cfg.texts.tooFast) };
  // 看板里没有这个地址（没注册 / 没绑定）：回「查无此地址」，不说「不在范围」，免得客户误解。
  // 只在确定 404 时才这样回；读取出错照常往下走（服务器 / 本地会回「查询失败」）。
  const rec0 = await getAddr(env, q.addr).catch(() => undefined);
  if (rec0 === null) {
    await deps.tg("sendMessage", { chat_id: chatId, text: await loc(cfg.texts.notFound), reply_to_message_id: msg.message_id, allow_sending_without_reply: true });
    return "group:not-found";
  }
  // AI 业绩问答：地址 + 时间（如「昨天新增多少」）→ 按时间段回答；不在本群范围的地址一律不回复。
  // @TT996_bot 或回复机器人的消息才走 AI；其余照旧（只发地址回卡片）。
  if (aiEnabledFor(env, isOwner(msg, env), cfg.aiMode) && isAddressedToBot(msg, await getBotIdentity(env, deps))) {
    const pr = await periodForAddrMsg(deps, qtext).catch(() => null);
    if (pr) {
      const res = await remotePeriod(env, isAllGrant(g) ? { addr: q.addr, from: pr.from, to: pr.to } : { addr: q.addr, from: pr.from, to: pr.to, roots: grantRoots(g) });
      if (res && res.scope === false) {
        // 不在本群范围：只回一句「不在范围」，不给任何数字
        await deps.tg("sendMessage", { chat_id: chatId, text: S.noPerm, reply_to_message_id: msg.message_id, allow_sending_without_reply: true });
        return "group:ai-period-out-of-scope";
      }
      let text = res && res.text ? res.text : null;
      if (text && !isZh(lg.lang)) text = (await translate(deps, text, lg.lang, "Chinese").catch(() => null)) || text;
      if (!text) text = S.failed;
      await deps.tg("sendMessage", { chat_id: chatId, text, reply_to_message_id: msg.message_id, allow_sending_without_reply: true, disable_web_page_preview: true });
      return res ? "group:ai-period" : "group:ai-period-failed";
    }
  }
  let out;
  let isCard = false;
  // 先交给自己的服务器算（不受 50 个子请求限制）；不可用时退回本地。全查群走 owner 模式不限范围。
  if (isAllGrant(g)) {
    out = await remoteQuery(env, { mode: "owner", addr: q.addr });
    isCard = !!out && !out.startsWith("没找到") && !out.startsWith("查询失败");
    if (!out) {
      try { out = await ownerQuery(env, q.addr); isCard = !out.startsWith("没找到"); } catch { out = S.failed; isCard = false; }
    }
  } else {
    out = await remoteQuery(env, { mode: "group", addr: q.addr, roots: grantRoots(g), S });
    isCard = !!out && out !== S.noPerm && out !== S.failed && !out.startsWith("没找到") && !out.startsWith("查询失败");
    if (!out) {
      try {
        const root = await pickQueryRoot(env, q.addr, grantRoots(g));
        out = root ? await scopedQuery(env, q.addr, root, S) : S.noPerm;
        isCard = out !== S.noPerm && out !== S.failed;
      } catch { out = S.failed; isCard = false; }
    }
  }
  if (isCard) out = await appendPresaleToCard(env, q.addr, out, { isZh: isZh(lg.lang) });
  await deps.tg("sendMessage", { chat_id: chatId, text: out, reply_to_message_id: msg.message_id, allow_sending_without_reply: true, disable_web_page_preview: true });
  return out === S.noPerm ? "group:no-perm" : "group:answered";
}

// ---------------- 授权管理（仅 @TT996_bot 主人私聊） ----------------


async function formatRootsCuts(env, g) {
  if (isAllGrant(g)) return "";
  const rs = grantRoots(g);
  if (!rs.length) return "";
  if (rs.length > 3) return "\n   （根地址较多，不逐个列标签范围）"; // 每个根都要追上级链，会超过子请求上限
  const parts = [];
  for (const r of rs) {
    try {
      const sum = formatCutsSummary(await loadScope(env, r));
      parts.push(rs.length === 1 ? "\n   " + sum : "\n   " + r.slice(0, 10) + "… " + sum);
    } catch {
      if (rs.length === 1) parts.push("\n   标签范围暂时读不到");
    }
  }
  return parts.join("");
}

export function parseGrantCmd(text) {
  const m = String(text || "").trim().match(/^\/(grant|revoke|grants|rebind|groups|bindall|unbindall|bind|unbind)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
  if (!m) return null;
  const args = (m[2] || "").trim().split(/\s+/).filter(Boolean);
  return { name: m[1].toLowerCase(), args };
}

function isLeaveTok(s) {
  return /^(退群|leave)$/i.test(s || "");
}

async function resolveGroup(ref, deps) {
  if (/^-?\d{5,20}$/.test(ref)) {
    const r = await deps.agnesTg("getChat", { chat_id: ref }).catch(() => null);
    return { id: ref, title: (r && r.ok && r.result && r.result.title) || "", reachable: !!(r && r.ok) };
  }
  if (/^@[A-Za-z0-9_]{4,64}$/.test(ref)) {
    const r = await deps.agnesTg("getChat", { chat_id: ref }).catch(() => null);
    if (r && r.ok && r.result && (r.result.type === "group" || r.result.type === "supergroup")) {
      return { id: String(r.result.id), title: r.result.title || "", reachable: true };
    }
    return null;
  }
  return null;
}

/** deps: { reply(text), store(path,body), agnesTg(method,payload) }。返回 true 表示已处理。ctx: { groupId, groupTitle, fromGroup } */
export async function handleGrantAdmin(env, text, deps, ctx = {}) {
  const p = parseGrantCmd(text);
  if (!p) return false;
  const { name, args } = p;

  if (name === "groups") {
    const seen = (await deps.store("/tpq/seen/list", {})).seen || [];
    const list = (await deps.store("/tpq/grant/list", {})).grants || [];
    const grantBy = new Map(list.map((g) => [String(g.chatId), g]));
    const ids = new Set([...seen.map((s) => String(s.chatId)), ...list.map((g) => String(g.chatId))]);
    if (!ids.size) { await deps.reply("还没有见过任何群。把 @TT996_bot 拉进群后，我会私信你群名和群ID。\n\n" + GRANT_HELP); return true; }
    const rows = [...ids].map((id) => {
      const s = seen.find((x) => String(x.chatId) === id) || {};
      const g = grantBy.get(id);
      return { id, title: (g && g.title) || s.title || "", username: s.username || "", left: !!s.left, grant: g, lastAt: s.lastAt || g.at || 0 };
    }).sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
    const lines = [];
    // 每个根的标签范围要追上级链（很多子请求）；免费套餐每次最多 50 个，群一多就会超限导致不回复。
    // 所以 /groups 里所有群合计最多算 3 个根的范围，其余提示用 /grants 群ID 单独看。
    let cutBudget = 3;
    for (const [i, r] of rows.entries()) {
      let line = (i + 1) + ". " + (r.title || "(无群名)") + "  ID " + r.id + (r.username ? "  @" + r.username : "") + (r.left ? "（已退出）" : "");
      if (r.grant) {
        line += "\n   已授权  " + formatRootsList(grantRoots(r.grant), isAllGrant(r.grant)) + (r.grant.note ? "\n   备注 " + r.grant.note : "");
        const n = grantRoots(r.grant).length;
        if (!isAllGrant(r.grant) && n <= 3 && n <= cutBudget) { cutBudget -= n; line += await formatRootsCuts(env, r.grant); }
      } else line += "\n   未授权";
      lines.push(line);
    }
    await deps.reply("已知的群（" + rows.length + "）：\n" + lines.join("\n") + "\n\n授权请用：/grant 群ID 0x根地址\n追加根地址：/bind 群ID 0x根地址\n解绑：/unbind 群ID 0x根地址\n全查：/bindall 群ID，关闭：/unbindall 群ID");
    return true;
  }

  if (name === "grants") {
    const list = (await deps.store("/tpq/grant/list", {})).grants || [];
    if (!list.length) { await deps.reply("还没有授权任何群。\n\n" + GRANT_HELP); return true; }
    const lines = [];
    for (const [i, g] of list.entries()) {
      const extra = await formatRootsCuts(env, g);
      lines.push(`${i + 1}. ${g.title || "(无群名)"}  ID ${g.chatId}\n   ${formatRootsList(grantRoots(g), isAllGrant(g))}${g.note ? "\n   备注 " + g.note : ""}${extra}\n   授权于 北京 ${bj(Math.floor((g.at || 0) / 1000))}`);
    }
    await deps.reply("已授权的群（" + list.length + "）：\n" + lines.join("\n"));
    return true;
  }

  if (!args.length) { await deps.reply(GRANT_HELP); return true; }
  const grp = await resolveGroup(args[0], deps);
  const rest = args.slice(1);
  if (!grp) { await deps.reply("没找到这个群。请用群ID（把 @TT996_bot 拉进群后我会私信给你，或发 /groups 查看），或公开群的 @用户名。"); return true; }

  if (name === "revoke") {
    const r = await deps.store("/tpq/grant/del", { chatId: grp.id });
    const leave = rest.some((a) => isLeaveTok(a));
    let left = "";
    if (leave) {
      const lr = await deps.agnesTg("leaveChat", { chat_id: grp.id }).catch(() => null);
      left = lr && lr.ok ? "，Agnes 已退出该群" : "，退群没成功（可能已不在群里）";
    }
    await deps.reply((r.had ? "已撤销群 " : "这个群本来就没有授权：") + (grp.title || "") + " " + grp.id + left + "。");
    return true;
  }

  if (name === "bindall" || name === "unbindall") {
    const old = (await deps.store("/tpq/grant/get", { chatId: grp.id })).grant;
    if (name === "unbindall") {
      if (!old || !isAllGrant(old)) { await deps.reply("这个群没有开通全查：" + (grp.title || (old && old.title) || "") + " " + grp.id); return true; }
      const roots = grantRoots(old);
      if (!roots.length) {
        await deps.store("/tpq/grant/del", { chatId: grp.id });
        await deps.reply("已关闭全查，该群无根地址，授权一并撤销：" + (grp.title || old.title || "(群名未知)") + " " + grp.id);
        return true;
      }
      const grant = { ...old, chatId: grp.id, title: grp.title || old.title || "", roots, root: roots[0] };
      delete grant.all;
      const w = await deps.store("/tpq/grant/put", { grant });
      if (!w.ok) { await deps.reply("保存失败。"); return true; }
      await deps.reply("已关闭全查，恢复按根地址范围：" + (grant.title || "(群名未知)") + " " + grp.id + "\n" + formatRootsList(roots));
      return true;
    }
    const roots = old ? grantRoots(old) : [];
    const grant = { ...(old || {}), chatId: grp.id, title: grp.title || (old && old.title) || "", roots, root: roots[0] || null, all: true, note: (old && old.note) || "", by: ownerId(env), at: (old && old.at) || Date.now() };
    const w = await deps.store("/tpq/grant/put", { grant });
    if (!w.ok) { await deps.reply("保存失败。"); return true; }
    await deps.reply("已开通全查（群里可查任意地址，不限范围）：" + (grant.title || "(群名未知)") + " " + grp.id + "\n" + formatRootsList(roots, true) + "\n关闭全查：/unbindall " + grp.id + (grp.reachable ? "" : "\n注意：Agnes 现在读不到这个群（可能还没被拉进去）。拉进去后就能直接查询。"));
    return true;
  }

  if (name === "unbind") {
    const { addrs } = parseRootArgs(rest);
    if (!addrs.length) { await deps.reply("用法：/unbind 群ID 0x根地址 [更多根地址]"); return true; }
    const old = (await deps.store("/tpq/grant/get", { chatId: grp.id })).grant;
    if (!old) { await deps.reply("这个群还没授权，请先用 /grant 或 /bind。"); return true; }
    const cur = grantRoots(old);
    const drop = new Set(addrs);
    const removed = cur.filter((a) => drop.has(a));
    const missing = addrs.filter((a) => !cur.includes(a));
    const next = cur.filter((a) => !drop.has(a));
    if (!removed.length) {
      await deps.reply("这些地址不是本群的根地址：\n" + addrs.join("\n"));
      return true;
    }
    if (!next.length && isAllGrant(old)) {
      const grant = { ...old, chatId: grp.id, title: grp.title || old.title || "", roots: [], root: null, all: true, by: ownerId(env), at: old.at || Date.now() };
      const w = await deps.store("/tpq/grant/put", { grant });
      if (!w.ok) { await deps.reply("保存失败。"); return true; }
      await deps.reply("已解绑全部根地址，全查仍开通：" + (grant.title || "(群名未知)") + " " + grp.id + "\n解绑 " + removed.join("\n"));
      return true;
    }
    if (!next.length) {
      await deps.store("/tpq/grant/del", { chatId: grp.id });
      await deps.reply(
        "已解绑全部根地址，授权一并撤销：" + (grp.title || old.title || "(群名未知)") + " " + grp.id + "\n" +
        "解绑 " + removed.join("\n") +
        (missing.length ? "\n本来就不是根地址：" + missing.join(" ") : ""),
      );
      return true;
    }
    const grant = { ...old, chatId: grp.id, title: grp.title || old.title || "", roots: next, root: next[0], by: ownerId(env), at: old.at || Date.now() };
    const w = await deps.store("/tpq/grant/put", { grant });
    if (!w.ok) { await deps.reply("保存失败。"); return true; }
    await deps.reply(
      "已解绑：" + (grant.title || "(群名未知)") + " " + grp.id + "\n" +
      "解绑 " + removed.join("\n") + "\n" +
      formatRootsList(next, isAllGrant(old)) +
      (missing.length ? "\n本来就不是根地址：" + missing.join(" ") : ""),
    );
    return true;
  }

  const parsed = parseRootArgs(rest);
  const addrs = parsed.addrs;
  const noteArg = parsed.note;
  if (!addrs.length) {
    const usage = name === "rebind" ? "用法：/rebind 群ID 0x新根地址 [更多根地址]"
      : name === "bind" ? "用法：/bind 群ID 0x根地址 [更多根地址] [备注]"
      : "用法：/grant 群ID 0x根地址 [更多根地址] [备注]";
    await deps.reply(usage);
    return true;
  }

  const checked = [];
  const missing = [];
  for (const a of addrs) {
    let rec = null;
    try { rec = await getAddr(env, a); } catch { await deps.reply("读取数据失败，请稍后再试。"); return true; }
    if (!rec) missing.push(a);
    else checked.push({ addr: a, rec });
  }
  if (!checked.length) { await deps.reply("数据里没找到这些根地址，请检查地址是否正确。"); return true; }

  const old = (await deps.store("/tpq/grant/get", { chatId: grp.id })).grant;
  if (name === "rebind" && !old) { await deps.reply("这个群还没授权，请先用 /grant 或 /bind。"); return true; }

  const cur = old ? grantRoots(old) : [];
  let next, already = [], added = [], skippedCap = [];
  if (name === "rebind") {
    if (missing.length) {
      await deps.reply("改绑没有完成，这些地址在数据里找不到：\n" + missing.join("\n") + "\n请改正后再试（不会改动现有根地址）。");
      return true;
    }
    if (checked.length > MAX_ROOTS) {
      await deps.reply("一个群最多绑定 " + MAX_ROOTS + " 个根地址。");
      return true;
    }
    next = checked.map((x) => x.addr);
    added = next;
  } else {
    // /grant 或 /bind：已授权则追加，未授权则新建
    const have = new Set(cur);
    next = cur.slice();
    for (const x of checked) {
      if (have.has(x.addr)) { already.push(x.addr); continue; }
      if (next.length >= MAX_ROOTS) { skippedCap.push(x.addr); continue; }
      have.add(x.addr);
      next.push(x.addr);
      added.push(x.addr);
    }
    if (!next.length) { await deps.reply("没有可绑定的根地址。"); return true; }
    if (!added.length && !old) { await deps.reply("没有可绑定的根地址。"); return true; }
    if (!added.length && old) {
      if (noteArg && (name === "grant" || name === "bind")) {
        const grant = { ...old, chatId: grp.id, title: grp.title || old.title || "", roots: cur, root: cur[0], note: noteArg.slice(0, 60), by: ownerId(env), at: old.at || Date.now() };
        const w = await deps.store("/tpq/grant/put", { grant });
        if (!w.ok) { await deps.reply("保存失败。"); return true; }
        await deps.reply(
          "已更新备注：" + (grant.title || "(群名未知)") + " " + grp.id + "\n备注 " + grant.note + "\n" + formatRootsList(cur, isAllGrant(old)) +
          (already.length ? "\n已经是根地址：" + already.join(" ") : "") +
          (missing.length ? "\n数据里找不到：" + missing.join(" ") : "") +
          (skippedCap.length ? "\n已达上限 " + MAX_ROOTS + " 个，未添加：" + skippedCap.join(" ") : ""),
        );
        return true;
      }
      await deps.reply(
        "没有新增根地址：" + (old.title || grp.title || "(群名未知)") + " " + grp.id + "\n" +
        formatRootsList(cur, isAllGrant(old)) +
        (already.length ? "\n已经是根地址：" + already.join(" ") : "") +
        (missing.length ? "\n数据里找不到：" + missing.join(" ") : "") +
        (skippedCap.length ? "\n已达上限 " + MAX_ROOTS + " 个，未添加：" + skippedCap.join(" ") : ""),
      );
      return true;
    }
  }

  const note = noteArg ? noteArg.slice(0, 60) : ((old && old.note) || "");
  const grant = {
    ...(old || {}),
    chatId: grp.id,
    title: grp.title || (old && old.title) || "",
    roots: next,
    root: next[0],
    note,
    by: ownerId(env),
    at: name === "rebind" ? Date.now() : ((old && old.at) || Date.now()),
  };
  if (!(old && isAllGrant(old))) delete grant.all;
  const w = await deps.store("/tpq/grant/put", { grant });
  if (!w.ok) { await deps.reply("保存失败。"); return true; }
  const recOf = (a) => (checked.find((x) => x.addr === a) || {}).rec;
  const detail = (name === "rebind" ? added : added).map((a) => {
    const rec = recOf(a);
    return a + (rec && rec.teamCount != null ? "（伞下 " + f(rec.teamCount, 0) + " 人）" : "");
  }).join("\n");
  const verb = name === "rebind" ? "已改绑" : (old ? "已添加根地址" : "已授权");
  await deps.reply(
    verb + "：" + (grant.title || "(群名未知)") + " " + grp.id + "\n" +
    (name === "rebind" ? (cur.length ? "原" + formatRootsList(cur, isAllGrant(old)) + "\n现" : "") + formatRootsList(next, isAllGrant(old)) + (detail ? "\n" + detail : "")
      : (detail ? detail + "\n" : "") + formatRootsList(next, !!(old && isAllGrant(old)))) +
    (already.length ? "\n已经是根地址：" + already.join(" ") : "") +
    (missing.length ? "\n数据里找不到、未添加：" + missing.join(" ") : "") +
    (skippedCap.length ? "\n已达上限 " + MAX_ROOTS + " 个，未添加：" + skippedCap.join(" ") : "") +
    (grp.reachable ? "" : "\n注意：Agnes 现在读不到这个群（可能还没被拉进去）。拉进去后就能直接查询。"),
  );
  return true;
}

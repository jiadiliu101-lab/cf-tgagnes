// 餐补机器人 Durable Object 数据备份 / 校验 / 恢复（纯函数 + 管理接口处理，不依赖 Cloudflare，方便测试）。
// 存储里只有两类业务数据：tag:<地址>（社区备注、档数、升档历史）和 pay:<地址>（报销记录）。
// 备份 = 全部键值原样导出 + 汇总（条数、金额、档数、历史条数）+ SHA-256 校验值。
// 恢复默认只「演练」（dry run）：报告缺了哪些键、哪些键内容不同、多了哪些键，不写入。
// 真正写入需要 Worker 变量 ALLOW_RESTORE = "1" 且请求带 apply=1；默认不删除多出来的键。
// 管理接口全部要求请求头 x-admin-key 等于 Worker 密钥 ADMIN_KEY（至少 32 位）；没设密钥时接口一律拒绝。

export const BACKUP_FORMAT = "tp-meal-do-backup/v1";

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 汇总：备份校验和恢复前后对账都用它。 */
export function summarize(entries) {
  const s = { keys: entries.length, tagCount: 0, tiersTotal: 0, historyCount: 0, payKeys: 0, payCount: 0, payTotal: 0, otherKeys: 0 };
  for (const [k, v] of entries) {
    if (k.startsWith("tag:")) {
      s.tagCount++;
      s.tiersTotal += Number(v && v.tiers) || 0;
      s.historyCount += (v && Array.isArray(v.history) ? v.history.length : 0);
    } else if (k.startsWith("pay:")) {
      s.payKeys++;
      const list = Array.isArray(v) ? v : [];
      s.payCount += list.length;
      s.payTotal = r2(s.payTotal + list.reduce((t, p) => t + (Number(p && p.amt) || 0), 0));
    } else s.otherKeys++;
  }
  return s;
}

const sortEntries = (it) => [...it].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/** 导出全部键值。store.list() 不带前缀 = 全部。 */
export async function exportStore(store, meta = {}) {
  const entries = sortEntries(await store.list());
  return { format: BACKUP_FORMAT, exportedAt: new Date().toISOString(), ...meta, summary: summarize(entries), checksum: await sha256(JSON.stringify(entries)), entries };
}

/** 校验备份文件本身：格式、校验值、汇总是否和内容一致、每条记录的结构。 */
export async function verifyBackup(b) {
  const problems = [];
  if (!b || b.format !== BACKUP_FORMAT) problems.push("格式不对");
  const entries = (b && Array.isArray(b.entries)) ? b.entries : null;
  if (!entries) return { ok: false, problems: [...problems, "没有 entries"] };
  if (b.checksum !== await sha256(JSON.stringify(entries))) problems.push("校验值不一致（文件被改过或不完整）");
  const s = summarize(entries);
  for (const k of Object.keys(s)) if (!b.summary || b.summary[k] !== s[k]) problems.push(`汇总 ${k} 不一致：文件里 ${b.summary && b.summary[k]}，实际 ${s[k]}`);
  const seen = new Set();
  for (const e of entries) {
    if (!Array.isArray(e) || e.length !== 2 || typeof e[0] !== "string") { problems.push("有一条记录结构不对"); continue; }
    const [k, v] = e;
    if (seen.has(k)) problems.push(`键重复：${k}`);
    seen.add(k);
    if (k.startsWith("tag:") && !(v && Number.isFinite(Number(v.tiers)))) problems.push(`备注缺档数：${k}`);
    if (k.startsWith("pay:") && !(Array.isArray(v) && v.every((p) => p && p.date && Number(p.amt) > 0))) problems.push(`报销记录结构不对：${k}`);
  }
  return { ok: problems.length === 0, problems, summary: s };
}

/**
 * 恢复。默认只演练：返回差异，不写入。apply=true 时把备份里的键全部写回（缺的补上、不同的改回）；
 * deleteExtra=true 才删除备份里没有的键。写完重新导出，和备份汇总、校验值对账。
 */
export async function restoreStore(store, backup, { apply = false, deleteExtra = false } = {}) {
  const v = await verifyBackup(backup);
  if (!v.ok) return { ok: false, applied: false, problems: v.problems };
  const cur = new Map(await store.list());
  const want = new Map(backup.entries);
  const missing = [], changed = [], extra = [];
  for (const [k, val] of want) {
    if (!cur.has(k)) missing.push(k);
    else if (JSON.stringify(cur.get(k)) !== JSON.stringify(val)) changed.push(k);
  }
  for (const k of cur.keys()) if (!want.has(k)) extra.push(k);
  const report = { ok: true, applied: false, missing, changed, extra, backupSummary: backup.summary, currentSummary: summarize(sortEntries(cur)) };
  if (!apply) return report;
  for (const k of [...missing, ...changed]) await store.put(k, want.get(k));
  if (deleteExtra) for (const k of extra) await store.delete(k);
  const after = await exportStore(store);
  report.applied = true;
  report.afterSummary = after.summary;
  report.matches = deleteExtra || !extra.length ? after.checksum === backup.checksum : JSON.stringify(summarize(after.entries.filter(([k]) => want.has(k)))) === JSON.stringify(backup.summary);
  report.ok = report.matches;
  return report;
}

function safeEqual(a, b) {
  a = String(a || ""); b = String(b || "");
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

/**
 * 管理接口（Durable Object 里调用）。ctx = { store, env, storage（含 PITR 方法，可选）, abort（可选） }
 * GET  /admin/backup             导出全部 tag: / pay: / 其他键 + 汇总 + 校验值 + 当前 PITR 书签
 * POST /admin/verify             校验上传的备份文件
 * POST /admin/restore[?apply=1&deleteExtra=1]  默认演练；apply 需要 ALLOW_RESTORE=1
 * GET  /admin/bookmark[?at=ISO时间]  PITR 书签（当前或某个时间点，30 天内）
 * POST /admin/pitr?bookmark=…    整库回到书签时刻（需要 ALLOW_RESTORE=1），返回可撤销这次恢复的书签
 */
export async function handleAdmin(request, ctx) {
  const key = ctx.env && ctx.env.ADMIN_KEY;
  if (!key || String(key).length < 32) return json({ error: "admin disabled" }, 403);
  if (!safeEqual(request.headers.get("x-admin-key"), key)) return json({ error: "forbidden" }, 403);
  const url = new URL(request.url);
  const canWrite = ctx.env.ALLOW_RESTORE === "1";
  const st = ctx.storage || {};
  if (request.method === "GET" && url.pathname === "/admin/backup") {
    const bookmark = typeof st.getCurrentBookmark === "function" ? await st.getCurrentBookmark() : null;
    return json(await exportStore(ctx.store, { bookmark }));
  }
  if (request.method === "POST" && url.pathname === "/admin/verify") return json(await verifyBackup(await request.json()));
  if (request.method === "POST" && url.pathname === "/admin/restore") {
    const apply = url.searchParams.get("apply") === "1";
    if (apply && !canWrite) return json({ error: "restore writes disabled (ALLOW_RESTORE != 1)" }, 403);
    return json(await restoreStore(ctx.store, await request.json(), { apply, deleteExtra: url.searchParams.get("deleteExtra") === "1" }));
  }
  if (request.method === "GET" && url.pathname === "/admin/bookmark") {
    if (typeof st.getCurrentBookmark !== "function") return json({ error: "PITR not available" }, 501);
    const at = url.searchParams.get("at");
    return json({ at: at || "now", bookmark: at ? await st.getBookmarkForTime(new Date(at)) : await st.getCurrentBookmark() });
  }
  if (request.method === "POST" && url.pathname === "/admin/pitr") {
    if (!canWrite) return json({ error: "restore writes disabled (ALLOW_RESTORE != 1)" }, 403);
    const bm = url.searchParams.get("bookmark");
    if (!bm || typeof st.onNextSessionRestoreBookmark !== "function") return json({ error: "bookmark required / PITR not available" }, 400);
    const undo = await st.onNextSessionRestoreBookmark(bm);
    if (ctx.abort) setTimeout(() => ctx.abort("pitr restore"), 0);
    return json({ restoringTo: bm, undoBookmark: undo });
  }
  return json({ error: "not found" }, 404);
}

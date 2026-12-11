// 餐补机器人 Durable Object 数据备份 / 校验 / 恢复（纯函数 + 管理接口处理，不依赖 Cloudflare，方便测试）。
// 业务数据：tag:<地址>（社区备注、档数、升档历史）、pay:<地址>（有效报销记录）、rev:<地址>（报销撤回事件）、
//           deltag:<地址>（删除备注存档）。系统数据：sys:*（消息去重、数据源状态、恢复检查点、恢复审计），
//           单独放在备份的 system 里，不参与业务校验值，恢复时不覆盖。
// 备份 = 业务键值原样导出 + 汇总 + SHA-256 + 版本信息（格式版本、来源环境、代码版本、PITR 书签）。
// 恢复默认只「演练」（dry run）：报告缺了哪些键、哪些键内容不同、多了哪些键，不写入。
// 管理接口真正写入需要：Worker 变量 ALLOW_RESTORE = "1"、请求带 apply=1、confirm=<恢复前当前数据的校验值>
// （证明刚做过最新备份）。生产（MEAL_ENV=production）只接受来自生产的备份；默认不删除多出来的键。
// 写入在一个事务里完成（存储支持 transaction 时，要么全写要么全不写）；前后写检查点 sys:restore，
// 没有正常结束时机器人自动转只读，人工核对后用 /admin/restore-clear 解除。
// 管理接口全部要求请求头 x-admin-key 等于 Worker 密钥 ADMIN_KEY（至少 32 位）；没设密钥时接口一律拒绝。

export const BACKUP_FORMAT = "tp-meal-do-backup/v2";
export const FORMATS = new Set(["tp-meal-do-backup/v1", BACKUP_FORMAT]);
export const SYS = "sys:";
export const RESTORE_KEY = "sys:restore";
export const RESTORE_LOG = "sys:restorelog";

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const isSys = (k) => String(k).startsWith(SYS);
const nowSec = () => Math.floor(Date.now() / 1000);

export async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 汇总：备份校验和恢复前后对账都用它（字段和 v1 一样，不变）。 */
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

/** 汇总以外的业务统计：撤回事件、删除备注存档。 */
export function extraStats(entries) {
  const s = { revKeys: 0, revCount: 0, revTotal: 0, deltagKeys: 0, deltagCount: 0 };
  for (const [k, v] of entries) {
    if (k.startsWith("rev:")) { s.revKeys++; const l = Array.isArray(v) ? v : []; s.revCount += l.length; s.revTotal = r2(s.revTotal + l.reduce((t, r) => t + (Number(r && r.record && r.record.amt) || 0), 0)); }
    else if (k.startsWith("deltag:")) { s.deltagKeys++; s.deltagCount += Array.isArray(v) ? v.length : 0; }
  }
  return s;
}

const sortEntries = (it) => [...it].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/** 当前业务数据（不含 sys:）的条目和校验值。 */
async function business(store) {
  const all = sortEntries(await store.list());
  const entries = all.filter(([k]) => !isSys(k));
  return { entries, system: all.filter(([k]) => isSys(k)), checksum: await sha256(JSON.stringify(entries)) };
}

/** 导出全部业务键值（sys: 系统键另放 system，不进业务校验值）。meta 里可带 bookmark、source。 */
export async function exportStore(store, meta = {}) {
  const { entries, system, checksum } = await business(store);
  return { format: BACKUP_FORMAT, exportedAt: new Date().toISOString(), ...meta, summary: summarize(entries), stats: extraStats(entries), checksum, entries, system };
}

/** 校验备份文件本身：格式、校验值、汇总是否和内容一致、每条记录的结构、重复键。 */
export async function verifyBackup(b) {
  const problems = [];
  if (!b || !FORMATS.has(b.format)) problems.push("格式不对");
  const entries = (b && Array.isArray(b.entries)) ? b.entries : null;
  if (!entries) return { ok: false, problems: [...problems, "没有 entries"] };
  if (!b.summary || typeof b.summary !== "object") problems.push("缺少汇总 summary");
  if (!b.checksum) problems.push("缺少校验值 checksum");
  else if (b.checksum !== await sha256(JSON.stringify(entries))) problems.push("校验值不一致（文件被改过或不完整）");
  const good = entries.filter((e) => Array.isArray(e) && e.length === 2 && typeof e[0] === "string");
  const s = summarize(good);
  for (const k of Object.keys(s)) if (!b.summary || b.summary[k] !== s[k]) problems.push(`汇总 ${k} 不一致：文件里 ${b.summary && b.summary[k]}，实际 ${s[k]}`);
  const seen = new Set();
  for (const e of entries) {
    if (!Array.isArray(e) || e.length !== 2 || typeof e[0] !== "string") { problems.push("有一条记录结构不对"); continue; }
    const [k, v] = e;
    if (seen.has(k)) problems.push(`键重复：${k}`);
    seen.add(k);
    if (isSys(k)) problems.push(`业务数据里混入系统键：${k}`);
    if (k.startsWith("tag:") && !(v && Number.isFinite(Number(v.tiers)))) problems.push(`备注缺档数：${k}`);
    if (k.startsWith("pay:") && !(Array.isArray(v) && v.every((p) => p && p.date && Number(p.amt) > 0))) problems.push(`报销记录结构不对：${k}`);
    if (k.startsWith("rev:") && !(Array.isArray(v) && v.every((r) => r && r.record))) problems.push(`撤回事件结构不对：${k}`);
  }
  return { ok: problems.length === 0, problems, summary: s, stats: extraStats(good) };
}

/**
 * 恢复。默认只演练：返回差异，不写入。
 * opts: apply, deleteExtra, targetEnv（目标环境，production 时拒收非生产备份）, journal（写检查点 / 审计的存储，可选）, actor
 * 写入：存储有 transaction() 时整批在一个事务里（要么全写入，要么全不写）；否则逐键写，检查点记进度。
 */
export async function restoreStore(store, backup, opts = {}) {
  const { apply = false, deleteExtra = false } = opts;
  const v = await verifyBackup(backup);
  if (!v.ok) return { ok: false, applied: false, problems: v.problems };
  const srcEnv = backup.source && backup.source.env;
  if (opts.targetEnv === "production" && srcEnv !== "production") return { ok: false, applied: false, problems: [`这份备份来自「${srcEnv || "未知"}」环境，不能写入生产`] };
  const cur = await business(store);
  const curMap = new Map(cur.entries);
  const want = new Map(backup.entries.filter(([k]) => !isSys(k)));
  const missing = [], changed = [], extra = [];
  for (const [k, val] of want) {
    if (!curMap.has(k)) missing.push(k);
    else if (JSON.stringify(curMap.get(k)) !== JSON.stringify(val)) changed.push(k);
  }
  for (const k of curMap.keys()) if (!want.has(k)) extra.push(k);
  const report = { ok: true, applied: false, missing, changed, extra, backupSummary: backup.summary, currentSummary: summarize(cur.entries), currentChecksum: cur.checksum };
  if (!apply) return report;
  const journal = opts.journal || null;
  const id = "r" + nowSec();
  const mark = async (state, more = {}) => { if (journal) await journal.put(RESTORE_KEY, { id, state, at: nowSec(), backupChecksum: backup.checksum, preChecksum: cur.checksum, deleteExtra, actor: opts.actor || null, ...more }); };
  const writes = [...missing, ...changed].map((k) => [k, want.get(k)]);
  const dels = deleteExtra ? extra : [];
  await mark("applying", { keys: writes.length + dels.length });
  try {
    if (typeof store.transaction === "function") {
      await store.transaction(async (txn) => {
        for (const [k, val] of writes) await txn.put(k, val);
        for (const k of dels) await txn.delete(k);
      });
    } else {
      let i = 0;
      for (const [k, val] of writes) { await store.put(k, val); if (++i % 50 === 0) await mark("applying", { done: i }); }
      for (const k of dels) await store.delete(k);
    }
  } catch (e) {
    const after = await business(store);
    const unchanged = after.checksum === cur.checksum;
    await mark("failed", { error: String(e && e.message || e), unchanged });
    return { ...report, ok: false, applied: false, problems: ["恢复写入失败：" + String(e && e.message || e)], afterChecksum: after.checksum, unchanged };
  }
  const after = await exportStore(store);
  report.applied = true;
  report.afterSummary = after.summary;
  report.matches = deleteExtra || !extra.length ? after.checksum === backup.checksum : JSON.stringify(summarize(after.entries.filter(([k]) => want.has(k)))) === JSON.stringify(backup.summary);
  report.ok = report.matches;
  await mark(report.ok ? "done" : "mismatch", { afterChecksum: after.checksum });
  if (journal) {
    const log = (await journal.get(RESTORE_LOG)) || [];
    log.push({ id, at: nowSec(), actor: opts.actor || null, backupChecksum: backup.checksum, preChecksum: cur.checksum, afterChecksum: after.checksum, ok: report.ok, missing: missing.length, changed: changed.length, deleted: dels.length });
    await journal.put(RESTORE_LOG, log.slice(-50));
  }
  return report;
}

/** 恢复检查点：上一次恢复没有正常结束（applying / failed / mismatch）时返回说明，机器人据此转只读。 */
export async function restoreLock(store) {
  const s = store && typeof store.get === "function" ? await store.get(RESTORE_KEY) : null;
  if (!s || s.state === "done" || s.state === "cleared") return null;
  return s;
}

function safeEqual(a, b) {
  a = String(a || ""); b = String(b || "");
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

/** 备份到独立存储（R2，绑定名 BACKUPS，可选）。返回对象名，没绑定返回 null。 */
export async function saveToR2(env, b, tag = "auto") {
  if (!env || !env.BACKUPS || typeof env.BACKUPS.put !== "function") return null;
  const t = b.exportedAt.replace(/[-:]/g, "").replace("T", "-").slice(0, 13);
  const key = `meal/${b.exportedAt.slice(0, 7)}/${t}-${tag}-${b.checksum.slice(0, 12)}.json`;
  await env.BACKUPS.put(key, JSON.stringify(b), { customMetadata: { sha256: b.checksum, tag, tagCount: String(b.summary.tagCount), payCount: String(b.summary.payCount), payTotal: String(b.summary.payTotal) } });
  return key;
}

/**
 * 管理密钥。12-12 起不需要人工设置：默认用机器人 Token 派生（sha256("tp-meal-admin-v1:" + TG_BOT_TOKEN)），
 * 只有持有 Token 的人（GitHub Secrets 里的部署流程）能算出来，密钥本身不存放、不打印。
 * 另外手工设置的 ADMIN_KEY（≥32 位）也照样能用。恢复写入仍然要 ALLOW_RESTORE=1，默认关闭。
 */
export async function derivedAdminKey(token) {
  return token ? sha256("tp-meal-admin-v1:" + token) : null;
}
async function adminKeys(env) {
  const out = [];
  if (env && env.ADMIN_KEY && String(env.ADMIN_KEY).length >= 32) out.push(String(env.ADMIN_KEY));
  if (env && env.TG_BOT_TOKEN && String(env.TG_BOT_TOKEN).length >= 20) out.push(await derivedAdminKey(String(env.TG_BOT_TOKEN)));
  return out;
}

export const sourceMeta = (env) => ({ env: (env && env.MEAL_ENV) || "unknown", worker: "tp-meal-bot", codeVersion: (env && env.CODE_VERSION) || null });

/**
 * 管理接口（Durable Object 里调用）。ctx = { store, env, storage（含 PITR 方法，可选）, abort（可选） }
 * GET  /admin/backup[?save=1]        导出全部业务键值 + 汇总 + 校验值 + 版本信息 + 当前 PITR 书签（save=1 另存一份到 R2）
 * POST /admin/verify                 校验上传的备份文件
 * POST /admin/restore[?apply=1&confirm=…&deleteExtra=1]  默认演练；apply 需要 ALLOW_RESTORE=1 且 confirm = 当前校验值
 * GET  /admin/restore-status         恢复检查点和最近的恢复审计记录
 * POST /admin/restore-clear?id=…     人工核对后解除恢复锁（需要 ALLOW_RESTORE=1）
 * GET  /admin/bookmark[?at=ISO时间]  PITR 书签（当前或某个时间点，30 天内）
 * POST /admin/pitr?bookmark=…        整库回到书签时刻（需要 ALLOW_RESTORE=1），返回可撤销这次恢复的书签
 * /admin/retier…                      按新规则调档（清单 / 执行 / 撤销），见 retier.mjs
 */
export async function handleAdmin(request, ctx) {
  const keys = await adminKeys(ctx.env);
  if (!keys.length) return json({ error: "admin disabled" }, 403);
  const got = request.headers.get("x-admin-key");
  if (!keys.some((k) => safeEqual(got, k))) return json({ error: "forbidden" }, 403);
  const url = new URL(request.url);
  const canWrite = ctx.env.ALLOW_RESTORE === "1";
  const st = ctx.storage || {};
  const actor = request.headers.get("x-admin-actor") || null;
  if (ctx.extraRoutes) { const r = await ctx.extraRoutes(request, url, actor); if (r) return r; }
  if (request.method === "GET" && url.pathname === "/admin/backup") {
    const bookmark = typeof st.getCurrentBookmark === "function" ? await st.getCurrentBookmark() : null;
    const b = await exportStore(ctx.store, { bookmark, source: sourceMeta(ctx.env) });
    if (url.searchParams.get("save") === "1") b.savedAs = await saveToR2(ctx.env, b, "manual");
    return json(b);
  }
  if (request.method === "POST" && url.pathname === "/admin/verify") return json(await verifyBackup(await request.json()));
  if (request.method === "GET" && url.pathname === "/admin/restore-status") return json({ checkpoint: (await ctx.store.get(RESTORE_KEY)) || null, log: (await ctx.store.get(RESTORE_LOG)) || [] });
  if (request.method === "POST" && url.pathname === "/admin/restore-clear") {
    if (!canWrite) return json({ error: "restore writes disabled (ALLOW_RESTORE != 1)" }, 403);
    const s = await ctx.store.get(RESTORE_KEY);
    if (!s || s.id !== url.searchParams.get("id")) return json({ error: "id 不对" }, 400);
    await ctx.store.put(RESTORE_KEY, { ...s, state: "cleared", clearedAt: nowSec(), clearedBy: actor });
    return json({ cleared: s.id });
  }
  if (request.method === "POST" && url.pathname === "/admin/restore") {
    const apply = url.searchParams.get("apply") === "1";
    if (apply && !canWrite) return json({ error: "restore writes disabled (ALLOW_RESTORE != 1)" }, 403);
    const backup = await request.json();
    const opts = { apply, deleteExtra: url.searchParams.get("deleteExtra") === "1", targetEnv: ctx.env.MEAL_ENV || null, journal: ctx.store, actor };
    if (!apply) return json(await restoreStore(ctx.store, backup, opts));
    // 写入前：confirm 必须等于当前数据校验值（证明操作人刚导出了最新备份）；再自动备份一次（有 R2 存 R2，同时原样放在回复里）。
    const pre = await exportStore(ctx.store, { source: sourceMeta(ctx.env), reason: "pre-restore" });
    if (url.searchParams.get("confirm") !== pre.checksum) return json({ ok: false, applied: false, problems: ["confirm 必须等于恢复前当前数据的校验值：先 GET /admin/backup 保存最新备份，再把它的 checksum 填进 confirm"], currentChecksum: pre.checksum }, 409);
    const savedAs = await saveToR2(ctx.env, pre, "pre-restore");
    const res = await restoreStore(ctx.store, backup, opts);
    return json({ ...res, preRestoreBackup: savedAs ? { savedAs, checksum: pre.checksum } : pre }, res.ok ? 200 : 409);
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
    const log = (await ctx.store.get(RESTORE_LOG)) || [];
    log.push({ id: "pitr" + nowSec(), at: nowSec(), actor, pitrBookmark: bm });
    await ctx.store.put(RESTORE_LOG, log.slice(-50));
    const undo = await st.onNextSessionRestoreBookmark(bm);
    if (ctx.abort) setTimeout(() => ctx.abort("pitr restore"), 0);
    return json({ restoringTo: bm, undoBookmark: undo });
  }
  return json({ error: "not found" }, 404);
}

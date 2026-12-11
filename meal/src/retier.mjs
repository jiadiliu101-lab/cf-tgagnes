// 按新规则统一调档（2026-12-12，用户要求「升降都调」）。
// 只有三步，前两步只读：
//   1. planRetier  —— 算出每个社区备注的「当前锁定档数 → 新规则应得档数」，以及调整后各级额度、余额，标出负余额。
//   2. 清单交给用户看，用户确认范围（可以排除个别地址）后，拿清单编号 planId 执行。
//   3. applyRetier —— 编号必须和此刻重算的清单一致（账本或数据变了编号就变，防止按过期清单改）；
//      每条改动写进该备注的 history（from / to / 原因 / 清单编号），另存一份 adj:<编号> 调整记录；
//      undoRetier 按调整记录逐条撤回（只撤回之后没再被改过的），同样留历史，不删除任何记录。
// 新规则下社区资格不变：支点本人是股东、自身归属满 5 个，应得 = floor(自身归属 / 5) + 下级社区「调整后」档数（自下而上）。
// 一级 / 独立额度的总额度本来就按全线人数实时算（不锁档），这里只报它们的划拨、余额变化；一级地址上的群备注不参与计算，只列出供核对。
import { ledger, chainIssues, topL1, buildIndex, isAddr, norm, fmtU, r2, TIER_USABLE, PER_TIER } from "./rules.mjs";
import { sha256, restoreLock } from "./backup.mjs";
import { sourceState } from "./source.mjs";
import { LEVEL1, EXTRA, activeLists } from "./level1.mjs";

export const ADJ_PREFIX = "adj:";
export const RETIER_REASON = "按 2026-12-12 新规则统一调档";

/**
 * 调档清单（只读）。opts.skip：不调的地址（用户确认范围时排除的）。
 * 返回 { id, rows, l1Rows, l1Tags, changes, summary }，id 只由「改哪些地址、从几档到几档」决定。
 */
export async function planRetier(idx, tags, pays, opts = {}) {
  const skip = new Set((opts.skip || []).map((a) => String(a).toLowerCase()));
  const L = ledger(idx, tags, pays);
  const own = L.meta.own;
  const target = new Map(), why = new Map();
  // 自下而上：先算下级，再算上级（深链也不递归）
  const order = [];
  const seen = new Set();
  for (const a of own.tagSet) {
    const stack = [[a, false]];
    while (stack.length) {
      const [x, done] = stack.pop();
      if (seen.has(x) && !done) continue;
      if (done) { order.push(x); continue; }
      seen.add(x);
      stack.push([x, true]);
      for (const c of own.children.get(x) || []) if (!seen.has(c)) stack.push([c, false]);
    }
  }
  for (const a of order) {
    const e = L.get(a);
    const old = e.tiers;
    const issues = chainIssues(idx, a);
    if (skip.has(a)) { target.set(a, old); why.set(a, "按你的要求不调"); continue; }
    if (issues.length) { target.set(a, old); why.set(a, "推荐关系异常，先不调：" + issues.map((i) => i.why).join("、")); continue; }
    if (!e.parent) { target.set(a, old); why.set(a, "找不到所属一级，先不调"); continue; }
    const kids = (own.children.get(a) || []).reduce((s, c) => s + (target.get(c) || 0), 0);
    const ownT = e.isShareholder && e.selfCount >= PER_TIER ? Math.floor(e.selfCount / PER_TIER) : 0;
    target.set(a, ownT + kids);
    if (!e.isShareholder) why.set(a, "支点本人不是股东，自身部分 0 档");
    else if (e.selfCount < PER_TIER) why.set(a, `自身归属 ${e.selfCount} 个，不满 5 个，自身部分 0 档`);
  }
  const newTotal = (a) => (L.get(a).isL1 ? L.get(a).total : (target.get(a) || 0) * TIER_USABLE);
  const linePaidOf = (a) => L.get(a).linePaid;
  const rows = [];
  for (const a of order) {
    const e = L.get(a);
    const to = target.get(a);
    const kids = e.children;
    const newAllocated = kids.reduce((s, c) => s + newTotal(c), 0);
    const tot = to * TIER_USABLE;
    const avail = r2(tot - newAllocated - e.ownPaid);
    rows.push({
      addr: a, name: (tags.get(a) && tags.get(a).name) || "", l1: topL1(idx, a), parent: e.parent,
      isShareholder: e.isShareholder, selfCount: e.selfCount, ownTiers: e.isShareholder && e.selfCount >= PER_TIER ? Math.floor(e.selfCount / PER_TIER) : 0,
      childOld: e.childTiers, childNew: kids.reduce((s, c) => s + (target.get(c) || 0), 0),
      from: e.tiers, to, diff: to - e.tiers,
      ownPaid: e.ownPaid, linePaid: linePaidOf(a),
      oldAvailable: e.available, newAvailable: avail, newLineRemaining: r2(tot - linePaidOf(a)),
      negative: avail < 0, note: why.get(a) || "",
    });
  }
  const l1Rows = [];
  for (const e of L.values()) {
    if (!e.isL1) continue;
    const newAllocated = e.children.reduce((s, c) => s + newTotal(c), 0);
    const avail = r2(e.total - newAllocated - e.ownPaid);
    l1Rows.push({ addr: e.addr, isExt: e.isExt, tiers: e.tiers, total: e.total, lineCount: e.lineCount, oldAllocated: e.allocated, newAllocated, ownPaid: e.ownPaid, linePaid: e.linePaid, oldAvailable: e.available, newAvailable: avail, negative: avail < 0, overAllocated: newAllocated > e.total });
  }
  // 一级 / 独立额度 / 根地址上的群备注：不参与计算，只列出备注档数和新规则一级档数，供核对
  const l1Tags = [];
  for (const [a, t] of tags) if (!own.tagSet.has(a)) { const e = L.get(a); l1Tags.push({ addr: a, name: t.name || "", noted: Number(t.tiers) || 0, ruleTiers: e ? e.tiers : null }); }
  const changes = rows.filter((r) => r.diff !== 0).map((r) => ({ addr: r.addr, from: r.from, to: r.to }));
  changes.sort((x, y) => (x.addr < y.addr ? -1 : 1));
  const id = (await sha256(JSON.stringify({ v: 1, changes }))).slice(0, 16);
  const up = changes.filter((c) => c.to > c.from), down = changes.filter((c) => c.to < c.from);
  const summary = {
    communities: rows.length, changed: changes.length,
    up: up.length, upTiers: up.reduce((s, c) => s + c.to - c.from, 0),
    down: down.length, downTiers: down.reduce((s, c) => s + c.from - c.to, 0),
    negative: rows.filter((r) => r.negative).length + l1Rows.filter((r) => r.negative).length,
    skipped: rows.filter((r) => r.note && r.diff === 0 && /不调/.test(r.note)).length,
  };
  return { id, rule: RETIER_REASON, changes, rows, l1Rows, l1Tags, summary };
}

/** 执行调档。plan 必须是刚重算的；confirm 必须等于 plan.id。store 有 transaction() 时整批原子写入。 */
export async function applyRetier(store, plan, { confirm, actor = null, now = Math.floor(Date.now() / 1000) } = {}) {
  if (!confirm || confirm !== plan.id) return { ok: false, applied: false, status: 409, problems: ["清单编号不一致：账本或链上数据在你看清单之后变了，请重新生成清单核对"], currentId: plan.id };
  if (!plan.changes.length) return { ok: true, applied: false, changed: 0, id: plan.id };
  if (await store.get(ADJ_PREFIX + plan.id)) return { ok: false, applied: false, status: 409, problems: ["这份清单已经执行过"], id: plan.id };
  const writes = [];
  for (const c of plan.changes) {
    const t = await store.get("tag:" + c.addr);
    if (!t || (Number(t.tiers) || 0) !== c.from) return { ok: false, applied: false, status: 409, problems: [`${c.addr} 当前档数和清单不一致，没有改任何数据`], id: plan.id };
    const h = { at: now, byName: "规则调整", by: actor, from: c.from, to: c.to, name: t.name, reason: RETIER_REASON, adjust: plan.id };
    writes.push(["tag:" + c.addr, { ...t, tiers: c.to, history: [...(t.history || []), h] }]);
  }
  const rec = { id: plan.id, at: now, actor, reason: RETIER_REASON, changes: plan.changes, summary: plan.summary, state: "applied" };
  writes.push([ADJ_PREFIX + plan.id, rec]);
  await putAll(store, writes);
  return { ok: true, applied: true, changed: plan.changes.length, id: plan.id, summary: plan.summary };
}

/** 撤销一次调档：只把「之后没再被改过」的地址改回原档数；每条都留历史。 */
export async function undoRetier(store, id, { actor = null, now = Math.floor(Date.now() / 1000) } = {}) {
  const rec = await store.get(ADJ_PREFIX + id);
  if (!rec) return { ok: false, status: 404, problems: ["找不到这次调整记录"] };
  if (rec.state === "undone") return { ok: false, status: 409, problems: ["这次调整已经撤销过"] };
  const writes = [], skipped = [], reverted = [];
  for (const c of rec.changes) {
    const t = await store.get("tag:" + c.addr);
    if (!t || (Number(t.tiers) || 0) !== c.to) { skipped.push({ addr: c.addr, why: t ? `调整后又改成了 ${t.tiers} 档` : "备注已删除" }); continue; }
    writes.push(["tag:" + c.addr, { ...t, tiers: c.from, history: [...(t.history || []), { at: now, byName: "撤销规则调整", by: actor, from: c.to, to: c.from, name: t.name, reason: "撤销调档 " + id, adjust: id }] }]);
    reverted.push(c);
  }
  writes.push([ADJ_PREFIX + id, { ...rec, state: "undone", undoneAt: now, undoneBy: actor, reverted: reverted.length, skipped }]);
  await putAll(store, writes);
  return { ok: true, reverted: reverted.length, skipped };
}

async function putAll(store, writes) {
  if (typeof store.transaction === "function") {
    await store.transaction(async (txn) => { for (const [k, v] of writes) await txn.put(k, v); });
  } else for (const [k, v] of writes) await store.put(k, v);
}

/** 群里 /tiaodang 用的文字清单（分块，调用方分页）。 */
export function retierBlocks(plan, nameOf = () => "", focus = null) {
  const s = plan.summary;
  const head = [
    `按新规则调档清单（只看，不改账本）· 编号 ${plan.id}`,
    `社区备注 ${s.communities} 个，要调 ${s.changed} 个：升档 ${s.up} 个共 +${s.upTiers} 档，降档 ${s.down} 个共 -${s.downTiers} 档`,
    s.negative ? `⚠️ 调整后余额为负 ${s.negative} 个（已报销超过调整后额度，标 ❗）` : "调整后没有负余额",
    "规则：社区应得 = 自身归属股东 ÷ 5（支点本人是股东才算）+ 下级社区调整后档数；一级总额度按全线人数，本人买不买都算。",
    "执行要你确认清单编号后由管理员流程操作，执行前先备份；每条改动都留历史，可以整批撤销。",
  ].join("\n");
  const rows = plan.rows.filter((r) => (focus ? r.addr === focus : r.diff !== 0 || r.negative || r.note));
  rows.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff) || (a.addr < b.addr ? -1 : 1));
  const body = rows.map((r) => [
    `${r.negative ? "❗" : r.diff > 0 ? "⬆️" : r.diff < 0 ? "⬇️" : "·"} ${r.name || nameOf(r.addr) || "（未命名）"} ${r.addr}`,
    `  ${r.from} 档 → ${r.to} 档（${r.diff > 0 ? "+" : ""}${r.diff}）· 自身归属 ${r.selfCount} 个 → ${r.ownTiers} 档 + 下级 ${r.childNew} 档${r.childNew !== r.childOld ? `（原 ${r.childOld}）` : ""}`,
    `  本地址已报销 ${fmtU(r.ownPaid)} U · 全线已报销 ${fmtU(r.linePaid)} U · 可用 ${fmtU(r.oldAvailable)} → ${fmtU(r.newAvailable)} U`,
    r.note ? `  说明：${r.note}` : "",
  ].filter(Boolean).join("\n"));
  const l1 = plan.l1Rows.filter((r) => r.oldAvailable !== r.newAvailable || r.negative || r.overAllocated || (focus && r.addr === focus));
  if (l1.length) body.push("一级 / 独立额度（总额度不变，划拨跟着变）：\n" + l1.map((r) => `${r.negative ? "❗" : "·"} ${nameOf(r.addr) || ""} ${r.addr}\n  总额度 ${fmtU(r.total)} U · 划拨 ${fmtU(r.oldAllocated)} → ${fmtU(r.newAllocated)} U · 可用 ${fmtU(r.oldAvailable)} → ${fmtU(r.newAvailable)} U`).join("\n"));
  if (plan.l1Tags.length && !focus) body.push("一级地址上的群备注（不参与计算，只供核对）：\n" + plan.l1Tags.map((t) => `· ${t.name} ${t.addr}：备注 ${t.noted} 档，新规则一级 ${t.ruleTiers == null ? "—" : t.ruleTiers} 档`).join("\n"));
  if (!body.length) body.push(focus ? "这个地址不在调档清单里（没有社区备注）。" : "按新规则没有需要调整的地址。");
  return [head, ...body];
}

/** CSV（Excel 能直接打开）：每个社区一行，一级另起一段。 */
export function retierCsv(plan, nameOf = () => "") {
  const q = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [["类型", "名称", "地址", "所属一级", "上级", "当前锁定档", "新规则应得档", "差值", "自身归属人数", "自身档", "下级档(原)", "下级档(新)", "本地址已报销U", "全线已报销U", "调整前可用U", "调整后可用U", "调整后全线剩余U", "负余额", "说明"].map(q).join(",")];
  for (const r of plan.rows) lines.push(["社区", r.name || nameOf(r.addr), r.addr, r.l1, r.parent, r.from, r.to, r.diff, r.selfCount, r.ownTiers, r.childOld, r.childNew, r.ownPaid, r.linePaid, r.oldAvailable, r.newAvailable, r.newLineRemaining, r.negative ? "是" : "", r.note].map(q).join(","));
  for (const r of plan.l1Rows) lines.push([r.isExt ? "独立额度" : "一级", nameOf(r.addr), r.addr, "", "", r.tiers, r.tiers, 0, r.lineCount, "", "", "", r.ownPaid, r.linePaid, r.oldAvailable, r.newAvailable, "", r.negative ? "是" : "", r.overAllocated ? "下级合计超过总额度" : `划拨 ${r.oldAllocated} → ${r.newAllocated}`].map(q).join(","));
  for (const t of plan.l1Tags) lines.push(["一级上的备注", t.name, t.addr, "", "", t.noted, t.ruleTiers ?? "", "", "", "", "", "", "", "", "", "", "", "", "不参与计算"].map(q).join(","));
  return "﻿" + lines.join("\n") + "\n";
}

/**
 * 管理接口（只给部署流程里的「调档」工作流用，鉴权在 handleAdmin 里已经做过）：
 *   GET  /admin/retier[?skip=地址,地址]                     清单 JSON（只读）
 *   POST /admin/retier?apply=1&confirm=<清单编号>[&skip=…]   执行（数据源必须可写、没有恢复锁）
 *   POST /admin/retier/undo?id=<清单编号>                   撤销那一次调整
 */
export async function retierAdmin(request, url, ctx) {
  if (!url.pathname.startsWith("/admin/retier")) return null;
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json; charset=utf-8" } });
  const now = ctx.now ? ctx.now() : Math.floor(Date.now() / 1000);
  if (request.method === "POST" && url.pathname === "/admin/retier/undo") {
    const r = await undoRetier(ctx.store, url.searchParams.get("id") || "", { actor: ctx.actor, now });
    return json(r, r.status || 200);
  }
  if (url.pathname !== "/admin/retier") return json({ error: "not found" }, 404);
  const data = await ctx.getData();
  const health = ctx.getHealth ? (await ctx.getHealth()) || {} : {};
  const st = sourceState(data, { ...health, now, maxStaleMin: ctx.env && ctx.env.MEAL_MAX_STALE_MIN });
  if (!data || !st.readable) return json({ error: "链上数据读取失败", reasons: st.reasons }, 503);
  const act = await activeLists(ctx.store, ctx.level1 || LEVEL1, ctx.extra || EXTRA); // 取消了的一级不算
  const idx = buildIndex(data, act.level1, { extra: act.extra });
  const tags = await loadMap(ctx.store, "tag:"), pays = await loadMap(ctx.store, "pay:");
  const skip = (url.searchParams.get("skip") || "").split(",").map((s) => s.trim()).filter(isAddr).map(norm);
  const plan = await planRetier(idx, tags, pays, { skip });
  plan.dataTime = data.generatedAt || null;
  plan.skip = skip;
  if (request.method === "GET") return json(plan);
  if (request.method !== "POST" || url.searchParams.get("apply") !== "1") return json({ error: "apply=1 required" }, 400);
  if (!st.writable) return json({ ok: false, applied: false, problems: ["数据源异常，只能查询：" + st.reasons.join("；")] }, 409);
  const lock = await restoreLock(ctx.store);
  if (lock) return json({ ok: false, applied: false, problems: ["恢复检查点未解除，账本暂停写入"] }, 409);
  const r = await applyRetier(ctx.store, plan, { confirm: url.searchParams.get("confirm"), actor: ctx.actor, now });
  return json(r, r.status || 200);
}

async function loadMap(store, prefix) {
  const m = await store.list({ prefix });
  return new Map([...m].map(([k, v]) => [k.slice(prefix.length), v]));
}

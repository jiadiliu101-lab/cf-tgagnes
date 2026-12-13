// 独立额度地址换号（2026-12-13 用户要求）：旧地址取消，新地址当一级，旧地址名下的报销记录原样搬到新地址。
// 和调档一样分三步：preview（只读清单，编号由清单内容决定）→ apply（编号一致才执行，原子写入）→ undo（整批撤销）。
// 只改三类键：pay:<旧>（搬走后删除）、pay:<新>（写入搬来的记录）、l1off:<旧>（取消，留历史）；原记录完整存在 mv:<编号>，不删任何历史。
import { ledger, buildIndex, topL1, isAddr, norm, r2, TIER_USABLE } from "./rules.mjs";
import { sha256, restoreLock } from "./backup.mjs";
import { sourceState } from "./source.mjs";
import { LEVEL1, EXTRA, OFF_PREFIX, activeFrom, activeLists } from "./level1.mjs";

export const MV_PREFIX = "mv:";
const row = (L, a) => {
  const e = a && L.get(a);
  return e ? { tiers: e.tiers, total: e.total, line: e.lineCount, allocated: e.allocated, ownPaid: r2(e.ownPaid), available: r2(e.available) } : null;
};

/** 清单（只读）。off = 当前已取消的地址集合。返回 { ok, problems, id, plan } */
export async function planTransfer(data, store, from, to, { level1 = LEVEL1, extra = EXTRA } = {}) {
  const problems = [];
  from = norm(from); to = norm(to);
  if (!isAddr(from) || !isAddr(to)) return { ok: false, problems: ["地址格式不对"] };
  if (from === to) return { ok: false, problems: ["旧地址和新地址不能相同"] };
  const act = await activeLists(store, level1, extra);
  if (!act.extra.includes(from) && !act.level1.includes(from)) problems.push("旧地址现在不是一级 / 独立额度（或已经取消）");
  if (!level1.includes(to) && !extra.includes(to)) problems.push("新地址还不在一级名单里（要先上线带新名单的版本）");
  if (act.off.has(to)) problems.push("新地址的额度被取消过，先恢复再转");
  if (await store.get("tag:" + to)) problems.push("新地址有群里的社区备注，不能同时当独立额度");
  const payOld = (await store.get("pay:" + from)) || [];
  const payNew = (await store.get("pay:" + to)) || [];
  if (payNew.length) problems.push(`新地址名下已经有 ${payNew.length} 笔报销，不自动合并`);
  const tags = new Map([...(await store.list({ prefix: "tag:" }))].map(([k, v]) => [k.slice(4), v]));
  const pays = new Map([...(await store.list({ prefix: "pay:" }))].map(([k, v]) => [k.slice(4), v]));
  const idxB = buildIndex(data, act.level1, { extra: act.extra });
  const Lb = ledger(idxB, tags, pays);
  const offAfter = new Set(act.off); offAfter.add(from);
  const after = activeFrom(offAfter, level1, extra);
  const idxA = buildIndex(data, after.level1, { extra: after.extra });
  const moved = payOld.map((r) => ({ ...r, l1: to, movedFrom: from }));
  const paysA = new Map(pays); paysA.delete(from); if (moved.length) paysA.set(to, moved);
  const La = ledger(idxA, tags, paysA);
  const upper = topL1(idxB, from);
  const plan = {
    from, to, moved: payOld.length, movedTotal: r2(payOld.reduce((t, x) => t + (Number(x.amt) || 0), 0)),
    records: payOld.map((r) => ({ date: r.date, amt: r.amt, id: r.id || null, byName: r.byName || null })),
    fromBefore: row(Lb, from), toBefore: row(Lb, to), fromAfter: row(La, from), toAfter: row(La, to),
    upper, upperBefore: row(Lb, upper), upperAfter: row(La, upper),
  };
  if (plan.toAfter && plan.toAfter.available < 0) problems.push("转过去后新地址额度为负，不执行");
  if (plan.upperAfter && plan.upperAfter.available < 0) problems.push("转过去后上级一级额度为负，不执行");
  // 其他额度有变化的节点也列出来（只列变化）
  const changed = [];
  for (const a of new Set([...Lb.keys(), ...La.keys()])) {
    if (a === from || a === to) continue;
    const x = row(Lb, a), y = row(La, a);
    if (JSON.stringify(x) !== JSON.stringify(y)) changed.push({ addr: a, before: x, after: y });
  }
  changed.sort((p, q) => (p.addr < q.addr ? -1 : 1));
  plan.others = changed;
  if (changed.some((c) => c.after && c.after.available < 0)) problems.push("有其他节点转过去后额度为负，不执行");
  const id = (await sha256(JSON.stringify({ v: 1, from, to, recs: payOld.map((r) => [r.date, r.amt, r.id || "", r.at || 0]), fa: plan.fromAfter, ta: plan.toAfter, ub: plan.upperBefore, ua: plan.upperAfter, o: changed }))).slice(0, 16);
  return { ok: problems.length === 0, problems, id, plan };
}

async function putAll(store, writes, dels = []) {
  if (typeof store.transaction === "function") {
    await store.transaction(async (txn) => { for (const [k, v] of writes) await txn.put(k, v); for (const k of dels) await txn.delete(k); });
  } else { for (const [k, v] of writes) await store.put(k, v); for (const k of dels) await store.delete(k); }
}

export async function applyTransfer(store, planned, { confirm, actor = null, now = Math.floor(Date.now() / 1000) } = {}) {
  if (!planned.ok) return { ok: false, applied: false, status: 409, problems: planned.problems };
  if (!confirm || confirm !== planned.id) return { ok: false, applied: false, status: 409, problems: ["清单编号不一致：账本或链上数据在你看清单之后变了，请重新生成清单核对"], currentId: planned.id };
  if (await store.get(MV_PREFIX + planned.id)) return { ok: false, applied: false, status: 409, problems: ["这份清单已经执行过"], id: planned.id };
  const { from, to } = planned.plan;
  const payOld = (await store.get("pay:" + from)) || [];
  const moved = payOld.map((r) => ({ ...r, l1: to, movedFrom: from, movedAt: now, movedId: planned.id }));
  const off = (await store.get(OFF_PREFIX + from)) || { off: false, history: [] };
  const offNew = { ...off, off: true, history: [...(off.history || []), { at: now, action: "取消", byName: "管理员换号", by: actor, note: `独立额度换成 ${to}，报销记录转入新地址`, transfer: planned.id }] };
  const rec = { id: planned.id, at: now, actor, from, to, state: "applied", records: payOld, plan: planned.plan };
  const writes = [[OFF_PREFIX + from, offNew], [MV_PREFIX + planned.id, rec]];
  if (moved.length) writes.push(["pay:" + to, moved]);
  await putAll(store, writes, payOld.length ? ["pay:" + from] : []);
  return { ok: true, applied: true, id: planned.id, moved: moved.length, movedTotal: planned.plan.movedTotal, toAfter: planned.plan.toAfter };
}

/** 撤销：旧地址恢复、报销记录搬回（只搬回当初搬过去的那几笔，之后新地址上新增的留在新地址）。 */
export async function undoTransfer(store, id, { actor = null, now = Math.floor(Date.now() / 1000) } = {}) {
  const rec = await store.get(MV_PREFIX + id);
  if (!rec) return { ok: false, status: 404, problems: ["没有这次换号记录"] };
  if (rec.state === "undone") return { ok: false, status: 409, problems: ["这次换号已经撤销过"] };
  const { from, to } = rec;
  const cur = (await store.get("pay:" + to)) || [];
  const keep = cur.filter((r) => r.movedId !== id);
  const back = (await store.get("pay:" + from)) || [];
  const off = (await store.get(OFF_PREFIX + from)) || { off: true, history: [] };
  const writes = [
    ["pay:" + from, [...rec.records, ...back]],
    [OFF_PREFIX + from, { ...off, off: false, history: [...(off.history || []), { at: now, action: "恢复", byName: "撤销换号", by: actor, transfer: id }] }],
    [MV_PREFIX + id, { ...rec, state: "undone", undoneAt: now, undoneBy: actor }],
  ];
  const dels = [];
  if (keep.length) writes.push(["pay:" + to, keep]); else dels.push("pay:" + to);
  await putAll(store, writes, dels);
  return { ok: true, restored: rec.records.length, keptOnNew: keep.length };
}

/**
 * 管理接口（只给「换号」工作流用）：
 *   GET  /admin/transfer?from=&to=                                   清单 JSON（只读）
 *   POST /admin/transfer?apply=1&confirm=<清单编号>&from=&to=         执行
 *   POST /admin/transfer/undo?id=<清单编号>                          撤销
 */
export async function transferAdmin(request, url, ctx) {
  if (!url.pathname.startsWith("/admin/transfer")) return null;
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json; charset=utf-8" } });
  const now = ctx.now ? ctx.now() : Math.floor(Date.now() / 1000);
  if (request.method === "POST" && url.pathname === "/admin/transfer/undo") {
    const lock = await restoreLock(ctx.store);
    if (lock) return json({ ok: false, problems: ["恢复检查点未解除，账本暂停写入"] }, 409);
    const r = await undoTransfer(ctx.store, url.searchParams.get("id") || "", { actor: ctx.actor, now });
    return json(r, r.status || 200);
  }
  if (url.pathname !== "/admin/transfer") return json({ error: "not found" }, 404);
  const data = await ctx.getData();
  const health = ctx.getHealth ? (await ctx.getHealth()) || {} : {};
  const st = sourceState(data, { ...health, now, maxStaleMin: ctx.env && ctx.env.MEAL_MAX_STALE_MIN });
  if (!data || !st.readable) return json({ error: "链上数据读取失败", reasons: st.reasons }, 503);
  const planned = await planTransfer(data, ctx.store, url.searchParams.get("from") || "", url.searchParams.get("to") || "", { level1: ctx.level1 || LEVEL1, extra: ctx.extra || EXTRA });
  if (request.method === "GET") return json(planned);
  if (request.method !== "POST" || url.searchParams.get("apply") !== "1") return json({ error: "apply=1 required" }, 400);
  if (!st.writable) return json({ ok: false, applied: false, problems: ["数据源异常，只能查询：" + st.reasons.join("；")] }, 409);
  const lock = await restoreLock(ctx.store);
  if (lock) return json({ ok: false, applied: false, problems: ["恢复检查点未解除，账本暂停写入"] }, 409);
  const r = await applyTransfer(ctx.store, planned, { confirm: url.searchParams.get("confirm"), actor: ctx.actor, now });
  return json(r, r.status || 200);
}

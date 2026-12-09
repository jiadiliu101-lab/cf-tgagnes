// 餐补额度：纯计算，不读写任何存储。
// 规则（2026-12-07 用户确认）：
// - 一级 = 看板「重点地址」一级名单（level1.mjs），群里不显示一级地址和名字。
// - 一级额度 = 伞下购买股东（不含本人；遇到其他一级整条不算）每满 5 个（5000U 业绩）= 1 档，每档开放 20% = 1000U。
// - 下级由客服在群里备注，只能备注在某个一级伞下：本人购买 1000U 股东，伞下去重购买股东满 5 个
//   （去重 = 扣掉伞下其他一级、已备注下级的整条）。档数备注时锁定，再备注一次可升档。
// - 下级的额度从往上最近的备注 / 一级里分出：自己可用 = 总额度 − 分给直属下级 − 自己的报销。
//   一级全线剩余 = 一级总额度 − 全线报销。只看购买股东，不看认购。

export const PER_TIER = 5;
export const TIER_TOTAL = PER_TIER * 1000; // 一档的购买股东业绩 5000U
export const OPEN_RATE = 0.2;
export const TIER_USABLE = TIER_TOTAL * OPEN_RATE; // 1000U

export const isAddr = (s) => /^0x[0-9a-fA-F]{40}$/.test(String(s || "").trim());
export const norm = (s) => String(s || "").trim().toLowerCase();
export const short = (a) => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "—");
export const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export function fmtU(n) {
  return Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

export function bj(sec) {
  if (!sec) return "—";
  return new Date(sec * 1000 + 8 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
}

/**
 * 推荐树。data.up[地址] = 推荐人（股东及其往上整条链）；没有 up 时退回 data.sh[地址][0]（上级股东）。
 * level1: 一级地址数组；opts.l1NeedShareholder: 一级本人必须是股东才有额度。
 */
export function buildIndex(data, level1 = [], opts = {}) {
  const sh = (data && data.sh) || {};
  const up = (data && data.up) || Object.fromEntries(Object.entries(sh).map(([a, v]) => [a, v && v[0]]));
  const kids = new Map();
  for (const [a, p] of Object.entries(up)) {
    if (!p) continue;
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(a);
  }
  const root = data && data.root ? norm(data.root) : null;
  const l1 = new Set(level1.map(norm).filter((a) => a !== root));
  // 独立额度地址（12-09）：推荐关系上仍在所属一级伞下（查询时照样显示），但额度单独算，
  // 它这条线的股东从所属一级的额度里扣掉（算额度时和一级一样截断）。
  const ext = new Set((opts.extra || []).map(norm).filter((a) => a !== root && !l1.has(a)));
  const cut = new Set([...l1, ...ext]);
  return { sh, up, kids, root, l1, ext, cut, l1NeedShareholder: opts.l1NeedShareholder !== false };
}

const isSh = (idx, a) => !!idx.sh[a];

/** x 伞下的股东（不含本人）；遇到 stop 里的地址整条截断。返回 { count, cut:[{addr,count 含本人}] }。 */
export function area(idx, x, stop) {
  let count = 0;
  const cut = [];
  const stack = [...(idx.kids.get(x) || [])];
  const seen = new Set([x]);
  while (stack.length) {
    const a = stack.pop();
    if (seen.has(a)) continue;
    seen.add(a);
    if (stop.has(a)) { cut.push({ addr: a, count: (isSh(idx, a) ? 1 : 0) + area(idx, a, idx.cut || idx.l1).count }); continue; }
    if (isSh(idx, a)) count++;
    for (const c of idx.kids.get(a) || []) stack.push(c);
  }
  return { count, cut };
}

/** 往上最近的一级（不含本人）。 */
export function topL1(idx, a) {
  let p = idx.up[a], g = 0;
  while (p && g++ < 100000) { if (idx.l1.has(p)) return p; p = idx.up[p]; }
  return null;
}

const isExt = (idx, a) => !!(idx.ext && idx.ext.has(a));

/** 往上最近的备注、独立额度地址或一级（不含本人）。 */
export function parentNode(idx, a, tags) {
  let p = idx.up[a], g = 0;
  while (p && g++ < 100000) { if (idx.l1.has(p) || isExt(idx, p) || tags.has(p)) return p; p = idx.up[p]; }
  return null;
}

export function l1Total(idx, a) {
  if (idx.l1NeedShareholder && !isSh(idx, a)) return 0;
  return Math.floor(area(idx, a, idx.cut || idx.l1).count / PER_TIER) * TIER_USABLE;
}

/**
 * 账本：一级 + 群里的下级备注。返回 Map addr -> { addr, isL1, tiers, total, parent, children, allocated, ownPaid, available, linePaid, lineRemaining }
 * 一级之间互不分配（各自独立）；下级挂在往上最近的备注 / 一级下面。
 */
export function ledger(idx, tags, pays) {
  const L = new Map();
  const paid = (a) => r2(((pays && pays.get(a)) || []).reduce((s, x) => s + (Number(x.amt) || 0), 0));
  for (const a of idx.l1) {
    const total = l1Total(idx, a);
    L.set(a, { addr: a, isL1: true, tiers: total / TIER_USABLE, total, parent: null, children: [], ownPaid: paid(a) });
  }
  for (const a of idx.ext || []) {
    const total = l1Total(idx, a);
    L.set(a, { addr: a, isL1: true, isExt: true, tiers: total / TIER_USABLE, total, parent: null, children: [], ownPaid: paid(a) });
  }
  for (const [a, t] of tags) {
    if (L.has(a)) continue;
    const tiers = Number(t.tiers) || 0;
    L.set(a, { addr: a, isL1: false, tiers, total: tiers * TIER_USABLE, parent: parentNode(idx, a, tags), children: [], ownPaid: paid(a) });
  }
  for (const e of L.values()) if (e.parent && L.has(e.parent)) L.get(e.parent).children.push(e.addr);
  const linePaid = (e) => r2(e.ownPaid + e.children.reduce((s, c) => s + linePaid(L.get(c)), 0));
  for (const e of L.values()) {
    e.allocated = e.children.reduce((s, c) => s + L.get(c).total, 0);
    e.available = r2(e.total - e.allocated - e.ownPaid);
    e.linePaid = linePaid(e);
    e.lineRemaining = r2(e.total - e.linePaid);
  }
  return L;
}

/** 查询 / 备注前的考核。 */
export function assess(idx, x, tags, pays) {
  x = norm(x);
  const out = { addr: x, isRoot: !!idx.root && x === idx.root, isShareholder: isSh(idx, x), isL1: idx.l1.has(x) || isExt(idx, x), isExt: isExt(idx, x), tag: tags.get(x) || null };
  out.ledger = ledger(idx, tags, pays);
  out.top = out.isL1 ? x : topL1(idx, x);
  out.parent = out.isL1 ? null : parentNode(idx, x, tags);
  const cutSet = idx.cut || idx.l1;
  const stop = new Set([...cutSet, ...tags.keys()]);
  const d = area(idx, x, stop);
  out.pool = area(idx, x, cutSet).count; // 伞下股东（遇其他一级 / 独立额度截断）
  out.members = d.count; // 去重（再扣已备注下级）
  out.cutTags = d.cut.filter((c) => !cutSet.has(c.addr)).sort((a, b) => b.count - a.count);
  out.cutL1 = d.cut.filter((c) => cutSet.has(c.addr) && c.count > 0);
  out.line = lineOf(idx, x);
  out.qualified = !out.isRoot && !out.isL1 && out.isShareholder && !!out.top && out.members >= PER_TIER;
  out.tiersNow = Math.floor(out.pool / PER_TIER);
  out.lockedTiers = out.tag && !out.isL1 ? Number(out.tag.tiers) || 0 : 0;
  const want = out.qualified ? Math.max(0, out.tiersNow - out.lockedTiers) : 0;
  out.parentAvail = out.parent && out.ledger.get(out.parent) ? out.ledger.get(out.parent).available : null;
  out.canAddTiers = out.parent ? Math.min(want, Math.max(0, Math.floor(out.parentAvail / TIER_USABLE + 1e-9))) : 0;
  out.blockedByParent = want > out.canAddTiers;
  return out;
}

/** 在谁伞下：往上最近的一级（不含本人），以及途中最近的独立额度地址（在那个一级下面的才算）。 */
export function lineOf(idx, a) {
  let p = idx.up[a], g = 0, ext = null;
  while (p && g++ < 100000) {
    if (idx.l1.has(p)) return { l1: p, ext };
    if (!ext && idx.ext && idx.ext.has(p)) ext = p;
    p = idx.up[p];
  }
  return { l1: null, ext };
}

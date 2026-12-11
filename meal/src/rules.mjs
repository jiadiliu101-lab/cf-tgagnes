// 餐补额度：纯计算，不读写任何存储。
// 规则（2026-12-07 用户确认，2026-12-11 按需求文档重构）：
// - 一级 = 看板「重点地址」一级名单（level1.mjs）；独立额度地址（EXTRA）按一级公式单独算。
// - 只看购买股东（data.sh），不看认购。每个股东地址全局只归属一个节点（一级 / 独立额度 / 社区备注）。
// - 一级（独立额度同）总额度 = 整条推荐线（不含本人，遇其他一级 / 独立额度整条截断）的股东数，每满 5 个 = 1 档 = 1000U。
//   一级本人必须是股东才有额度。
// - 社区（群里备注的下级）：本人是股东，且「自身归属」股东满 5 个（不含本人；扣掉已备注下级社区的整条分支）。
//   一个合格社区分支至少占 6 个股东地址：支点本人 + 5 个。
//   社区应得档数 = 自身归属每满 5 个 1 档 + 直属下级社区已备注的档数（下级的额度从它这里划出去）。
// - 账本：备注时锁定档数（存储里的 tiers = 这个社区的总额度，下级从里面划拨）。
//   自己可用 = 总额度 − 划给直属下级 − 自己的报销；全线剩余 = 总额度 − 全线报销。
//   人数变化不会自动改动已有备注 / 报销 / 历史；历史档数超过当前资格时只提示异常，账本原样保留。

export const PER_TIER = 5;
export const TIER_TOTAL = PER_TIER * 1000; // 一档的购买股东业绩 5000U
export const OPEN_RATE = 0.2;
export const TIER_USABLE = TIER_TOTAL * OPEN_RATE; // 1000U

export const isAddr = (s) => /^0x[0-9a-fA-F]{40}$/.test(String(s || "").trim());
export const norm = (s) => String(s || "").trim().toLowerCase();
export const short = (a) => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "—");
export const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
export const tiersOf = (n) => Math.floor((Number(n) || 0) / PER_TIER);

export function fmtU(n) {
  return Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

export function bj(sec) {
  if (!sec) return "—";
  return new Date(sec * 1000 + 8 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
}

/**
 * 推荐树（先清洗再用）。data.up[地址] = 推荐人；没有 up 时退回 data.sh[地址][0]（上级股东）。
 * 清洗：地址统一小写；同一地址出现多次只认第一次的推荐人；推荐人不是合法地址、推荐自己、成环的边都断开。
 * 每一处都记在 idx.diag 里，机器人在 /yiji 里提示，不会因异常数据重复计额或死循环。
 * level1: 一级地址数组；opts.extra: 独立额度地址。
 * opts.l1NeedShareholder: 只给对账脚本比较旧规则用（2026-12-12 起一级 / 独立额度不再要求本人是股东，默认 false）。
 */
export function buildIndex(data, level1 = [], opts = {}) {
  const diag = { duplicateKeys: [], conflictingParents: [], invalidParents: [], selfLoops: [], cycles: [], shWithoutChain: 0, invalidShKeys: 0 };
  const rawSh = (data && data.sh) || {};
  const sh = new Set();
  for (const k of Object.keys(rawSh)) {
    if (!isAddr(k)) { diag.invalidShKeys++; continue; }
    if (rawSh[k]) sh.add(norm(k)); // 大小写不同的同一地址只算一次
  }
  const hasUp = !!(data && data.up);
  const rawUp = hasUp ? data.up : Object.fromEntries(Object.entries(rawSh).map(([a, v]) => [a, v && v[0]]));
  const up = new Map();
  for (const [k0, p0] of Object.entries(rawUp)) {
    if (!isAddr(k0)) continue;
    const k = norm(k0);
    let p = p0 == null || p0 === "" ? null : norm(p0);
    if (p && !isAddr(p)) { diag.invalidParents.push(k); p = null; }
    if (p === k) { diag.selfLoops.push(k); p = null; }
    if (up.has(k)) {
      diag.duplicateKeys.push(k);
      if (up.get(k) !== p) diag.conflictingParents.push(k);
      continue; // 只认第一次
    }
    up.set(k, p);
  }
  // 断环：沿推荐人往上走，回到本次路径上的地址就是环；断开环里最小地址的那条边。
  const state = new Map(); // 1 = 在当前路径上，2 = 已处理
  for (const start of up.keys()) {
    if (state.get(start)) continue;
    const path = [];
    let x = start;
    while (x && !state.get(x)) { state.set(x, 1); path.push(x); x = up.get(x) || null; }
    if (x && state.get(x) === 1) {
      const cyc = path.slice(path.indexOf(x));
      const cutAt = [...cyc].sort()[0];
      up.set(cutAt, null);
      diag.cycles.push({ members: cyc, cutAt });
    }
    for (const p of path) state.set(p, 2);
  }
  const kids = new Map();
  for (const [a, p] of up) {
    if (!p) continue;
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(a);
  }
  if (hasUp) for (const a of sh) if (!up.has(a)) diag.shWithoutChain++;
  const root = data && data.root ? norm(data.root) : null;
  const l1 = new Set(level1.map(norm).filter((a) => a !== root));
  // 独立额度地址（12-09）：推荐关系上仍在所属一级伞下（查询时照样显示），但额度单独算，
  // 它这条线的股东从所属一级的额度里扣掉（算额度时和一级一样截断）。
  const ext = new Set((opts.extra || []).map(norm).filter((a) => a !== root && !l1.has(a)));
  const cut = new Set([...l1, ...ext]);
  return { sh, up, kids, root, l1, ext, cut, diag, l1NeedShareholder: opts.l1NeedShareholder === true };
}

const isSh = (idx, a) => idx.sh.has(a);
const parentOf = (idx, a) => (a && idx.up.get(a)) || null;
const isExt = (idx, a) => !!(idx.ext && idx.ext.has(a));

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
    if (stop.has(a)) { cut.push({ addr: a, count: (isSh(idx, a) ? 1 : 0) + area(idx, a, idx.cut).count }); continue; }
    if (isSh(idx, a)) count++;
    for (const c of idx.kids.get(a) || []) stack.push(c);
  }
  return { count, cut };
}

/** 往上最近的一级（不含本人）。 */
export function topL1(idx, a) {
  let p = parentOf(idx, a), g = 0;
  while (p && g++ < 1e6) { if (idx.l1.has(p)) return p; p = parentOf(idx, p); }
  return null;
}

/** 有效的社区备注地址（一级 / 独立额度 / 根地址上的备注不算节点）。 */
export function tagNodes(idx, tags) {
  const s = new Set();
  for (const a of tags.keys()) if (!idx.cut.has(a) && a !== idx.root) s.add(a);
  return s;
}

/** 往上最近的社区备注、独立额度地址或一级（不含本人）。 */
export function parentNode(idx, a, tags) {
  let p = parentOf(idx, a), g = 0;
  while (p && g++ < 1e6) { if (idx.cut.has(p) || (tags.has(p) && p !== idx.root)) return p; p = parentOf(idx, p); }
  return null;
}

/**
 * 全局归属：一次遍历，给每个股东地址定唯一归属。
 * - 节点 = 一级、独立额度、社区备注。
 * - 非节点的股东归往上最近的节点（它的「自身归属」）；找不到的算「不在任何一级伞下」。
 * - 社区支点本人归它自己那条分支（从上级扣整条分支时连本人一起扣）。
 * - 一级 / 独立额度本人不计入任何额度（沿用 12-07「不含本人」）。
 * check：自身归属合计 + 社区支点 + 一级/独立额度本人 + 不在伞下 = 股东总数，不平说明有重复或遗漏。
 */
export function ownership(idx, tags) {
  const tagSet = tagNodes(idx, tags);
  const isNode = (a) => idx.cut.has(a) || tagSet.has(a);
  const nearIncl = new Map(); // 本人或往上最近的节点
  const findIncl = (start) => {
    const path = [];
    let x = start, hit = null, g = 0;
    while (x && g++ < 1e6) {
      if (nearIncl.has(x)) { hit = nearIncl.get(x); break; }
      if (isNode(x)) { hit = x; break; }
      path.push(x);
      x = parentOf(idx, x);
    }
    for (const p of path) nearIncl.set(p, hit);
    return hit;
  };
  const nearestStrict = (a) => findIncl(parentOf(idx, a));
  const self = new Map(), children = new Map(), nodeParent = new Map();
  const nodes = new Set([...idx.cut, ...tagSet]);
  for (const n of nodes) { self.set(n, 0); children.set(n, []); }
  let outside = 0, pivots = 0, topPivots = 0;
  const owner = new Map();
  for (const s of idx.sh) {
    if (idx.cut.has(s)) { topPivots++; owner.set(s, null); continue; }
    if (tagSet.has(s)) { pivots++; owner.set(s, s); continue; }
    const o = nearestStrict(s);
    owner.set(s, o);
    if (o) self.set(o, self.get(o) + 1); else outside++;
  }
  for (const t of tagSet) {
    const p = nearestStrict(t);
    nodeParent.set(t, p);
    if (p) children.get(p).push(t);
  }
  // 整条线（遇其他一级 / 独立额度截断）= 自身归属 + 每个直属社区分支（支点本人 + 它的整条线）
  const line = new Map();
  for (const n of nodes) {
    if (line.has(n)) continue;
    const stack = [[n, false]];
    while (stack.length) {
      const [x, done] = stack.pop();
      if (line.has(x)) continue;
      if (done) line.set(x, self.get(x) + children.get(x).reduce((s, c) => s + (isSh(idx, c) ? 1 : 0) + line.get(c), 0));
      else { stack.push([x, true]); for (const c of children.get(x)) if (!line.has(c)) stack.push([c, false]); }
    }
  }
  let selfSum = 0;
  for (const v of self.values()) selfSum += v;
  const check = { shareholders: idx.sh.size, selfSum, pivots, topPivots, outside, ok: selfSum + pivots + topPivots + outside === idx.sh.size };
  return { nodes, tagSet, owner: (a) => owner.get(a), self, line, children, nodeParent, outside, check };
}

export function l1Total(idx, a, own) {
  if (idx.l1NeedShareholder && !isSh(idx, a)) return 0;
  const n = own ? own.line.get(a) || 0 : area(idx, a, idx.cut).count;
  return tiersOf(n) * TIER_USABLE;
}

/**
 * 账本：一级 / 独立额度 + 群里的社区备注。返回 Map addr -> 条目，另带 L.meta = { own, diag, orphans, anomalies }。
 * 条目：{ addr, isL1, isExt, isShareholder, tiers, total, parent, children, lineCount, selfCount, occupied,
 *         selfTiers, ownTiers, entitledTiers, allocated, ownPaid, available, linePaid, lineRemaining, anomalies }
 * 一级之间互不分配（各自独立）；社区挂在往上最近的社区 / 一级 / 独立额度下面，额度从那里划拨。
 */
export function ledger(idx, tags, pays) {
  const own = ownership(idx, tags);
  const L = new Map();
  const payList = (a) => (pays && pays.get(a)) || [];
  const base = (a) => {
    const lineCount = own.line.get(a) || 0, selfCount = own.self.get(a) || 0;
    return { addr: a, isShareholder: isSh(idx, a), lineCount, selfCount, occupied: lineCount - selfCount, selfTiers: tiersOf(selfCount), children: [], ownPaid: r2(payList(a).reduce((s, x) => s + (Number(x.amt) || 0), 0)), payCount: payList(a).length, anomalies: [] };
  };
  // 一级 / 独立额度：总档数 = floor(全线去重股东 / 5)，countTiers 同值。2026-12-12 起不再要求一级本人是股东（qualified 恒为 true）；
  // 只有对账脚本用 l1NeedShareholder 复算旧规则时，本人非股东的一级 tiers / total 才是 0。
  const top = (a, isExt) => {
    const total = l1Total(idx, a, own);
    const b = base(a);
    const qualified = !idx.l1NeedShareholder || isSh(idx, a);
    return { ...b, isL1: true, isExt, tiers: total / TIER_USABLE, total, parent: null, countTiers: tiersOf(b.lineCount), qualified };
  };
  for (const a of idx.l1) L.set(a, top(a, false));
  for (const a of idx.ext) L.set(a, top(a, true));
  for (const a of own.tagSet) {
    const tiers = Number(tags.get(a).tiers) || 0;
    L.set(a, { ...base(a), isL1: false, isExt: false, tiers, total: tiers * TIER_USABLE, parent: own.nodeParent.get(a) || null });
  }
  for (const e of L.values()) if (e.parent && L.has(e.parent)) L.get(e.parent).children.push(e.addr);
  // 全线报销（自下而上，不递归调用，深链也不会爆栈）
  const lp = new Map();
  for (const a of L.keys()) {
    const stack = [[a, false]];
    while (stack.length) {
      const [x, done] = stack.pop();
      if (lp.has(x)) continue;
      const e = L.get(x);
      if (done) lp.set(x, r2(e.ownPaid + e.children.reduce((s, c) => s + lp.get(c), 0)));
      else { stack.push([x, true]); for (const c of e.children) if (!lp.has(c)) stack.push([c, false]); }
    }
  }
  const orphans = [];
  for (const e of L.values()) {
    e.allocated = e.children.reduce((s, c) => s + L.get(c).total, 0);
    e.available = r2(e.total - e.allocated - e.ownPaid);
    e.linePaid = lp.get(e.addr);
    e.lineRemaining = r2(e.total - e.linePaid);
    const childTiers = e.children.reduce((s, c) => s + L.get(c).tiers, 0);
    e.childTiers = childTiers;
    if (e.isL1) {
      e.ownTiers = e.tiers;
      e.entitledTiers = e.tiers;
    } else {
      e.ownTiers = e.isShareholder && e.selfCount >= PER_TIER ? e.selfTiers : 0;
      e.entitledTiers = e.ownTiers + childTiers;
      e.qualified = e.isShareholder && e.selfCount >= PER_TIER;
      if (!e.isShareholder) e.anomalies.push("支点本人现在不是购买股东");
      if (!e.parent) { e.anomalies.push("找不到所属一级（推荐关系变了或数据缺失）"); orphans.push(e.addr); }
      if (e.tiers > e.entitledTiers) e.anomalies.push(`历史备注 ${e.tiers} 档超过当前资格 ${e.entitledTiers} 档（原账本保留，不自动改）`);
    }
    if (e.allocated > e.total) e.anomalies.push(`划给下级 ${fmtU(e.allocated)} U 超过总额度 ${fmtU(e.total)} U`);
    if (e.available < 0) e.anomalies.push(`可用为负：超额 ${fmtU(-e.available)} U`);
  }
  L.meta = { own, diag: idx.diag, orphans, anomalies: [...L.values()].filter((e) => e.anomalies.length).map((e) => e.addr) };
  return L;
}

/** 查询 / 备注前的考核。人数（pool / members / occupied）和档数、额度分开给。 */
export function assess(idx, x, tags, pays) {
  x = norm(x);
  const out = { addr: x, isRoot: !!idx.root && x === idx.root, isShareholder: isSh(idx, x), isL1: idx.l1.has(x) || isExt(idx, x), isExt: isExt(idx, x), tag: tags.get(x) || null };
  if (out.isL1 || out.isRoot) out.tag = null; // 一级 / 独立额度 / 根地址上的群备注不参与计算
  out.ledger = ledger(idx, tags, pays);
  const own = out.ledger.meta.own;
  out.top = out.isL1 ? x : topL1(idx, x);
  out.parent = out.isL1 ? null : parentNode(idx, x, tags);
  const e = out.ledger.get(x);
  if (e) {
    out.pool = e.lineCount;
    out.members = e.selfCount;
    out.childTags = [...e.children];
  } else {
    out.pool = area(idx, x, idx.cut).count;
    const d = area(idx, x, new Set([...idx.cut, ...own.tagSet]));
    out.members = d.count;
    out.childTags = d.cut.filter((c) => own.tagSet.has(c.addr)).map((c) => c.addr);
  }
  const branch = (c) => (isSh(idx, c) ? 1 : 0) + (own.line.get(c) || 0);
  out.cutTags = out.childTags.map((c) => ({ addr: c, count: branch(c) })).sort((a, b) => b.count - a.count);
  out.occupied = out.cutTags.reduce((s, c) => s + c.count, 0);
  out.cutL1 = area(idx, x, idx.cut).cut.filter((c) => c.count > 0).map((c) => ({ ...c, isExt: isExt(idx, c.addr) }));
  out.line = lineOf(idx, x);
  out.selfTiers = tiersOf(out.members);
  out.qualified = !out.isRoot && !out.isL1 && out.isShareholder && !!out.top && out.members >= PER_TIER;
  const childTiers = out.childTags.reduce((s, c) => s + (Number(tags.get(c).tiers) || 0), 0);
  out.ownTiers = out.qualified ? out.selfTiers : 0;
  out.tiersNow = out.isL1 ? (e ? e.tiers : 0) : out.ownTiers + childTiers; // 应得档数（资格和升档同一口径）
  out.lockedTiers = out.tag ? Number(out.tag.tiers) || 0 : 0;
  out.curTiers = out.tag ? out.lockedTiers : childTiers; // 未备注时：直属下级已从上级划走的档数，备注后改从它这里过
  const want = out.isL1 || out.isRoot || !out.top ? 0 : Math.max(0, out.tiersNow - out.curTiers);
  out.parentAvail = out.parent && out.ledger.get(out.parent) ? out.ledger.get(out.parent).available : null;
  out.canAddTiers = out.parent ? Math.min(want, Math.max(0, Math.floor(out.parentAvail / TIER_USABLE + 1e-9))) : 0;
  out.newTiers = out.curTiers + out.canAddTiers;
  out.blockedByParent = want > out.canAddTiers;
  out.overEntitled = !!out.tag && out.lockedTiers > out.tiersNow;
  return out;
}

/** 在谁伞下：往上最近的一级（不含本人），以及途中最近的独立额度地址（在那个一级下面的才算）。 */
export function lineOf(idx, a) {
  let p = parentOf(idx, a), g = 0, ext = null;
  while (p && g++ < 1e6) {
    if (idx.l1.has(p)) return { l1: p, ext };
    if (!ext && idx.ext && idx.ext.has(p)) ext = p;
    p = parentOf(idx, p);
  }
  return { l1: null, ext };
}

/** 数据 / 账本诊断（中文一行一条），没有异常时返回空数组。 */
export function diagLines(idx, L) {
  const d = idx.diag || {};
  const out = [];
  if (d.cycles && d.cycles.length) out.push(`推荐关系成环 ${d.cycles.length} 处（已在环里最小地址处断开）`);
  if (d.selfLoops && d.selfLoops.length) out.push(`推荐人是自己 ${d.selfLoops.length} 个（已断开）`);
  if (d.conflictingParents && d.conflictingParents.length) out.push(`同一地址有不同推荐人 ${d.conflictingParents.length} 个（只认第一次）`);
  if (d.invalidParents && d.invalidParents.length) out.push(`推荐人不是合法地址 ${d.invalidParents.length} 个（已断开）`);
  if (d.shWithoutChain) out.push(`股东没有推荐链 ${d.shWithoutChain} 个（不算进任何一级）`);
  if (d.invalidShKeys) out.push(`股东名单里有 ${d.invalidShKeys} 个不是合法地址（已忽略）`);
  if (L && L.meta) {
    const c = L.meta.own.check;
    if (!c.ok) out.push(`⚠️ 股东归属核对不平：${c.selfSum}+${c.pivots}+${c.topPivots}+${c.outside} ≠ ${c.shareholders}`);
    if (L.meta.anomalies.length) out.push(`账本异常 ${L.meta.anomalies.length} 个地址（/cha 地址 看详情）`);
  }
  return out;
}

/**
 * 从 a 往上走到所属一级 / 独立额度（不含更上面），途中碰到的异常推荐关系：
 * 成环（已断开）、推荐自己、同一地址有不同推荐人、推荐人不是合法地址。返回 [{addr, why}]，没有异常返回 []。
 * 涉及这些地址的额度变更（备注、升档、报销）一律拒绝，避免按被清洗过的推荐关系动账。
 */
export function chainIssues(idx, a) {
  a = norm(a);
  const d = idx.diag || {};
  const why = new Map();
  for (const c of d.cycles || []) for (const m of c.members) why.set(m, "推荐关系成环");
  for (const x of d.selfLoops || []) why.set(x, "推荐人是自己");
  for (const x of d.conflictingParents || []) why.set(x, "同一地址有不同推荐人");
  for (const x of d.invalidParents || []) why.set(x, "推荐人不是合法地址");
  const out = [];
  let x = a, g = 0;
  while (x && g++ < 1e6) {
    if (why.has(x)) out.push({ addr: x, why: why.get(x) });
    if (x !== a && idx.cut.has(x)) break;
    x = parentOf(idx, x);
  }
  return out;
}

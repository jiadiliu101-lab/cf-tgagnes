// 餐补额度：纯计算，不读写任何存储。
// 规则（2026-12-07 用户确认）：
// - 备注都由客服在群里添加。往上没有备注的备注地址 = 一级（最顶上的社区），其下的备注地址 = 下级。
// - 备注条件：本人购买 1000U 股东，伞下去重购买股东满 5 个（去重 = 扣掉伞下已备注地址的整条伞下）。
// - 每满 5 个股东（5000U 业绩）= 1 档，每档开放 20% = 1000U。不满 5 个的部分不算；只看购买股东，不看认购。
// - 档数在备注时锁定（伞下增长后再备注一次可升档），已给的不收回。
// - 下级的额度从最近的上级备注里分出来：上级自己可用 = 总额度 − 分给直属下级备注的额度 − 自己的报销。
//   一级全线：总额度 − 全线报销 = 全线剩余。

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

/** 股东树。data.sh[addr] = [上级股东, 所在直推线, 认购地址数, 认购金额, 购买时间] */
export function buildIndex(data) {
  const sh = (data && data.sh) || {};
  const kids = new Map();
  for (const [a, v] of Object.entries(sh)) {
    const p = v && v[0];
    if (!p) continue;
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(a);
  }
  return { sh, kids, root: data && data.root ? norm(data.root) : null };
}

/** 伞下全部股东数（不含本人）。 */
export function fullCount(idx, a) {
  let n = 0;
  const stack = [...(idx.kids.get(a) || [])];
  const seen = new Set([a]);
  while (stack.length) {
    const x = stack.pop();
    if (seen.has(x)) continue;
    seen.add(x); n++;
    for (const c of idx.kids.get(x) || []) stack.push(c);
  }
  return n;
}

/** 去重股东：伞下遇到已备注地址整条截断。返回 { members, cut:[{addr,count 含本人}] }。 */
export function netArea(idx, x, tagged) {
  const members = [], cut = [];
  const stack = [...(idx.kids.get(x) || [])];
  const seen = new Set([x]);
  while (stack.length) {
    const a = stack.pop();
    if (seen.has(a)) continue;
    seen.add(a);
    if (tagged.has(a)) { cut.push({ addr: a, count: 1 + fullCount(idx, a) }); continue; }
    members.push(a);
    for (const c of idx.kids.get(a) || []) stack.push(c);
  }
  return { members, cut };
}

/** 往上最近的备注地址（不含本人）。 */
export function parentTag(idx, a, tags) {
  let p = idx.sh[a] && idx.sh[a][0], g = 0;
  while (p && g++ < 100000) { if (tags.has(p)) return p; p = idx.sh[p] && idx.sh[p][0]; }
  return null;
}

/** 往上所有备注地址，由近到远；最后一个是一级。 */
export function tagChain(idx, a, tags) {
  const out = [];
  let p = parentTag(idx, a, tags), g = 0;
  while (p && g++ < 1000) { out.push(p); p = parentTag(idx, p, tags); }
  return out;
}

/**
 * 全部备注的账本。tags: Map addr -> {name, tiers}；pays: Map addr -> [{amt,...}]。
 * 返回 Map addr -> { tiers, total, parent, children, allocated, ownPaid, available, linePaid, lineRemaining }
 */
export function ledger(idx, tags, pays) {
  const L = new Map();
  for (const [a, t] of tags) {
    const tiers = Number(t.tiers) || 0;
    const ownPaid = r2(((pays && pays.get(a)) || []).reduce((s, x) => s + (Number(x.amt) || 0), 0));
    L.set(a, { addr: a, tiers, total: tiers * TIER_USABLE, children: [], ownPaid, parent: parentTag(idx, a, tags) });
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

/** 查询 / 备注前的考核：地址现状和能新增几档。 */
export function assess(idx, x, tags, pays) {
  x = norm(x);
  const tagged = new Set(tags.keys());
  const out = { addr: x, isShareholder: !!idx.sh[x], isRoot: !!idx.root && x === idx.root, tag: tags.get(x) || null };
  out.ledger = ledger(idx, tags, pays);
  if (!out.isShareholder) return out;
  const { members, cut } = netArea(idx, x, tagged);
  out.full = fullCount(idx, x);
  out.members = members.length;
  out.cut = cut.sort((a, b) => b.count - a.count);
  out.qualified = !out.isRoot && out.members >= PER_TIER;
  out.tiersNow = Math.floor(out.full / PER_TIER);
  out.chain = tagChain(idx, x, tags);
  out.parent = out.chain[0] || null;
  out.top = out.chain.length ? out.chain[out.chain.length - 1] : (out.tag ? x : null);
  out.lockedTiers = out.tag ? Number(out.tag.tiers) || 0 : 0;
  const want = out.qualified ? Math.max(0, out.tiersNow - out.lockedTiers) : 0;
  out.parentAvail = out.parent ? out.ledger.get(out.parent).available : null;
  out.canAddTiers = out.parent ? Math.min(want, Math.max(0, Math.floor(out.parentAvail / TIER_USABLE + 1e-9))) : want;
  out.blockedByParent = want > out.canAddTiers;
  return out;
}

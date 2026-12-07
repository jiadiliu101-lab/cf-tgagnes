// 餐补去重核验：纯计算，不读写任何存储。
// 规则（第一版，2026-12 用户确认）：
// - 申请人必须本人购买 1000U 股东。
// - 净可用股东 = 伞下所有股东 − 已报销的下级社区（含其整个伞下）。往下数遇到就整条截断。
// - 每满 5 个净可用股东 = 一档；每档 = 5000U 购买业绩，开放 20% = 1000U 可用。只看购买股东，不看认购。
// - 客服录入过报销的地址视为已占用：它的整条伞下从上级的去重股东里扣掉。

export const PER_TIER = 5;
export const TIER_TOTAL = PER_TIER * 1000; // 一档的购买股东业绩 5000U
export const OPEN_RATE = 0.2;
export const TIER_USABLE = TIER_TOTAL * OPEN_RATE;

export const isAddr = (s) => /^0x[0-9a-fA-F]{40}$/.test(String(s || "").trim());
export const norm = (s) => String(s || "").trim().toLowerCase();
export const short = (a) => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "—");

/** 股东树：parent 关系的反向索引。data.sh[addr] = [parent, via, subAddrs, subUsdt, nodeTime] */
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

/**
 * 地址 x 的净可用股东（不含 x 本人）。tagged: Set 已标记地址（x 本人除外都会截断）。
 * 返回 { members: [addr], cut: [{addr, count}] }，cut = 被截掉的已标记下级社区及其股东数（含本人）。
 */
export function netArea(idx, x, tagged) {
  const members = [], cut = [];
  const stack = [...(idx.kids.get(x) || [])];
  const seen = new Set([x]);
  while (stack.length) {
    const a = stack.pop();
    if (seen.has(a)) continue;
    seen.add(a);
    if (tagged.has(a)) { cut.push({ addr: a, count: 1 + subtreeCount(idx, a) }); continue; }
    members.push(a);
    for (const c of idx.kids.get(a) || []) stack.push(c);
  }
  return { members, cut };
}

function subtreeCount(idx, a) {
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

/** 净可用股东按 x 的直推线分组：线 = x 的直推地址（via）。 */
export function lines(idx, x, members) {
  const by = new Map();
  for (const m of members) {
    let c = m, g = 0;
    while (c && g++ < 100000) {
      const p = idx.sh[c] && idx.sh[c][0];
      if (p === x) break;
      c = p;
    }
    const via = (c && idx.sh[c] && idx.sh[c][1]) || c || m;
    if (!by.has(via)) by.set(via, []);
    by.get(via).push(m);
  }
  return [...by.entries()].map(([via, ms]) => ({ via, members: ms })).sort((a, b) => b.members.length - a.members.length);
}

/** 完整核验结果。tags: Map addr -> {tiers, ...}；payments: 该地址已报销合计。 */
export function assess(idx, x, tags, { paid = 0 } = {}) {
  x = norm(x);
  const tagged = new Set(tags.keys());
  const out = { addr: x, isShareholder: !!idx.sh[x], isRoot: !!idx.root && x === idx.root, tag: tags.get(x) || null };
  if (!out.isShareholder) return out;
  const { members, cut } = netArea(idx, x, tagged);
  out.members = members;
  out.cut = cut.sort((a, b) => b.count - a.count);
  out.tiers = Math.floor(members.length / PER_TIER);
  out.lines = lines(idx, x, members);
  out.upline = [];
  let p = idx.sh[x][0], g = 0;
  while (p && g++ < 100000) { if (tagged.has(p)) out.upline.push(p); p = idx.sh[p] && idx.sh[p][0]; }
  const lockedTiers = out.tag ? Number(out.tag.tiers) || 0 : 0;
  out.lockedTiers = lockedTiers;
  // 已报销过的地址按「报销时锁定的档数」和「现在的档数」取大，已给的额度不收回
  out.effTiers = Math.max(lockedTiers, out.tiers);
  out.quota = out.effTiers * TIER_USABLE;
  out.paid = paid;
  out.remaining = Math.max(0, Math.round((out.quota - paid) * 100) / 100);
  return out;
}

export function fmtU(n) {
  return Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

export function bj(sec) {
  if (!sec) return "—";
  return new Date(sec * 1000 + 8 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
}

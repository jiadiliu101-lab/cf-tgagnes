// 餐补去重核验：纯计算，不读写任何存储。
// 规则（第一版，2026-12 用户确认）：
// - 申请人必须本人购买 1000U 股东。
// - 净可用股东 = 伞下所有股东 − 已标记下级社区（含其整个伞下）。往下数遇到已标记的就整条截断。
// - 每满 5 个净可用股东 = 一档；每档总额度 1000U，第一版开放 20%（200U）。只看购买股东，不看认购。
// - 单线预警：净可用股东 ≥80% 在同一条直推线下，且那条线里有人自己就能申请一档时提示。

export const PER_TIER = 5;
export const TIER_TOTAL = 1000;
export const OPEN_RATE = 0.2;
export const TIER_USABLE = TIER_TOTAL * OPEN_RATE;
export const SINGLE_LINE_RATE = 0.8;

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
  const top = out.lines[0];
  out.warn = null;
  if (top && members.length >= PER_TIER && top.members.length / members.length >= SINGLE_LINE_RATE) {
    // 那条线里是否有人自己就够一档（不含 x 已截断的部分）
    const base = top.members.find((m) => netArea(idx, m, tagged).members.length >= PER_TIER);
    if (base) out.warn = { via: top.via, count: top.members.length, base };
  }
  out.upline = [];
  let p = idx.sh[x][0], g = 0;
  while (p && g++ < 100000) { if (tagged.has(p)) out.upline.push(p); p = idx.sh[p] && idx.sh[p][0]; }
  const lockedTiers = out.tag ? Number(out.tag.tiers) || 0 : 0;
  out.lockedTiers = lockedTiers;
  out.quota = lockedTiers * TIER_USABLE;
  out.paid = paid;
  out.remaining = Math.max(0, Math.round((out.quota - paid) * 100) / 100);
  out.canLockTiers = out.isRoot ? 0 : Math.max(0, out.tiers - lockedTiers);
  return out;
}

export function fmtU(n) {
  return Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

export function assessText(r, data) {
  const L = [];
  L.push("地址 " + r.addr);
  if (!r.isShareholder) { L.push("❌ 不是股东（没有购买 1000U 股东），不能申请餐补。"); return L.join("\n"); }
  if (r.isRoot) L.push("⚠️ 根地址，不参与餐补。");
  L.push(r.tag ? `🏷 已标记：${r.lockedTiers} 档 · 标记人 ${r.tag.byName || "—"} · ${bj(r.tag.at)}${r.tag.note ? " · " + r.tag.note : ""}` : "🏷 未标记");
  L.push(`伞下净可用股东 ${r.members.length} 个 → ${r.tiers} 档（每 ${PER_TIER} 个一档）`);
  if (r.cut.length) L.push(`已扣除下级社区 ${r.cut.length} 个：` + r.cut.slice(0, 6).map((c) => `${short(c.addr)}（${c.count}个）`).join("、") + (r.cut.length > 6 ? " …" : ""));
  if (r.lines.length) L.push("按直推线：" + r.lines.slice(0, 6).map((l) => `${short(l.via)} ${l.members.length}个`).join("、") + (r.lines.length > 6 ? " …" : ""));
  if (r.warn) L.push(`🔴 单线集中：${r.warn.count}/${r.members.length} 个在直推线 ${short(r.warn.via)} 下，线内 ${short(r.warn.base)} 自己就够申请，疑似蹭下级业绩，请优先批给下级。`);
  if (r.upline.length) L.push("上级已标记社区：" + r.upline.slice(0, 4).map(short).join(" › "));
  if (r.tag) L.push(`额度：${r.lockedTiers} 档 × ${fmtU(TIER_USABLE)} = ${fmtU(r.quota)} U · 已报销 ${fmtU(r.paid)} · 剩余 ${fmtU(r.remaining)}`);
  if (!r.isRoot) {
    if (r.canLockTiers > 0) L.push(`✅ 可${r.tag ? "升档" : "标记"} ${r.canLockTiers} 档（每档开放 ${fmtU(TIER_USABLE)} U），发送 /suo ${r.addr} 确认`);
    else if (!r.tag) L.push(`❌ 还差 ${PER_TIER - (r.members.length % PER_TIER)} 个净可用股东才够一档`);
  }
  if (data && data.cutText) L.push("数据截止 " + data.cutText);
  return L.join("\n");
}

export function bj(sec) {
  if (!sec) return "—";
  return new Date(sec * 1000 + 8 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
}

// 全局账本对账与异常诊断（只读，纯函数）：不改任何备注、档数、报销。
// 输入：buildIndex 的推荐树、tag:（社区备注）、pay:（报销）、rev:（撤回事件）。输出：异常清单 + 统计。
// 每条异常给出：地址、当前记录、按规则推导、差异、可能原因、建议处理。历史账本只诊断，修正必须等用户批准。

import { ledger, buildIndex, isAddr, norm, fmtU, bj, r2, TIER_USABLE } from "./rules.mjs";

const LEVEL = { error: "❌", warn: "⚠️", info: "ℹ️" };

export const CODES = {
  OWNERSHIP_UNBALANCED: "股东归属核对不平（可能重复归属或遗漏）",
  DUP_KEY: "同一地址在推荐表里出现多次",
  CONFLICT_PARENT: "同一地址有不同推荐人（重复推荐关系）",
  BROKEN_CHAIN: "推荐关系断链",
  CYCLE: "推荐关系成环",
  SELF_LOOP: "推荐人是自己",
  INVALID_PARENT: "推荐人不是合法地址",
  PIVOT_NOT_SH: "社区支点本人不是股东",
  OVER_ENTITLED: "社区备注档数超过按人数推导的档数",
  UNDER_ENTITLED: "社区可以升档（按人数推导的档数更高）",
  L1_POOLED: "一级总档数和「自身档 + 下级档」不一致",
  OVER_ALLOCATED: "下级划拨超过上级总额度",
  OVER_PAID: "报销超过可用额度",
  DUP_PAY: "报销记录疑似重复",
  BAD_PAY: "报销记录格式异常",
  BAD_TAG: "备注记录格式异常",
  PARENT_CHANGED: "社区归属发生变化",
  PARENT_UNKNOWN: "旧记录没有保存当时的上级，无法核对归属变化",
  L1_NOT_SH: "一级地址本人不是股东（新规则不影响额度）",
  EXT_OVERLAP: "独立额度和一级重复归属",
  IGNORED_TAG: "备注在一级 / 独立额度 / 根地址上，不参与计算",
  ORPHAN_TAG: "社区备注找不到所属一级",
  UNBALANCED: "账本总额度、划拨、报销、剩余不平",
  REV_ORPHAN: "撤回事件找不到原报销",
};

const sumAmt = (list) => r2((list || []).reduce((s, p) => s + (Number(p && p.amt) || 0), 0));
const isoDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || "")) && new Date(s + "T00:00:00Z").toISOString().slice(0, 10) === s;

/** 最后一次真正加档（to > from）的时间；没有历史返回 null。 */
function lastRaise(tag) {
  const h = (tag && Array.isArray(tag.history) ? tag.history : []).filter((x) => x && Number(x.to) > Number(x.from || 0));
  return h.length ? h[h.length - 1] : null;
}

/**
 * opts = { level1: 原始一级名单, extra: 原始独立额度名单, now }
 * 返回 { findings, ledger, stats }
 */
export function audit(idx, tags, pays, revs = new Map(), opts = {}) {
  const L = ledger(idx, tags, pays);
  const own = L.meta.own;
  const F = [];
  const add = (code, level, addr, record, derived, diff, cause, suggestion) => F.push({ code, title: CODES[code], level, addr, record, derived, diff, cause, suggestion });
  const d = idx.diag || {};

  // 1. 重复归属：全局归属一次遍历，每个股东只有一个归属；核对不平说明有重复或遗漏。
  const c = own.check;
  if (!c.ok) add("OWNERSHIP_UNBALANCED", "error", null, `股东 ${c.shareholders} 个`, `自身归属 ${c.selfSum} + 社区支点 ${c.pivots} + 一级/独立额度本人 ${c.topPivots} + 不在伞下 ${c.outside}`, `差 ${c.shareholders - c.selfSum - c.pivots - c.topPivots - c.outside}`, "归属计算有重复或遗漏", "先不要写账本，把对账结果发给开发核查");
  for (const k of d.duplicateKeys || []) if (!(d.conflictingParents || []).includes(k)) add("DUP_KEY", "warn", k, "推荐表里有大小写不同的同一地址", "按一个地址只算一次", "无额度影响", "看板数据里地址大小写不统一", "无需处理；看板侧可统一成小写");
  for (const k of d.conflictingParents || []) add("CONFLICT_PARENT", "error", k, "同一地址填了不同推荐人", "只认第一次出现的推荐人", "归属可能和看板不一致", "看板推荐数据里同一地址出现两次且推荐人不同", "核对链上推荐关系；涉及该地址的额度变更已被拒绝");

  // 2. 断链：推荐链走到头不是根地址（推荐人缺失）。按断点分组。
  const top = new Map();
  const endOf = (a) => {
    const path = [];
    let x = a, g = 0, end = null;
    while (x && g++ < 1e6) {
      if (top.has(x)) { end = top.get(x); break; }
      path.push(x);
      const p = idx.up.get(x);
      if (!p) { end = x; break; }
      x = p;
    }
    for (const p of path) top.set(p, end);
    return end;
  };
  const broken = new Map();
  const cutPoints = new Set([...(d.cycles || []).map((x) => x.cutAt), ...(d.selfLoops || []), ...(d.invalidParents || [])]);
  for (const s of idx.sh) {
    if (!idx.up.has(s)) continue; // 没有推荐链的另算
    const e = endOf(s);
    if (e && e !== idx.root && !cutPoints.has(e)) broken.set(e, (broken.get(e) || 0) + 1);
  }
  for (const [e, n] of [...broken].sort((a, b) => b[1] - a[1])) add("BROKEN_CHAIN", "warn", e, `推荐链在这个地址断开（它没有推荐人，也不是根地址）`, `伞下 ${n} 个股东不在任何一级伞下`, `${n} 个股东不计入额度`, "看板推荐数据缺少这个地址的推荐人", "核对这个地址的链上推荐人；补齐前这些股东不计额度");
  if (d.shWithoutChain) add("BROKEN_CHAIN", "warn", null, `${d.shWithoutChain} 个股东在推荐表里没有记录`, "不计入任何一级", `${d.shWithoutChain} 个股东`, "看板推荐数据不完整", "核对看板 meal.json 的 up 表");

  // 3. 成环 / 自推 / 非法推荐人
  for (const cy of d.cycles || []) add("CYCLE", "error", cy.cutAt, `${cy.members.length} 个地址互相推荐成环：${cy.members.join(" → ")}`, `在 ${cy.cutAt} 处断开，环里的地址不计入任何一级`, "环里股东不计额度", "推荐数据有误", "核对链上推荐关系；涉及这些地址的额度变更已被拒绝");
  for (const a of d.selfLoops || []) add("SELF_LOOP", "error", a, "推荐人是自己", "当作没有推荐人", "该地址伞下不计入任何一级", "推荐数据有误", "核对链上推荐关系");
  for (const a of d.invalidParents || []) add("INVALID_PARENT", "error", a, "推荐人不是合法地址", "当作没有推荐人", "该地址伞下不计入任何一级", "推荐数据有误", "核对链上推荐关系");

  // 社区备注 / 一级逐个检查
  const ignored = [];
  for (const [a, t] of tags) {
    if (!isAddr(a) || a !== norm(a)) add("BAD_TAG", "error", a, "备注的地址不是合法的小写地址", "—", "—", "存储里写入了不规范的键", "等你批准后再决定是否迁移；现在原样保留");
    else if (!(t && Number.isInteger(Number(t.tiers)) && Number(t.tiers) >= 0)) add("BAD_TAG", "error", a, `档数 = ${t && t.tiers}`, "应为非负整数", "—", "存储里档数格式不对", "等你批准后人工修正");
    if (idx.cut.has(a) || a === idx.root) ignored.push(a);
  }
  for (const a of ignored) add("IGNORED_TAG", "info", a, `群备注「${(tags.get(a) || {}).name || ""}」${(tags.get(a) || {}).tiers ?? "?"} 档`, a === idx.root ? "根地址不参与餐补" : idx.ext.has(a) ? "独立额度地址按一级公式单独算" : "一级地址按一级公式算", "这条备注不参与计算", "在一级 / 独立额度 / 根地址上做过备注", "原样保留即可；要删除请用 /scbz（有报销时不能删）");

  for (const e of L.values()) {
    const t = tags.get(e.addr);
    if (e.isL1) {
      if (!e.isShareholder && e.countTiers > 0) add("L1_NOT_SH", "info", e.addr, `${e.isExt ? "独立额度" : "一级"}本人不是股东`, e.qualified ? `新规则照常计额：全线 ${e.lineCount} 个股东 → ${e.countTiers} 档 ${fmtU(e.total)} U` : `旧规则：全线 ${e.lineCount} 个股东，按人数 ${e.countTiers} 档，但资格不符，额度 0 U`, e.qualified ? `比旧规则多 ${fmtU(e.countTiers * TIER_USABLE)} U` : `少 ${fmtU(e.countTiers * TIER_USABLE)} U`, "一级本人没有购买股东", e.qualified ? "2026-12-12 起一级不要求本人是股东；只是提示，不改账本" : "旧规则口径，仅供对比");
      const viaCommunity = e.selfTiers + e.childTiers;
      if (e.qualified && e.tiers !== viaCommunity) add("L1_POOLED", "info", e.addr, `总额度 ${e.tiers} 档 ${fmtU(e.total)} U（全线 ${e.lineCount} 个股东 ÷ 5）`, `按社区公式：自身 ${e.selfCount} 个 → ${e.selfTiers} 档 + 下级已备注 ${e.childTiers} 档 = ${viaCommunity} 档`, `${e.tiers - viaCommunity > 0 ? "+" : ""}${e.tiers - viaCommunity} 档`, `一级总额度按全线人数算（规则第二节第 4 条）：下级社区 ${e.children.length} 个整条分支共占 ${e.occupied} 个股东，但只备注了 ${e.childTiers} 档；支点本人和各分支不满 5 人的余数在一级层面合并计档`, "这是两条规则的口径差，不是数据错误；需要你确认一级总额度按哪条规则算。确认前不改");
    } else {
      if (!e.isShareholder) add("PIVOT_NOT_SH", "error", e.addr, `已备注 ${e.tiers} 档`, "支点本人不是股东，按规则应得 0 档", `多 ${e.tiers} 档`, "支点本人卖出 / 未购买股东，或看板数据变化", "原账本保留；是否收回档数等你批准");
      if (!e.parent) add("ORPHAN_TAG", "error", e.addr, `已备注 ${e.tiers} 档，报销 ${fmtU(e.linePaid)} U`, "找不到所属一级，额度和报销不计入任何一级合计", "—", "推荐关系变化、断链或成环", "核对推荐关系；原账本保留");
      if (e.tiers > e.entitledTiers) {
        const lr = lastRaise(t);
        const raisedAt = (lr && lr.at) || (t && t.at) || null;
        const later = e.children.filter((c) => { const ct = tags.get(c); return raisedAt && ct && Number(ct.at) > Number(raisedAt); });
        let cause;
        if (later.length) cause = `本社区在 ${bj(raisedAt)} 定为 ${lr ? lr.to : e.tiers} 档；之后下级 ${later.map((x) => (tags.get(x).name || x)).join("、")} 才备注，它们整条分支（含支点本人）从本社区自身人数里扣出，各分支不满 5 人的余数和支点本人不再算本社区的档`;
        else if (!lr) cause = "旧记录没有升档历史，无法知道定档时的人数；可能是定档后股东减少、推荐关系变化或下级社区后来才备注";
        else cause = `本社区在 ${bj(raisedAt)} 定为 ${lr.to} 档，当时自身归属人数更多；之后股东减少或推荐关系变化`;
        add("OVER_ENTITLED", "warn", e.addr, `备注 ${e.tiers} 档 ${fmtU(e.total)} U`, `自身 ${e.selfCount} 个 → ${e.ownTiers} 档 + 下级已备注 ${e.childTiers} 档 = ${e.entitledTiers} 档`, `+${e.tiers - e.entitledTiers} 档`, cause, "历史档数原样保留，不自动降档；是否调整等你批准");
      } else if (e.tiers < e.entitledTiers) add("UNDER_ENTITLED", "info", e.addr, `备注 ${e.tiers} 档`, `按人数可到 ${e.entitledTiers} 档`, `可升 ${e.entitledTiers - e.tiers} 档`, "人数增加或下级升档后还没重新备注", "客服再发一次 /bz 地址 即可升档（受上级可用额度限制）");
      // 归属变化：新记录（2026-12-12 起）在历史里存了当时的上级
      const hist = (t && Array.isArray(t.history)) ? t.history : [];
      const withParent = hist.filter((h) => h && "parent" in h);
      if (withParent.length) {
        const was = withParent[withParent.length - 1].parent || null;
        if (was !== (e.parent || null)) add("PARENT_CHANGED", "warn", e.addr, `备注时上级 ${was || "无"}`, `现在上级 ${e.parent || "无"}`, "额度改从新上级划拨", "推荐关系变化，或上级社区备注 / 删除", "核对后决定；原账本保留");
      }
    }
    if (e.allocated > e.total) add("OVER_ALLOCATED", "error", e.addr, `总额度 ${fmtU(e.total)} U`, `已划给下级 ${fmtU(e.allocated)} U`, `超 ${fmtU(e.allocated - e.total)} U`, "下级备注后上级额度下降（人数减少 / 一级资格变化）", "原账本保留；调整等你批准");
    if (e.available < 0) add("OVER_PAID", "error", e.addr, `自身可用 ${fmtU(e.available)} U`, `总额度 ${fmtU(e.total)} − 划拨 ${fmtU(e.allocated)} − 自报 ${fmtU(e.ownPaid)}`, `超 ${fmtU(-e.available)} U`, "报销后额度下降，或下级备注占用了额度", "原账本保留；调整等你批准");
    const bal = r2(e.total - e.allocated - e.ownPaid - e.available);
    const lbal = r2(e.total - e.linePaid - e.lineRemaining);
    if (bal || lbal) add("UNBALANCED", "error", e.addr, `总 ${fmtU(e.total)} · 划拨 ${fmtU(e.allocated)} · 自报 ${fmtU(e.ownPaid)} · 可用 ${fmtU(e.available)}`, "总额度 = 划拨 + 自报 + 可用；总额度 = 全线报 + 全线剩", `差 ${bal} / ${lbal}`, "计算错误", "报告开发");
  }

  // 独立额度和一级重复
  const l1raw = new Set((opts.level1 || []).map(norm));
  for (const x of (opts.extra || []).map(norm)) {
    if (l1raw.has(x)) add("EXT_OVERLAP", "error", x, "同时在一级名单和独立额度名单里", "按一级算，独立额度设置不生效", "可能重复计额", "名单配置重复", "从其中一个名单删掉");
  }
  for (const x of idx.ext) {
    let p = idx.up.get(x), g = 0, hit = null;
    while (p && g++ < 1e6) { if (idx.ext.has(p)) { hit = p; break; } if (idx.l1.has(p)) break; p = idx.up.get(p); }
    if (hit) add("EXT_OVERLAP", "warn", x, `独立额度在另一个独立额度 ${hit} 伞下`, "两者各自单独算，下面那条从上面扣出", "无重复，但需确认是否符合预期", "名单配置", "确认是否符合预期");
  }

  // 报销记录
  let payCount = 0;
  for (const [a, list] of pays) {
    if (!Array.isArray(list)) { add("BAD_PAY", "error", a, "报销记录不是列表", "—", "—", "存储格式异常", "报告开发"); continue; }
    payCount += list.length;
    list.forEach((p, i) => {
      const bad = [];
      if (!(Number(p && p.amt) > 0)) bad.push(`金额 ${p && p.amt}`);
      else if (Math.round(Number(p.amt) * 100) !== Number(p.amt) * 100) bad.push(`金额超过两位小数 ${p.amt}`);
      if (!isoDay(p && p.date)) bad.push(`日期 ${p && p.date}`);
      if (!isAddr(a)) bad.push("地址不合法");
      if (bad.length) add("BAD_PAY", "error", a, `第 ${i + 1} 笔：${bad.join("，")}`, "金额 > 0、最多两位小数，日期 YYYY-MM-DD", "—", "录入格式异常", "原样保留；修正等你批准");
    });
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const p = list[i], q = list[j];
      if (!p || !q) continue;
      if (p.date === q.date && Number(p.amt) === Number(q.amt) && String(p.note || "") === String(q.note || "")) {
        const close = Number(p.at) && Number(q.at) && Math.abs(Number(q.at) - Number(p.at)) <= 300;
        add("DUP_PAY", close ? "warn" : "info", a, `第 ${i + 1} 笔和第 ${j + 1} 笔：${p.date} ${fmtU(p.amt)} U ${p.note || ""}`.trim(), close ? "5 分钟内录入两次，很可能重复" : "同日同额同备注，可能是两笔真实报销", "可能多扣 " + fmtU(p.amt) + " U", close ? "重复发送命令" : "—", "核对后如确属重复，用 /chehui 撤回（只能撤最后一笔）或等你批准人工处理");
      }
    }
  }
  // 撤回事件
  let revCount = 0;
  for (const [a, list] of revs) for (const r of Array.isArray(list) ? list : []) {
    revCount++;
    if (!r || !r.record || !(Number(r.record.amt) > 0)) add("REV_ORPHAN", "warn", a, "撤回事件缺少原报销内容", "—", "—", "记录格式异常", "报告开发");
  }

  // 全局平衡：一级 / 独立额度全线报销 + 找不到一级的社区报销 = 全部报销
  const tops = [...L.values()].filter((e) => e.isL1);
  const allPaid = r2([...pays.values()].reduce((s, l) => s + sumAmt(l), 0));
  const counted = r2(tops.reduce((s, e) => s + e.linePaid, 0) + (L.meta.orphans || []).reduce((s, a) => s + L.get(a).linePaid, 0));
  const ignoredPaid = r2(ignored.filter((a) => !L.has(a)).reduce((s, a) => s + sumAmt(pays.get(a)), 0));
  const strayPaid = r2([...pays.keys()].filter((a) => !L.has(a)).reduce((s, a) => s + sumAmt(pays.get(a)), 0));
  if (r2(counted + strayPaid) !== allPaid) add("UNBALANCED", "error", null, `全部报销 ${fmtU(allPaid)} U`, `一级合计 ${fmtU(counted)} U + 账本外 ${fmtU(strayPaid)} U`, `差 ${fmtU(r2(allPaid - counted - strayPaid))} U`, "计算错误", "报告开发");
  if (strayPaid) add("UNBALANCED", "warn", null, `有 ${fmtU(strayPaid)} U 报销记在没有备注的地址上`, "不计入任何一级合计", fmtU(strayPaid) + " U", "备注被删或地址改成一级以外", "核对这些地址（/bxcx 地址）");

  const subs = [...L.values()].filter((e) => !e.isL1);
  const stats = {
    l1: tops.filter((e) => !e.isExt).length, ext: tops.filter((e) => e.isExt).length,
    tags: tags.size, communities: subs.length, tiersTotal: [...tags.values()].reduce((s, t) => s + (Number(t && t.tiers) || 0), 0),
    total: r2(tops.reduce((s, e) => s + e.total, 0)), allocated: r2(tops.reduce((s, e) => s + e.allocated, 0)),
    paid: allPaid, payCount, revCount, remaining: r2(tops.reduce((s, e) => s + e.lineRemaining, 0)),
    shareholders: idx.sh.size, ignoredPaid,
    anomalyAddrs: new Set(F.filter((f) => f.level !== "info" && f.addr).map((f) => f.addr)).size,
  };
  return { findings: F, ledger: L, stats };
}

/** 一条异常 → 文字块。 */
export function findingText(f, i, nameOf = () => "") {
  const nm = f.addr ? nameOf(f.addr) : "";
  return [
    `${i}. ${LEVEL[f.level] || ""} ${f.title}${f.addr ? `\n地址：${nm ? `「${nm}」` : ""}${f.addr}` : ""}`,
    `当前记录：${f.record}`,
    `按规则推导：${f.derived}`,
    `差异：${f.diff}`,
    `可能原因：${f.cause}`,
    `建议处理：${f.suggestion}`,
  ].join("\n");
}

/** 对账报告（文字行），filter = 地址时只看这个地址。 */
export function auditLines(res, nameOf, filter) {
  const s = res.stats;
  const F = filter ? res.findings.filter((f) => f.addr === filter) : res.findings;
  const n = (lv) => F.filter((f) => f.level === lv).length;
  const head = [
    filter ? `对账（只读）：${filter}` : "全局对账（只读，不改任何账本）",
    `一级 ${s.l1} 个 · 独立额度 ${s.ext} 个 · 社区备注 ${s.communities} 个（备注档数合计 ${s.tiersTotal}）`,
    `总额度 ${fmtU(s.total)} U · 已划拨 ${fmtU(s.allocated)} U · 报销 ${s.payCount} 笔 ${fmtU(s.paid)} U · 撤回事件 ${s.revCount} 条 · 全线剩余 ${fmtU(s.remaining)} U`,
    `异常：❌ ${n("error")} 条 · ⚠️ ${n("warn")} 条 · ℹ️ ${n("info")} 条（涉及 ${s.anomalyAddrs} 个地址）`,
    "历史账本只诊断，不会自动修改；任何修正都要你明确批准。",
  ];
  const order = { error: 0, warn: 1, info: 2 };
  const sorted = [...F].sort((a, b) => order[a.level] - order[b.level]);
  return [head.join("\n"), ...sorted.map((f, i) => findingText(f, i + 1, nameOf))];
}

/**
 * 新旧一级规则对比（只读）：旧 = 一级本人必须是股东；新（2026-12-12）= 不要求。
 * 不改任何账本：社区备注档数、报销都原样读入，只比较按两种规则算出来的一级额度和可用额度，
 * 以及直属一级的社区按人数还能升几档（受上级可用额度限制）。
 * data = 看板 meal.json；返回 { l1: [...], communities: [...], totals }
 */
export function compareRules(data, tags, pays, opts = {}) {
  const mk = (old) => buildIndex(data, opts.level1 || [], { extra: opts.extra || [], l1NeedShareholder: old });
  const io = mk(true), inew = mk(false);
  const Lo = ledger(io, tags, pays), Ln = ledger(inew, tags, pays);
  const l1 = [];
  for (const [a, n] of Ln) {
    if (!n.isL1) continue;
    const o = Lo.get(a);
    if (o.total === n.total && o.available === n.available) continue;
    l1.push({ addr: a, isExt: n.isExt, isShareholder: n.isShareholder, lineCount: n.lineCount, selfCount: n.selfCount, oldTotal: o.total, newTotal: n.total, oldAvailable: o.available, newAvailable: n.available, allocated: n.allocated, ownPaid: n.ownPaid, linePaid: n.linePaid, oldRemaining: o.lineRemaining, newRemaining: n.lineRemaining });
  }
  // 直属这些一级的社区：人数推导档数不变（社区规则没改），变的是上级能不能划出额度
  const changed = new Set(l1.map((x) => x.addr));
  const communities = [];
  for (const [a, n] of Ln) {
    if (n.isL1 || !changed.has(n.parent)) continue;
    const want = Math.max(0, n.entitledTiers - n.tiers);
    const can = (L) => Math.min(want, Math.floor(Math.max(0, L.get(n.parent).available) / TIER_USABLE));
    communities.push({ addr: a, parent: n.parent, tiers: n.tiers, entitledTiers: n.entitledTiers, oldCanAdd: can(Lo), newCanAdd: can(Ln), oldOverAllocated: Lo.get(n.parent).allocated > Lo.get(n.parent).total });
  }
  const sum = (L, k) => r2([...L.values()].filter((e) => e.isL1).reduce((s, e) => s + e[k], 0));
  return { l1, communities, totals: { oldTotal: sum(Lo, "total"), newTotal: sum(Ln, "total"), oldRemaining: sum(Lo, "lineRemaining"), newRemaining: sum(Ln, "lineRemaining"), l1Changed: l1.length, nonShL1: [...Ln.values()].filter((e) => e.isL1 && !e.isShareholder).length } };
}

/** 新旧规则对比的文字报告。 */
export function compareLines(cmp, nameOf = () => "") {
  const t = cmp.totals;
  const out = [
    "新旧一级规则对比（只读，不改账本）",
    `本人不是股东的一级 / 独立额度 ${t.nonShL1} 个，其中额度有变化的 ${t.l1Changed} 个`,
    `一级总额度合计：旧 ${fmtU(t.oldTotal)} U → 新 ${fmtU(t.newTotal)} U（+${fmtU(r2(t.newTotal - t.oldTotal))} U）`,
    `全线剩余合计：旧 ${fmtU(t.oldRemaining)} U → 新 ${fmtU(t.newRemaining)} U`,
    "社区备注档数、报销、撤回记录不变；新增的只是一级可分配的额度。",
  ];
  for (const x of cmp.l1.sort((a, b) => b.newTotal - a.newTotal)) {
    const nm = nameOf(x.addr);
    out.push(`${x.isExt ? "独立额度" : "一级"} ${nm ? `「${nm}」` : ""}${x.addr}\n  全线 ${x.lineCount} 个 · 自身归属 ${x.selfCount} 个 · 总额度 ${fmtU(x.oldTotal)} → ${fmtU(x.newTotal)} U · 已划拨 ${fmtU(x.allocated)} U · 已报销 ${fmtU(x.linePaid)} U · 可用 ${fmtU(x.oldAvailable)} → ${fmtU(x.newAvailable)} U`);
  }
  const cs = cmp.communities.filter((c) => c.oldCanAdd !== c.newCanAdd || c.oldOverAllocated);
  if (cs.length) {
    out.push(`受影响的直属社区 ${cs.length} 个（档数不会自动加，客服再发一次 /bz 才会升）：`);
    for (const c of cs) out.push(`  ${nameOf(c.addr) || "未命名"} ${c.addr}：已备注 ${c.tiers} 档 · 按人数 ${c.entitledTiers} 档 · 可升 旧 ${c.oldCanAdd} → 新 ${c.newCanAdd} 档${c.oldOverAllocated ? " · 旧规则下上级已超额划拨" : ""}`);
  }
  return out;
}

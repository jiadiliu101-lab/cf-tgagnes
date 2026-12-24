// Official TP daily-report layout (plain text). SELF-CONTAINED: no imports, no I/O.
// Owner template from 2026-12-01: "TokenPLUS AI 内部数据汇总日期：M.DD"
// Contract: export function render(model, {analysis, config}?) -> string (<= 4096).
// analysis is ignored. Plain text, no emoji.

export function dispW(s) {
  let w = 0;
  for (const ch of String(s)) w += /[\u1100-\uFFFF]/.test(ch) ? 2 : 1;
  return w;
}
function padEndW(s, w) { s = String(s); while (dispW(s) < w) s += ' '; return s; }
function padStartW(s, w) { s = String(s); while (dispW(s) < w) s = ' ' + s; return s; }

/** USDT: up to 2 decimals, trim trailing zeros, thousands separators. */
export function fmtUsdt(n) {
  const r = Math.round((Number(n) || 0) * 100) / 100;
  return r.toLocaleString('zh-CN', { maximumFractionDigits: 2, minimumFractionDigits: 0 });
}
/** TP: up to 4 decimals, trim trailing zeros, thousands separators. */
export function fmtTp(n) {
  const r = Math.round((Number(n) || 0) * 10000) / 10000;
  return r.toLocaleString('zh-CN', { maximumFractionDigits: 4, minimumFractionDigits: 0 });
}
export function fmtInt(n) {
  return Math.round(Number(n) || 0).toLocaleString('zh-CN');
}
export function signedUsdt(n) {
  const x = Math.round((Number(n) || 0) * 100) / 100;
  return (x > 0 ? '+' : '') + fmtUsdt(x);
}
export function signedTp(n) {
  const x = Math.round((Number(n) || 0) * 10000) / 10000;
  return (x > 0 ? '+' : '') + fmtTp(x);
}
export function sharePct(part, total) {
  const t = Number(total) || 0, p = Number(part) || 0;
  const pct = t > 0 ? (p / t) * 100 : 0;
  return pct.toLocaleString('zh-CN', { maximumFractionDigits: 1, minimumFractionDigits: 0 }) + '%';
}

/** Unix seconds → {bj, u7} as HH:MM. */
export function clocksHM(ts) {
  if (ts == null || ts === '' || !Number.isFinite(Number(ts))) return null;
  const sec = Number(ts);
  const hm = (offset) => new Date((sec + offset * 3600) * 1000).toISOString().slice(11, 16);
  return { bj: hm(8), u7: hm(7) };
}

/** True if Beijing wall time is within 30 minutes of 00:00 (23:30–00:30). */
export function isNearBeijingMidnight(ts) {
  if (ts == null || !Number.isFinite(Number(ts))) return false;
  const bj = new Date((Number(ts) + 8 * 3600) * 1000);
  const minutes = bj.getUTCHours() * 60 + bj.getUTCMinutes();
  return minutes <= 30 || minutes >= 24 * 60 - 30;
}

export function present(v) {
  return v != null && v !== '' && Number.isFinite(Number(v));
}
export function nonzero(v) {
  return present(v) && Number(v) !== 0;
}

/** YYYY-MM-DD → M.DD (month has no leading zero, day is two digits). */
export function formatReportDate(date) {
  const m = String(date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return date || '';
  return `${Number(m[2])}.${m[3]}`;
}

/** Team 待领取变动: 0 when both are 0; otherwise signed USDT and/or TP. */
export function pendingChangeText(usdt, tp) {
  const u = present(usdt) ? Number(usdt) : 0;
  const t = present(tp) ? Number(tp) : 0;
  if (u === 0 && t === 0) return '0';
  if (t === 0) return signedUsdt(u);
  if (u === 0) return 'TP ' + signedTp(t);
  return `USDT ${signedUsdt(u)} / TP ${signedTp(t)}`;
}

function countSuffix(count, unit = '笔') {
  return present(count) ? `（${fmtInt(count)} ${unit}）` : '';
}

// 提现率 = 提现 ÷ 业绩（用户 2026-12-08 定；日报模板不能有表情，用【】突出）
export function rateText(withdraw, usdt) {
  const w = Number(withdraw), u = Number(usdt);
  if (!Number.isFinite(w) || !Number.isFinite(u) || u <= 0) return '—';
  return (Math.round((w / u) * 10000) / 100).toFixed(2) + '%';
}

function isCompany(seg) {
  return seg?.id === 'company' || seg?.name === '公司账号';
}

export function render(model = {}, _opts = {}) {
  const t = model.total || {};
  const parts = [];
  parts.push(`TokenPLUS AI 内部数据汇总日期：${formatReportDate(model.date)}`);
  parts.push('1. 总业绩（当日累计）');
  parts.push(`- 实际总业绩：${fmtUsdt(t.cumUsdt)}`);
  parts.push(`- 累计认购：${fmtUsdt(t.subUsdt)}`);
  parts.push(`- 累计 1000U 入金：${fmtUsdt(t.nodeUsdt)}`);
  parts.push(`- 累计新增注册：${fmtInt(t.cumRegs)}`);
  parts.push(`- 累计提现：${fmtUsdt(t.cumWithdraw)}`);
  parts.push(`- 【累计提现率】${rateText(t.cumWithdraw, t.cumUsdt)}`);
  parts.push(`- 累计 TP：${fmtTp(t.cumTp)}`);
  parts.push('');
  parts.push('2. 当日增量数据');
  parts.push(`- 当日新增业绩：${fmtUsdt(t.dayUsdt)}（认购 ${fmtUsdt(t.daySubUsdt)} / 入金 ${fmtUsdt(t.dayNodeUsdt)}）`);
  parts.push(`- 当日新增注册：${fmtInt(t.dayRegs)}`);
  parts.push(`- 当日 USDT 已领取：${fmtUsdt(t.dayWithdraw)}${countSuffix(t.dayWithdrawCount)}`);
  parts.push(`- 【当日提现率】${rateText(t.dayWithdraw, t.dayUsdt)}`);
  parts.push(`- 当日 TP 已领取：${fmtTp(t.dayTp)}${countSuffix(t.dayTpCount)}`);
  const usdtDelta = present(t.pendingUsdtDelta) ? t.pendingUsdtDelta : 0;
  const tpDelta = present(t.pendingTpDelta) ? t.pendingTpDelta : 0;
  parts.push(`- 当日 USDT 待领取：${fmtUsdt(t.pendingUsdt)}（当日变动 ${signedUsdt(usdtDelta)}）`);
  const lockedBit = present(t.lockedTpGift) ? `尚未释放 ${fmtTp(t.lockedTpGift)} / ` : '';
  parts.push(`- 当日 TP 待领取：${fmtTp(t.pendingTp)}（${lockedBit}当日变动 ${signedTp(tpDelta)}）`);

  let n = 3;
  for (const seg of model.segs || []) {
    const m = seg.metrics || {};
    const name = seg.name || seg.id || '';
    parts.push('');
    parts.push(`${n}. ${name} 业绩（去重）`);
    if (isCompany(seg)) {
      parts.push(`- 公司号所有业绩：${fmtUsdt(m.cumUsdt)}`);
    } else {
      parts.push(`- 团队所有业绩：${fmtUsdt(m.cumUsdt)}`);
      parts.push(`- 团队当日新增业绩：${fmtUsdt(m.dayUsdt)}`);
      parts.push(`- 独立注册：${fmtInt(m.dayRegs)}`);
      parts.push(`- 当日提现：${fmtUsdt(m.dayWithdraw)}`);
      parts.push(`- 【提现率】当日 ${rateText(m.dayWithdraw, m.dayUsdt)} · 累计 ${rateText(m.cumWithdraw, m.cumUsdt)}`);
      parts.push(`- 当日 TP 已领取：${fmtTp(m.dayTp)}`);
      parts.push(`- 待领取变动：${pendingChangeText(m.pendingUsdtDelta, m.pendingTpDelta)}`);
    }
    n += 1;
  }

  // 预售理财始终单独成段：为 0 明说 0，取不到（presale=null）明说暂未取到，绝不混入总业绩。
  const p = model.presale;
  parts.push('');
  parts.push(`${n}. 预售理财业绩（单独统计，不计入总业绩）`);
  if (!p) {
    parts.push('- 预售理财：暂未取到');
  } else {
    parts.push(`- 累计预售理财：${fmtUsdt(p.cumUsd)} U（当日新增 ${fmtUsdt(p.dayUsd)} U${countSuffix(p.dayOrders)}）`);
    for (const row of Array.isArray(p.rows) ? p.rows : []) {
      const label = row.excludeFromTotal ? `${row.name}（不计入合计）` : row.name;
      parts.push(`- ${label}：累计 ${fmtUsdt(row.cumUsd)} U（当日新增 ${fmtUsdt(row.dayUsd)} U${countSuffix(row.dayOrders)}）`);
    }
  }

  let text = parts.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (text.length > 4096) text = text.slice(0, 4050) + '\n……（已截断，完整内容见看板）';
  return text;
}

export const renderLocked = render;

/** Beijing calendar date of a unix-ms (or Date) instant. */
export function beijingDateFromMs(ms) {
  const d = new Date(Number(ms) + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

/** Report date at a cron fire: the Beijing day that just ended. */
export function reportDateFromScheduledTime(ms) {
  const bj = beijingDateFromMs(ms);
  const [y, m, d] = bj.split('-').map(Number);
  const prev = new Date(Date.UTC(y, m - 1, d - 1));
  return prev.toISOString().slice(0, 10);
}

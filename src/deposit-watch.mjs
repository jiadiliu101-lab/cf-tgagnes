// 入金通知（2026-12-12 起）：每 10 分钟随 cron 读看板 /bot/deposits.json（最近 500 笔入金：认购 + 1000U 股东），
// 把上次通知之后的新入金合成一条，由 @Chat_061bot 私聊主人。
// 起因：原来的入金通知跑在旧盒子（/workspace/tp-dashboard/notifier）上，12-03 项目搬到 GitHub + Cloudflare 后没跟着搬，停发。
// 状态存 store 的 depwatch:state（最后通知到的 区块 / logIndex）。第一次运行只记下当前最新一笔，不补发旧的。

export const STATE_KEY = "depwatch:state";
export const FEED_PATH = "/bot/deposits.json";
export const MAX_LINES = 30;
export const FEED_SIZE = 500; // 看板 lib/deposits-feed.mjs 的 DEPOSIT_FEED_MAX

const BJ = 8 * 3600;
const bjTime = ts => new Date((Number(ts) + BJ) * 1000).toISOString().slice(5, 16).replace("T", " ");
const fmtU = n => Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });
const shortAddr = a => { const s = String(a || ""); return s.length > 12 ? s.slice(0, 6) + "…" + s.slice(-4) : s; };
const after = (t, s) => Number(t.block) > Number(s.block) || (Number(t.block) === Number(s.block) && Number(t.logIndex) > Number(s.logIndex));

export function kindOf(t) {
  if (t.type === "subscribe") return "认购";
  if (t.manual || /后台录入/.test(String(t.typeCn || ""))) return "后台录入股东";
  return "1000U股东";
}

/** 新入金（旧→新排序），以及是否可能漏了更早的（上次位置已经不在这 500 笔里）。 */
export function newDeposits(feed, state) {
  const list = Array.isArray(feed?.tx) ? feed.tx.filter(t => Number.isFinite(Number(t.block))) : [];
  const fresh = list.filter(t => after(t, state)).sort((a, b) => Number(a.block) - Number(b.block) || Number(a.logIndex) - Number(b.logIndex));
  const oldest = list[list.length - 1];
  const gap = list.length >= FEED_SIZE && !!oldest && after(oldest, state);
  return { fresh, gap };
}

export const LABEL_MAX_FETCH = 12; // 免费套餐每次调用最多 50 个子请求：最多查 12 个不同地址的上级链

/**
 * 每笔入金的网体图备注（2026-12-13 用户要求）：地址自己有备注就用自己的，
 * 没有就取推荐关系往上最近一个有备注的上级（「伞下 xxx」）。
 * getNotes(): {addr(小写): note}；getRec(addr): 地址文件（要 uplines，最近的上级在前）。出错 / 没有就不加备注，不影响通知。
 */
export async function labelDeposits(list, { getNotes, getRec, maxFetch = LABEL_MAX_FETCH } = {}) {
  const out = new Map();
  if (!list.length || !getNotes || !getRec) return out;
  let notes;
  try { notes = (await getNotes()) || {}; } catch { return out; }
  const noteOf = a => String(notes[String(a || "").toLowerCase()] || "").trim();
  let fetched = 0;
  for (const t of list) {
    const a = String(t.address || "").toLowerCase();
    if (!a || out.has(a)) continue;
    const own = noteOf(a);
    if (own) { out.set(a, own); continue; }
    if (fetched >= maxFetch) continue;
    fetched++;
    let rec = null;
    try { rec = await getRec(a); } catch { rec = null; }
    for (const u of (rec && rec.uplines) || []) {
      const n = noteOf(u);
      if (n) { out.set(a, "伞下 " + n); break; }
    }
  }
  return out;
}

export function renderDeposits(fresh, { dataCutTime, gap, labels } = {}) {
  const total = fresh.reduce((s, t) => s + Number(t.amount || 0), 0);
  const byKind = {};
  for (const t of fresh) { const k = kindOf(t); const x = (byKind[k] ??= { n: 0, u: 0 }); x.n++; x.u += Number(t.amount || 0); }
  const head = `入金通知：新增 ${fresh.length} 笔，合计 ${fmtU(total)} U`;
  const kinds = Object.entries(byKind).map(([k, x]) => `${k} ${x.n} 笔 ${fmtU(x.u)} U`).join("；");
  const shown = fresh.slice(-MAX_LINES);
  const lines = shown.map(t => {
    const lb = labels && labels.get(String(t.address || "").toLowerCase());
    return `北京 ${bjTime(t.time)}｜${kindOf(t)}｜${fmtU(t.amount)} U｜${shortAddr(t.address)}${lb ? "｜" + lb : ""}`;
  });
  const hidden = fresh.length - shown.length;
  return [
    head,
    kinds,
    "",
    ...lines,
    hidden > 0 ? `（更早的 ${hidden} 笔没有逐条列出，已算进上面的合计）` : "",
    gap ? "（两次检查之间入金超过 500 笔，可能还有更早的没算进来）" : "",
    dataCutTime ? `数据截至 北京 ${bjTime(dataCutTime)}` : "",
  ].filter((l, i) => l !== "" || i === 2).join("\n");
}

/**
 * deps: { lock: {get,put}, fetchFeed(), send(text), getNotes?(), getRec?(addr) }
 * 返回 {sent|skipped|error, ...}，不抛错。发送失败不推进位置，下次重发。
 */
export async function runDepositWatch(deps) {
  let feed;
  try { feed = await deps.fetchFeed(); }
  catch (e) { return { error: "fetch-failed", detail: String(e && e.message || e).slice(0, 120) }; }
  const list = Array.isArray(feed?.tx) ? feed.tx : [];
  const newest = list[0];
  if (!newest) return { skipped: "empty-feed" };
  let state = null;
  try { state = JSON.parse((await deps.lock.get(STATE_KEY)) || "null"); } catch { state = null; }
  if (!state || !Number.isFinite(Number(state.block))) {
    await deps.lock.put(STATE_KEY, JSON.stringify({ block: newest.block, logIndex: newest.logIndex, at: Date.now(), init: true }));
    return { skipped: "initialized", block: newest.block };
  }
  const { fresh, gap } = newDeposits(feed, state);
  if (!fresh.length) return { skipped: "no-new" };
  let labels;
  try { labels = await labelDeposits(fresh.slice(-MAX_LINES), { getNotes: deps.getNotes, getRec: deps.getRec }); } catch { labels = undefined; }
  const r = await deps.send(renderDeposits(fresh, { dataCutTime: feed.dataCutTime, gap, labels }));
  if (!r?.ok) return { error: "send-failed", detail: r?.description || r?.skipped };
  const last = fresh[fresh.length - 1];
  await deps.lock.put(STATE_KEY, JSON.stringify({ block: last.block, logIndex: last.logIndex, at: Date.now() }));
  return { sent: true, count: fresh.length, block: last.block };
}

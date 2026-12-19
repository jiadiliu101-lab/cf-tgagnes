// 主人只读查询（@openclaw562_bot 私聊专用，调用方 bot.mjs 已先校验 OWNER_ID）：
//   /daqu     TP团队 / Moore团队大区数据（看板 all/regions.json，全部视图口径）
//   /shuaxin  看板刷新时间（看板 /api/refresh-status 心跳）
//   /kongtou  今日空投清单是否已生成（TP_dashboard 仓库 airdrop/index.json + latest.json）
// 全部只读 GET，不写任何数据；回复纯文字，不用表格；查不到就如实说查不到，不编数字。

const UA = "Mozilla/5.0 (compatible; tp-qa-bot/1.0)";
const AIRDROP_BASE = "https://raw.githubusercontent.com/jiadiliu101-lab/TP_dashboard/main/airdrop";

const f = (n, d = 2) => (n == null || isNaN(Number(n)) ? "-" : Number(n).toLocaleString("en-US", { maximumFractionDigits: d }));
const bjTime = (ts) => (ts ? new Date((Number(ts) + 8 * 3600) * 1000).toISOString().replace("T", " ").slice(0, 16) : "-");
export const bjToday = (nowMs = Date.now()) => new Date(nowMs + 8 * 3600 * 1000).toISOString().slice(0, 10);

/** 命令或一句话 → 查询种类；认不出返回 null（交回原有问答流程）。 */
export function parseOwnerQuery(text) {
  const t = String(text || "").trim();
  const cmd = t.match(/^\/([A-Za-z]+|大区|刷新|空投)(@[A-Za-z0-9_]+)?(\s|$)/);
  if (cmd) {
    const c = cmd[1].toLowerCase();
    if (["daqu", "regions", "diqu", "大区"].includes(c)) return "regions";
    if (["shuaxin", "refresh", "刷新"].includes(c)) return "refresh";
    if (["kongtou", "airdrop", "空投"].includes(c)) return "airdrop";
    return null;
  }
  if (/(大区数据|两个大区|TP\s*团队.*Moore|Moore.*TP\s*团队)/i.test(t)) return "regions";
  if (/(看板刷新|刷新时间|刷新状态|数据更新到|最后刷新)/.test(t)) return "refresh";
  if (/(空投清单|空投.*(生成|好了|出来)|今天.*空投|今日.*空投)/.test(t)) return "airdrop";
  return null;
}

function segmentLine(seg) {
  const live = seg.live || {};
  const period = seg.period || {};
  const rate = Number(live.indepUsdt) > 0 ? f((Number(live.indepWithdraw) || 0) / Number(live.indepUsdt) * 100) + "%" : "-";
  return [
    seg.name || seg.id,
    "· 累计业绩 " + f(live.indepUsdt) + " U（认购 " + f(live.indepSubUsdt) + " U + 购买股东 " + f(live.indepNodeUsdt) + " U）",
    "· 注册 " + f(live.indepRegs, 0) + " 个，股东 " + f(live.indepNodeCount, 0) + " 个",
    "· 已提现 " + f(live.indepWithdraw) + " U，提现率 " + rate + "，待领取 " + f(live.indepPendingUsdt) + " U",
    "· 今日新增业绩 " + f(period.indepUsdt) + " U，新注册 " + f(period.indepRegs, 0) + " 个",
  ].join("\n");
}

/** 大区数据文本。j = 看板 all/regions.json。 */
export function formatRegions(j) {
  const segs = Array.isArray(j && j.segments) ? j.segments : [];
  const tp = segs.find((s) => s && s.id === "tp");
  const moore = segs.find((s) => s && s.id === "moore");
  if (!tp || !moore) return "大区数据暂时查不到：看板数据里没有 TP团队 / Moore团队分段，请稍后再试。";
  return ["大区数据（全部视图，独立业绩口径）", segmentLine(tp), segmentLine(moore), "数据生成时间：北京 " + bjTime(j.generatedAt)].join("\n");
}

/** 看板刷新状态文本。st = /api/refresh-status 心跳。 */
export function formatRefresh(st, nowSec = Math.floor(Date.now() / 1000)) {
  if (!st || !st.lastOkAt) return "看板刷新状态暂时查不到：还没有读到成功刷新的心跳，请稍后再试。";
  const mins = Math.max(0, Math.floor((nowSec - Number(st.lastOkAt)) / 60));
  const lines = [
    "看板刷新状态",
    "· 最后一次成功刷新：北京 " + bjTime(st.lastOkAt) + "（" + (mins === 0 ? "不到 1 分钟前" : mins + " 分钟前") + "）",
  ];
  if (st.dataCutAt) lines.push("· 链上数据截止：北京 " + bjTime(st.dataCutAt));
  lines.push("· 最近一轮状态：" + (st.lastStatus === "success" ? "成功" : String(st.lastStatus || "未知")) + "，连续失败 " + f(st.failStreak || 0, 0) + " 次");
  if (st.limitWarn) lines.push("· 接近部署限额提示：" + String(st.limitWarn).slice(0, 200));
  return lines.join("\n");
}

/** 空投清单状态文本。index = airdrop/index.json，latest = airdrop/latest.json（可为 null）。 */
export function formatAirdrop(index, latest, today = bjToday()) {
  const latestDate = index && typeof index.latest === "string" ? index.latest : null;
  if (!latestDate) return "空投清单状态暂时查不到：读不到清单索引，请稍后再试。";
  if (latestDate !== today) {
    return "今日（" + today + "）空投清单还没有生成。最新一份是 " + latestDate + " 的。";
  }
  const lines = ["今日（" + today + "）空投清单已生成。"];
  if (latest && latest.date === today) {
    if (latest.snapshot) lines.push("· 快照：" + String(latest.snapshot).slice(0, 60));
    if (latest.count != null) lines.push("· 地址 " + f(latest.count, 0) + " 个，合计 " + String(latest.total ?? "-") + " TP");
  }
  return lines.join("\n");
}

async function getJson(fetchFn, url) {
  const r = await fetchFn(url, { headers: { accept: "application/json", "user-agent": UA }, cf: { cacheTtl: 0 } });
  if (!r || !r.ok) throw new Error("http " + (r && r.status));
  return r.json();
}

const NOT_FOUND = {
  regions: "大区数据暂时查不到：看板数据读不到，请稍后再试。",
  refresh: "看板刷新状态暂时查不到：心跳接口读不到，请稍后再试。",
  airdrop: "空投清单状态暂时查不到：清单索引读不到，请稍后再试。",
};

/** 执行一类只读查询，返回纯文字。deps.fetch / deps.nowMs 只给测试注入。 */
export async function fetchOwnerQuery(env, kind, deps = {}) {
  const fetchFn = deps.fetch || fetch;
  const base = String((env && env.TP_DASHBOARD_URL) || "https://tp-dashboard-aeg.pages.dev").replace(/\/+$/, "");
  try {
    if (kind === "regions") return formatRegions(await getJson(fetchFn, base + "/all/regions.json"));
    if (kind === "refresh") {
      const nowMs = deps.nowMs ?? Date.now();
      return formatRefresh(await getJson(fetchFn, base + "/api/refresh-status"), Math.floor(nowMs / 1000));
    }
    if (kind === "airdrop") {
      const airdropBase = String((env && env.AIRDROP_BASE_URL) || AIRDROP_BASE).replace(/\/+$/, "");
      const index = await getJson(fetchFn, airdropBase + "/index.json");
      const today = bjToday(deps.nowMs ?? Date.now());
      let latest = null;
      if (index && index.latest === today) latest = await getJson(fetchFn, airdropBase + "/latest.json").catch(() => null);
      return formatAirdrop(index, latest, today);
    }
  } catch {
    return NOT_FOUND[kind] || "暂时查不到，请稍后再试。";
  }
  return "暂时查不到，请稍后再试。";
}

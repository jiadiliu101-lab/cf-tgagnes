// 每晚北京时间 22:00（14:00 UTC）触发 TP_dashboard 的 Funds summary 工作流发体系资金汇总图。
// GitHub 自己的定时延迟/丢弃太严重（2026-12-19 延迟近 4 小时、12-20 超 2 小时未触发），改由本 Worker 现有每 2 分钟 cron 准时触发。
// 需要 Worker 密钥 GH_DISPATCH_TOKEN：GitHub fine-grained PAT，仅 TP_dashboard 仓库 Actions 读写。
export function isFundsDispatchCron(event) {
  const t = new Date(event?.scheduledTime || Date.now());
  return t.getUTCHours() === 14 && t.getUTCMinutes() === 0;
}

export async function runFundsDispatch(env, fetchFn = fetch) {
  const token = env.GH_DISPATCH_TOKEN || "";
  if (!token) return { ok: false, error: "GH_DISPATCH_TOKEN 未配置" };
  const res = await fetchFn(
    "https://api.github.com/repos/jiadiliu101-lab/TP_dashboard/actions/workflows/funds-summary.yml/dispatches",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "cf-tgagnes-funds-dispatch",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ref: "main" }),
    }
  );
  if (res.status === 204) return { ok: true };
  const text = await res.text().catch(() => "");
  return { ok: false, error: `GitHub ${res.status} ${text.slice(0, 200)}` };
}

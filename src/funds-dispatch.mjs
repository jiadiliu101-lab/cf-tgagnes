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

// 每晚北京时间 00:10（16:10 UTC）触发 TP_dashboard 的空投快照工作流并带 send_telegram=true，
// 云端直接把文字清单+空投清单/持币快照 CSV 发 Telegram（2026-12-22 起替代主人 Mac 本地脚本，主人不用再开机）。
// 为什么 00:10：发送顺序要和主人原流程一致——内部汇总文字（00:03 那轮）→ 每日结算截图（约 00:07）→
// 空投清单文字 → 空投清单CSV → 持币快照CSV → 空投发放截图（确认后）。快照本身只要约 30 秒，00:00 触发清单会抢到最前面。
// refresh-pages 的每日 gate 约 00:02 先启动一次快照只存清单不发 Telegram；00:10 这次是同一快照时点重跑并发送，
// 清单只发这一次，不重复。万一本触发失败，清单已入库，可手动补发，失败提醒照常。
export function isAirdropDispatchCron(event) {
  const t = new Date(event?.scheduledTime || Date.now());
  return t.getUTCHours() === 16 && t.getUTCMinutes() === 10;
}

export async function runAirdropDispatch(env, fetchFn = fetch) {
  const token = env.GH_DISPATCH_TOKEN || "";
  if (!token) return { ok: false, error: "GH_DISPATCH_TOKEN 未配置" };
  const res = await fetchFn(
    "https://api.github.com/repos/jiadiliu101-lab/TP_dashboard/actions/workflows/airdrop-snapshot.yml/dispatches",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "cf-tgagnes-airdrop-dispatch",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ref: "main", inputs: { send_telegram: true, send_only: "all" } }),
    }
  );
  if (res.status === 204) return { ok: true };
  const text = await res.text().catch(() => "");
  return { ok: false, error: `GitHub ${res.status} ${text.slice(0, 200)}` };
}

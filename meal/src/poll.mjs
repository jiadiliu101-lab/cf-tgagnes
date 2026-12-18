// 临时轮询（2026-12-18 加）：旧 Cloudflare 账户当天额度用完时，Telegram 的 webhook 请求进不来，但定时任务和账本（Durable Object）照常能用。
// 所以在 POLL_UNTIL（UTC 时间）之前，每分钟由定时任务自己去 Telegram 取群消息，交给同一个账本处理：
//   取之前先删 webhook（保留排队消息），每次最多取 PER_RUN 条，按顺序一条条交给账本（账本按 update_id 去重，同一条不会记两次），
//   处理完再向 Telegram 确认。到了 POLL_UNTIL 就把 webhook 设回原样（地址、密钥、只收 message、不丢排队消息），不再取。
export const PER_RUN = 5;

export async function pollTick({ env, now = Date.now(), api, deliver, log = console.log }) {
  const until = Date.parse(env.POLL_UNTIL || "");
  if (!Number.isFinite(until) || !env.TG_BOT_TOKEN) return { skipped: "off" };
  const info = await api("getWebhookInfo");
  const hooked = !!(info && info.ok && info.result && info.result.url);
  if (now >= until) {
    if (hooked || !env.WEBHOOK_URL || !env.WEBHOOK_SECRET) return { skipped: hooked ? "webhook-back" : "no-webhook-config" };
    const r = await api("setWebhook", { url: env.WEBHOOK_URL, secret_token: env.WEBHOOK_SECRET, allowed_updates: ["message"], drop_pending_updates: false });
    log("meal poll: webhook restored", JSON.stringify({ ok: !!(r && r.ok), description: r && r.description }));
    return { restored: !!(r && r.ok) };
  }
  if (hooked) {
    const d = await api("deleteWebhook", { drop_pending_updates: false });
    log("meal poll: webhook removed", JSON.stringify({ ok: !!(d && d.ok) }));
    if (!(d && d.ok)) return { error: "delete-webhook-failed" };
  }
  const got = await api("getUpdates", { timeout: 0, limit: PER_RUN, allowed_updates: ["message"] });
  if (!got || !got.ok || !Array.isArray(got.result)) return { error: "get-updates-failed", description: got && got.description };
  let last = null, done = 0;
  for (const u of got.result) {
    if (!u || typeof u.update_id !== "number") continue;
    await deliver(u);
    last = u.update_id; done++;
  }
  if (last != null) await api("getUpdates", { offset: last + 1, limit: 1, timeout: 0, allowed_updates: ["message"] });
  if (done) log("meal poll: delivered", String(done));
  return { delivered: done, last };
}

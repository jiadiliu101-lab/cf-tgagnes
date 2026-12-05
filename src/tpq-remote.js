// 查业绩的重计算交给自己的服务器（不受 Cloudflare 免费套餐每次 50 个子请求的限制）。
// Worker 只发 1 个请求；服务器不可用、超时或返回异常时返回 null，调用方退回本地计算。
// 需要：env.TPQ_SERVER_URL（如 https://18-140-17-186.sslip.io:8790）+ 密钥 env.TPQ_SERVER_KEY（没有时用 AGPROXY_KEY）。

export const TPQ_REMOTE_TIMEOUT_MS = 15000;

export function tpqRemoteConfig(env) {
  const url = String((env && env.TPQ_SERVER_URL) || "").trim().replace(/\/+$/, "");
  const key = String((env && (env.TPQ_SERVER_KEY || env.AGPROXY_KEY)) || "").trim();
  if (!/^https:\/\//.test(url) || !key) return null;
  return { url, key };
}

/**
 * body: { mode: "owner", addr } 或 { mode: "group", addr, roots: [...], S: {...文案} }
 * 返回服务器生成的回复文本；任何失败返回 null。
 */
export async function remoteQuery(env, body, { timeoutMs = TPQ_REMOTE_TIMEOUT_MS, fetchImpl } = {}) {
  const cfg = tpqRemoteConfig(env);
  if (!cfg) return null;
  const f = fetchImpl || globalThis.fetch;
  try {
    const r = await f(cfg.url + "/tpq/query", {
      method: "POST",
      headers: { "content-type": "application/json", "x-tpq-key": cfg.key },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r || !r.ok) return null;
    const j = await r.json();
    const t = j && typeof j.text === "string" ? j.text : "";
    return t && t.length <= 4000 ? t : null;
  } catch {
    return null;
  }
}

/**
 * AI 业绩问答：按时间段查。返回 {text, scope}：scope === false 表示不在本群可查范围（机器人不回复）；
 * 服务器不可用返回 null（按时间段的查询只在服务器上算，Worker 不退回本地）。
 */
export async function remotePeriod(env, body, { timeoutMs = TPQ_REMOTE_TIMEOUT_MS, fetchImpl } = {}) {
  const cfg = tpqRemoteConfig(env);
  if (!cfg) return null;
  const f = fetchImpl || globalThis.fetch;
  try {
    const r = await f(cfg.url + "/tpq/query", {
      method: "POST",
      headers: { "content-type": "application/json", "x-tpq-key": cfg.key },
      body: JSON.stringify({ ...(body || {}), mode: "period" }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r || !r.ok) return null;
    const j = await r.json();
    if (!j || typeof j !== "object") return null;
    if (j.scope === false) return { text: "", scope: false };
    const t = typeof j.text === "string" ? j.text : "";
    return t && t.length <= 4000 ? { text: t, scope: true } : null;
  } catch {
    return null;
  }
}

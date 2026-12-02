/**
 * Agnes API client with automatic failover:
 * try Cloudflare-direct first; on 429/1015, retry via the box relay.
 * Relay mode sticks in Durable Object storage for ~10 minutes, then
 * the next request probes direct again.
 * The Worker never sends AGNES_API_KEY through the tunnel; the relay
 * injects it from box env.
 *
 * User-facing calls should pass a `delivery` object so that /relay/result
 * (a fresh Worker request) can send the Telegram reply even if the original
 * webhook waitUntil is killed by CPU, wall-clock, or subrequest limits.
 */

export const AGNES_BASE = "https://apihub.agnes-ai.com";
const RELAY_TTL_MS = 10 * 60 * 1000;

export function parseAgnesHttp(status, text, ctype) {
  const raw = String(text || "");
  const trimmed = raw.trim();
  if (status === 429 || /error code:\s*1015|too many|rate limit|频繁/i.test(trimmed)) {
    const cf1015 = /error code:\s*1015/i.test(trimmed);
    return {
      error: {
        message: cf1015 ? "cf-1015" : "rate-limit",
        status: status || 429,
        kind: cf1015 ? "cf-1015" : "ratelimit",
        len: raw.length,
      },
    };
  }
  try {
    return JSON.parse(raw);
  } catch {
    const kind = trimmed.startsWith("<") ? "html" : trimmed.startsWith("{") || trimmed.startsWith("[") ? "jsonish" : trimmed ? "text" : "empty";
    return { error: { message: "bad-json", status, kind, len: raw.length, ctype: String(ctype || "").slice(0, 40) } };
  }
}

export function isAgnesRateLimited(data) {
  const err = data && data.error;
  if (!err) return false;
  if (err.status === 429) return true;
  return /cf-1015|rate-limit|1015/i.test(String(err.message || err.kind || ""));
}

export function isRelayPending(data) {
  return !!(data && (data.pending || (data.error && data.error.kind === "relay-pending")));
}

export function isRelaySettled(data) {
  return !!(data && (data.delivered || isRelayPending(data)));
}

export async function agnesJson(env, path, body, opts) {
  return agnesRequest(env, "POST", path, { body, delivery: opts && opts.delivery });
}

export async function agnesGet(env, url, opts) {
  let path = url;
  let query = "";
  try {
    const u = new URL(url, AGNES_BASE);
    path = u.pathname;
    query = u.search || "";
  } catch {
    const i = String(url).indexOf("?");
    if (i >= 0) {
      path = url.slice(0, i);
      query = url.slice(i);
    }
  }
  if (path.startsWith(AGNES_BASE)) path = path.slice(AGNES_BASE.length) || "/";
  return agnesRequest(env, "GET", path, { query, delivery: opts && opts.delivery });
}

export async function agnesChat(env, model, system, prompt, opts) {
  return agnesJson(env, "/v1/chat/completions", {
    model: model || "agnes-3.0-flash",
    messages: [
      { role: "system", content: system },
      { role: "user", content: prompt },
    ],
    max_tokens: 1500,
    temperature: 0.4,
  }, opts);
}

async function callAgproxy(env, method, path, query, body) {
  try {
    const payload =
      method === "POST" && path === "/v1/chat/completions"
        ? { model: body && body.model, messages: body && body.messages, max_tokens: body && body.max_tokens, temperature: body && body.temperature }
        : { method, path, query: query || "", body: method === "GET" ? null : body ?? {} };
    const r = await fetch(env.AGPROXY_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Agproxy-Key": env.AGPROXY_KEY,
      },
      body: JSON.stringify(payload),
    });
    const text = await r.text();
    if (r.status === 429) return { error: { message: "rate-limit", kind: "ratelimit", status: 429 } };
    if (r.status === 400 || r.status === 404) return { error: { message: "agproxy-bad-request", kind: "relay-unreachable", status: r.status } };
    return parseAgnesHttp(r.status, text, r.headers.get("content-type"));
  } catch {
    return { error: { message: "agproxy-unreachable", kind: "relay-unreachable" } };
  }
}

async function agnesRequest(env, method, path, { body, query, delivery } = {}) {
  const q = query || "";
  if (env && env.AGPROXY_URL && env.AGPROXY_KEY) {
    const proxied = await callAgproxy(env, method, path, q, body);
    if (proxied && typeof proxied === "object") proxied.via = proxied.error && proxied.error.kind === "relay-unreachable" ? "agproxy-unreachable" : "agproxy";
    if (proxied && proxied.error) safeLog("agnes via agproxy", method, path, proxied.error.kind || proxied.error.message || "err");
    else safeLog("agnes via agproxy", method, path);
    return proxied;
  }
  const state = await readRelayState(env);
  const now = Date.now();
  const sticky = state.mode === "relay" && Number(state.until || 0) > now;

  if (!sticky) {
    const direct = await callDirect(env, method, path, q, body);
    if (!isAgnesRateLimited(direct) || (env && env.AGNES_NO_RELAY)) {
      if (state.mode === "relay") await writeRelayMode(env, "direct", 0);
      if (direct && direct.error) safeLog("agnes via direct", method, path, direct.error.kind || direct.error.message || "err");
      else safeLog("agnes via direct", method, path);
      if (direct && typeof direct === "object") direct.via = "direct";
      return direct;
    }
    safeLog("agnes direct limited, failing over", method, path, direct.error && direct.error.kind);
    await writeRelayMode(env, "relay", now + RELAY_TTL_MS);
    const relay = await callRelay(env, method, path, q, body, delivery);
    if (relay && typeof relay === "object" && !relay.via) {
      relay.via = relay.error && relay.error.kind === "relay-unreachable" ? "relay-unreachable" : "relay";
    }
    safeLog("agnes via", relay && relay.via, method, path, (relay && relay.error && (relay.error.kind || relay.error.message)) || "ok");
    return relay;
  }

  const relay = await callRelay(env, method, path, q, body, delivery);
  if (relay && typeof relay === "object" && !relay.via) {
    relay.via = relay.error && relay.error.kind === "relay-unreachable" ? "relay-unreachable" : "relay";
  }
  safeLog("agnes via", relay && relay.via, "(sticky)", method, path, (relay && relay.error && (relay.error.kind || relay.error.message)) || "ok");
  return relay;
}

async function callDirect(env, method, path, query, body) {
  try {
    const r = await fetch(AGNES_BASE + path + (query || ""), {
      method,
      headers: {
        Authorization: "Bearer " + env.AGNES_API_KEY,
        "Content-Type": "application/json",
        "User-Agent": "curl/8.5.0",
      },
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    });
    const text = await r.text();
    return parseAgnesHttp(r.status, text, r.headers.get("content-type"));
  } catch {
    return { error: { message: "network", kind: "network" } };
  }
}

async function callRelay(env, method, path, query, body, delivery) {
  const id = (crypto.randomUUID && crypto.randomUUID()) || String(Date.now()) + "-" + Math.random().toString(16).slice(2);
  const enq = await storeCallSoft(env, "/relay/enqueue", {
    id,
    method,
    path,
    query: query || "",
    body: method === "GET" ? null : body ?? {},
    delivery: delivery || null,
  });
  if (!enq || !enq.ok) {
    safeLog("relay enqueue failed", delivery && delivery.type || "no-delivery");
    return { error: { message: "relay-unreachable", kind: "relay-unreachable" } };
  }
  safeLog("relay enqueue ok", delivery && delivery.type || "no-delivery");
  // When delivery is attached, do not wait here. The original webhook's
  // waitUntil can be killed (CPU / subrequest / wall-clock) before the
  // poller returns; /relay/result delivers on a fresh request instead.
  if (delivery) {
    return { error: { message: "relay-pending", kind: "relay-pending" }, jobId: id, pending: true, via: "relay" };
  }
  const waitMs = 25000;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(500);
    const job = await storeCallSoft(env, "/relay/job", { id });
    if (job && job.status === "done") {
      if (job.delivered || !delivery) await storeCallSoft(env, "/relay/ack", { id });
      const parsed = parseAgnesHttp(job.resultStatus || 200, job.resultText || "", job.resultCtype);
      if (parsed && typeof parsed === "object") {
        parsed.delivered = !!job.delivered;
        parsed.via = "relay";
      }
      return parsed;
    }
  }
  // Do not ack on timeout when delivery is attached: result handler or alarm
  // still needs the job in order to send the Telegram message.
  if (!delivery) {
    await storeCallSoft(env, "/relay/ack", { id });
    return { error: { message: "relay-unreachable", kind: "relay-timeout" } };
  }
  return { error: { message: "relay-pending", kind: "relay-pending" }, jobId: id, pending: true, via: "relay" };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function validRelayUrl(u) {
  try {
    const x = new URL(String(u || ""));
    if (x.protocol !== "https:") return false;
    const host = x.hostname.toLowerCase();
    return host === "trycloudflare.com" || host.endsWith(".trycloudflare.com");
  } catch {
    return false;
  }
}

export function friendlyAgnesError(data, fallback) {
  const status = data?.error?.status || data?.status;
  const detail = data?.detail || data?.error?.message || data?.message || data?.code;
  const kind = data?.error?.kind || "";
  const blob = [data?.code, detail, kind].filter(Boolean).join(" ");
  if (/relay-pending/i.test(String(blob || ""))) {
    return "";
  }
  if (/relay-unreachable|relay-auth|relay-bad-gateway|relay-timeout/i.test(String(blob || ""))) {
    return "Agnes 直连线路受限，中转暂时连不上。请确认盒子上的中转已启动，或过几分钟再试。";
  }
  if (status === 429 || /rate|too many|频繁|cf-1015|queue is full|video_queue_full/i.test(String(blob || ""))) {
    if (/queue is full|video_queue_full/i.test(String(blob || ""))) {
      return "现在生成视频的人比较多，队列已满，请稍后再试一次。";
    }
    if (status === 429 || /cf-1015|rate-limit/i.test(String(blob || ""))) {
      return "Agnes 服务端暂时限制了当前访问线路（不是你的密钥问题），请过几分钟再试。";
    }
  }
  if (status === 401 || status === 403) {
    return "服务暂时不可用，请稍后再试。";
  }
  if (status === 400 || typeof detail === "string") {
    const cleaned = String(detail || "")
      .replace(/\d{8,12}:[A-Za-z0-9_-]{20,}/g, "[redacted]")
      .replace(/Bearer\s+\S+/gi, "[redacted]");
    if (cleaned && cleaned.length < 200 && !/key|token|bearer|authorization/i.test(cleaned)) {
      return "没能完成这次请求：" + cleaned;
    }
  }
  return fallback;
}

async function readRelayState(env) {
  try {
    const res = await storeCallSoft(env, "/relay/state", {});
    return res && typeof res === "object" ? res : {};
  } catch {
    return {};
  }
}

async function writeRelayMode(env, mode, until) {
  try {
    await storeCallSoft(env, "/relay/mode", { mode, until });
  } catch {}
}

async function storeCallSoft(env, path, body) {
  if (!env || !env.STORE) return null;
  const id = env.STORE.idFromName("main3");
  const stub = env.STORE.get(id);
  const res = await stub.fetch("https://store" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  if (!res.ok) return null;
  return res.json();
}

function safeLog(...parts) {
  try {
    const s = parts.map((x) => (typeof x === "string" ? x : String(x))).join(" ");
    console.log(s.replace(/\d{8,12}:[A-Za-z0-9_-]{20,}/g, "[redacted]").replace(/Bearer\s+\S+/gi, "[redacted]"));
  } catch {}
}

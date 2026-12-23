// 搬到自己服务器（tp-bots）用的几个小工具，cf-tgagnes 和 tp-report-bot 共用。
// 1) Durable Object 键值导出 / 导入（搬家时把旧账户的数据原样搬到服务器，内容不改）。
// 2) Cloudflare 侧 cron 的「服务器在不在」判断：服务器在线并接管了这个 Worker 时，Cloudflare 这边的 cron 什么都不做（避免发两遍）；
//    服务器连续 3 次（约 30 分钟）连不上，就把这个 Worker 的机器人 webhook 设回 Cloudflare 继续跑，并私聊提醒主人。
// 没设 SRV_HEALTH_URL 时（现在的默认），一切照旧，不做任何判断。

export async function srvKey(prefix, token) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(prefix + String(token || "")));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function timingSafeStrEq(a, b) {
  const x = new TextEncoder().encode(String(a)), y = new TextEncoder().encode(String(b));
  if (x.length === 0 || y.length === 0) return false;
  let acc = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) acc |= (x[i] || 0) ^ (y[i] || 0);
  return acc === 0;
}

// JSON 不能直接表示的值打个标记，导入时还原。
function enc(v) {
  if (v instanceof Date) return { $t: "date", v: v.toISOString() };
  if (v instanceof Map) return { $t: "map", v: [...v].map(([k, x]) => [enc(k), enc(x)]) };
  if (v instanceof Set) return { $t: "set", v: [...v].map(enc) };
  if (v instanceof ArrayBuffer) v = new Uint8Array(v);
  if (ArrayBuffer.isView(v)) { let s = ""; for (const b of new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) s += String.fromCharCode(b); return { $t: "bytes", v: btoa(s) }; }
  if (Array.isArray(v)) return v.map(enc);
  if (v && typeof v === "object") { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = enc(x); if ("$t" in o) return { $t: "obj", v: o }; return o; }
  if (v === undefined) return { $t: "undef" };
  return v;
}
function dec(v) {
  if (Array.isArray(v)) return v.map(dec);
  if (v && typeof v === "object") {
    if (typeof v.$t === "string" && Object.keys(v).length <= 2) {
      if (v.$t === "date") return new Date(v.v);
      if (v.$t === "map") return new Map(v.v.map(([k, x]) => [dec(k), dec(x)]));
      if (v.$t === "set") return new Set(v.v.map(dec));
      if (v.$t === "bytes") { const s = atob(v.v); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; }
      if (v.$t === "undef") return undefined;
      if (v.$t === "obj") { const o = {}; for (const [k, x] of Object.entries(v.v)) o[k] = dec(x); return o; }
    }
    const o = {}; for (const [k, x] of Object.entries(v)) o[k] = dec(x); return o;
  }
  return v;
}
export const _kvCodec = { enc, dec };

/** 分页导出：body {after, limit} → {entries:[[key, value]], next, count} */
export async function kvDump(storage, body) {
  const limit = Math.min(500, Math.max(1, Number(body && body.limit) || 200));
  const opts = { limit: limit + 1 };
  if (body && body.after) opts.startAfter = String(body.after);
  const m = await storage.list(opts);
  const keys = [...m.keys()];
  const page = keys.slice(0, limit);
  return { entries: page.map((k) => [k, enc(m.get(k))]), next: keys.length > limit ? page[page.length - 1] : null };
}

/** 导入：body {entries:[[key, value]]}，原样写入（同名覆盖）。只在服务器上开放（SRV_ALLOW_IMPORT=1）。 */
export async function kvLoad(storage, body) {
  const entries = (body && body.entries) || [];
  let n = 0;
  for (let i = 0; i < entries.length; i += 100) {
    const batch = {};
    for (const [k, v] of entries.slice(i, i + 100)) batch[k] = dec(v);
    await storage.put(batch);
    n += Object.keys(batch).length;
  }
  return { loaded: n };
}

/**
 * Worker 入口：POST /srv/export、POST /srv/import。
 * 访问密钥 = sha256("tp-srv-v1:" + 本 Worker 的机器人 Token)，由 GitHub 工作流现算，不另外保存。
 * export: {op:"secrets"} 返回本 Worker 的全部字符串变量（必须 SRV_ALLOW_EXPORT=1，常态关闭）；{op:"kv-dump", after, limit}（同样需 SRV_ALLOW_EXPORT=1）。
 * import: {op:"kv-load", entries}（必须 SRV_ALLOW_IMPORT=1，只有服务器上这样设）。
 */
export async function handleSrv(request, env, { token, store }) {
  const url = new URL(request.url);
  if (!token) return new Response("forbidden", { status: 403 });
  const key = await srvKey("tp-srv-v1:", token);
  if (!timingSafeStrEq(request.headers.get("x-srv-key") || "", key)) return new Response("forbidden", { status: 403 });
  const body = await request.json().catch(() => ({}));
  const out = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
  if (url.pathname === "/srv/export") {
    if (String(env.SRV_ALLOW_EXPORT || "") !== "1") return out({ error: "export disabled" }, 403);
    if (body.op === "secrets") {
      const vals = {};
      for (const [k, v] of Object.entries(env)) if (typeof v === "string") vals[k] = v;
      return out({ secrets: vals });
    }
    if (body.op === "kv-dump" && store) return out(await callStore(store, "/kv/dump", body));
    return out({ error: "bad op" }, 400);
  }
  if (url.pathname === "/srv/import") {
    if (String(env.SRV_ALLOW_IMPORT || "") !== "1") return out({ error: "import disabled" }, 403);
    if (body.op === "kv-load" && store) return out(await callStore(store, "/kv/load", body));
    return out({ error: "bad op" }, 400);
  }
  return out({ error: "not found" }, 404);
}

async function callStore(store, path, body) {
  const r = await store.fetch("https://store" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
  if (!r.ok) throw new Error("store " + path + " " + r.status);
  return r.json();
}

/**
 * Cloudflare 侧 cron 开头调用。返回 true = 照常跑；false = 服务器在管，这次什么都不做。
 * gate: {get(): Promise<obj>, put(obj)}（存在本 Worker 的 Durable Object 里）
 * bots: [{token, secret, path, allowed}]（变量名）；notifyToken：私聊主人用哪个机器人。
 */
export async function srvGate(env, { worker, bots, gate, notifyToken, ownerId, fetchImpl = fetch }) {
  const healthUrl = String(env.SRV_HEALTH_URL || "");
  if (!healthUrl) return true;
  let h = null;
  try {
    const r = await fetchImpl(healthUrl, { signal: AbortSignal.timeout(6000), cf: { cacheTtl: 0 } });
    if (r.ok) h = await r.json();
  } catch {}
  const st = (await gate.get()) || {};
  const host = h && h.ok ? h.host : null;
  let run;
  if (!host) {
    // 连不上服务器
    if (!st.serverActive) run = true;
    else {
      st.fails = (st.fails || 0) + 1;
      if (!st.takenOver && st.fails >= 3) {
        const origin = String(env.SRV_SELF_ORIGIN || "").replace(/\/+$/, "");
        const done = [];
        for (const b of bots) {
          const tok = env[b.token], sec = env[b.secret];
          if (!tok || !sec || !origin) continue;
          const p = new URLSearchParams({ url: origin + b.path, secret_token: sec, drop_pending_updates: "false" });
          if (b.allowed) p.set("allowed_updates", JSON.stringify(b.allowed));
          try { const r = await fetchImpl(`https://api.telegram.org/bot${tok}/setWebhook`, { method: "POST", body: p }); if (r.ok) done.push(b.path); } catch {}
        }
        st.takenOver = Date.now();
        const nt = env[notifyToken];
        if (nt && ownerId) {
          const text = `【服务器机器人】服务器 tp-bots 已连续约 30 分钟连不上，${worker} 的机器人已切回 Cloudflare 继续运行（${done.length} 个）。服务器恢复后需要手动切回。`;
          try { await fetchImpl(`https://api.telegram.org/bot${nt}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: ownerId, text }) }); } catch {}
        }
      }
      run = !!st.takenOver;
    }
  } else if (!(host.active && host.active[worker])) {
    // 服务器在线但没接管这个 Worker：照常
    st.serverActive = false; st.fails = 0; st.takenOver = 0; run = true;
  } else {
    const mine = Object.values(host.bots || {}).filter((b) => b && b.worker === worker);
    if (st.takenOver && mine.some((b) => b.stopped)) run = true; // 我们已接管，服务器那边已停下
    else { st.serverActive = true; st.fails = 0; st.takenOver = 0; run = false; }
  }
  st.at = Date.now();
  await gate.put(st);
  return run;
}

#!/usr/bin/env node
// TP 业绩查询服务：给 Worker 做重计算（地址文件、上级链、大区/小区），不受 Cloudflare 免费套餐 50 个子请求的限制。
// 只读看板公开文件和备注接口，不写任何东西；不碰 Telegram，不存授权。
//
// 接口：
//   GET  /tpq/health                     → {"ok":true}
//   POST /tpq/query  (header x-tpq-key)  → {"text": "..."}
//        body {mode:"owner", addr} 或 {mode:"group", addr, roots:[...], S:{文案}}
//        或 {mode:"period", addr, from, to, roots?:[...]}（AI 业绩问答：按日期段，定格快照相减；带 roots 时按群范围检查）
//
// 配置（环境变量；systemd LoadCredential 的文件放在 $CREDENTIALS_DIRECTORY 下，优先读文件）：
//   TPQ_PORT=8790  TPQ_HOST=0.0.0.0  TP_DASHBOARD_URL=https://tp-dashboard-aeg.pages.dev
//   凭据文件：tpq_key（与 Worker 共用的访问密钥）、notes_token（可选：看板备注密钥；没有时经 Worker /tpq/notes 读）、tls_cert、tls_key
//   没有 tls_cert/tls_key 时只监听 127.0.0.1（纯 HTTP，仅本机测试用）。

import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pickQueryRoot, scopedQuery, ownerQuery, getAddr, loadNotes, grantRoots, setJsonCacheLimits, inScope } from "../src/tpquery.js";
import { periodDelta, formatPeriod, periodError } from "../src/tpq-period.js";
import { STR_ZH, STR_KEYS } from "../src/csrelay.js";

const ADDR_FULL = /^0x[0-9a-fA-F]{40}$/;
export const MAX_BODY = 16 * 1024;
export const MAX_ACTIVE = 4; // 同时计算的查询数
export const MAX_QUEUE = 20; // 排队上限，超过直接 503，让 Worker 退回本地
export const WARM_CONCURRENCY = 16;
export const QUERY_CONCURRENCY = 16; // 大区/小区里并行判断备注地址
// 常驻进程：地址文件缓存 2 分钟（看板每 10 分钟刷新一次），最多 20000 个。
setJsonCacheLimits({ ttlMs: 120 * 1000, max: 20000 });

function cred(name, envName) {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  if (dir) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return fs.readFileSync(p, "utf8").trim();
  }
  return String(process.env[envName] || "").trim();
}
function credPath(name, envName) {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  if (dir && fs.existsSync(path.join(dir, name))) return path.join(dir, name);
  return process.env[envName] || "";
}

function log(...a) {
  console.log(new Date().toISOString(), ...a);
}

export function safeEqual(a, b) {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  if (!x.length || x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

/** 只接受已知文案键、短字符串；否则用中文默认。 */
export function cleanStrings(S) {
  if (!S || typeof S !== "object") return STR_ZH;
  const out = {};
  for (const k of STR_KEYS) {
    const v = S[k];
    out[k] = typeof v === "string" && v.trim() && v.length <= 200 ? v : STR_ZH[k];
  }
  return out;
}

/** 并发预取所有备注地址的文件进缓存（tpquery 的 60 秒缓存），后面算大区/小区就不用一个个串行等。 */
async function warm(env) {
  let notes = {};
  try { notes = await loadNotes(env); } catch { return; }
  const addrs = Object.keys(notes);
  let i = 0;
  const worker = async () => {
    while (i < addrs.length) {
      const a = addrs[i++];
      try { await getAddr(env, a); } catch { /* 单个失败不影响 */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(WARM_CONCURRENCY, addrs.length) }, worker));
}

export async function runQuery(env, body) {
  const mode = body && body.mode;
  const addr = String((body && body.addr) || "").toLowerCase();
  if (!ADDR_FULL.test(addr)) return { status: 400, json: { error: "bad-addr" } };
  await warm(env);
  if (mode === "owner") {
    return { status: 200, json: { text: await ownerQuery(env, addr) } };
  }
  if (mode === "group") {
    const S = cleanStrings(body.S);
    const roots = grantRoots({ roots: Array.isArray(body.roots) ? body.roots : [] });
    if (!roots.length) return { status: 200, json: { text: S.noPerm } };
    const root = await pickQueryRoot(env, addr, roots);
    const text = root ? await scopedQuery(env, addr, root, S) : S.noPerm;
    return { status: 200, json: { text } };
  }
  if (mode === "period") {
    if (Array.isArray(body.roots)) {
      const roots = grantRoots({ roots: body.roots });
      const root = roots.length ? await pickQueryRoot(env, addr, roots) : null;
      if (!root || !(await inScope(env, addr, root))) return { status: 200, json: { text: "", scope: false } }; // 不在本群范围：机器人不回复
    }
    const r = await periodDelta(addr, String(body.from || ""), String(body.to || ""), {
      base: env.TP_DASHBOARD_URL, getAddr: (a) => getAddr(env, a),
    });
    if (!r.ok && r.reason === "not-found") return Array.isArray(body.roots) ? { status: 200, json: { text: "", scope: false } } : { status: 200, json: { text: "没找到这个地址（还没绑定或数据未更新）。" } };
    return { status: 200, json: { text: r.ok ? formatPeriod(addr, r) : periodError(r), ok: r.ok } };
  }
  return { status: 400, json: { error: "bad-mode" } };
}

export function makeHandler({ key, env }) {
  let active = 0;
  const queue = [];
  const next = () => {
    while (active < MAX_ACTIVE && queue.length) {
      active++;
      const job = queue.shift();
      job().finally(() => { active--; next(); });
    }
  };
  const send = (res, status, obj) => {
    const b = JSON.stringify(obj);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(b), "cache-control": "no-store" });
    res.end(b);
  };
  return (req, res) => {
    const url = (req.url || "").split("?")[0];
    if (req.method === "GET" && url === "/tpq/health") return send(res, 200, { ok: true });
    if (req.method !== "POST" || url !== "/tpq/query") return send(res, 404, { error: "not-found" });
    if (!safeEqual(req.headers["x-tpq-key"], key)) return send(res, 401, { error: "unauthorized" });
    if (queue.length >= MAX_QUEUE) return send(res, 503, { error: "busy" });
    let size = 0;
    const chunks = [];
    let aborted = false;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) { aborted = true; send(res, 413, { error: "too-large" }); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (aborted) return;
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return send(res, 400, { error: "bad-json" }); }
      const t0 = Date.now();
      queue.push(async () => {
        try {
          const r = await runQuery(env, body);
          send(res, r.status, r.json);
          log("query", body.mode, r.status, Date.now() - t0 + "ms");
        } catch (e) {
          send(res, 500, { error: "failed" });
          log("query", body && body.mode, 500, Date.now() - t0 + "ms", String((e && e.message) || e).slice(0, 80));
        }
      });
      next();
    });
  };
}

export function startServer() {
  const key = cred("tpq_key", "TPQ_KEY");
  if (!key || key.length < 16) { log("missing tpq_key"); process.exit(1); }
  const env = {
    TP_DASHBOARD_URL: process.env.TP_DASHBOARD_URL || "https://tp-dashboard-aeg.pages.dev",
    TP_NOTES_TOKEN: cred("notes_token", "TP_NOTES_TOKEN"),
    TPQ_CONCURRENCY: QUERY_CONCURRENCY,
  };
  if (!env.TP_NOTES_TOKEN) {
    // 没有备注密钥：经 Worker 代读（同一个访问密钥）
    env.TP_NOTES_URL = process.env.TP_NOTES_URL || "https://cf-tgagnes.jiadiliu101.workers.dev/tpq/notes";
    env.TP_NOTES_URL_KEY = key;
    log("notes via", env.TP_NOTES_URL);
  }
  const port = Number(process.env.TPQ_PORT || 8790);
  const certP = credPath("tls_cert", "TPQ_TLS_CERT");
  const keyP = credPath("tls_key", "TPQ_TLS_KEY");
  const handler = makeHandler({ key, env });
  let server;
  let host;
  if (certP && keyP) {
    host = process.env.TPQ_HOST || "0.0.0.0";
    server = https.createServer({ cert: fs.readFileSync(certP), key: fs.readFileSync(keyP) }, handler);
  } else {
    host = "127.0.0.1"; // 没证书只允许本机
    server = http.createServer(handler);
  }
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.listen(port, host, () => log("tpq-server listening", host + ":" + port, certP ? "https" : "http"));
  // 后台每 90 秒预取一次备注地址文件，查询时大多直接命中缓存。
  const tick = () => warm(env).catch(() => {});
  tick();
  setInterval(tick, 90 * 1000).unref();
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) startServer();

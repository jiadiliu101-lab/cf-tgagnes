// tp-bots-agent：服务器上的部署 / 体检入口（root 运行，HTTPS 8791，证书和查询服务共用 /etc/sniper/dash-tls）。
// 公开的只有 GET /health（不含任何密钥）和 GET /media/*（原 Worker 的媒体文件）。
// 其余操作走 POST /ctl：请求体必须带 GitHub 工作流的 Ed25519 签名（公钥在 /etc/tp-bots/deploy.pub，私钥只在 GitHub 里现算），
// 5 分钟内有效、同一请求不能重放。日志和返回内容里都不出现密钥的值。
import fs from "node:fs";
import https from "node:https";
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";

const BASE = "/opt/tp-bots";
const ETC = "/etc/tp-bots";
const VAR = "/var/lib/tp-bots";
const PORT = Number(process.env.TPB_AGENT_PORT || 8791);
// 8800 已被服务器上的 openmausbot 占用，本机接口用 18811；回应里必须是 app: "tp-bots" 才算自己的程序
const HOST_LOCAL = "http://127.0.0.1:" + Number(process.env.TPB_LOCAL_PORT || 18811);
const TLS_CERT = process.env.TPB_TLS_CERT || "/etc/sniper/dash-tls/fullchain.pem";
const TLS_KEY = process.env.TPB_TLS_KEY || "/etc/sniper/dash-tls/key.pem";
const MAX_BODY = 40 * 1024 * 1024;

const log = (...a) => console.log(new Date().toISOString(), ...a);
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
function writeFileAtomic(f, data, mode, owner) {
  const t = f + ".tmp";
  fs.writeFileSync(t, data, { mode });
  if (owner) execFileSync("chown", [owner, t]);
  fs.chmodSync(t, mode);
  fs.renameSync(t, f);
}

// ---------- 签名校验 ----------
function loadPub() {
  const hex = fs.readFileSync(path.join(ETC, "deploy.pub"), "utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("deploy.pub 格式不对");
  return crypto.createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(hex, "hex")]), format: "der", type: "spki" });
}
const seen = new Map();
function verify(raw, sigB64) {
  let pub;
  try { pub = loadPub(); } catch { return "no-key"; }
  let ok = false;
  try { ok = crypto.verify(null, raw, pub, Buffer.from(String(sigB64 || ""), "base64")); } catch {}
  if (!ok) return "bad-sig";
  let msg;
  try { msg = JSON.parse(raw.toString("utf8")); } catch { return "bad-json"; }
  if (Math.abs(Date.now() - Number(msg.ts)) > 300_000) return "expired";
  if (!msg.nonce || seen.has(msg.nonce)) return "replay";
  seen.set(msg.nonce, Date.now());
  for (const [k, t] of seen) if (Date.now() - t > 600_000) seen.delete(k);
  return msg;
}

// ---------- 和本机主程序通信 ----------
function localKey() { try { return fs.readFileSync(path.join(VAR, "local.key"), "utf8").trim(); } catch { return ""; } }
async function hostFetch(p, init = {}) {
  const r = await fetch(HOST_LOCAL + p, { ...init, headers: { ...(init.headers || {}), "x-local-key": localKey() }, signal: AbortSignal.timeout(init.timeoutMs || 120000) });
  const text = await r.text();
  try { return { status: r.status, json: JSON.parse(text) }; } catch { return { status: r.status, text }; }
}
const systemctl = (...a) => { try { return execFileSync("systemctl", a, { encoding: "utf8", timeout: 60000 }).trim(); } catch (e) { return "ERR " + String(e.stdout || e.message).trim().slice(0, 200); } };
async function waitHost(ms = 60000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await hostFetch("/health", { timeoutMs: 3000 }); if (r.status === 200 && r.json && r.json.app === "tp-bots") return r.json; } catch {}
    await new Promise((r) => setTimeout(r, 1500));
  }
  return null;
}
async function restartHost() { systemctl("restart", "tp-bots"); return await waitHost(); }

// ---------- 各项操作 ----------
const secretNames = () => Object.fromEntries(Object.entries(readJson(path.join(ETC, "secrets.json"), {})).map(([w, o]) => [w, Object.keys(o).sort()]));
const releases = () => { try { return fs.readdirSync(path.join(BASE, "releases")).sort(); } catch { return []; } };
const current = () => { try { return path.basename(fs.readlinkSync(path.join(BASE, "current"))); } catch { return null; } };

function sh(cmd, args, opts = {}) { return execFileSync(cmd, args, { encoding: "utf8", timeout: opts.timeout || 600000, cwd: opts.cwd, env: { ...process.env, ...(opts.env || {}) } }); }

function ensureDeps(rel) {
  const want = fs.readFileSync(path.join(rel, "package.json"), "utf8");
  const depsDir = path.join(BASE, "deps");
  let have = "";
  try { have = fs.readFileSync(path.join(depsDir, "package.json"), "utf8"); } catch {}
  if (want !== have || !fs.existsSync(path.join(depsDir, "node_modules/miniflare"))) {
    fs.mkdirSync(depsDir, { recursive: true });
    fs.writeFileSync(path.join(depsDir, "package.json"), want);
    const npm = fs.existsSync(path.join(BASE, "node/bin/npm")) ? path.join(BASE, "node/bin/npm") : "npm";
    const env = fs.existsSync(path.join(BASE, "node/bin")) ? { PATH: path.join(BASE, "node/bin") + ":" + process.env.PATH } : {};
    sh(npm, ["install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: depsDir, env, timeout: 900000 });
  }
  fs.symlinkSync(path.join(depsDir, "node_modules"), path.join(rel, "node_modules"));
}

const ops = {
  async status() {
    let host = null;
    try { host = (await hostFetch("/health", { timeoutMs: 5000 })).json; } catch {}
    if (host && host.app !== "tp-bots") host = null;
    let mem = "";
    try { mem = sh("free", ["-m"]).split("\n").slice(0, 2).join(" | ").replace(/\s+/g, " "); } catch {}
    return { agent: AGENT_VERSION, current: current(), releases: releases(), state: readJson(path.join(VAR, "state.json"), {}), secretNames: secretNames(), host, service: systemctl("is-active", "tp-bots"), mem };
  },
  async deploy(a) {
    const buf = Buffer.from(String(a.tar_b64 || ""), "base64");
    const sha = crypto.createHash("sha256").update(buf).digest("hex");
    if (sha !== a.sha256) throw new Error("代码包校验值不对");
    const ver = String(a.version || "");
    if (!/^[0-9A-Za-z._-]{4,80}$/.test(ver) || ver.includes("..")) throw new Error("版本号格式不对");
    const rel = path.join(BASE, "releases", ver);
    if (fs.existsSync(rel)) fs.rmSync(rel, { recursive: true, force: true });
    fs.mkdirSync(rel, { recursive: true });
    const tgz = path.join(rel, ".pkg.tgz");
    fs.writeFileSync(tgz, buf);
    sh("tar", ["xzf", tgz, "-C", rel, "--no-same-owner"]);
    fs.rmSync(tgz);
    for (const f of ["host.mjs", "cron.mjs", "agent.mjs", "package.json", "dist/workers.json"]) if (!fs.existsSync(path.join(rel, f))) throw new Error("代码包缺少 " + f);
    fs.writeFileSync(path.join(rel, "VERSION"), a.version + "\n");
    ensureDeps(rel);
    sh("chmod", ["-R", "go-w", rel]);
    const prev = current();
    const tmpLink = path.join(BASE, "current.new");
    try { fs.unlinkSync(tmpLink); } catch {}
    fs.symlinkSync(rel, tmpLink);
    fs.renameSync(tmpLink, path.join(BASE, "current"));
    const health = await restartHost();
    if (!health) {
      // 新版本起不来：自动换回上一个版本
      if (prev && prev !== a.version) {
        fs.symlinkSync(path.join(BASE, "releases", prev), tmpLink);
        fs.renameSync(tmpLink, path.join(BASE, "current"));
        await restartHost();
      }
      throw new Error("新版本启动失败，已退回 " + (prev || "（无）"));
    }
    // 只留最近 5 个版本
    const all = releases();
    for (const old of all.slice(0, Math.max(0, all.length - 5))) if (old !== a.version && old !== prev) fs.rmSync(path.join(BASE, "releases", old), { recursive: true, force: true });
    // agent 本身有更新：回复后换新的 agent 再重启自己
    const newAgent = fs.readFileSync(path.join(rel, "agent.mjs"));
    const curAgent = fs.readFileSync(path.join(BASE, "agent/agent.mjs"));
    let agentUpdated = false;
    if (!newAgent.equals(curAgent)) {
      fs.writeFileSync(path.join(BASE, "agent/agent.mjs.new"), newAgent);
      fs.renameSync(path.join(BASE, "agent/agent.mjs.new"), path.join(BASE, "agent/agent.mjs"));
      agentUpdated = true;
      setTimeout(() => spawn("systemctl", ["restart", "tp-bots-agent"], { detached: true, stdio: "ignore" }).unref(), 1500);
    }
    return { version: a.version, previous: prev, health, agentUpdated };
  },
  async rollback(a) {
    const ver = String(a.version || "");
    if (!/^[0-9A-Za-z._-]{4,80}$/.test(ver) || ver.includes("..")) throw new Error("版本号格式不对");
    const rel = path.join(BASE, "releases", ver);
    if (!fs.existsSync(path.join(rel, "host.mjs"))) throw new Error("没有这个版本");
    const tmpLink = path.join(BASE, "current.new");
    try { fs.unlinkSync(tmpLink); } catch {}
    fs.symlinkSync(rel, tmpLink);
    fs.renameSync(tmpLink, path.join(BASE, "current"));
    return { version: ver, health: await restartHost() };
  },
  async secrets(a) {
    const f = path.join(ETC, "secrets.json");
    const cur = readJson(f, {});
    for (const [w, o] of Object.entries(a.set || {})) {
      cur[w] ||= {};
      for (const [k, v] of Object.entries(o)) {
        if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(k)) throw new Error("变量名不对：" + k);
        if (typeof v !== "string" || !v) throw new Error("值必须是非空字符串：" + k);
        cur[w][k] = v;
      }
    }
    for (const [w, names] of Object.entries(a.unset || {})) for (const k of names) if (cur[w]) delete cur[w][k];
    writeFileAtomic(f, JSON.stringify(cur), 0o640, "root:tpbots");
    const health = a.restart === false ? null : await restartHost();
    return { secretNames: secretNames(), health };
  },
  async state(a) {
    const f = path.join(VAR, "state.json");
    const cur = readJson(f, { active: {} });
    cur.active ||= {};
    for (const [w, v] of Object.entries(a.active || {})) cur.active[w] = !!v;
    cur.changedAt = new Date().toISOString();
    writeFileAtomic(f, JSON.stringify(cur), 0o600, "tpbots:tpbots");
    return { state: cur, health: await restartHost() };
  },
  async worker(a) {
    const r = await hostFetch("/worker", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ worker: a.worker, method: a.method, path: a.path, headers: a.headers, body: a.body }), timeoutMs: 300000 });
    return r.json || { status: r.status, text: r.text };
  },
  async restart() { return { health: await restartHost() }; },
  async logs(a) {
    const n = Math.min(500, Math.max(10, Number(a.lines) || 80));
    const unit = a.unit === "agent" ? "tp-bots-agent" : "tp-bots";
    return { text: sh("journalctl", ["-u", unit, "-n", String(n), "--no-pager", "-o", "short-iso"]) };
  },
};

// ---------- HTTPS ----------
const AGENT_VERSION = crypto.createHash("sha256").update(fs.readFileSync(new URL(import.meta.url))).digest("hex").slice(0, 12);
function tlsOpts() { return { cert: fs.readFileSync(TLS_CERT), key: fs.readFileSync(TLS_KEY) }; }

const handler = async (req, res) => {
  const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }); res.end(JSON.stringify(obj)); };
  try {
    const u = new URL(req.url, "https://local");
    if (req.method === "GET" && u.pathname === "/health") {
      let host = null;
      try { host = (await hostFetch("/health", { timeoutMs: 4000 })).json; } catch {}
      if (host && host.app !== "tp-bots") host = null;
      return send(200, { ok: !!host, ts: Date.now(), agent: AGENT_VERSION, host });
    }
    if (req.method === "GET" && u.pathname.startsWith("/media/")) {
      const r = await fetch(HOST_LOCAL + u.pathname, { signal: AbortSignal.timeout(30000) });
      res.writeHead(r.status, { "content-type": r.headers.get("content-type") || "application/octet-stream" });
      return res.end(Buffer.from(await r.arrayBuffer()));
    }
    if (req.method === "POST" && u.pathname === "/ctl") {
      const chunks = []; let size = 0;
      for await (const c of req) { size += c.length; if (size > MAX_BODY) return send(413, { error: "too large" }); chunks.push(c); }
      const raw = Buffer.concat(chunks);
      const msg = verify(raw, req.headers["x-sig"]);
      if (typeof msg === "string") { log("拒绝 ctl：", msg); return send(403, { error: msg }); }
      const fn = ops[msg.op];
      if (!fn) return send(400, { error: "unknown op" });
      log("ctl", msg.op, msg.op === "worker" ? (msg.args?.worker + " " + msg.args?.path) : "");
      try { return send(200, { ok: true, result: await fn(msg.args || {}) }); }
      catch (e) { log("ctl 失败", msg.op, String(e && e.message || e).slice(0, 200)); return send(500, { ok: false, error: String(e && e.message || e).slice(0, 300) }); }
    }
    send(404, { error: "not found" });
  } catch (e) { send(500, { error: "failed" }); }
};

const server = fs.existsSync(TLS_CERT) ? https.createServer(tlsOpts(), handler) : http.createServer(handler);
server.requestTimeout = 900000;
server.headersTimeout = 15000;
server.listen(PORT, "0.0.0.0", () => log("tp-bots-agent", AGENT_VERSION, "listening", PORT, fs.existsSync(TLS_CERT) ? "https" : "http"));
// 证书续期后自动换上
if (server.setSecureContext) setInterval(() => { try { server.setSecureContext(tlsOpts()); } catch {} }, 6 * 3600_000).unref();

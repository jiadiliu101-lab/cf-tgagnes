#!/usr/bin/env node
// 从 GitHub 工作流操作服务器上的 tp-bots（经部署入口 https://…:8791/ctl，Ed25519 签名）。不打印任何令牌或密钥的值。
// 签名私钥不存任何地方：每次由 TT996_BOT_TOKEN 现算（sha256("tp-srv-deploy-v1:"+token) 作种子）；服务器只存公钥。
//   node scripts/srv-ctl.mjs pubkey                    打印公钥（a–p 字母写法，安装命令用）
//   node scripts/srv-ctl.mjs health                    只读：公开的健康状态
//   node scripts/srv-ctl.mjs call <op> ['<json 参数>']  status / restart / logs / rollback / state …
//   node scripts/srv-ctl.mjs deploy                    打包 server/bots（含 dist/）推上去
//   node scripts/srv-ctl.mjs bootstrap <out.js>        生成一次性安装包（给备用 Worker 的 /srv/bootstrap）
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

export const AGENT = (process.env.SRV_AGENT || "https://18-140-17-186.sslip.io:8791").replace(/\/+$/, "");
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const BOTS = path.join(ROOT, "server/bots");

export function keyFromToken(token) {
  if (!token) throw new Error("缺少 TT996_BOT_TOKEN");
  const seed = crypto.createHash("sha256").update("tp-srv-deploy-v1:" + token).digest();
  const priv = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
  const pubHex = crypto.createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(12).toString("hex");
  return { priv, pubHex };
}
// 十六进制 → a–p 字母（GitHub 日志会把某些字符打码，字母不会）
export const toLetters = (hex) => hex.replace(/[0-9a-f]/g, (c) => "abcdefghijklmnop"[parseInt(c, 16)]);
export const fromLetters = (s) => s.replace(/[a-p]/g, (c) => (c.charCodeAt(0) - 97).toString(16));

export function signed(priv, op, args) {
  const body = Buffer.from(JSON.stringify({ op, args: args || {}, ts: Date.now(), nonce: crypto.randomBytes(12).toString("hex") }));
  return { body, sig: crypto.sign(null, body, priv).toString("base64") };
}

async function ctl(op, args, timeoutMs = 600000) {
  const { priv } = keyFromToken(process.env.TT996_BOT_TOKEN);
  const { body, sig } = signed(priv, op, args);
  const r = await fetch(AGENT + "/ctl", { method: "POST", headers: { "content-type": "application/json", "x-sig": sig }, body, signal: AbortSignal.timeout(timeoutMs) });
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = { status: r.status, text: t.slice(0, 300) }; }
  if (!r.ok || j.ok === false) { const e = new Error(op + " 失败：HTTP " + r.status + " " + (j.error || j.text || "")); e.result = j; throw e; }
  return j.result;
}

function tarB64(dir, entries) {
  const buf = execFileSync("tar", ["czf", "-", "--owner=0", "--group=0", "--sort=name", "--mtime=2026-01-01", "-C", dir, ...entries], { maxBuffer: 200 * 1024 * 1024 });
  return { b64: buf.toString("base64"), sha256: crypto.createHash("sha256").update(buf).digest("hex"), size: buf.length };
}

const show = (o) => console.log(JSON.stringify(o, null, 2));

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "pubkey") { console.log("部署公钥：" + toLetters(keyFromToken(process.env.TT996_BOT_TOKEN).pubHex)); return; }
  if (cmd === "health") {
    const r = await fetch(AGENT + "/health", { signal: AbortSignal.timeout(15000) }).catch((e) => ({ ok: false, status: 0, text: async () => String(e.message || e) }));
    console.log("HTTP " + r.status); console.log((await r.text()).slice(0, 4000)); return;
  }
  if (cmd === "call") { show(await ctl(rest[0], rest[1] ? JSON.parse(rest[1]) : {})); return; }
  if (cmd === "deploy") {
    if (!fs.existsSync(path.join(BOTS, "dist/workers.json"))) throw new Error("先跑 node server/bots/build.mjs");
    const pkg = tarB64(BOTS, ["host.mjs", "cron.mjs", "agent.mjs", "package.json", "dist"]);
    const version = new Date().toISOString().replace(/[-:]/g, "").slice(0, 13) + "-" + (process.env.GITHUB_SHA || "local").slice(0, 7);
    console.log("代码包 " + (pkg.size / 1024).toFixed(0) + " KB，版本 " + version);
    show(await ctl("deploy", { tar_b64: pkg.b64, sha256: pkg.sha256, version }, 900000));
    return;
  }
  if (cmd === "bootstrap") {
    const out = rest[0] || path.join(ROOT, "src/srv-bootstrap.js");
    const pkg = tarB64(BOTS, ["install.sh", "agent.mjs", "package.json", "tp-bots.service", "tp-bots-agent.service"]);
    fs.writeFileSync(out, "// 自动生成（scripts/srv-ctl.mjs bootstrap）：服务器一次性安装包，tar.gz 的 base64。不含任何密钥。\nexport default " + JSON.stringify(pkg.b64) + ";\n");
    console.log("安装包 " + (pkg.size / 1024).toFixed(1) + " KB，校验值（字母写法）：" + toLetters(pkg.sha256));
    return;
  }
  throw new Error("未知命令：" + cmd);
}

if (import.meta.url === "file://" + process.argv[1]) main().catch((e) => { console.error("::error::" + (e.message || e)); if (e.result) show(e.result); process.exit(1); });

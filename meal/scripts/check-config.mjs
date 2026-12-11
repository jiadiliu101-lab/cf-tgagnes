#!/usr/bin/env node
// 配置和安全检查（CI 用，只读）：密钥不进代码、恢复写入默认关闭、Webhook 不丢消息、部署必须手动批准。
// 用法：node scripts/check-config.mjs（在 meal/ 目录下）。退出码 0 = 通过。
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("../..", import.meta.url).pathname;
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const problems = [];
const walk = (d) => readdirSync(join(ROOT, d)).flatMap((f) => { const p = join(d, f); return statSync(join(ROOT, p)).isDirectory() ? walk(p) : [p]; });
const files = [...walk("meal"), ...walk(".github/workflows").filter((p) => /meal/.test(p))] // 只管餐补机器人自己的文件.filter((p) => /\.(mjs|js|toml|ya?ml|md|json)$/.test(p) && !p.includes("node_modules"));

// 1. 代码、配置、文档里不能有密钥
const SECRET = [
  [/\b\d{8,10}:[A-Za-z0-9_-]{35}\b/, "Telegram 机器人 Token"],
  [/\b(?:ADMIN_KEY|WEBHOOK_SECRET|TG_BOT_TOKEN|CLOUDFLARE_API_TOKEN)\s*=\s*["'][^"'$]{8,}["']/, "密钥写成了明文配置"],
  [/\b[A-Za-z0-9_-]{40}\b(?=.*(?:api[_-]?token|cf_token))/i, "疑似 Cloudflare API Token"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "私钥"],
];
for (const f of files) {
  const t = read(f);
  for (const [re, what] of SECRET) if (re.test(t)) problems.push(`${f}：${what}`);
}
// 2. wrangler.toml：不能默认开启恢复写入；生产环境标记必须在
const toml = read("meal/wrangler.toml");
if (/^\s*ALLOW_RESTORE\s*=/m.test(toml)) problems.push("meal/wrangler.toml：不能在配置里开启 ALLOW_RESTORE（恢复写入默认关闭）");
if (!/^\s*MEAL_ENV\s*=\s*"production"/m.test(toml)) problems.push("meal/wrangler.toml：缺少 MEAL_ENV = \"production\"");
// 3. 部署流程：只能手动触发；不丢弃排队消息；不打印密钥
const dep = read(".github/workflows/deploy-meal.yml");
const on = (dep.match(/^on:\n([\s\S]*?)^\S/m) || [])[1] || "";
if (/^\s{2}(push|pull_request|schedule)\s*:/m.test(on)) problems.push("deploy-meal.yml：部署不能由提交 / PR / 定时自动触发，只能手动运行");
if (!/^\s{2}workflow_dispatch\s*:/m.test(on)) problems.push("deploy-meal.yml：缺少手动运行入口 workflow_dispatch");
if (!/environment:\s*\n?\s*(name:\s*)?production-meal/.test(dep)) problems.push("deploy-meal.yml：部署任务没有绑定 production-meal 环境（GitHub 审批）");
for (const f of files.filter((p) => p.startsWith(".github/"))) {
  const t = read(f);
  if (/drop_pending_updates["']?\s*[=:]\s*["']?true/i.test(t)) problems.push(`${f}：不能丢弃 Telegram 排队消息（drop_pending_updates 必须是 false）`);
  if (t.split("\n").some((l) => !l.includes("::add-mask::") && /echo\s+[^\n]*\$\{?\{?\s*(secrets\.|MEAL_TOKEN|ADMIN|KEY\b)/.test(l))) problems.push(`${f}：不要 echo 密钥（::add-mask:: 除外）`);
  if (/set -x|set -o xtrace/.test(t)) problems.push(`${f}：不要用 set -x（会把密钥打到日志里）`);
}
// 4. 代码里不能把密钥写进日志
for (const f of files.filter((p) => p.startsWith("meal/src/"))) {
  for (const line of read(f).split("\n")) if (/console\.(log|error|warn)\(/.test(line) && /(TG_BOT_TOKEN|ADMIN_KEY|WEBHOOK_SECRET|x-admin-key)/.test(line)) problems.push(`${f}：日志里出现了密钥字段：${line.trim().slice(0, 80)}`);
}
console.log(problems.length ? "配置检查不通过：\n" + problems.map((p) => "  - " + p).join("\n") : `配置检查通过（${files.length} 个文件）`);
process.exit(problems.length ? 1 : 0);

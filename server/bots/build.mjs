// CI 用：把四个 Worker 原样打包（wrangler --dry-run，和部署到 Cloudflare 的是同一份代码），
// 再把各自 wrangler.toml 里的变量、cron、Durable Object、服务绑定写进 dist/workers.json，服务器照这份配置运行。
// 用法：node server/bots/build.mjs <输出目录>
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const OUT = path.resolve(process.argv[2] || path.join(ROOT, "server/bots/dist"));

// 每个 Worker 收哪些机器人的消息：token = 机器人 Token 的变量名，path = 原来 webhook 的路径，secret = 校验头对应的变量名。
export const WORKERS = [
  { name: "cf-tgagnes", dir: ".", bots: [
    { id: "tt996", token: "TELEGRAM_BOT_TOKEN", path: "/webhook", secret: "WEBHOOK_SECRET" },
    { id: "host", token: "HOST_TG_BOT_TOKEN", path: "/webhook/host", secret: "WEBHOOK_SECRET_HOST" },
    { id: "gemini", token: "GEMINI_TG_BOT_TOKEN", path: "/webhook/gemini", secret: "WEBHOOK_SECRET_GEMINI" },
    { id: "nvidia", token: "NVIDIA_TG_BOT_TOKEN", path: "/webhook/nvidia", secret: "WEBHOOK_SECRET_NVIDIA" },
  ] },
  { name: "tp-meal-bot", dir: "meal", bots: [{ id: "meal", token: "TG_BOT_TOKEN", path: "/tg", secret: "WEBHOOK_SECRET" }] },
  { name: "tp-report-bot", dir: "report", bots: [{ id: "report", token: "TG_BOT_TOKEN", path: "/tg", secret: "WEBHOOK_SECRET" }] },
  { name: "tp-qa-bot", dir: "qa", bots: [{ id: "qa", token: "TG_BOT_TOKEN", path: "/tg", secret: "WEBHOOK_SECRET" }] },
];

async function main() {
  const { unstable_getMiniflareWorkerOptions: getOpts } = await import("wrangler");
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  const out = { builtAt: new Date().toISOString(), workers: [] };
  for (const w of WORKERS) {
    const dir = path.join(ROOT, w.dir);
    const tmp = fs.mkdtempSync("/tmp/tpbuild-");
    execFileSync("npx", ["--yes", "wrangler@4.176.0", "deploy", "--dry-run", "--outdir", tmp], { cwd: dir, stdio: ["ignore", "ignore", "inherit"] });
    const js = fs.readdirSync(tmp).filter((f) => f.endsWith(".js"));
    if (js.length !== 1) throw new Error(w.name + ": 打包结果不是单个文件：" + js.join(","));
    fs.mkdirSync(path.join(OUT, w.name));
    fs.copyFileSync(path.join(tmp, js[0]), path.join(OUT, w.name, "index.mjs"));
    fs.rmSync(tmp, { recursive: true, force: true });
    const { workerOptions: o } = getOpts(path.join(dir, "wrangler.toml"));
    out.workers.push({
      name: w.name,
      script: w.name + "/index.mjs",
      compatibilityDate: o.compatibilityDate,
      compatibilityFlags: o.compatibilityFlags || [],
      vars: o.bindings || {},
      crons: o.cronTriggers || [],
      durableObjects: o.durableObjects || {},
      serviceBindings: o.serviceBindings || {},
      bots: w.bots,
    });
  }
  fs.writeFileSync(path.join(OUT, "workers.json"), JSON.stringify(out, null, 1));
  console.log("built", out.workers.map((w) => w.name + "(" + fs.statSync(path.join(OUT, w.script)).size + "B)").join(" "));
}
if (import.meta.url === "file://" + process.argv[1]) await main();

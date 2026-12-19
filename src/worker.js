// Worker 入口（wrangler main）：原样导出 index.js 的全部内容，再加一个只能经 Cloudflare 服务绑定调用的只读入口。
// 单独放一个文件，是因为 cloudflare:workers 在 Node 测试里不能 import（测试直接 import index.js）。
import { WorkerEntrypoint } from "cloudflare:workers";
import { verifyStep } from "./totp.js";
export * from "./index.js";
export { default } from "./index.js";

/**
 * 餐补机器人（tp-meal-bot）读看板备注用：返回 {地址: 备注}。外网访问不到（只有绑定了这个入口的 Worker 能调），
 * 用本 Worker 已有的 TP_NOTES_TOKEN 代读，所以餐补机器人不需要另外的密钥。只读。
 */
export class NotesReader extends WorkerEntrypoint {
  async notes() {
    const base = String(this.env.TP_DASHBOARD_URL || "https://tp-dashboard-aeg.pages.dev").replace(/\/+$/, "");
    const h = { accept: "application/json", "user-agent": "cf-tgagnes-notes-reader/1.0" };
    if (this.env.TP_NOTES_TOKEN) h["X-Edit-Token"] = this.env.TP_NOTES_TOKEN;
    const r = await fetch(base + "/api/notes", { headers: h, cf: { cacheTtl: 0 } });
    if (!r.ok) throw new Error("notes HTTP " + r.status);
    const j = await r.json();
    const out = {};
    for (const [k, v] of Object.entries((j && j.notes) || {})) {
      const n = String((v && typeof v === "object" ? v.note : v) || "").trim();
      if (n) out[k.toLowerCase()] = n.slice(0, 40);
    }
    return out;
  }
}

/**
 * 无限量化 wxlh-api 核对谷歌验证器 6 位码用：返回匹配的时间步（数字）或 null。外网访问不到（只有绑定了这个入口的 Worker 能调）。
 * 密钥 TOTP_SECRET 留在本 Worker，不外传；防重放和输错锁定由调用方记录。
 */
export class TotpVerifier extends WorkerEntrypoint {
  async step(code) {
    return verifyStep(this.env, String(code || "").slice(0, 16));
  }
}

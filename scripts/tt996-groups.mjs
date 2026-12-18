// 备用 @TT996_bot：列出已见到的群，并按群名对看板一级备注给出候选根地址（只读）；或按给定清单批量写群授权。
// 用法：node scripts/tt996-groups.mjs list
//       node scripts/tt996-groups.mjs apply   （清单从环境变量 GRANT_LINES 读，每行「群ID 0x根地址 [更多根地址] [备注]」）
// 环境：TT996_BOT_TOKEN、BACKUP_BASE（备用 Worker 地址）、TP_NOTES_TOKEN、DASH_BASE（看板备用站）。不打印令牌。
import { createHash } from "node:crypto";
const [, , mode = "list"] = process.argv;
const token = process.env.TT996_BOT_TOKEN || "";
const base = String(process.env.BACKUP_BASE || "").replace(/\/+$/, "");
const key = createHash("sha256").update("tpq-backup-admin-v1:" + token).digest("hex");
async function admin(body) {
  const r = await fetch(base + "/tpq/backup-admin", { method: "POST", headers: { "content-type": "application/json", "x-admin-key": key }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error("backup-admin HTTP " + r.status);
  return r.json();
}
const norm = (s) => String(s || "").toLowerCase().replace(/[\s\-_·•|｜()（）【】\[\]<>《》"'“”‘’!！?？,，.。:：;；#@&+]/g, "");
const LOWER = /^(二级|三级|l2|l3)/i;

if (mode === "list") {
  const { seen, grants } = await admin({ op: "seen" });
  const dash = String(process.env.DASH_BASE || "").replace(/\/+$/, "");
  const nr = await fetch(dash + "/api/notes", { headers: { "X-Edit-Token": process.env.TP_NOTES_TOKEN || "", accept: "application/json" } });
  const notes = nr.ok ? ((await nr.json()).notes || {}) : {};
  console.log("看板备注读取：HTTP " + nr.status + "，共 " + Object.keys(notes).length + " 条");
  const first = Object.entries(notes)
    .map(([a, v]) => [a.toLowerCase(), String((v && typeof v === "object" ? v.note : v) || "").trim()])
    .filter(([, n]) => n && !LOWER.test(n));
  console.log("一级备注 " + first.length + " 条；已见群 " + seen.length + " 个；已授权 " + grants.length + " 个");
  for (const g of seen.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0))) {
    const t = norm(g.title);
    const cands = first.filter(([, n]) => { const k = norm(n); return k.length >= 2 && (t.includes(k) || (t.length >= 2 && k.includes(t))); });
    console.log("\n群：" + (g.title || "(无群名)") + "  ID " + g.chatId + (g.left ? "（已退出）" : ""));
    if (!cands.length) console.log("  候选：无");
    for (const [a, n] of cands.slice(0, 8)) console.log("  候选：" + a + "  备注 " + n);
  }
  // 已授权的群：根地址数量；带了 GRANT_LINES 时逐群核对根地址是否和清单完全一致（不打印地址）
  const want = new Map(String(process.env.GRANT_LINES || "").split(/\r?\n|;/).map((l) => l.trim().split(/\s+/)).filter((t) => t[0])
    .map((t) => [t[0], t.slice(1).filter((x) => /^0x[0-9a-fA-F]{40}$/.test(x)).map((x) => x.toLowerCase())]));
  console.log("\n已授权的群：");
  for (const g of grants) {
    const roots = (g.roots && g.roots.length ? g.roots : [g.root]).filter(Boolean).map((x) => String(x).toLowerCase());
    let chk = "";
    if (want.size) {
      const w = want.get(String(g.chatId));
      chk = !w ? "（清单里没有）" : (w.length === roots.length && w.every((x) => roots.includes(x)) ? "（和清单一致）" : "（和清单不一致：清单 " + w.length + " 个）");
    }
    console.log("  " + (g.title || "(无群名)") + "  ID " + g.chatId + "  根地址 " + roots.length + " 个" + (g.note ? "  备注 " + g.note : "") + chk);
  }
  for (const id of want.keys()) if (!grants.some((g) => String(g.chatId) === id)) console.log("  清单里的 " + id + " 没有授权");
  console.log("\n一级备注全表：");
  for (const [a, n] of first) console.log("  " + a + "  " + n);
} else if (mode === "apply") {
  const lines = String(process.env.GRANT_LINES || "").split(/\r?\n|;/).map((s) => s.trim()).filter(Boolean);
  let ok = 0;
  for (const l of lines) {
    if (!/^-?\d{5,20}\s+0x[0-9a-fA-F]{40}/.test(l)) { console.log("跳过（格式不对）：" + l.slice(0, 80)); continue; }
    const r = await admin({ op: "cmd", cmd: "/grant " + l });
    console.log((r.handled ? "已处理" : "未处理") + "：" + l.split(/\s+/)[0] + " → " + (r.replies || []).join(" / ").replace(/\s+/g, " ").slice(0, 200));
    if (r.handled) ok++;
  }
  console.log("共 " + lines.length + " 行，处理 " + ok + " 行");
  const { grants } = await admin({ op: "seen" });
  console.log("现在已授权的群：" + grants.length);
}

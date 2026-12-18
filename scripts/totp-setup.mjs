// 在你自己的电脑上运行：生成谷歌验证器密钥（不联网、不写文件、不上传）。
//   node scripts/totp-setup.mjs
// 1) 打开谷歌验证器 →「+」→「输入设置密钥」，账号随便写（例如 TP机器人），密钥填下面打印的那一串，类型选「基于时间」。
// 2) 自己把同一串密钥设成 Worker 密钥：  npx wrangler secret put TOTP_SECRET   （粘贴后回车）
//    只在你自己的终端里粘贴，不要发给任何人，也不要发到聊天里。
// 3) 设好后，终端里清屏，关掉这个窗口。
import { randomBytes } from "node:crypto";
const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const b = randomBytes(20);
let bits = 0, val = 0, out = "";
for (const x of b) { val = (val << 8) | x; bits += 8; while (bits >= 5) { out += A[(val >>> (bits - 5)) & 31]; bits -= 5; } }
if (bits > 0) out += A[(val << (5 - bits)) & 31];
console.log("\n验证器密钥（只显示这一次）：\n\n  " + out + "\n");
console.log("otpauth 链接（可生成二维码）：\notpauth://totp/TP-bot?secret=" + out + "&issuer=TP-bot&algorithm=SHA1&digits=6&period=30\n");

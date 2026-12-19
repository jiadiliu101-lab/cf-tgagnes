// TOTP（RFC 6238，和谷歌验证器一致：HMAC-SHA1、6 位、30 秒一步）。
// 只在 Worker 里核对验证码；密钥（Worker 密钥 TOTP_SECRET，base32）由主人自己生成并设置，不进聊天、不进代码。
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function b32decode(s) {
  const clean = String(s || "").toUpperCase().replace(/[\s=-]+/g, "");
  let bits = 0, val = 0;
  const out = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) return null;
    val = (val << 5) | i;
    bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return new Uint8Array(out);
}

async function hotp(key, counter) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const buf = new ArrayBuffer(8);
  const dv = new DataView(buf);
  dv.setUint32(0, Math.floor(counter / 2 ** 32));
  dv.setUint32(4, counter >>> 0);
  const h = new Uint8Array(await crypto.subtle.sign("HMAC", k, buf));
  const o = h[h.length - 1] & 0x0f;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1000000).padStart(6, "0");
}

export async function totpAt(secret, stepIndex) {
  const key = b32decode(secret);
  if (!key || key.length < 10) return null;
  return hotp(key, stepIndex);
}

/** 返回匹配的时间步编号（调用方用它防重放），不匹配返回 null。窗口 ±1 步，容忍手机时间差 30 秒。 */
export async function totpVerify(secret, code, nowMs = Date.now(), window = 1) {
  const c = String(code || "").replace(/\s+/g, "");
  if (!/^\d{6}$/.test(c)) return null;
  const key = b32decode(secret);
  if (!key || key.length < 10) return null;
  const step = Math.floor(nowMs / 30000);
  let hit = null;
  for (let d = -window; d <= window; d++) {
    const expect = await hotp(key, step + d);
    let diff = 0;
    for (let i = 0; i < 6; i++) diff |= expect.charCodeAt(i) ^ c.charCodeAt(i);
    if (diff === 0 && hit === null) hit = step + d;
  }
  return hit;
}

/** 服务绑定入口 TotpVerifier 用：只核对，不记状态。没配 TOTP_SECRET 一律返回 null（不通过）。防重放 / 锁定由调用方自己做。 */
export async function verifyStep(env, code, nowMs = Date.now()) {
  if (!env || !env.TOTP_SECRET) return null;
  return totpVerify(env.TOTP_SECRET, code, nowMs);
}

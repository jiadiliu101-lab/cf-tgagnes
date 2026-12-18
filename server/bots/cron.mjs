// 极简 cron 匹配（UTC，5 段：分 时 日 月 周），和 Cloudflare Workers 的 cron 写法一致：* , - / 。
function field(spec, min, max) {
  const out = new Set();
  for (const part of String(spec).split(",")) {
    let [range, step] = part.split("/");
    step = step ? Number(step) : 1;
    let lo = min, hi = max;
    if (range !== "*") {
      const [a, b] = range.split("-");
      lo = Number(a); hi = b === undefined ? (step > 1 ? max : lo) : Number(b);
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || !Number.isInteger(step) || step < 1) throw new Error("bad cron field " + spec);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr) {
  const p = String(expr).trim().split(/\s+/);
  if (p.length !== 5) throw new Error("bad cron " + expr);
  const dow = field(p[4], 0, 7);
  if (dow.has(7)) dow.add(0);
  return { min: field(p[0], 0, 59), hour: field(p[1], 0, 23), dom: field(p[2], 1, 31), mon: field(p[3], 1, 12), dow, domStar: p[2] === "*", dowStar: p[4] === "*" };
}

export function cronMatches(c, d) {
  if (!c.min.has(d.getUTCMinutes()) || !c.hour.has(d.getUTCHours()) || !c.mon.has(d.getUTCMonth() + 1)) return false;
  const dm = c.dom.has(d.getUTCDate()), dw = c.dow.has(d.getUTCDay());
  if (c.domStar || c.dowStar) return dm && dw;
  return dm || dw;
}

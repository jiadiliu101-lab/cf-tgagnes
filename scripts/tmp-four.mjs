const B = "https://tp-dashboard-aeg.pages.dev/all/";
const get = async f => { const r = await fetch(B + f); if (!r.ok) throw new Error(f + " " + r.status); return r.json(); };
const rowsJ = await get("rows.json"); const txJ = await get("tx.json");
const rows = Array.isArray(rowsJ) ? rowsJ : (rowsJ.rows || []);
const tx = Array.isArray(txJ) ? txJ : (txJ.tx || []);
console.log("INFO rows", rows.length, "tx", tx.length, "keys", Object.keys(rowsJ).slice(0,5).join(","), Object.keys(txJ).slice(0,5).join(","));
const ref = new Map(rows.map(r => [String(r.address).toLowerCase(), r.referrer ? String(r.referrer).toLowerCase() : null]));
const T = { "0xd6eb73ea5441b7a165f8f7c6738ae78511d9571c": ["0xfb1a702b091e6f6e32ce0ce11e27e259f513c9c6"], "0xba848dad87c6aedd82ed8255ac940f66e093194f": [], "0x98143880c18e4a164afcbd1c84a8207ee1c8a33f": [], "0xea19ffc08d2088cc6e34e9ce2c6fadb2a9ae1275": [] };
const inScope = (s, t, cut) => { let a = s, n = 0; while (a && n++ < 100000) { if (cut.includes(a)) return false; if (a === t) return true; a = ref.get(a); } return false; };
const trades = tx.filter(x => x.type === "buy_order_trade");
const bj = t => new Date((t + 8 * 3600) * 1000).toISOString().slice(0, 10);
console.log("INFO trades", trades.length, "last", trades.length ? bj(Math.max(...trades.map(x => x.time))) : "");
for (const [t, cut] of Object.entries(T)) {
  let tp = 0, u = 0, n = 0, tp08 = 0, tpSelf = 0;
  for (const x of trades) { const s = String(x.seller || "").toLowerCase(); if (!inScope(s, t, cut)) continue; tp += +x.amount || 0; u += +x.usdtAmount || 0; n++; if (bj(x.time) === "2026-12-08") tp08 += +x.amount || 0; if (s === t) tpSelf += +x.amount || 0; }
  console.log("ROW", JSON.stringify({ t, tp: +tp.toFixed(4), u: +u.toFixed(2), n, tp08: +tp08.toFixed(4), tpSelf: +tpSelf.toFixed(4) }));
}

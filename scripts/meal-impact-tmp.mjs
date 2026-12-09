import { buildIndex, assess, area } from "../meal/src/rules.mjs";
import { LEVEL1, EXTRA } from "../meal/src/level1.mjs";
const data = await (await fetch("https://tp-dashboard-aeg.pages.dev/all/meal.json")).json();
const X = "0x2c50e10166716e1d7671c4efdb4cb20389feb2b4", P = "0x67da98ba1cf366375a2613a656c89c6d466fc1d9";
const idx = buildIndex(data, LEVEL1, { extra: EXTRA });
const r = assess(idx, X, new Map(), new Map()), e = r.ledger.get(X), p = r.ledger.get(P);
console.log(`IMPACT ext=${r.isExt} pool=${r.pool} total=${e.total} tiers=${e.tiers} | tianyi pool=${area(idx, P, idx.l1).count} total=${p.total} isSh=${!!idx.sh[P]}`);

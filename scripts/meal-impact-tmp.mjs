import { buildIndex, assess, area } from "../meal/src/rules.mjs";
import { LEVEL1 } from "../meal/src/level1.mjs";
const data = await (await fetch("https://tp-dashboard-aeg.pages.dev/all/meal.json")).json();
const X = "0x2c50e10166716e1d7671c4efdb4cb20389feb2b4", P = "0xd0a4fc08bc84b8e129b1a443ca87efab78177681";
const tags = new Map(), pays = new Map();
for (const [name, list] of [["old", LEVEL1.filter(a => a !== X)], ["new", LEVEL1]]) {
  const idx = buildIndex(data, list);
  const L = assess(idx, X, tags, pays).ledger;
  const show = a => { const e = L.get(a); return e ? `total=${e.total} tiers=${e.tiers} pool=${area(idx, a, idx.l1).count}` : `not-l1 pool=${area(idx, a, idx.l1).count} top=${assess(idx,a,tags,pays).top}`; };
  console.log(`IMPACT ${name} 2c50: ${show(X)} | aliang: ${show(P)} | sh2c50=${JSON.stringify(data.sh[X])}`);
}

import { computeTeamReport } from "/tmp/dash/lib/team-report.mjs";
import { LEVEL1 } from "../meal/src/level1.mjs";
const B = "https://tp-dashboard-aeg.pages.dev/all/";
const get = async f => (await fetch(B + f)).json();
const [rowsJ, txJ, sum] = await Promise.all([get("rows.json"), get("tx.json"), get("summary.json")]);
const notes = Object.fromEntries(LEVEL1.map(a => [a, { note: "一级" }]));
const r = computeTeamReport({ rows: rowsJ.rows, children: rowsJ.children, tx: txJ.tx, todayStart: sum.todayBeijing.start, cutTime: sum.dataCutTime, notes });
console.log("INFO today", sum.todayBeijing.date, "teams", Object.keys(r.teams).length);
for (const a of ["0xd6eb73ea5441b7a165f8f7c6738ae78511d9571c", "0xfb1a702b091e6f6e32ce0ce11e27e259f513c9c6", "0x67da98ba1cf366375a2613a656c89c6d466fc1d9"]) console.log("ROW", a.slice(0, 8), JSON.stringify(r.teams[a]));

import test from "node:test";
import assert from "node:assert/strict";
import { handleUpdate } from "../src/bot.mjs";
import { planRetier, retierAdmin } from "../src/retier.mjs";

const A = (n) => "0x" + String(n).padStart(40, "0");
const NOW = 1796632250;
const OWNER = 5550001, OTHER = 5550002;
// 根(1) → 一级 U(2) → 20 个股东 + 一级 S(3) → 12 个股东（含社区 C(4) 自身 6 个）
function data() {
  const sh = {}, up = {};
  const add = (a, p, isSh = true) => { up[A(a)] = p ? A(p) : null; if (isSh) sh[A(a)] = [null, null, 0, 0, 1]; };
  add(1, null, false); add(2, 1, false);
  for (let i = 100; i < 120; i++) add(i, 2);
  add(3, 2);
  for (let i = 200; i < 205; i++) add(i, 3);
  add(4, 3); for (let i = 300; i < 306; i++) add(i, 4);
  return { root: A(1), generatedAt: NOW, sh, up };
}
const L1 = [A(2), A(3)];
function makeCtx(env = { ALLOWED_CHATS: "-100", OWNER_ID: String(OWNER) }) {
  const m = new Map(), sent = [];
  const store = {
    get: async (k) => structuredClone(m.get(k)),
    put: async (k, v) => { m.set(k, structuredClone(v)); },
    delete: async (k) => m.delete(k),
    list: async ({ prefix = "" } = {}) => new Map([...m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, structuredClone(v)])),
  };
  return { m, sent, ctx: { store, env, level1: L1, extra: [], getData: async () => data(), send: async (t) => sent.push(t), now: () => NOW, botUsername: async () => "meal_bot", bookmark: async () => "bm-1" } };
}
let uid = 1;
const grp = (text, from = OWNER) => ({ update_id: uid++, message: { message_id: 1, text, chat: { id: -100, type: "supergroup" }, from: { id: from, first_name: from === OWNER ? "主人" : "客服" } } });
const dm = (text) => ({ update_id: uid++, message: { message_id: 1, text, chat: { id: OWNER, type: "private" }, from: { id: OWNER, first_name: "主人" } } });
const say = async (c, u) => { await handleUpdate(u, c.ctx); return c.sent.at(-1); };

test("取消一级：只有主人在群里能用，别人被拒、账本不变", async () => {
  const c = makeCtx();
  assert.match(await say(c, grp("/qxyiji " + A(3), OTHER)), /只有机器人主人/);
  assert.equal(c.m.has("l1off:" + A(3)), false);
});

test("取消一级：股东和额度算回上级，下面的社区改由上级划拨；恢复后回到原样", async () => {
  const c = makeCtx();
  await say(c, grp("/bz " + A(4) + " 社区"));
  let t = await say(c, grp("/cha " + A(2)));
  assert.match(t, /伞下另有一级/);
  t = await say(c, grp("/qxyiji " + A(3)));
  // 上级原来 20 人 4 档；算回 S 线 13 人（S 本人 + 5 + C 本人 + 6）→ 33 人 6 档
  assert.match(t, /已取消一级额度/);
  assert.match(t, /本地址原来 2 档（2,000 U）/);
  assert.match(t, /全线 20 → 33 个股东，4 → 6 档（4,000 → 6,000 U）/);
  const rec = c.m.get("l1off:" + A(3));
  assert.equal(rec.off, true);
  assert.equal(rec.history[0].bookmark, "bm-1");
  t = await say(c, grp("/cha " + A(2)));
  assert.doesNotMatch(t, /伞下另有一级/);
  assert.match(t, /分给下级备注：1,000 U/);
  t = await say(c, grp("/cha " + A(3)));
  assert.doesNotMatch(t, /^一级$/m);
  assert.match(await say(c, grp("/qxyiji " + A(3))), /已经取消过了/);
  t = await say(c, grp("/hfyiji " + A(3)));
  assert.match(t, /已恢复一级额度/);
  assert.match(t, /6 → 4 档/);
  assert.equal(c.m.get("l1off:" + A(3)).off, false);
  assert.equal(c.m.get("l1off:" + A(3)).history.length, 2);
  assert.match(await say(c, grp("/cha " + A(2))), /伞下另有一级/);
});

test("取消一级：名下有报销就不取消；不在名单里的地址不处理", async () => {
  const c = makeCtx();
  await say(c, grp("/bx " + A(3) + " 100 12-05 午餐"));
  assert.match(await say(c, grp("/qxyiji " + A(3))), /名下有 1 笔报销共 100 U/);
  assert.equal(c.m.has("l1off:" + A(3)), false);
  assert.match(await say(c, grp("/qxyiji " + A(100))), /不在一级 \/ 独立额度名单里/);
});

test("取消一级：主人私聊只试算，不写账本", async () => {
  const c = makeCtx();
  const t = await say(c, dm("/qxyiji " + A(3)));
  assert.match(t, /^【试算，未记账】\n已取消一级额度/);
  assert.doesNotMatch(t, /恢复点/);
  assert.equal(c.m.has("l1off:" + A(3)), false);
});

test("调档清单也跟着取消状态走", async () => {
  const c = makeCtx();
  await say(c, grp("/bz " + A(4) + " 社区"));
  await say(c, grp("/qxyiji " + A(3)));
  const res = await retierAdmin(new Request("https://x/admin/retier"), new URL("https://x/admin/retier"), { store: c.ctx.store, env: {}, level1: L1, extra: [], getData: async () => data(), now: () => NOW });
  const plan = await res.json();
  assert.ok(plan.l1Rows.some((r) => r.addr === A(2)));
  assert.ok(!plan.l1Rows.some((r) => r.addr === A(3)));
});

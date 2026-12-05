import test from "node:test";
import assert from "node:assert/strict";
import { RECOMMENDED_KB } from "../src/kb-default.js";
import { handleKbCommand, answerOk, KB_MAX, TP_TOKEN, TPES_TOKEN, OLD_CONTRACT_RE } from "../src/csrelay.js";
import { grantStore } from "../src/tpquery.js";

function deps() {
  const mem = new Map();
  const storage = { get: async (k) => mem.get(k), put: async (k, v) => { mem.set(k, JSON.parse(JSON.stringify(v ?? null))); }, delete: async (k) => mem.delete(k), list: async ({ prefix }) => new Map([...mem].filter(([k]) => k.startsWith(prefix))) };
  return { store: (p, b) => grantStore(storage, p, b) };
}

test("推荐知识库：长度在上限内；只含官方 DApp 和官方 TP 合约；不含 TPES 合约", () => {
  assert.ok(RECOMMENDED_KB.length < KB_MAX);
  assert.ok(RECOMMENDED_KB.includes("https://tokenplus.pro"));
  assert.ok(RECOMMENDED_KB.includes(TP_TOKEN));
  assert.ok(!RECOMMENDED_KB.toLowerCase().includes(TPES_TOKEN.toLowerCase()));
  assert.deepEqual((RECOMMENDED_KB.match(/https?:\/\/[^\s，。）)]+/g) || []), ["https://tokenplus.pro"]);
  assert.match(RECOMMENDED_KB, /理财板块暂未上线，具体以官方公告为准/);
});

test("/kb 推荐：先预览；确认后替换并备份；/kb 恢复 来回切换", async () => {
  const d = deps();
  await handleKbCommand(d, "/kb set 旧的知识库内容");
  const pv = await handleKbCommand(d, "/kb 推荐");
  assert.match(pv[0], /预览/); assert.match(pv.at(-1), /推荐 确认/);
  assert.equal((await d.store("/tpq/kv/get", { key: "kb:text" })).value, "旧的知识库内容", "预览不改");
  assert.match((await handleKbCommand(d, "/kb 推荐 确认"))[0], /已启用推荐知识库[\s\S]*已备份/);
  assert.equal((await d.store("/tpq/kv/get", { key: "kb:text" })).value, RECOMMENDED_KB);
  assert.match((await handleKbCommand(d, "/kb 恢复"))[0], /已还原/);
  assert.equal((await d.store("/tpq/kv/get", { key: "kb:text" })).value, "旧的知识库内容");
  await handleKbCommand(d, "/kb 恢复");
  assert.equal((await d.store("/tpq/kv/get", { key: "kb:text" })).value, RECOMMENDED_KB);
});

test("按推荐知识库写的典型回答能通过安全检查（数字都出自知识库）；编造的数字被拦下", () => {
  const ok = [
    ["股东多少钱", "领导，股东每份 1,000 USDT，名额 1,000 个，可获得 1,000 USDT 等值 TP，50% 即时释放、50% 180 天线性释放。"],
    ["认购有哪些档位", "领导，认购有 10U、50U、100U 三个档位，每个钱包地址只能认购一次。"],
    ["100U 怎么释放", "领导，100 USDT 即时释放 40%，其余 60% 180 天线性释放。"],
    ["推荐奖励怎么算", "领导，推荐 1 人拿 1 代，推荐 2 人拿 3 代，推荐 3–4 人拿 5 代，推荐 5 人拿 10 代，每代各 2% USDT。"],
    ["官网是哪个", "领导，唯一官方 DApp 是 https://tokenplus.pro 。"],
    ["TP 合约", "领导，当前官方 TP 合约（BSC）是 " + TP_TOKEN + " 。"],
    ["卖 TP 手续费", "领导，前期卖单收取 5% 手续费，由官方统一收取。"],
  ];
  for (const [q, a] of ok) assert.ok(answerOk(a, RECOMMENDED_KB, q), q);
  assert.ok(!answerOk("领导，股东每天收益 17%。", RECOMMENDED_KB, "股东收益"), "知识库里没有的数字");
  assert.ok(!answerOk("领导，去 https://tokenplus-pro.com 操作。", RECOMMENDED_KB, "官网"), "山寨网址");
});

test("旧合约的事一律不提：知识库里没有；提到旧合约 / 升级 / 迁移的回答被拦下", () => {
  assert.ok(!OLD_CONTRACT_RE.test(RECOMMENDED_KB));
  assert.ok(!/11\s*月\s*30|升级|迁移/.test(RECOMMENDED_KB));
  for (const a of ["领导，项目已从旧合约升级到新合约。", "领导，数据迁移到新合约了。", "Hi, we did a contract migration to the new contract.", "领导，合约升级后不用重复操作。"])
    assert.ok(!answerOk(a, RECOMMENDED_KB, "合约"), a);
  assert.ok(answerOk("领导，当前官方 TP 合约（BSC）是 " + TP_TOKEN + " 。", RECOMMENDED_KB, "合约"));
});

import test from "node:test";
import assert from "node:assert/strict";
import { runDashWatch, judge, intervalMin, staleLimitMin, limitKey } from "../src/dash-watch.mjs";

const T = s => Math.floor(Date.parse(s) / 1000);
const mem = () => { const m = new Map(); return { get: async k => m.get(k), put: async (k, v) => m.set(k, v) }; };

test("刷新间隔按北京时间：白天 10 分钟、01–03 点 30 分钟、03–10 点 1 小时", () => {
  assert.equal(intervalMin(T("2026-12-09T14:50:00+08:00")), 10);
  assert.equal(intervalMin(T("2026-12-09T02:00:00+08:00")), 30);
  assert.equal(intervalMin(T("2026-12-09T05:00:00+08:00")), 60);
  assert.equal(staleLimitMin(T("2026-12-09T14:50:00+08:00")), 35);
});

test("连续 2 次失败才提醒；太久没成功也提醒", () => {
  const ok = T("2026-12-09T14:50:00+08:00");
  assert.equal(judge({ lastOkAt: ok, failStreak: 1 }, ok + 600, 0).bad, false);
  assert.match(judge({ lastOkAt: ok, failStreak: 2 }, ok + 1200, 0).reason, /连续失败 2 次/);
  assert.equal(judge({ lastOkAt: ok, failStreak: 0 }, ok + 34 * 60, 0).bad, false);
  assert.match(judge({ lastOkAt: ok, failStreak: 0 }, ok + 40 * 60, 0).reason, /40 分钟没有成功刷新/);
  const night = T("2026-12-09T05:00:00+08:00");
  assert.equal(judge({ lastOkAt: night }, night + 120 * 60, 0).bad, false); // 夜里每小时一次，2 小时内不算
  assert.equal(judge(null, ok, 1).bad, false);
  assert.match(judge(null, ok, 2).reason, /打不开/);
  assert.equal(judge({}, ok, 0).bad, false); // 还没有心跳
});

test("每次故障只提醒一次，恢复后发「已恢复」", async () => {
  const lock = mem(), sent = [];
  const ok = T("2026-12-09T14:50:00+08:00");
  let st = { lastOkAt: ok, failStreak: 2, lastUrl: "https://github.com/a/b/actions/runs/9" };
  const deps = now => ({ lock, now, readStatus: async () => st, send: async t => { sent.push(t); return { ok: true }; } });
  assert.equal((await runDashWatch(deps(ok + 1200))).sent, "alert");
  assert.match(sent[0], /看板刷新异常[\s\S]*连续失败 2 次[\s\S]*最后一次成功：北京 12-09 14:50/);
  assert.equal((await runDashWatch(deps(ok + 1800))).sent, null);
  st = { lastOkAt: ok + 2400, failStreak: 0 };
  assert.equal((await runDashWatch(deps(ok + 2500))).sent, "recovered");
  assert.match(sent[1], /已恢复/);
  assert.equal(sent.length, 2);
});

test("接近部署限额：同一批文件只提醒一次，消失后再出现才再提醒", async () => {
  const lock = mem(), sent = [];
  const ok = T("2026-12-11T14:50:00+08:00");
  let st = { lastOkAt: ok, failStreak: 0, limitWarn: "all/exports/tp_dashboard.xlsx 20.4M（单个文件上限 25M）" };
  const deps = now => ({ lock, now, readStatus: async () => st, send: async t => { sent.push(t); return { ok: true }; } });
  assert.equal((await runDashWatch(deps(ok + 60))).sent, "limit");
  assert.match(sent[0], /快到 Cloudflare 上限[\s\S]*tp_dashboard\.xlsx 20\.4M/);
  st = { ...st, limitWarn: "all/exports/tp_dashboard.xlsx 20.9M（单个文件上限 25M）" };
  assert.equal((await runDashWatch(deps(ok + 600))).sent, null, "same file, bigger size -> no repeat");
  st = { ...st, limitWarn: undefined };
  assert.equal((await runDashWatch(deps(ok + 900))).sent, null, "not measured this round -> keep quiet");
  st = { ...st, limitWarn: "" };
  assert.equal((await runDashWatch(deps(ok + 1200))).sent, null);
  st = { ...st, limitWarn: "文件数 18200（上限 20000）" };
  assert.equal((await runDashWatch(deps(ok + 1800))).sent, "limit");
  assert.equal(sent.length, 2);
  assert.equal(limitKey("a 1M；b 2M"), "a,b");
});

test("刷新在跑但链上数据没前进：落后超过「2 个间隔 + 30 分钟」才提醒", async () => {
  const day = T("2026-12-19T14:00:00+08:00");
  // 白天：35 + 15 = 50 分钟
  assert.equal(judge({ lastOkAt: day, failStreak: 0, dataCutAt: day - 20 * 60 }, day + 300, 0).bad, false);
  assert.equal(judge({ lastOkAt: day, failStreak: 0, dataCutAt: day + 300 - 49 * 60 }, day + 300, 0).bad, false);
  const j = judge({ lastOkAt: day, failStreak: 0, dataCutAt: day + 300 - 160 * 60 }, day + 300, 0);
  assert.equal(j.bad, true);
  assert.match(j.reason, /160 分钟没有前进[\s\S]*停在北京 12-19 11:25[\s\S]*节点区块号过期/);
  // 老心跳没有 dataCutAt：不判
  assert.equal(judge({ lastOkAt: day, failStreak: 0 }, day + 300, 0).bad, false);
  // 夜里每小时一次：60*2+15+15 = 150 分钟
  const night = T("2026-12-19T05:00:00+08:00");
  assert.equal(judge({ lastOkAt: night, dataCutAt: night - 120 * 60 }, night + 600, 0).bad, false);
  assert.equal(judge({ lastOkAt: night, dataCutAt: night + 600 - 200 * 60 }, night + 600, 0).bad, true);
  // 完整流程：只提醒一次，数据前进后发「已恢复」
  const lock = mem(), sent = [];
  let st = { lastOkAt: day, failStreak: 0, dataCutAt: day - 170 * 60 };
  const deps = now => ({ lock, now, readStatus: async () => st, send: async t => { sent.push(t); return { ok: true }; } });
  assert.equal((await runDashWatch(deps(day + 60))).sent, "alert");
  assert.equal((await runDashWatch(deps(day + 700))).sent, null);
  st = { lastOkAt: day + 900, failStreak: 0, dataCutAt: day + 800 };
  assert.equal((await runDashWatch(deps(day + 1000))).sent, "recovered");
  assert.equal(sent.length, 2);
});

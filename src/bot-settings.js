// 主人私聊可改的设置（存在 store 的 cfg:settings，改完立即生效，不用重新部署）：
//   AI 问答开关、群里的几句回复话术、查询限流次数。
// 不能改（写死在程序里）：数字只来自看板数据、群查询范围（根地址伞下 + 一级切断）、只有主人能改设置。
// 两种改法：命令（/设置 /ai /话术 /限流 /撤销），或直接说人话 → AI 理解 → 列出改动 → 主人回「确认」才生效。

export const DEFAULT_TEXTS = {
  prefix: "领导，我是Tokenplus AI官方客服小狸，很高兴为您服务！", // 群里每条回复的开场白；设成「关闭」就不加
  noPerm: "领导，这个地址不在本群的查询范围内哦。",
  notFound: "领导，查无此地址，请核对地址是否正确哦。",
  askAddr: "领导，麻烦把要查询的 0x 地址一起发给我哦，例如：0x… 昨天新增多少",
  failed: "领导，数据正在更新，请稍后再试哦～",
  tooFast: "领导，您问得有点快啦，稍等一会儿再试哦～",
  offtopic: "这个问题我需要思考一下！",
};
export const TEXT_NAMES = { prefix: "开场白", noPerm: "不在范围", notFound: "查无此地址", askAddr: "补地址", failed: "查询失败", tooFast: "太频繁", offtopic: "无关话题" };
export const DEFAULT_RL = { userPerMin: 5, userPerHour: 40, groupPerMin: 20 };
export const RL_NAMES = { userPerMin: "每人每分钟", userPerHour: "每人每小时", groupPerMin: "每群每分钟" };
export const RL_MAX = { userPerMin: 60, userPerHour: 500, groupPerMin: 200 };
export const MODE_NAMES = { all: "所有成员", owner: "只对我", off: "关闭" };
const KEY = "cfg:settings";
const PREV = "cfg:settings:prev";
const PENDING = "cfg:pending";
const PENDING_TTL = 10 * 60000;

const byName = (names, n) => {
  const s = String(n || "").trim();
  return Object.keys(names).find((k) => k === s || names[k] === s) || null;
};

export function mergeSettings(raw, env) {
  const r = raw && typeof raw === "object" ? raw : {};
  const envMode = String((env && env.AI_QA) || "off").toLowerCase();
  const mode = ["all", "owner", "off"].includes(r.aiMode) ? r.aiMode : (["all", "owner", "off"].includes(envMode) ? envMode : "off");
  const texts = { ...DEFAULT_TEXTS };
  for (const k of Object.keys(DEFAULT_TEXTS)) {
    const v = (r.texts || {})[k];
    if (typeof v === "string" && (v.trim() || k === "prefix")) texts[k] = v;
  }
  const rl = { ...DEFAULT_RL };
  for (const k of Object.keys(DEFAULT_RL)) { const v = Number((r.rl || {})[k]); if (Number.isInteger(v) && v >= 1 && v <= RL_MAX[k]) rl[k] = v; }
  return { aiMode: mode, texts, rl };
}

export async function loadSettings(deps, env) {
  const hit = deps && deps.store ? await deps.store("/tpq/kv/get", { key: KEY }).catch(() => null) : null;
  return mergeSettings(hit && hit.value, env);
}

/** 检查一条改动；返回 {ok, change} 或 {ok:false, error}。 */
export function validateChange(c) {
  if (!c || typeof c !== "object") return { ok: false, error: "看不懂这条改动" };
  if (c.kind === "aiMode") {
    const v = byName(MODE_NAMES, c.value) || (["全员", "所有人", "全部"].includes(String(c.value)) ? "all" : ["主人", "只对主人", "我"].includes(String(c.value)) ? "owner" : ["关", "关掉"].includes(String(c.value)) ? "off" : null);
    return v ? { ok: true, change: { kind: "aiMode", value: v } } : { ok: false, error: "AI 开关只能是：所有成员 / 只对我 / 关闭" };
  }
  if (c.kind === "text") {
    const k = byName(TEXT_NAMES, c.key);
    if (!k) return { ok: false, error: "话术名称只能是：" + Object.values(TEXT_NAMES).join(" / ") };
    if (String(c.value || "").trim() === "默认") return { ok: true, change: { kind: "text", key: k, value: DEFAULT_TEXTS[k] } };
    if (k === "prefix" && /^(关闭|不要|去掉|无)$/.test(String(c.value || "").trim())) return { ok: true, change: { kind: "text", key: k, value: "" } };
    const v = String(c.value || "").replace(/\s+/g, " ").trim();
    if (!v) return { ok: false, error: "话术不能是空的" };
    if (v.length > 200) return { ok: false, error: "话术太长了（最多 200 字）" };
    if (/https?:\/\/|www\.|t\.me\//i.test(v)) return { ok: false, error: "话术里不能带网址" };
    return { ok: true, change: { kind: "text", key: k, value: v } };
  }
  if (c.kind === "rl") {
    const k = byName(RL_NAMES, c.key);
    if (!k) return { ok: false, error: "限流名称只能是：" + Object.values(RL_NAMES).join(" / ") };
    const v = Number(c.value);
    if (!Number.isInteger(v) || v < 1 || v > RL_MAX[k]) return { ok: false, error: RL_NAMES[k] + " 只能是 1–" + RL_MAX[k] + " 的整数" };
    return { ok: true, change: { kind: "rl", key: k, value: v } };
  }
  return { ok: false, error: "这项不能在私聊里改" };
}

export function applyChanges(s, changes) {
  const out = { aiMode: s.aiMode, texts: { ...s.texts }, rl: { ...s.rl } };
  for (const c of changes) {
    if (c.kind === "aiMode") out.aiMode = c.value;
    else if (c.kind === "text") out.texts[c.key] = c.value;
    else if (c.kind === "rl") out.rl[c.key] = c.value;
  }
  return out;
}

export function describeChange(s, c) {
  if (c.kind === "aiMode") return "AI 问答：" + MODE_NAMES[s.aiMode] + " → " + MODE_NAMES[c.value];
  if (c.kind === "text") return "「" + TEXT_NAMES[c.key] + "」话术：\n   原：" + (s.texts[c.key] || "（不加）") + "\n   新：" + (c.value || "（不加）");
  if (c.kind === "rl") return "限流 " + RL_NAMES[c.key] + "：" + s.rl[c.key] + " → " + c.value + " 次";
  return "";
}

export function describeSettings(s) {
  return [
    "⚙️ 当前设置",
    "AI 问答：" + MODE_NAMES[s.aiMode],
    "话术：",
    ...Object.keys(TEXT_NAMES).map((k) => "  · " + TEXT_NAMES[k] + "：" + (s.texts[k] || "（不加）")),
    "限流（查地址）：" + Object.keys(RL_NAMES).map((k) => RL_NAMES[k] + " " + s.rl[k] + " 次").join("，"),
    "",
    "改法：直接说，例如「把不在范围的回复改成……」「AI 问答对所有成员开放」「每人每分钟最多 3 次」，我列出改动后你回「确认」才生效；回「撤销」恢复上一次。",
    "命令：/ai 所有成员|只对我|关闭　/话术 名称 内容（内容写「默认」恢复）　/限流 名称 次数　/撤销",
    "不能改：数字只来自看板数据；群查询范围（根地址伞下 + 一级切断）；只有你能改设置。",
  ].join("\n");
}

async function save(deps, env, next) {
  const cur = await deps.store("/tpq/kv/get", { key: KEY }).catch(() => null);
  await deps.store("/tpq/kv/put", { key: PREV, value: (cur && cur.value) || {} });
  await deps.store("/tpq/kv/put", { key: KEY, value: next });
}

export function settingsSystem() {
  return [
    "你是 Telegram 机器人的设置助手。机器人主人用中文描述想改的设置，你把它转成 JSON。只输出一行 JSON，不要别的文字。",
    "能改的只有：",
    "- AI 问答开关：{\"kind\":\"aiMode\",\"value\":\"all\"|\"owner\"|\"off\"}（all=所有成员，owner=只对主人，off=关闭）",
    "- 群里的回复话术：{\"kind\":\"text\",\"key\":\"prefix|noPerm|notFound|askAddr|failed|tooFast|offtopic\",\"value\":\"新话术原文\"}（prefix=群里每条回复前面的开场白，不要开场白时 value 写 \"关闭\"；noPerm=地址不在本群范围，notFound=地址没注册 / 查无此地址，askAddr=问业绩没写地址，failed=查询失败，tooFast=问得太频繁，offtopic=无关话题；恢复默认时 value 写 \"默认\"）",
    "- 查地址限流次数：{\"kind\":\"rl\",\"key\":\"userPerMin|userPerHour|groupPerMin\",\"value\":整数}",
    "输出：{\"changes\":[...]}。不是改设置的请求，输出 {\"changes\":[]}。",
    "想改别的（数字来源、群查询范围、一级切断、谁能改设置、让 AI 自己回答数字等）一律输出 {\"changes\":[],\"refused\":\"一句话原因\"}。",
  ].join("\n");
}

function parseChanges(raw) {
  if (typeof raw !== "string") return null;
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { const j = JSON.parse(m[0]); return j && Array.isArray(j.changes) ? j : null; } catch { return null; }
}

/**
 * 主人私聊里的设置处理。处理了返回要回复的文字，不是设置相关返回 null。
 * deps: { store, llm }
 */
export async function handleSettingsDm(env, deps, text) {
  const t = String(text || "").trim();
  if (!t || /0x[0-9a-fA-F]{40}/.test(t)) return null;
  const s = await loadSettings(deps, env);

  if (/^\/(设置|settings)(@\w+)?\s*$/i.test(t)) return describeSettings(s);

  if (/^(\/撤销|撤销|\/undo)(@\w+)?\s*$/i.test(t)) {
    const prev = await deps.store("/tpq/kv/get", { key: PREV }).catch(() => null);
    if (!prev || !prev.value) return "没有可以撤销的修改。";
    const cur = await deps.store("/tpq/kv/get", { key: KEY }).catch(() => null);
    await deps.store("/tpq/kv/put", { key: KEY, value: prev.value });
    await deps.store("/tpq/kv/put", { key: PREV, value: (cur && cur.value) || {} });
    return "↩️ 已恢复到上一次的设置。\n\n" + describeSettings(mergeSettings(prev.value, env));
  }

  if (/^(确认|确定|好的?|ok)$/i.test(t) || /^(取消|算了|不改了)$/.test(t)) {
    const p = await deps.store("/tpq/kv/get", { key: PENDING }).catch(() => null);
    if (!p || !p.value || Date.now() - (p.value.at || 0) > PENDING_TTL) return /^(取消|算了|不改了)$/.test(t) ? "没有待确认的修改。" : null;
    await deps.store("/tpq/kv/del", { key: PENDING }).catch(() => {});
    if (/^(取消|算了|不改了)$/.test(t)) return "好的，已放弃这次修改。";
    const next = applyChanges(s, p.value.changes);
    await save(deps, env, next);
    return "✅ 已生效：\n" + p.value.changes.map((c) => "· " + describeChange(s, c)).join("\n") + "\n\n回复「撤销」可以恢复。";
  }

  let changes = null; let viaCmd = false; let refused = "";
  let m;
  if ((m = t.match(/^\/ai(?:@\w+)?(?:\s+(\S+))?\s*$/i))) {
    if (!m[1]) return "AI 问答现在是：" + MODE_NAMES[s.aiMode] + "。改：/ai 所有成员 | 只对我 | 关闭";
    changes = [{ kind: "aiMode", value: m[1] }]; viaCmd = true;
  } else if ((m = t.match(/^\/话术(?:@\w+)?(?:\s+(\S+)(?:\s+([\s\S]+))?)?$/))) {
    if (!m[1] || !m[2]) return "用法：/话术 名称 内容（名称：" + Object.values(TEXT_NAMES).join(" / ") + "；内容写「默认」恢复默认）";
    changes = [{ kind: "text", key: m[1], value: m[2] }]; viaCmd = true;
  } else if ((m = t.match(/^\/限流(?:@\w+)?(?:\s+(\S+)\s+(\d+))?\s*$/))) {
    if (!m[1]) return "用法：/限流 名称 次数（名称：" + Object.values(RL_NAMES).join(" / ") + "）";
    changes = [{ kind: "rl", key: m[1], value: Number(m[2]) }]; viaCmd = true;
  } else if (!t.startsWith("/") && t.length >= 4 && typeof deps.llm === "function"
      && /(改|设置|开关|开放|关闭|打开|关掉|话术|回复|限流|次数|频繁|恢复|默认)/.test(t)) {
    const j = parseChanges(await deps.llm(settingsSystem(), t.slice(0, 600)).catch(() => null));
    if (!j) return null;
    changes = j.changes; refused = typeof j.refused === "string" ? j.refused.slice(0, 100) : "";
    if (!changes.length) return refused ? "这项不能在私聊里改：" + refused + "\n（数字来源、群查询范围、一级切断、谁能改设置都是固定的。）" : null;
  } else {
    return null;
  }

  const ok = []; const errs = [];
  for (const c of changes.slice(0, 6)) { const v = validateChange(c); if (v.ok) ok.push(v.change); else errs.push(v.error); }
  if (!ok.length) return "❌ " + (errs[0] || "没有可以改的内容");
  if (viaCmd) {
    const next = applyChanges(s, ok);
    await save(deps, env, next);
    return "✅ 已生效：\n" + ok.map((c) => "· " + describeChange(s, c)).join("\n") + "\n\n回复「撤销」可以恢复。";
  }
  await deps.store("/tpq/kv/put", { key: PENDING, value: { changes: ok, at: Date.now() } });
  return "我理解你要改：\n" + ok.map((c) => "· " + describeChange(s, c)).join("\n")
    + (errs.length ? "\n（以下没法改：" + errs.join("；") + "）" : "")
    + "\n\n回复「确认」生效，回复「取消」放弃（10 分钟内有效）。";
}

/** 把中文话术翻成对方语言（结果缓存）；中文直接返回。 */
export async function localText(deps, lang, zh, translateFn, { noLlm = false } = {}) {
  if (!lang || /^chinese|中文|zh/i.test(String(lang))) return zh;
  const key = "i18n:cfg:" + String(lang).toLowerCase().slice(0, 30) + ":" + hash(zh);
  const hit = await deps.store("/tpq/kv/get", { key }).catch(() => null);
  if (hit && typeof hit.value === "string" && hit.value) return hit.value;
  if (noLlm) return null;
  const tr = translateFn ? await translateFn(deps, zh, lang, "Chinese").catch(() => null) : null;
  if (tr) { await deps.store("/tpq/kv/put", { key, value: tr }).catch(() => {}); return tr; }
  return zh;
}
function hash(s) { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.codePointAt(0)) | 0; return (h >>> 0).toString(36); }

/** 群里每条回复加开场白：正文开头的「领导，」去掉，避免叫两次。prefix 为空则原样返回。 */
export function withPrefix(prefix, body) {
  const p = String(prefix || "").trim();
  const b = String(body || "");
  if (!p) return b;
  const rest = /领导/.test(p) ? b.replace(/^领导[，,]\s*/, "") : b;
  return p + "\n" + rest;
}

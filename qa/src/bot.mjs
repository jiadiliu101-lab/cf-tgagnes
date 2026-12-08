// @openclaw562_bot 看板数据问答：只回主人（OWNER_ID）私聊，群里、别人私聊一律不回。
// 一句话 → Gemini 理解（指标 / 合约 / 日期）→ 代码从看板 all/bot/qa-stats.json 取数 → 固定格式中文回答。
import { answerDashQuestion } from "./dash-qa.js";

export const HELP =
  "TP 看板数据问答（只回你的私聊）\n" +
  "直接用中文问，例如：\n" +
  "· 新合约今天卖出多少 TP\n" +
  "· 昨天认购和购买股东各多少\n" +
  "· 最近 7 天已领 U\n" +
  "· 现在还有多少求购单没成交\n" +
  "· 12月5日 数据概况\n" +
  "· 旧合约累计业绩\n\n" +
  "能答：总业绩、认购、购买股东、新注册、已领 U（直推奖励 / 推荐奖励领取 / 求购市场）、已领 TP（认购领取 / 赠送领取 / 求购市场）、求购挂单 / 卖出 TP / 撤单、未成交求购单、转入基金会、待领取。\n" +
  "分新合约 / 旧合约 / 新旧合计（没说就是合计）；时间按北京时间，没说时间给「今日 + 累计」。\n" +
  "数字取自 TP 看板（全部页数据），Gemini 只负责理解问题。\n" +
  "查某个地址请用 @TT996_bot。";

export const NOT_UNDERSTOOD =
  "这个我答不了：我只回答看板上的全站数字。\n" +
  "可以这样问：「新合约今天卖出多少 TP」「昨天认购多少」「最近 7 天已领 U」。发 /help 看全部。";

export const COMMANDS = [["help", "怎么问 / 能答哪些数字"]];

export function isOwnerDm(msg, env) {
  const owner = String(env.OWNER_ID || "");
  return !!owner && msg?.chat?.type === "private" && String(msg.chat.id) === owner && String(msg.from?.id ?? "") === owner;
}

/** 处理一条 Telegram update。deps.send(chatId, text)、deps.typing(chatId)；deps.answer 只给测试注入。返回处理结果标签。 */
export async function handleUpdate(update, env, deps) {
  const msg = update && update.message;
  if (!msg || msg.from?.is_bot) return "ignored";
  if (!isOwnerDm(msg, env)) return msg.chat?.type === "private" ? "dm:not-owner" : "ignored:group";
  const chatId = String(msg.chat.id);
  const text = String(msg.text || "").trim();
  if (!text) return "ignored:empty";
  if (/^\/(start|help)(@\w+)?(\s|$)/i.test(text)) { await deps.send(chatId, HELP); return "help"; }
  if (text.startsWith("/")) { await deps.send(chatId, "未知命令。直接用中文问就行，发 /help 看例子。"); return "unknown-cmd"; }
  if (/0x[0-9a-fA-F]{40}/.test(text)) { await deps.send(chatId, "查某个地址请用 @TT996_bot（直接发 0x 地址）。我这里只答看板上的全站数字。"); return "addr"; }
  if (deps.typing) await deps.typing(chatId).catch(() => {});
  const ans = await (deps.answer || answerDashQuestion)(env, text).catch(() => null);
  await deps.send(chatId, ans || NOT_UNDERSTOOD);
  return ans ? "answered" : "not-understood";
}

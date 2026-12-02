/**
 * Collaborative discussion helpers (prompts, parsing). Agent list lives in agents.js.
 */

export function parseDebateArgs(rest) {
  let s = String(rest || "").trim();
  let rounds = 3;
  const m = s.match(/(\d+)\s*轮/);
  if (m) {
    rounds = parseInt(m[1], 10);
    s = (s.slice(0, m.index) + " " + s.slice(m.index + m[0].length)).trim();
  }
  if (rounds < 1) rounds = 1;
  if (rounds > 6) rounds = 6;
  return { topic: s.replace(/\s+/g, " ").trim(), rounds };
}

export function mentionText(text, username) {
  const raw = String(text || "").trim();
  const re = new RegExp("^@" + username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s+(.+)$", "is");
  const m = raw.match(re);
  return m ? m[1].trim() : "";
}

export function clipDebate(text, max = 1800) {
  const t = String(text || "").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const marks = ["。", "！", "？", "；", "\n", ".", "!", "?"];
  let i = -1;
  for (const ch of marks) {
    const j = cut.lastIndexOf(ch);
    if (j > i) i = j;
  }
  return (i > 80 ? cut.slice(0, i + 1) : cut) + "…";
}

export function extractDraft(text) {
  const t = String(text || "").trim();
  const marks = ["修订后方案：", "修订后方案:", "修订方案：", "修订方案:", "完整方案：", "完整方案:"];
  for (const m of marks) {
    const i = t.indexOf(m);
    if (i >= 0) {
      const body = t.slice(i + m.length).trim();
      if (body) return body;
    }
  }
  return t;
}

export function formatTranscript(transcript, agents, limit = 8) {
  const map = {};
  for (const a of agents || []) map[a.id] = a.displayName + "（" + a.role + "）";
  const items = (transcript || []).slice(-Math.max(1, limit));
  return items
    .map((t) => {
      const who = t.role === "user" ? "用户补充" : t.role === "host" ? "主持人" : map[t.role] || t.role;
      return who + "：" + t.text;
    })
    .join("\n");
}

export function interjectionBlock(items) {
  if (!items || !items.length) return "";
  return "\n\n用户刚刚补充（必须吸收进这一版方案）：\n" + items.map((x) => "- " + x.text).join("\n");
}

const PLAN_STRUCTURE = "目标、步骤、资源、风险、衡量指标";

export function agentSpeakPrompt(debate, agent, extras, agents) {
  const n = (debate.pairIndex || 0) + 1;
  const hasDraft = !!(debate.draft && String(debate.draft).trim());
  const job = hasDraft
    ? "请在当前工作稿上修订完善，不要另起炉灶，不要为反驳而反驳。保留仍然成立的部分，补缺口、改弱点、把步骤、分工和数字写得更具体。先用几句话说明「本次改动」及原因，然后给出完整的「修订后方案」（必须包含：" +
      PLAN_STRUCTURE +
      "）。"
    : "请围绕任务写出第一版可执行方案，必须包含以下小标题：" +
      PLAN_STRUCTURE +
      "。写清楚、具体、可执行。这是初稿，不必一次写到尽善尽美。";
  return (
    "协作任务：" +
    debate.topic +
    "\n这是第 " +
    n +
    " 轮，共 " +
    debate.rounds +
    " 轮。你是 " +
    agent.displayName +
    "（" +
    agent.role +
    "）。全体成员一起协作，迭代优化同一份方案，最终要产出一份可执行的「最终方案」。\n\n当前工作稿：\n" +
    (hasDraft ? String(debate.draft).trim() : "（尚无，请写初稿）") +
    "\n\n近期记录：\n" +
    (formatTranscript(debate.transcript, agents) || "（还没有人发言）") +
    interjectionBlock(extras) +
    "\n\n" +
    job
  );
}

export function summaryPrompt(debate, extras, agents) {
  return (
    "协作任务：" +
    debate.topic +
    "\n\n当前工作稿：\n" +
    (String(debate.draft || "").trim() || "（尚无单独工作稿，请根据记录整合）") +
    "\n\n完整记录：\n" +
    formatTranscript(debate.transcript, agents, 16) +
    interjectionBlock(extras) +
    "\n\n请整合为一份「最终方案」。必须用以下小标题分行书写，内容具体可执行：\n" +
    "目标\n步骤与时间线\n分工资源\n风险与应对\n衡量指标\n下一步行动"
  );
}

export function hostIntroText(debate, agents, test) {
  const roster = (agents || [])
    .map((a) => "· " + a.displayName + "（@" + a.username + "）" + a.role)
    .join("\n");
  const head = test ? "【测试】【主持人】协作讨论开始\n\n" : "【主持人】协作讨论开始\n\n";
  const testNote = test
    ? "这是一次测试讨论。主持词发在这边；各位成员的修订会发到他们各自与你的私聊里（均标明【测试】）。\n\n"
    : "";
  return (
    head +
    testNote +
    "任务：" +
    debate.topic +
    "\n目标：一起迭代优化，产出一份可执行的「最终方案」。\n产出结构：目标 / 步骤与时间线 / 分工资源 / 风险与应对 / 衡量指标 / 下一步行动\n轮数：" +
    debate.rounds +
    " 轮（每位成员每轮修订一次）\n成员：\n" +
    roster +
    "\n\n规则：第一位成员先起草初稿，之后每位成员都在最新一版上修订完善（说明改了什么、为什么），最后由我汇总成最终方案。可用 /插话 提出修改意见（会并入下一次修订），或发送 /停止 结束。"
  );
}

export function hostCallText(debate, agent, test) {
  const n = (debate.pairIndex || 0) + 1;
  const head = test ? "【测试】【主持人】" : "【主持人】";
  const hasDraft = !!(debate.draft && String(debate.draft).trim());
  const action = hasDraft ? "请在当前方案上修订完善。" : "请根据任务写出初稿。";
  return (
    head +
    "第 " +
    n +
    " 轮（共 " +
    debate.rounds +
    " 轮）\n请 " +
    agent.displayName +
    "（" +
    agent.role +
    "，@" +
    agent.username +
    "）" +
    action
  );
}

// 问答机器人自己的 Gemini 调用：理解看板问题（返回一行 JSON），以及其他问题的直接回答。密钥在本 Worker 的密钥 GEMINI_API_KEY，不打印。
// 免费档模型忙 / 下线（404 / 429 / 503）时换下一个。
export const QA_GEMINI_MODELS = ["gemini-flash-lite-latest", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-flash-latest", "gemini-3-flash-preview"];

// history：之前的几轮 [{ role: "user" | "model", text }]（可选）
export async function geminiGenerate(env, { system, user, history = [], maxOutputTokens = 400, temperature = 0 }) {
  const contents = [];
  for (const h of history || []) if (h && h.text) contents.push({ role: h.role === "model" ? "model" : "user", parts: [{ text: String(h.text) }] });
  contents.push({ role: "user", parts: [{ text: String(user) }] });
  const body = {
    contents,
    generationConfig: { maxOutputTokens, temperature },
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  const models = String(env.GEMINI_MODELS || "").split(",").map((s) => s.trim()).filter(Boolean);
  let last = { error: { message: "network" } };
  for (const model of models.length ? models : QA_GEMINI_MODELS) {
    try {
      const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent", {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body: JSON.stringify(body),
      });
      const data = await r.json().catch(() => null);
      if (!data) { last = { error: { message: "bad-json", status: r.status } }; continue; }
      const out = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim();
      if (r.ok && out) return { text: out, model };
      last = { error: { message: data?.error?.status || data?.candidates?.[0]?.finishReason || "empty", status: r.status } };
      if (r.status === 401 || r.status === 403) break; // 密钥问题，换模型也没用
    } catch {
      last = { error: { message: "network" } };
    }
  }
  return last;
}

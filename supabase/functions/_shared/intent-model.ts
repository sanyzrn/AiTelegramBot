/**
 * Tool-intent classifier. Provider-first: classification runs on the
 * ACTIVE provider/model, never on a hardcoded second service. When the
 * active provider has no key, classification is skipped (fail closed to
 * the deterministic regex intents) instead of silently calling Gemini.
 */
import { inferToolIntent, type ToolIntent } from "./tool-intent.ts";
import { parseJsonObject } from "./ai.ts";
import type { ProviderCfg } from "./bot-config.ts";
import { chatCompletionsUrl, normalizeBaseUrl } from "./openai-compat.ts";
import type { Fetcher } from "./telegram.ts";

const names = ["chat", "remind", "tasks", "web", "repo", "summarize", "translate", "rewrite", "calc", "email", "ideas", "expenses", "shopping", "briefing", "receipt", "joke", "story", "horoscope", "trivia", "roast", "archive"] as const;
const allowed = new Set<string>(names);
// Only phrases that plausibly name a tool trigger the extra classification call.
const hint = /(?:یاد(?:م|ت|آور)|ریم[ای]ندر|فردا|ساعت|امروز|خبر|قیمت|نرخ|جست|سرچ|آنلاین|بگرد|گوگل|گیت|ریپو|خلاصه|ترجمه|بازنویسی|محاسبه|ایمیل|تسک|وظیفه|ایده|خرج|هزینه|صبح.نامه|شهر\s*من|شهرم|شهر\s*صبح.نامه|آب\s*و\s*هوا|طلا|سکه|دلار|یورو|بورس|مسکن|بیت|نتیجه|امتیاز|برنده|رئیس|چه\s*کسی|جدید|تازه|آخرین|مدل|نسخه|محصول|عرضه|رونمایی|چطوره|remind|tomorrow|search|latest|news|price|weather|today|current|new|recent|model|who\s+(?:won|is)|github|summari[sz]e|translate|rewrite|calculate|email|task|expense|shopping|briefing|\/city|رسید|فاکتور|جوک|داستان|قصه|فال|طالع|معما|چیستان|روست|فایل|یادداشت|پیدا\s*کن|قیمت.گذاری)/iu;
/** One shared deadline for both attempts: classification must never stall a reply. */
export const CLASSIFY_DEADLINE_MS = 2000;
export const needsClassifier = (input: string) => hint.test(input);

/** Clearly personal or opinion chat that names no tool: skip the extra model call. */
export const isCasualChat = (input: string) =>
  /(?:^|\s)(?:حالم|دلم|اعصابم)(?=\s|[،.!؟?:؛]|$)|(?:خسته\s*ام|خسته‌ام|خستم|نگرانم|غمگینم|تنهام|بی\s*حالم|حوصله‌?ام\s*سر\s*رفته)|(?:نظرت\s*چیه|به\s*نظرت\s*چیه)/u.test(input);

const INSTRUCTION = "Classify the user's CURRENT instruction, not quoted text or examples. Users type fast and may misspell, transliterate or mix Persian and English; infer the intended action generously from meaning, not spelling. For example ریمایندر / ریمایندر / ریمندر and ادم بنداز / یادم بنداز all mean remind; a request to set an appointment, wake-up or reminder is remind even if the wording is casual or misspelled. Prefer the matching action tool over chat whenever the user asks to do something; use chat only for questions, discussion or content requests. chat for general questions or discussion ABOUT capabilities. remind only for actual scheduling requests; missing time must be clarified. tasks only for explicit request to APPEND new tasks, never replace existing tasks. expenses only for explicit recording/reporting of spending, never prices or hypothetical examples. shopping only for an actual shopping list request. briefing only for opting in/out of the morning digest or checking its state. repo only for GitHub repository audit with a valid github.com/owner/repo link. web for current external information: live prices, news, weather, scores, who/what is latest, or any explicit online search request. archive only when the user asks to find a file, note, message, voice or saved record they already sent to the bot; never for live web prices or news. receipt when the user wants to record a receipt/invoice/bill as an expense. joke, story, horoscope, trivia (riddle) and roast only when the user asks for that entertainment. Other tools only for direct user-requested transformations. Classify; do not claim execution. Return one tool name.";

function finalize(tool: unknown, input: string, direct: ToolIntent): ToolIntent {
  const t = String(tool || "");
  if (!allowed.has(t)) return direct;
  if (t === "repo" && !/https:\/\/github\.com\/[\w-]+\/[\w.-]+/i.test(input)) return "chat";
  return t as ToolIntent;
}

/** Gemini path: native function calling, then strict-JSON on failure. */
async function classifyGemini(input: string, key: string, model: string, deadline: AbortSignal): Promise<ToolIntent> {
  const direct = inferToolIntent(input);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const base = { systemInstruction: { parts: [{ text: INSTRUCTION }] }, contents: [{ role: "user", parts: [{ text: input.slice(0, 4000) }] }], generationConfig: { temperature: 0, maxOutputTokens: 128 } };
  for (const native of [true, false]) {
    if (deadline.aborted) break;
    try {
      const payload = native ? { ...base, tools: [{ functionDeclarations: [{ name: "select_tool", description: "Select exactly one action category, no execution", parameters: { type: "OBJECT", properties: { tool: { type: "STRING", enum: [...names] } }, required: ["tool"] } }] }], toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["select_tool"] } } } : { ...base, systemInstruction: { parts: [{ text: INSTRUCTION + ' Return JSON only, e.g. {"tool":"chat"}.' }] }, generationConfig: { ...base.generationConfig, responseMimeType: "application/json" } };
      const response = await fetch(url, { method: "POST", headers: { "x-goog-api-key": key, "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: deadline });
      if (!response.ok) continue;
      const parts = (await response.json()).candidates?.[0]?.content?.parts || [];
      const call = parts.find((part: any) => part.functionCall?.name === "select_tool");
      let tool: unknown = call?.functionCall?.args?.tool;
      if (!tool) {
        try { tool = JSON.parse(parts.map((part: any) => part.text || "").join("")).tool; } catch { /* invalid model output */ }
      }
      const verdict = finalize(tool, input, direct);
      if (allowed.has(String(tool || ""))) return verdict;
    } catch { /* Fall back to JSON if native tool calling is unavailable. */ }
  }
  return direct;
}

/** OpenRouter / custom OpenAI-compatible path: one strict-JSON chat completion on the active model. */
async function classifyOpenAiCompat(input: string, key: string, model: string, url: string, deadline: AbortSignal, fetcher: Fetcher): Promise<ToolIntent> {
  const direct = inferToolIntent(input);
  try {
    const r = await fetcher(url, {
      method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: INSTRUCTION + ' Return JSON only, e.g. {"tool":"chat"}.' },
          { role: "user", content: input.slice(0, 4000) },
        ],
        max_tokens: 48,
        temperature: 0,
      }),
      signal: deadline,
      redirect: "error",
    });
    if (!r.ok) return direct;
    const j = await r.json();
    const tool = parseJsonObject<{ tool?: string }>(String(j.choices?.[0]?.message?.content || ""))?.tool;
    return finalize(tool, input, direct);
  } catch {
    return direct;
  }
}

/** Classify only; allowlisted output cannot execute arbitrary tools. Fail closed to chat. */
export async function selectToolIntent(
  input: string,
  cfg: ProviderCfg,
  keys: { gemini: string; openrouter?: string; custom?: string },
  fetcher: Fetcher = fetch,
): Promise<ToolIntent> {
  const direct = inferToolIntent(input);
  // Explanations and how-to questions never need an extra classifier call.
  const howTo = /(?:چطور|چگونه|آموزش|مثال|how\s+to)/iu.test(input);
  if (direct !== "chat" || howTo || !hint.test(input) || isCasualChat(input)) return direct;
  const isGemini = cfg.provider === "gemini";
  const isCustom = cfg.provider === "custom";
  const key = (isGemini ? keys.gemini : isCustom ? keys.custom : keys.openrouter) || "";
  const model = String((isGemini ? cfg.gemini : isCustom ? cfg.custom : cfg.openrouter) || "").trim();
  const customBase = isCustom ? normalizeBaseUrl(cfg.customBaseUrl || "") : null;
  // No key for the ACTIVE provider: no hidden calls to the other provider.
  if (!key || !model || (isCustom && !customBase)) return direct;
  const deadline = AbortSignal.timeout(CLASSIFY_DEADLINE_MS);
  if (isGemini) return classifyGemini(input, key, model, deadline);
  const url = isCustom ? chatCompletionsUrl(customBase!) : "https://openrouter.ai/api/v1/chat/completions";
  return classifyOpenAiCompat(input, key, model, url, deadline, fetcher);
}

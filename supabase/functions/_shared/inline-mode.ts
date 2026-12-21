/** Inline mode («@bot خلاصه …» / «@bot ترجمه …» in any chat). Pure builders. */

export type InlineMode = "summarize" | "translate" | "ask";
export type InlineRequest = { mode: InlineMode; text: string };

/** Telegram's inline query text limit. */
export const INLINE_MAX_QUERY = 256;
export const INLINE_MAX_RESULT = 3900;

/** Parse an inline query into a mode + text. Null when too short to act on. */
export function parseInlineQuery(raw: string): InlineRequest | null {
  const t = String(raw || "").replace(/\s+/g, " ").trim();
  if (!t) return null;
  const summary = /^(?:خلاصه(?:‌|[\s-])?(?:کن|بده)?|summari[sz]e|summary)\s*[:：]?\s+([\s\S]+)$/iu.exec(t);
  if (summary && summary[1].trim().length >= 3) return { mode: "summarize", text: summary[1].trim().slice(0, 2000) };
  const translate = /^(?:ترجمه(?:‌|[\s-])?(?:کن|بده)?|translate)\s*[:：]?\s+([\s\S]+)$/iu.exec(t);
  if (translate && translate[1].trim().length >= 3) return { mode: "translate", text: translate[1].trim().slice(0, 2000) };
  if (t.length < 3) return null;
  return { mode: "ask", text: t.slice(0, 2000) };
}

export function inlinePrompt(mode: InlineMode, text: string): string {
  if (mode === "summarize") {
    return "Summarize the following text concisely in its original language. Plain text only, no Markdown, at most 8 short lines. Text:\n" + text;
  }
  if (mode === "translate") {
    return "Translate the following text naturally and accurately. If it is Persian translate to English, otherwise translate to Persian. Output only the translation as plain text, no Markdown. Text:\n" + text;
  }
  return "Answer the user's question briefly and accurately in the same language as the question. Plain text only, no Markdown.\nQuestion: " + text;
}

export const INLINE_SYSTEM =
  "You are Nexa, a helpful Telegram inline assistant. Reply in the user's language. Plain text only: no Markdown markers, no headings, no code fences. Be brief (under 120 words). Never invent facts, prices or news; if unsure, say so.";

const TITLES: Record<InlineMode, string> = {
  summarize: "📝 خلاصه",
  translate: "🌍 ترجمه",
  ask: "💬 پاسخ نکسا",
};

export const INLINE_GUIDE_TEXT =
  "⌨️ حالت Inline نکسا\n" +
  "توی هر چتی بنویس:\n" +
  "• @نام‌بات خلاصه <متن>\n" +
  "• @نام‌بات ترجمه <متن>\n" +
  "• @نام‌بات <سؤال>\n" +
  "و نتیجه رو همون‌جا بفرست. برای فعال‌شدن، مدیر بات باید حالت Inline رو در BotFather روشن کنه.";

/** One inline article result carrying the finished answer as the sent message. */
export function inlineResult(mode: InlineMode, answer: string, id = "nexa:0") {
  const text = String(answer || "").trim().slice(0, INLINE_MAX_RESULT) || "…";
  return {
    type: "article",
    id: id.slice(0, 64),
    title: `${TITLES[mode]}: ${text.split("\n")[0].slice(0, 40)}`,
    description: text.slice(0, 120),
    input_message_content: { message_text: text },
  };
}

export function inlineGuideResult() {
  return {
    type: "article",
    id: "nexa:guide",
    title: "نکسا — خلاصه و ترجمهٔ درون‌چتی",
    description: "بنویس: خلاصه <متن> یا ترجمه <متن> یا یک سؤال",
    input_message_content: { message_text: INLINE_GUIDE_TEXT },
  };
}

export function inlineErrorResult(message: string) {
  return {
    type: "article",
    id: "nexa:error",
    title: "نکسا",
    description: message.slice(0, 120),
    input_message_content: { message_text: message.slice(0, INLINE_MAX_RESULT) },
  };
}

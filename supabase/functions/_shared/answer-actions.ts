/** Inline "shorter / longer" buttons attached under chat answers. */

export type AnswerMode = "less" | "more";
export type AnswerAction = { mode: AnswerMode; originalUpdate: number };

export const ANSWER_LESS_LABEL = "⚡ کوتاه‌تر";
export const ANSWER_MORE_LABEL = "📚 بیشتر";

/** Inline keyboard for one answer; null when the update id cannot be encoded. */
export function answerKeyboardMarkup(updateId: unknown) {
  const id = Number(updateId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return {
    inline_keyboard: [[
      { text: ANSWER_LESS_LABEL, callback_data: `ans:less:${id}` },
      { text: ANSWER_MORE_LABEL, callback_data: `ans:more:${id}` },
    ]],
  };
}

/** Parse callback data `ans:less:<updateId>` / `ans:more:<updateId>`. */
export function parseAnswerAction(data: unknown): AnswerAction | null {
  const m = /^ans:(less|more):(\d{1,15})$/.exec(String(data || ""));
  if (!m) return null;
  const originalUpdate = Number(m[2]);
  if (!Number.isSafeInteger(originalUpdate) || originalUpdate <= 0) return null;
  return { mode: m[1] as AnswerMode, originalUpdate };
}

/** Prompt that rewrites the previous answer shorter or longer. */
export function answerTransformPrompt(
  mode: AnswerMode,
  question: string,
  answer: string,
): string {
  const q = String(question || "").slice(0, 6000);
  const a = String(answer || "").slice(0, 6000);
  const instruction = mode === "less"
    ? "پاسخ زیر را کوتاه‌تر و جمع‌بندی‌شده‌تر بازنویسی کن. نکته‌ها، عددها و هشدارهای مهم را نگه دار، تکرار و توضیح اضافه را حذف کن. فقط متن نهایی پاسخ را بده، بدون مقدمه یا توضیح دربارهٔ کوتاه‌کردن."
    : "پاسخ زیر را کامل‌تر و مفصل‌تر بازنویسی کن. جزئیات کاربردی، مثال یا نکته‌های تکمیلی را اضافه کن، اما حاشیه نرو و چیزی از خودت نساز. فقط متن نهایی پاسخ را بده، بدون مقدمه یا توضیح دربارهٔ بلندترکردن.";
  return `${instruction}\n\nسؤال کاربر:\n${q}\n\nپاسخ قبلی:\n${a}`;
}

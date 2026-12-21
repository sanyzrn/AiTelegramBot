/** Natural conversation continuation: «بعدی» / «ادامه بده» means continue the previous answer. */

export const CONTINUE_PROMPT =
  "جواب قبلی‌ات را دقیقاً از همون‌جایی که تموم شد ادامه بده؛ از اول شروع نکن، تکرار نکن و فقط ادامه‌اش را بنویس.";

const CONTINUE_RE =
  /^(?:بعدی|بعدیش|ادامه|ادامه\s*بده|بعدی\s*رو\s*بگو|بعدیو\s*بگو|ادامه‌اش\s*رو\s*بگو|continue|next)(?:\s*رو\s*بگو)?[\s.!؟?]*$/iu;

export const isContinueRequest = (text: string) => CONTINUE_RE.test(String(text || "").trim());

/**
 * Replace «بعدی» with a continuation instruction only when the user already has
 * at least one model answer. Any read failure leaves the text unchanged.
 */
export async function continueOrKeep(
  // deno-lint-ignore no-explicit-any
  db: any,
  id: number,
  text: string,
): Promise<string> {
  const t = String(text || "").trim();
  if (!isContinueRequest(t)) return t;
  try {
    const { data, error } = await db.from("telegram_chat_messages")
      .select("id").eq("telegram_user_id", id).eq("role", "model")
      .order("id", { ascending: false }).limit(1);
    if (error || !data?.length) return t;
    return CONTINUE_PROMPT;
  } catch {
    return t;
  }
}

/**
 * Recovery for AI requests that were interrupted after their chat row and quota
 * were already committed. Without this, a worker that dies (isolate shutdown,
 * wall-clock limit, network) leaves the user with permanent silence: the stored
 * user row makes every Telegram re-delivery look like a duplicate, and the
 * duplicate guard used to return without saying anything.
 */
// deno-lint-ignore no-explicit-any
type Db = any;

/**
 * How long an earlier attempt may still be running. The provider call is capped
 * at 90 s and the surrounding work is short, so anything older cannot still be
 * about to answer. Staying silent below this bound is what prevents a second
 * answer for a request that is merely slow.
 */
export const INTERRUPTED_GRACE_MS = 120_000;

export type AttemptState =
  /** Nothing is stored for this update: the earlier attempt cleaned up after itself. */
  | "unknown"
  /** Too young to call dead, or unverifiable: stay silent and never duplicate. */
  | "in-flight"
  /** A model reply follows the stored user row: the request was answered. */
  | "answered"
  /** Old enough to be dead and no reply was ever produced. */
  | "interrupted";

/**
 * Classify the earlier attempt of the same Telegram update. Read errors never
 * produce a verdict of "interrupted": an unverified failure must not be
 * announced, and an unverified success must not be resend.
 *
 * An answer only counts when it follows the stored user row before the user's
 * next message: a reply to a later request says nothing about this one.
 */
export async function classifyAttempt(db: Db, userId: number, update: number, now: number = Date.now()): Promise<AttemptState> {
  const { data: row, error } = await db
    .from("telegram_chat_messages")
    .select("id,created_at")
    .eq("telegram_update_id", update)
    .maybeSingle();
  if (error || !row?.id) return "unknown";
  const age = now - Date.parse(String(row.created_at ?? ""));
  if (!Number.isFinite(age) || age < INTERRUPTED_GRACE_MS) return "in-flight";
  const { data: following, error: followingError } = await db
    .from("telegram_chat_messages")
    .select("id,role")
    .eq("telegram_user_id", userId)
    .gt("id", row.id)
    .order("id", { ascending: true })
    .limit(20);
  if (followingError) return "in-flight";
  return following?.[0]?.role === "model" ? "answered" : "interrupted";
}

/**
 * Hand an interrupted processor request back to the retry keyboard. Only a row
 * that is still `processing` is taken over, so a live attempt that completes
 * first keeps its own outcome.
 */
export async function releaseInterrupted(db: Db, userId: number, update: number): Promise<boolean> {
  const { data, error } = await db
    .from("saeed_ai_retry")
    .update({ status: "failed" })
    .eq("original_update_id", update)
    .eq("telegram_user_id", userId)
    .eq("status", "processing")
    .select("original_update_id");
  return !error && !!data?.length;
}

/**
 * Atomically consume a failed retry row. Two quick taps (or a re-delivered
 * callback) can only produce one claim, so the request is never answered twice.
 */
export async function claimRetry(db: Db, userId: number, chat: number, originalUpdateId: number): Promise<boolean> {
  const { data, error } = await db
    .from("saeed_ai_retry")
    .update({ status: "retrying" })
    .eq("original_update_id", originalUpdateId)
    .eq("telegram_user_id", userId)
    .eq("telegram_chat_id", chat)
    .eq("status", "failed")
    .select("original_update_id");
  return !error && !!data?.length;
}

/** User-facing wording for each recovery outcome. */
export const INTERRUPTED_MESSAGE =
  "⚠️ پردازش این پیام ناتمام موند و جوابی نرسید. دکمهٔ «تلاش مجدد» رو بزن یا پیامت رو دوباره بفرست.";
export const INTERRUPTED_PLAIN_MESSAGE =
  "⚠️ پردازش این پیام ناتمام موند و جوابی نرسید. پیامت رو دوباره بفرست تا از نو پردازش بشه.";
export const ALREADY_HANDLED_MESSAGE =
  "⚠️ این پیام قبلاً دریافت شده. اگه جوابی نگرفتی، دوباره بفرستش.";
export const RETRY_BUSY_MESSAGE =
  "⏳ همین درخواست الان در حال پردازشه؛ صبر کن تا جوابش بیاد.";

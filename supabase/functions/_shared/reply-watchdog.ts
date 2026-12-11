/** Watch accepted AI work without storing message content or retrying actions. */
// deno-lint-ignore no-explicit-any
type Db = any;

const MESSAGE =
  "⚠️ نتونستم رسیدن پاسخ پیام قبلیت رو تأیید کنم. اگر جواب نگرفتی، پیام رو دوباره بفرست. اگه پیامت برای ثبت کاری بود، اول وضعیتش رو بررسی کن.";

export async function watchReply(
  db: Db,
  update: number,
  user: number,
  run: () => Promise<void>,
): Promise<void> {
  let tracked = false;
  try {
    const { error } = await db.from("saeed_ai_pending_reply").upsert({
      telegram_update_id: update,
      telegram_user_id: user,
    }, { onConflict: "telegram_update_id", ignoreDuplicates: true });
    tracked = !error;
    if (error) console.error("REPLY_TRACK_WRITE", error.code);
  } catch {
    console.error("REPLY_TRACK_WRITE");
  }
  // If the worker is terminated, this never settles, and the receipt remains.
  await run();
  if (tracked) await clearReplyWatch(db, update, user);
}

export async function clearReplyWatch(db: Db, update: number, user: number): Promise<void> {
  try {
    const { error } = await db.from("saeed_ai_pending_reply").delete()
      .eq("telegram_update_id", update).eq("telegram_user_id", user);
    if (error) console.error("REPLY_TRACK_CLEAR", error.code);
  } catch {
    console.error("REPLY_TRACK_CLEAR");
  }
}

export async function notifyStaleReplies(
  db: Db,
  canSend: (user: number) => Promise<boolean>,
  send: (user: number, message: string) => Promise<void>,
) {
  const { data, error } = await db.rpc("saeed_ai_take_stale_replies");
  if (error) throw Error("REPLY_WATCH_CLAIM");
  let sent = 0, failed = 0;
  await Promise.all((data || []).map(async (row: { telegram_user_id: number; notify: boolean }) => {
    const user = Number(row.telegram_user_id);
    if (!row.notify || !Number.isSafeInteger(user) || user <= 0) return;
    try {
      if (!await canSend(user)) return;
      await send(user, MESSAGE);
      sent++;
    } catch {
      // Outcome may be ambiguous. Do not resend and risk duplicate notices.
      failed++;
      console.error("REPLY_WATCH_DELIVERY");
    }
  }));
  return { sent, failed };
}

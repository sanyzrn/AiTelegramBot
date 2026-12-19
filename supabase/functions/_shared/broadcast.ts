/** Admin broadcast to every enabled user, built on existing tables only. */

export const MAX_BROADCAST_CHARS = 3900;

/** Clean the admin's message; null when it is empty or too long. */
export function normalizeBroadcastText(raw: string): string | null {
  const text = String(raw ?? "").replace(/\r\n?/g, "\n").trim();
  if (!text || Array.from(text).length > MAX_BROADCAST_CHARS) return null;
  return text;
}

/** Enabled user ids (plus the admin), deduplicated and valid. */
export async function readBroadcastRecipients(
  // deno-lint-ignore no-explicit-any
  db: any,
  adminId: number,
): Promise<number[]> {
  const { data, error } = await db.from("telegram_bot_user_access")
    .select("telegram_user_id,enabled").eq("enabled", true).order("telegram_user_id").limit(1000);
  if (error) throw Error("BROADCAST_READ");
  const ids = new Set<number>();
  if (Number.isSafeInteger(adminId) && adminId > 0) ids.add(adminId);
  for (const row of data || []) {
    const uid = Number((row as { telegram_user_id?: unknown }).telegram_user_id);
    if (Number.isSafeInteger(uid) && uid > 0) ids.add(uid);
  }
  return [...ids].sort((a, b) => a - b);
}

export type BroadcastResult = { total: number; sent: number; failed: number };

/** Send one message to every recipient; failures are counted, never fatal. */
export async function broadcastToUsers(
  recipients: number[],
  text: string,
  deliver: (chatId: number) => Promise<void>,
): Promise<BroadcastResult> {
  let sent = 0, failed = 0;
  // Small batches keep a large broadcast inside the function timeout while
  // Telegram rate limits stay respected.
  for (let start = 0; start < recipients.length; start += 5) {
    const batch = recipients.slice(start, start + 5);
    const results = await Promise.allSettled(batch.map(async (chatId) => {
      try {
        await deliver(chatId);
      } catch (e) {
        console.error("BROADCAST_SEND", chatId, e instanceof Error ? e.message.slice(0, 60) : "UNKNOWN");
        throw e;
      }
    }));
    for (const r of results) {
      if (r.status === "fulfilled") sent++;
      else failed++;
    }
  }
  return { total: recipients.length, sent, failed };
}

/** Nexa saeed-ai-ui transport module: webhook secret, Telegram output and processor forwarding. */
import { ACCESS, BASE, TOKEN, WEBAPP_URL, admin, db, tg } from "./state.ts";
import { checkAccess, type AccessVerdict } from "../../_shared/access.ts";
import { keyboard } from "../../_shared/menu.ts";
import { safeEqual, sendPlain, webhookSecret, type TgUpdate } from "../../_shared/telegram.ts";

let HOOK = "";

export async function hook() {
  if (!HOOK) HOOK = await webhookSecret(TOKEN);
  return HOOK;
}

export const equal = safeEqual;
export { tg };

export function send(chat: number, text: string, page: string | null = null, id: number = chat) {
  return sendPlain(tg, chat, text, page ? { reply_markup: keyboard(page, admin(id), WEBAPP_URL) } : {});
}

/**
 * Hand the update to the processor. A cold start or a transient 5xx used to
 * lose the message for good: Telegram already had its 200 and was never going
 * to resend. One repeat is safe because the processor deduplicates by update
 * id and reports an interrupted attempt instead of dropping it.
 */
export async function forward(update: TgUpdate) {
  let last = "FORWARD";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(BASE + "/functions/v1/saeed-ai-v7", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": await hook(),
        },
        body: JSON.stringify(update),
        signal: AbortSignal.timeout(25000),
      });
      if (r.ok) return;
      last = "FORWARD_" + r.status;
      if (r.status < 500) break;
    } catch {
      last = "FORWARD_TIMEOUT";
    }
  }
  throw Error(last);
}

export function access(id: number, chat: { id?: unknown; type?: string } | undefined): Promise<AccessVerdict> {
  return checkAccess(db, ACCESS, id, chat);
}

/** True when the user has an enabled personal API key. Read errors count as "no key" (limits stay on). */
export async function hasPersonalKey(id: number) {
  const { data, error } = await db.from("telegram_bot_user_api").select("enabled").eq("telegram_user_id", id).maybeSingle();
  return !error && data?.enabled === true;
}

/**
 * Per-minute flood guard (the daily quota alone let one user burst hundreds of
 * requests). Fails open on a database error so a missing RPC never blocks chat.
 */
export async function withinRate(id: number, limit: number) {
  // A user on their own API key pays for their usage: no flood guard (admin-key users keep it).
  if (await hasPersonalKey(id)) return true;
  const { data, error } = await db.rpc("saeed_ai_rate_hit", { p_user_id: id, p_limit: limit });
  if (error) {
    console.error("RATE", error.code);
    return true;
  }
  return data !== false;
}

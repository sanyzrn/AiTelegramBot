/** Nexa saeed-ai-v7 transport module: Telegram output helpers bound to this bot. */
import { TOKEN, WEBAPP_URL, admin, esc, tg } from "./state.ts";
import { keyboard } from "./menu.ts";
import { safeEqual, sendPlain, sendRich, webhookSecret } from "../../_shared/telegram.ts";
import { deliverAnswer, sections } from "../../_shared/delivery.ts";

let HOOK = "";

export async function hook() {
  if (!HOOK) HOOK = await webhookSecret(TOKEN);
  return HOOK;
}

export const equal = safeEqual;
export { tg, sections };

/** Plain text; the reply keyboard of `page` is attached to the last chunk. */
export function send(chat: number, text: string, page: string | null = null, id: number = chat) {
  return sendPlain(tg, chat, text, page ? { reply_markup: keyboard(page, admin(id), WEBAPP_URL) } : {});
}

export async function sendSpoiler(chat: number, q: string, a: string) {
  await sendRich(tg, chat, q);
  await tg("sendMessage", {
    chat_id: chat,
    text: "پاسخ: <tg-spoiler>" + esc(a.slice(0, 3500)) + "</tg-spoiler>",
    parse_mode: "HTML",
  });
}

/** Split fenced code into copyable blocks; prose is rendered from Markdown. */
export function deliver(
  chat: number,
  text: string,
  tool: string,
  prompt: string,
  extra: Record<string, unknown> = {},
) {
  return deliverAnswer(tg, chat, text, tool, prompt, extra);
}

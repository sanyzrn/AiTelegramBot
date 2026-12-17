/** Telegram message reactions (best effort). Only emojis Telegram allows in
 *  ReactionTypeEmoji are used, so setMessageReaction never rejects them. */
import type { Tg } from "./telegram.ts";

export const REACTION_THINKING = "👀";
export const REACTION_ERROR = "🤔";

/** Pick a fitting final reaction for a finished request. */
export function pickReaction(opts: { tool?: string | null; prompt?: string; ok?: boolean } = {}): string {
  if (opts.ok === false) return REACTION_ERROR;
  const tool = String(opts.tool || "chat");
  const prompt = String(opts.prompt || "");
  if (tool === "joke" || tool === "roast") return "🤣";
  if (["story", "horoscope", "trivia"].includes(tool)) return "🤩";
  if (["summarize", "translate", "rewrite", "email", "ideas"].includes(tool)) return "👏";
  if (tool === "web") return "⚡";
  if (["remind", "tasks", "expenses", "shopping", "receipt", "briefing"].includes(tool)) return "👌";
  if (/(?:دوستت\s*دارم|عاشق|قلبم|❤)/iu.test(prompt)) return "🥰";
  if (/(?:ممنون|مرسی|دستت\s*درد\s*نکنه|thanks|thank\s*you)/iu.test(prompt)) return "🤗";
  if (/(?:جوک|لطیفه|بامزه|بخندون)/iu.test(prompt)) return "🤣";
  return "😁";
}

/** Set (or replace) the bot reaction on one message. Never throws. */
export async function react(
  tg: Tg,
  chat: number,
  messageId: number | undefined,
  emoji: string,
): Promise<boolean> {
  if (!Number.isSafeInteger(messageId) || !messageId || !emoji) return false;
  try {
    await tg("setMessageReaction", {
      chat_id: chat,
      message_id: messageId,
      reaction: [{ type: "emoji", emoji }],
      is_big: false,
    });
    return true;
  } catch {
    return false;
  }
}

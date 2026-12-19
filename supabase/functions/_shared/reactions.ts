/** Telegram message reactions (best effort). Only emojis Telegram allows in
 *  ReactionTypeEmoji are used, so setMessageReaction never rejects them.
 *  ☕ and 🌙 are NOT in that list, so morning uses 🤗 and night uses 🌚. */
import type { Tg } from "./telegram.ts";
import { safeTimeZone } from "./timezone.ts";

export const REACTION_THINKING = "👀";
export const REACTION_ERROR = "🤔";

export type ReactionOptions = {
  tool?: string | null;
  prompt?: string;
  ok?: boolean;
  now?: Date;
  timeZone?: string;
};

function localHour(now: Date, tz: string): number {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: safeTimeZone(tz), hour: "2-digit", hourCycle: "h23",
    }).formatToParts(now);
    const h = Number(parts.find((p) => p.type === "hour")?.value ?? "12");
    return ((h % 24) + 24) % 24;
  } catch {
    return 12;
  }
}

/** Pick a fitting final reaction for a finished request. */
export function pickReaction(opts: ReactionOptions = {}): string {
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
  if (/(?:تبریک|جشن|موفق|عالی\s*شد|خبر\s*خوب|برنده|جایزه|تولد|happy|congrat|celebrat|good\s*news)/iu.test(prompt)) return "🎉";
  const hour = localHour(opts.now || new Date(), opts.timeZone || "Asia/Tehran");
  if (hour >= 22 || hour < 5) return "🌚"; // allowed moon emoji; 🌙 is rejected by Telegram
  if (hour >= 5 && hour < 12) return "🤗"; // warm morning greeting; ☕ is rejected by Telegram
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

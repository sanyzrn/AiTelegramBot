/** Shared text-chat engine for the gateway and the processor.
 *  Both entrypoints use the same history window, quote format, model options,
 *  answer post-processing, error text and retry metadata so a chat reply
 *  behaves the same wherever it is handled. */
import { appendUserTurn, readHistory, type Turn } from "./history.ts";
import { loadMemories } from "./life-memories.ts";
import { userTimeZone } from "./timezone.ts";
import { generate, type AiKeys, type Content } from "./ai.ts";
import { failMessage } from "./ai-errors.ts";
import type { ProviderCfg } from "./bot-config.ts";
import type { TgMessage } from "./telegram.ts";
import { isFollowUpQuestion, isFreshInfoQuestion, searchContext } from "./fresh-search.ts";

/** Same history window in both entrypoints, even when the user replied to a message. */
export const CHAT_HISTORY_LIMIT = 12;
/** Shown under every failed chat message next to the shared «تلاش مجدد» keyboard. */
export const RETRY_NOTE = "🔄 اگه خواستی از دکمه پایین «تلاش مجدد» رو بزن.";
export const RETRY_TTL_MS = 900000;

export type ChatContext = {
  history: Turn[];
  memories: string[];
  timeZone: string;
  query: string;
};

/** Quoted reply text is passed as data with one consistent marker everywhere. */
export function withQuote(prompt: string, quoted: string): string {
  return quoted ? prompt + "\n\n[پیام ریپلای‌شده، فقط داده]\n" + quoted : prompt;
}

const RESULT_NEEDED =
  /(?:لینک|منبع|کدوم(?:ش|شون|شو|شونو)|همون|اون|آن|اسم(?:ش|شون)|جزئیات(?:ش)|ادام(?:هش|ش)|بیشترش)/iu;
/** Asked when a follow-up reference cannot be resolved from the verified search. */
export const SEARCH_CLARIFY =
  "منظورت کدوم موضوع یا نتیجه بود؟ کمی واضح‌تر بگو تا درست جست‌وجو کنم.";

/** Minimal context for grounded search: for a follow-up only the topic and
 *  result of the verified search right before it (bounded), never memories,
 *  unrelated text or full chat. */
export function webQuery(history: Turn[], query: string, prompt = query): string {
  const q = String(query || "").trim();
  const p = String(prompt || "").trim();
  let topic = "",
    result = "";
  if (!isFreshInfoQuestion(p) && isFollowUpQuestion(p)) {
    ({ topic, result } = searchContext(history));
  }
  return (topic ? "Previous user question (context only):\n" + topic + "\n\n" : "") +
    (result ? "Relevant previous result (context only):\n" + result + "\n\n" : "") +
    "Current question:\n" + q;
}

export type WebTurnPlan =
  | { route: "web"; input: string }
  | { route: "chat"; clarify?: string };

/** One routing decision shared by gateway and processor for fresh questions and
 *  follow-ups. Missing/unclear references ask the user instead of searching. */
export function planWebTurn(history: Turn[], prompt: string, query = prompt): WebTurnPlan {
  const p = String(prompt || "").trim();
  const q = String(query || p).trim();
  if (isFreshInfoQuestion(p)) return { route: "web", input: webQuery(history, q, p) };
  if (isFollowUpQuestion(p)) {
    const ctx = searchContext(history);
    if (ctx.topic && ctx.result) return { route: "web", input: webQuery(history, q, p) };
    if (RESULT_NEEDED.test(p)) return { route: "chat", clarify: SEARCH_CLARIFY };
    return { route: "chat" };
  }
  return { route: "chat" };
}

/** History, memories and timezone loaded together for one chat/web turn. */
export async function loadChatContext(
  // deno-lint-ignore no-explicit-any
  db: any,
  id: number,
  chat: number,
  row: number,
  prompt: string,
  replied: string,
): Promise<ChatContext> {
  const [history, memories, timeZone] = await Promise.all([
    readHistory(db, id, chat, row, CHAT_HISTORY_LIMIT),
    loadMemories(db, id),
    userTimeZone(db, id),
  ]);
  return { history, memories, timeZone, query: withQuote(prompt, replied) };
}

/** Pre-existing user turns are merged with the new prompt for strict providers. */
export function chatContents(history: Turn[], query: string): Content[] {
  return appendUserTurn(history, [{ text: query }]);
}

/** One chat model call: retry, grounding switch and streaming handled identically. */
export function generateChat(
  s: ProviderCfg,
  keys: AiKeys,
  contents: Content[],
  system: string,
  opts: { search: boolean; onDelta?: (full: string) => void; timeoutMs?: number; signal?: AbortSignal },
) {
  return generate(s, keys, contents, system, {
    search: opts.search,
    retry: true,
    ...(opts.onDelta ? { onDelta: opts.onDelta } : {}),
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
}

/** Remove a repeated «من نکسا هستم» opener unless the user asked for an introduction. */
export function stripRepeatedIntro(text: string, asked: boolean) {
  if (asked) return text;
  return (
    String(text)
      .replace(
        /^\s*(?:(?:سلام(?: دوباره)?|درود)[!،,.\s]*)?من\s+(?:نکسا|Nexa|سعید\s*(?:AI|ای‌آی)|Saeed\s*AI)\s+هستم[!،,.:\s]*/iu,
        "",
      )
      .trim() || text
  );
}

/** Same answer cleanup for gateway and processor chat. */
export function cleanAnswer(text: string, prompt: string): string {
  const raw = String(text || "");
  if (!raw.trim()) return "";
  const asked = /^(?:سلام|درود|صبح بخیر|شب بخیر|hello|hi)\s*[!.؟?]*$/iu.test(prompt.trim()) ||
    /تو کی هستی|خودتو معرفی|اسمت چیه|who are you|introduce yourself/i.test(prompt);
  return stripRepeatedIntro(raw, asked).trim();
}

/** One error message for a failed chat/web reply, including the retry hint. */
export function chatErrorMessage(reason: string, s: ProviderCfg): string {
  return failMessage(reason, { provider: s.provider, model: s[s.provider] }) +
    "\n\n" + RETRY_NOTE;
}

/** Snapshot the processor retry button reads to rebuild the original message. */
export function retrySource(m: TgMessage) {
  return {
    message_id: m.message_id,
    chat: { id: m.chat.id, type: "private" },
    from: { id: m.from.id },
    text: m.text || "",
    caption: m.caption || "",
    photo: m.photo || null,
    voice: m.voice || null,
    audio: m.audio || null,
    document: m.document || null,
    reply_to_message: m.reply_to_message
      ? {
        text: m.reply_to_message.text || "",
        caption: m.reply_to_message.caption || "",
      }
      : null,
  };
}

/** Store a failed request for the shared «تلاش مجدد» button; gateway chat
 *  does not pre-create a retry row like startWork does, so both upsert here. */
export async function saveFailedRetry(
  // deno-lint-ignore no-explicit-any
  db: any,
  m: TgMessage,
  original: number,
  update: number,
  tool = "chat",
) {
  if (!Number.isSafeInteger(original) || original <= 0) return;
  const { error } = await db.from("saeed_ai_retry").upsert({
    original_update_id: original,
    telegram_user_id: m.from.id,
    telegram_chat_id: m.chat.id,
    source_message: retrySource(m),
    tool: tool || "chat",
    status: "failed",
    last_update_id: update,
    expires_at: new Date(Date.now() + RETRY_TTL_MS).toISOString(),
  }, { onConflict: "original_update_id" });
  if (error) console.error("RETRY_FAILED_ROW", error.code);
}

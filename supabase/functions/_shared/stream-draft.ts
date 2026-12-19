/** Progressive Telegram drafts: one message edited in place while the model streams.
 *  All updates are best-effort; failures never block the final answer delivery. */
import { markdownToTelegramHtml, stripMarkdown } from "./format.ts";
import { splitText, TelegramError, type Tg } from "./telegram.ts";

const ASKS_SUMMARY = /(?:خلاصه[‌\s]*(?:اش|ش|اشو|شو|شون)?\s*کن|summari[sz]e|tl;?dr)/i;
const CODE_TOOLS = new Set(["summarize", "translate", "rewrite", "ocr", "transcribe", "email"]);
const PREVIEW_CHARS = 3000;

/** True when normal delivery would be a single formatted text message. */
export function canFinalizeSingle(answer: string, tool: string, prompt: string): boolean {
  const text = String(answer || "");
  if (!text.trim() || text.includes("```") || text.includes("~~~")) return false;
  if (CODE_TOOLS.has(tool) || ASKS_SUMMARY.test(prompt)) return false;
  return splitText(text, 3000).length === 1;
}

export type StreamDraft = {
  /** Feed the accumulated streamed text; updates are throttled and serialized. */
  push(full: string): void;
  /** Replace the draft with the final formatted answer (optional reply markup). */
  finalize(answer: string, extra?: Record<string, unknown>): Promise<boolean>;
  /** Delete an unfinished draft; safe to call at any time. */
  discard(): Promise<void>;
};

function previewMarkdown(text: string): string {
  const chars = Array.from(text);
  return chars.length > PREVIEW_CHARS ? chars.slice(0, PREVIEW_CHARS).join("") + "\n…" : text;
}

export function createStreamDraft(
  tg: Tg,
  chat: number,
  opts: { minIntervalMs?: number; minChars?: number } = {},
): StreamDraft {
  const interval = opts.minIntervalMs ?? 900;
  const minChars = opts.minChars ?? 10;
  let latest = "",
    shown = "",
    messageId: number | undefined;
  let closed = false,
    failed = false,
    sending = false,
    lastSent = 0;
  let chain: Promise<void> = Promise.resolve();

  const write = async (
    markdown: string,
    method: "sendMessage" | "editMessageText",
    extra: Record<string, unknown> = {},
  ): Promise<boolean> => {
    const payload = (text: string, html: boolean) => ({
      chat_id: chat,
      ...(method === "editMessageText" ? { message_id: messageId } : {}),
      text,
      ...(html ? { parse_mode: "HTML" } : {}),
      link_preview_options: { is_disabled: true },
      ...extra,
    });
    try {
      const r = await tg(method, payload(markdownToTelegramHtml(markdown), true));
      if (method === "sendMessage" && typeof r?.message_id === "number") messageId = r.message_id;
      return true;
    } catch (e) {
      if (e instanceof TelegramError && /not modified/i.test(e.description)) return true;
      try {
        const r = await tg(method, payload(stripMarkdown(markdown), false));
        if (method === "sendMessage" && typeof r?.message_id === "number") messageId = r.message_id;
        return true;
      } catch {
        return false;
      }
    }
  };

  const run = (task: () => Promise<void>) => {
    chain = chain.then(task).catch(() => {});
  };

  const tick = () => {
    if (closed || failed || sending) return;
    const text = latest.trim();
    if (!text || text === shown) return;
    if (!messageId) {
      if (Array.from(text).length < minChars) return;
      sending = true;
      shown = text;
      run(async () => {
        const ok = await write(previewMarkdown(text), "sendMessage");
        sending = false;
        if (!ok || !messageId) {
          failed = true;
          return;
        }
        lastSent = Date.now();
        tick();
      });
      return;
    }
    const now = Date.now();
    if (now - lastSent < interval) return;
    shown = text;
    lastSent = now;
    run(async () => {
      if (!(await write(previewMarkdown(text), "editMessageText"))) failed = true;
    });
  };

  return {
    push(full: string) {
      if (closed) return;
      latest = String(full || "");
      tick();
    },
    async finalize(answer: string, extra: Record<string, unknown> = {}) {
      if (closed) return false;
      closed = true;
      await chain;
      if (failed || !messageId) return false;
      const ok = await write(answer, "editMessageText", extra);
      // A consumed draft must never be deleted by a later discard()/catch.
      if (ok) messageId = undefined;
      return ok;
    },
    async discard() {
      closed = true;
      await chain;
      if (!messageId) return;
      const id = messageId;
      messageId = undefined;
      try {
        await tg("deleteMessage", { chat_id: chat, message_id: id });
      } catch { /* already deleted or too old */ }
    },
  };
}

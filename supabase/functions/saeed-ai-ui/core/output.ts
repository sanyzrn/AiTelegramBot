/** Nexa saeed-ai-ui output module: shared answer post-processing and delivery. */
import { tg } from "./transport.ts";
import { escapeHtml } from "../../_shared/format.ts";
import { deliverAnswer } from "../../_shared/delivery.ts";
import { stripRepeatedIntro } from "../../_shared/chat-engine.ts";

export const esc = escapeHtml;
export { stripRepeatedIntro };

/** Deliver a chat/web answer through the shared delivery module. */
export function deliver(
  chat: number,
  answer: string,
  tool: string,
  prompt: string,
  extra: Record<string, unknown> = {},
) {
  return deliverAnswer(tg, chat, answer, tool, prompt, extra);
}

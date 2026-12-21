/** Pure gateway routing: which Telegram messages must reach the processor. */
import { TOOLS, allButtons } from "./menu.ts";
import { isLifeCommand, REMEMBER_THIS, REPLY_TRANSLATE } from "./life-commands.ts";
import { detectFunGame } from "./fun.ts";
import { isVideoDownloadRequest } from "./video-link.ts";
import { parseNaturalReminder } from "./natural-reminder.ts";

/** Every reply-keyboard button is processor-owned. */
export const MENUS = new Set(allButtons());

/** Every processor-side pending_tool (all tools except plain chat and online search). */
export const FORWARD_TOOLS = new Set([
  ...Object.keys(TOOLS).filter((k) => k !== "chat" && k !== "web"),
  "inbox_edit", "memory_edit",
]);

type Msg = {
  text?: string;
  document?: unknown;
  photo?: unknown;
  voice?: unknown;
  audio?: unknown;
  forward_origin?: unknown;
  forward_date?: unknown;
  forward_from?: unknown;
  reply_to_message?: { voice?: unknown; audio?: unknown; photo?: unknown; document?: unknown; text?: string; caption?: string } | null;
};

/** Decisions that need no database: media, commands, buttons and typed life commands. */
export function mustForward(m: Msg): boolean {
  const text = (m.text || "").trim();
  // Reply transformations must reach the processor with original voice metadata.
  if (m.reply_to_message?.voice || m.reply_to_message?.audio) return true;
  // «ثبتش کن» / «متنش رو بنویس» as a reply to a photo or file acts on that file.
  if (m.reply_to_message?.photo || m.reply_to_message?.document) return true;
  // Forwarded messages are candidates for the inbox draft flow.
  if (m.forward_origin || m.forward_date || m.forward_from) return true;
  if (MENUS.has(text) || text.startsWith("/")) return true;
  if (m.document || m.photo || m.voice || m.audio) return true;
  if (isLifeCommand(text)) return true;
  // «هر پنجشنبه ساعت ۹ …» / «هر روز ۸ صبح …» are parsed without an AI call.
  if (parseNaturalReminder(text)) return true;
  if (detectFunGame(text)) return true;
  // Supported YouTube / TikTok / Instagram links are downloaded by the processor.
  if (isVideoDownloadRequest(text)) return true;
  if (REPLY_TRANSLATE.test(text) && (m.reply_to_message?.text || m.reply_to_message?.caption)) return true;
  if (REMEMBER_THIS.test(text) && (m.reply_to_message?.text || m.reply_to_message?.caption)) return true;
  return false;
}

export const forwardsPendingTool = (tool: unknown) => typeof tool === "string" && FORWARD_TOOLS.has(tool);

/** Shared answer formatting/delivery for both entrypoints: fenced code becomes
 *  copyable <pre> blocks and the rest is rendered from Markdown. */
import { escapeHtml } from "./format.ts";
import { sendRich, type Tg } from "./telegram.ts";

/** Only an explicit summary command turns prose into a copyable block. */
const ASKS_SUMMARY =
  /(?:خلاصه[‌\s]*(?:اش|ش|اشو|شو|شون)?\s*کن|summari[sz]e|tl;?dr)/i;
/** Explicit «copyable» request: the whole answer becomes one copyable block. */
const ASKS_COPY =
  /(?:قابل\s*کپی|کپی\s*(?:کن|بشه|پذیر|خوب)|برای\s*کپی|کپی\s*می‌?خوام|copyable|copy\s+(?:it|this|ready))/iu;
const CODE_TOOLS = new Set([
  "summarize",
  "translate",
  "rewrite",
  "ocr",
  "transcribe",
  "email",
]);

export type AnswerSection = [type: "text" | "code", body: string, lang: string];

/** Split fenced code (``` or ~~~) into copyable blocks; prose is Markdown. */
export function sections(text: string, tool: string, prompt: string): AnswerSection[] {
  const parts: AnswerSection[] = [],
    rx = /(?:```|~~~)([A-Za-z0-9_+#-]*)[ \t]*\r?\n([\s\S]*?)\r?\n?(?:```|~~~)/g;
  let end = 0,
    m;
  while ((m = rx.exec(text)) && parts.length < 30) {
    if (text.slice(end, m.index).trim())
      parts.push(["text", text.slice(end, m.index).trim(), ""]);
    if (m[2].trim()) parts.push(["code", m[2].trim(), m[1]]);
    end = rx.lastIndex;
  }
  if (parts.length) {
    if (text.slice(end).trim())
      parts.push(["text", text.slice(end).trim(), ""]);
  } else if (CODE_TOOLS.has(tool) || ASKS_SUMMARY.test(prompt)) {
    const ls = text.split("\n"),
      i =
        tool === "summarize" || ASKS_SUMMARY.test(prompt)
          ? ls.findIndex((x: string) => /^\s*(?:[-*•]|\d+[.)])\s+/.test(x))
          : -1;
    if (i > 0) {
      parts.push(["text", ls.slice(0, i).join("\n").trim(), ""]);
      parts.push(["code", ls.slice(i).join("\n").trim(), ""]);
    } else parts.push(["code", text.trim(), ""]);
  } else if (ASKS_COPY.test(prompt) && text.trim()) {
    parts.push(["code", text.trim(), ""]);
  } else parts.push(["text", text, ""]);
  return parts;
}

/** Deliver one finished answer exactly the same way from gateway or processor. */
export async function deliverAnswer(
  tg: Tg,
  chat: number,
  text: string,
  tool: string,
  prompt: string,
  extra: Record<string, unknown> = {},
) {
  const parts = sections(text, tool, prompt);
  for (let p = 0; p < parts.length; p++) {
    const [type, body, language] = parts[p];
    const lastSection = p === parts.length - 1;
    if (type !== "code") {
      await sendRich(tg, chat, body, lastSection ? extra : {});
      continue;
    }
    const chars = Array.from(String(body)),
      lang = /^[\w+#-]{1,25}$/.test(language) ? language.toLowerCase() : "";
    for (let i = 0; i < chars.length; i += 2500) {
      const data = escapeHtml(chars.slice(i, i + 2500).join("")),
        block = lang
          ? `<pre><code class="language-${escapeHtml(lang)}">${data}</code></pre>`
          : `<pre>${data}</pre>`;
      const lastChunk = lastSection && i + 2500 >= chars.length;
      await tg("sendMessage", {
        chat_id: chat,
        parse_mode: "HTML",
        text: block,
        ...(lastChunk ? extra : {}),
      });
    }
  }
}

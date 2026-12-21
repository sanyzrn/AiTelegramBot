/** Gemini / OpenRouter / custom OpenAI-compatible request adapter shared by gateway, processor and dispatcher.
 *  The ACTIVE provider from telegram_bot_config is the only authority: no
 *  request is ever silently rerouted to the other provider. */
import { extractSources, formatSources, pickSearchModel } from "./web-search.ts";
import type { ProviderCfg } from "./bot-config.ts";
import { chatCompletionsUrl, normalizeBaseUrl } from "./openai-compat.ts";
import type { Fetcher } from "./telegram.ts";

export type Part = { text?: string; inlineData?: { mimeType: string; data: string } };
export type Content = { role: string; parts: Part[] };
export type AiKeys = { gemini: string; openrouter?: string; custom?: string };
export type AiResult = {
  text: string;
  usage: { input?: number | null; output?: number | null };
  model: string;
  provider: "gemini" | "openrouter" | "custom";
  sources: number;
};
export type GenerateOptions = {
  search?: boolean;
  maxTokens?: number;
  timeoutMs?: number;
  fetcher?: Fetcher;
  retry?: boolean;
  /** When set (and search is off), answer text streams live and this gets the accumulated text. */
  onDelta?: (full: string) => void;
  /** External cancellation (for example a newer inline query or a hard deadline). */
  signal?: AbortSignal;
};

/** Request abort signal: provider timeout combined with an optional caller signal. */
function requestSignal(opts: GenerateOptions): AbortSignal {
  const timeout = AbortSignal.timeout(opts.timeoutMs || 90000);
  if (!opts.signal) return timeout;
  return typeof AbortSignal.any === "function" ? AbortSignal.any([timeout, opts.signal]) : opts.signal;
}

/** Audio container mapping for OpenRouter input_audio parts. */
function audioFormat(mime: string): string {
  const m = String(mime || "").toLowerCase();
  if (m.includes("ogg") || m.includes("opus")) return "ogg";
  if (m.includes("wav")) return "wav";
  return "mp3";
}

/** Which input modalities the outgoing content actually carries. */
function contentModalities(contents: Content[]): Set<string> {
  const kinds = new Set<string>();
  for (const c of contents)
    for (const p of c.parts) {
      const m = p.inlineData?.mimeType || "";
      if (!m) continue;
      if (m.startsWith("image/")) kinds.add("image");
      else if (m.startsWith("audio/")) kinds.add("audio");
      else if (m === "application/pdf") kinds.add("pdf");
    }
  return kinds;
}

function toOpenRouterMediaPart(inline: { mimeType: string; data: string }): Record<string, unknown> {
  const mime = inline.mimeType;
  if (mime.startsWith("image/"))
    return { type: "image_url", image_url: { url: `data:${mime};base64,${inline.data}` } };
  if (mime.startsWith("audio/"))
    return { type: "input_audio", input_audio: { data: inline.data, format: audioFormat(mime) } };
  if (mime === "application/pdf")
    return { type: "file", file: { filename: "document.pdf", file_data: `data:application/pdf;base64,${inline.data}` } };
  throw Error("AI_MEDIA_" + mime);
}

/** Classify provider-side 400s into precise, graceful modality errors. */
async function classifyBadRequest(r: Response, kinds: Set<string>): Promise<Error> {
  let detail = "";
  try {
    const j = await r.json();
    detail = String(j?.error?.message || j?.message || "");
  } catch { /* non-JSON body */ }
  if (/(?:audio|voice|speech|transcri)/i.test(detail) && kinds.has("audio")) return Error("AI_AUDIO_FAILED");
  if (/(?:image|vision|multimodal|photo)/i.test(detail) && kinds.has("image")) return Error("AI_IMAGE_FAILED");
  if (/(?:pdf|file|document)/i.test(detail) && kinds.has("pdf")) return Error("AI_PDF_FAILED");
  return Error("AI_400");
}

/**
 * `search` enables Google Search grounding (Gemini only). When the model
 * actually grounded its answer the verified source links are appended, so
 * live answers are never presented without their provenance.
 *
 * `retry` repeats a request the provider never accepted (429 and 5xx) exactly
 * once. Those responses are not billed and carry no partial answer, so the
 * repeat cannot duplicate work; every other failure is final.
 */
export async function generate(
  cfg: ProviderCfg,
  keys: AiKeys,
  contents: Content[],
  system: string,
  opts: GenerateOptions = {},
): Promise<AiResult> {
  // Live streaming for plain text chat (never for grounded search). If the
  // stream cannot start, fall through to the reliable non-streaming path.
  const onDelta = opts.onDelta;
  if (onDelta && !opts.search) {
    let emitted = false;
    const emit = (full: string) => {
      emitted = true;
      onDelta(full);
    };
    for (let attempt = 0; ; attempt++) {
      try {
        return await requestStream(cfg, keys, contents, system, { ...opts, onDelta: emit });
      } catch (e) {
        const code = e instanceof Error ? e.message : "";
        if (emitted) throw e;
        if (attempt < 1 && /^AI_(?:429|5\d\d)$/.test(code)) {
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
        break;
      }
    }
  }
  if (!opts.retry) return request(cfg, keys, contents, system, opts);
  for (let attempt = 0; ; attempt++) {
    try {
      return await request(cfg, keys, contents, system, opts);
    } catch (e) {
      const code = e instanceof Error ? e.message : "";
      if (attempt >= 1 || !/^AI_(?:429|5\d\d)$/.test(code)) throw e;
      await new Promise((r) => setTimeout(r, 800));
    }
  }
}

async function request(
  cfg: ProviderCfg,
  keys: AiKeys,
  contents: Content[],
  system: string,
  opts: GenerateOptions = {},
): Promise<AiResult> {
  const fetcher = opts.fetcher || fetch;
  if (cfg.provider === "gemini") {
    if (!keys.gemini) throw Error("AI_KEY_GEMINI");
    const useSearch = !!opts.search;
    const model = useSearch ? pickSearchModel(cfg.search || cfg.gemini) : cfg.gemini;
    const body: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: system }] },
      contents,
      generationConfig: {
        maxOutputTokens: opts.maxTokens || 8192,
        // Thinking tokens must not swallow the visible answer of grounded calls.
        ...(useSearch ? { thinkingConfig: { thinkingLevel: "minimal" } } : {}),
      },
    };
    if (useSearch) body.tools = [{ google_search: {} }];
    const r = await fetcher(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: { "x-goog-api-key": keys.gemini, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: requestSignal(opts),
      },
    );
    if (!r.ok) throw Error("AI_" + r.status);
    const j = await r.json();
    const c = j.candidates?.[0];
    let text = (c?.content?.parts || [])
      .filter((x: { thought?: boolean }) => !x.thought)
      .map((x: { text?: string }) => x.text || "")
      .join("\n")
      .trim();
    const sources = useSearch ? extractSources(c?.groundingMetadata || j.groundingMetadata) : [];
    if (text && sources.length) text += formatSources(sources);
    return {
      text,
      usage: { input: j.usageMetadata?.promptTokenCount, output: j.usageMetadata?.candidatesTokenCount },
      model,
      provider: "gemini",
      sources: sources.length,
    };
  }
  // OpenRouter / custom OpenAI-compatible: the active chat model receives every
  // content type it supports, converted to the standard multimodal parts.
  // No fallback to another provider, ever.
  const custom = cfg.provider === "custom";
  const apiKey = custom ? keys.custom : keys.openrouter;
  const endpoint = custom
    ? (() => {
        const base = normalizeBaseUrl(cfg.customBaseUrl || "");
        return base ? chatCompletionsUrl(base) : "";
      })()
    : "https://openrouter.ai/api/v1/chat/completions";
  const model = custom ? String(cfg.custom || "").trim() : cfg.openrouter;
  if (!apiKey) throw Error(custom ? "AI_KEY_CUSTOM" : "AI_KEY_OPENROUTER");
  if (!endpoint || !model) throw Error("AI_CUSTOM_CONFIG");
  const kinds = contentModalities(contents);
  const messages = [
    { role: "system", content: system },
    ...contents.map((x) => {
      const txt = x.parts.filter((a) => a.text).map((a) => a.text).join("\n");
      const mediaParts = x.parts
        .filter((a) => a.inlineData)
        .map((a) => toOpenRouterMediaPart(a.inlineData!));
      return {
        role: x.role === "model" ? "assistant" : "user",
        content: mediaParts.length
          ? [{ type: "text", text: txt || " " }, ...mediaParts]
          : txt,
      };
    }),
  ];
  const headers: Record<string, string> = { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" };
  // OpenRouter uses the title for app attribution and rate-limit standing; a
  // generic OpenAI-compatible server gets only the standard headers.
  if (!custom) headers["X-Title"] = "Nexa";
  const r = await fetcher(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({ model, messages, max_tokens: Math.min(opts.maxTokens || 4096, 4096) }),
    signal: requestSignal(opts),
    // A user-supplied host must not bounce the request (and key) to another address.
    ...(custom ? { redirect: "error" as const } : {}),
  });
  if (r.status === 400) throw await classifyBadRequest(r, kinds);
  if (r.status === 401 || r.status === 403 || r.status === 404 || r.status === 429) throw Error("AI_" + r.status);
  if (!r.ok) throw Error("AI_" + r.status);
  const j = await r.json();
  return {
    text: typeof j.choices?.[0]?.message?.content === "string" ? j.choices[0].message.content.trim() : "",
    usage: { input: j.usage?.prompt_tokens, output: j.usage?.completion_tokens },
    model,
    provider: custom ? "custom" : "openrouter",
    sources: 0,
  };
}

/** Read a Server-Sent Events body line by line and pass each `data:` payload. */
async function eachSseData(r: Response, handle: (data: string) => void): Promise<void> {
  const reader = r.body?.getReader();
  if (!reader) throw Error("AI_STREAM_BODY");
  const decoder = new TextDecoder();
  let buffer = "";
  const flush = (line: string) => {
    const clean = line.replace(/\r$/, "");
    if (clean.startsWith("data:")) handle(clean.slice(5).trimStart());
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (let idx = buffer.indexOf("\n"); idx >= 0; idx = buffer.indexOf("\n")) {
        flush(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) flush(buffer);
  } finally {
    try { reader.releaseLock(); } catch { /* already closed */ }
  }
}

async function streamGemini(
  cfg: ProviderCfg,
  keys: AiKeys,
  contents: Content[],
  system: string,
  opts: GenerateOptions,
): Promise<AiResult> {
  if (!keys.gemini) throw Error("AI_KEY_GEMINI");
  const model = cfg.gemini;
  const fetcher = opts.fetcher || fetch;
  const r = await fetcher(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
    {
      method: "POST",
      headers: { "x-goog-api-key": keys.gemini, "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents,
        generationConfig: { maxOutputTokens: opts.maxTokens || 8192 },
      }),
      signal: requestSignal(opts),
    },
  );
  if (!r.ok) throw Error("AI_" + r.status);
  if (!(r.headers.get("content-type") || "").includes("text/event-stream")) {
    const j = await r.json();
    const c = j.candidates?.[0];
    const text = (c?.content?.parts || [])
      .filter((x: { thought?: boolean }) => !x.thought)
      .map((x: { text?: string }) => x.text || "")
      .join("\n")
      .trim();
    return {
      text,
      usage: { input: j.usageMetadata?.promptTokenCount, output: j.usageMetadata?.candidatesTokenCount },
      model,
      provider: "gemini",
      sources: 0,
    };
  }
  let text = "";
  let usage: { input?: number | null; output?: number | null } = {};
  type Chunk = {
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
  };
  await eachSseData(r, (data) => {
    if (!data || data === "[DONE]") return;
    let j: Chunk;
    try { j = JSON.parse(data) as Chunk; } catch { return; }
    if (j.usageMetadata) {
      usage = { input: j.usageMetadata.promptTokenCount, output: j.usageMetadata.candidatesTokenCount };
    }
    const c = j.candidates?.[0];
    const piece = (c?.content?.parts || [])
      .filter((x) => !x.thought)
      .map((x) => x.text || "")
      .join("");
    if (piece) {
      text += piece;
      opts.onDelta?.(text);
    }
  });
  return { text: text.trim(), usage, model, provider: "gemini", sources: 0 };
}

async function streamOpenAiCompat(
  cfg: ProviderCfg,
  keys: AiKeys,
  contents: Content[],
  system: string,
  opts: GenerateOptions,
): Promise<AiResult> {
  const custom = cfg.provider === "custom";
  const apiKey = custom ? keys.custom : keys.openrouter;
  const endpoint = custom
    ? (() => {
        const base = normalizeBaseUrl(cfg.customBaseUrl || "");
        return base ? chatCompletionsUrl(base) : "";
      })()
    : "https://openrouter.ai/api/v1/chat/completions";
  const model = custom ? String(cfg.custom || "").trim() : cfg.openrouter;
  if (!apiKey) throw Error(custom ? "AI_KEY_CUSTOM" : "AI_KEY_OPENROUTER");
  if (!endpoint || !model) throw Error("AI_CUSTOM_CONFIG");
  const kinds = contentModalities(contents);
  const messages = [
    { role: "system", content: system },
    ...contents.map((x) => {
      const txt = x.parts.filter((a) => a.text).map((a) => a.text).join("\n");
      const mediaParts = x.parts
        .filter((a) => a.inlineData)
        .map((a) => toOpenRouterMediaPart(a.inlineData!));
      return {
        role: x.role === "model" ? "assistant" : "user",
        content: mediaParts.length ? [{ type: "text", text: txt || " " }, ...mediaParts] : txt,
      };
    }),
  ];
  const headers: Record<string, string> = { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" };
  if (!custom) headers["X-Title"] = "Nexa";
  const fetcher = opts.fetcher || fetch;
  const r = await fetcher(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      messages,
      max_tokens: Math.min(opts.maxTokens || 4096, 4096),
      stream: true,
      stream_options: { include_usage: true },
    }),
    signal: requestSignal(opts),
    ...(custom ? { redirect: "error" as const } : {}),
  });
  if (r.status === 400) throw await classifyBadRequest(r, kinds);
  if (!r.ok) throw Error("AI_" + r.status);
  const provider = custom ? "custom" as const : "openrouter" as const;
  if (!(r.headers.get("content-type") || "").includes("text/event-stream")) {
    const j = await r.json();
    return {
      text: typeof j.choices?.[0]?.message?.content === "string" ? j.choices[0].message.content.trim() : "",
      usage: { input: j.usage?.prompt_tokens, output: j.usage?.completion_tokens },
      model,
      provider,
      sources: 0,
    };
  }
  let text = "";
  let usage: { input?: number | null; output?: number | null } = {};
  type Chunk = {
    choices?: Array<{ delta?: { content?: unknown } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  await eachSseData(r, (data) => {
    if (!data || data === "[DONE]") return;
    let j: Chunk;
    try { j = JSON.parse(data) as Chunk; } catch { return; }
    const delta = j.choices?.[0]?.delta?.content;
    const piece = typeof delta === "string"
      ? delta
      : Array.isArray(delta)
        ? delta.map((part: unknown) => typeof part === "string" ? part : (part as { text?: string })?.text || "").join("")
        : "";
    if (piece) {
      text += piece;
      opts.onDelta?.(text);
    }
    if (j.usage) usage = { input: j.usage.prompt_tokens, output: j.usage.completion_tokens };
  });
  return { text: text.trim(), usage, model, provider, sources: 0 };
}

function requestStream(
  cfg: ProviderCfg,
  keys: AiKeys,
  contents: Content[],
  system: string,
  opts: GenerateOptions,
): Promise<AiResult> {
  return cfg.provider === "gemini"
    ? streamGemini(cfg, keys, contents, system, opts)
    : streamOpenAiCompat(cfg, keys, contents, system, opts);
}

/** Strict-JSON helper for small extraction prompts (reminders, tasks, receipts). */
export function parseJsonObject<T = Record<string, unknown>>(text: string): T | null {
  const src = text || "";
  const m = /\{[\s\S]*\}/.exec(src);
  if (m) {
    try {
      return JSON.parse(m[0]) as T;
    } catch { /* fall through to balanced extraction */ }
  }
  // Fall back to the first complete balanced object (ignores braces in prose or strings).
  for (let start = src.indexOf("{"); start >= 0; start = src.indexOf("{", start + 1)) {
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < src.length; i++) {
      const ch = src[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) {
        try {
          return JSON.parse(src.slice(start, i + 1)) as T;
        } catch {
          break;
        }
      }
    }
  }
  return null;
}

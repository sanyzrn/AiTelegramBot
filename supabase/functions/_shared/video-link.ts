/** Video-link downloads (YouTube, TikTok, Instagram): parsing, limits and user-facing texts. Pure, no I/O. */
import { faDigits } from "./format.ts";

export type VideoMode = "video" | "audio";
export type VideoPlatform = "youtube" | "tiktok" | "instagram";
export type VideoRequest = { url: string; platform: VideoPlatform; mode: VideoMode };
export type VideoMeta = {
  title?: string;
  artist?: string;
  duration?: number;
  width?: number;
  height?: number;
  quality?: string;
};

/** Telegram's cloud Bot API rejects uploads above 50 MB. Keep a safety margin for multipart overhead. */
export const TELEGRAM_UPLOAD_LIMIT_MB = 50;
export const VIDEO_MAX_BYTES = 47 * 1024 * 1024;
/** Timeouts fit a free-plan Edge Function background task (about 150 s in total). */
export const VIDEO_FETCH_TIMEOUT_MS = 80000;
export const VIDEO_UPLOAD_TIMEOUT_MS = 50000;

const TRAILING = /[.,;:!?،؛؟)\]}>"'»«]+$/u;
const URL_IN_TEXT = /https?:\/\/[^\s<>"'`]+/giu;
const BARE_URL =
  /(^|[^\w@./-])((?:[a-z0-9-]+\.)*(?:youtube\.com|youtu\.be|tiktok\.com|instagram\.com|instagr\.am)\/[^\s<>"'`]+)/giu;

/** Only download requests: an action word (or quality word) next to the link, or the bare link itself. */
const DOWNLOAD_WORDS =
  /دانلود|down(?:load)?\b|\bdl\b|بگیر|بده|بفرست|بیار|سیو|ذخیره|save|برام|لطفا|لطفاً|فقط\s*(?:صدا|صوت|آهنگ|آواز|موزیک)|\bmp3\b|\baudio\b|\bonly\b/iu;
const AUDIO_ONLY =
  /فقط\s*(?:صدا|صوت|آهنگ|آواز|موزیک)|(?:صدا|صوت|آهنگ|آواز|موزیک)(?:ش|شو|یش)?\s*(?:رو|را)?\s*(?:بده|بفرست|بگیر|بیار|دانلود)|\bmp3\b|\baudio\b|\bonly\s+(?:sound|audio)\b/iu;
/** «توضیح بده» / «خلاصه کن» carry «بده»/«کن» too; they are questions, not download orders. */
const EXPLAIN_OR_REWRITE = /خلاصه|ترجمه|توضیح|شرح|بازنویسی|معنی|نقد|summari[sz]e|translate|explain|rewrite/iu;
const EXPLICIT_DOWNLOAD = /دانلود|download|\bdl\b|\bsave\b|سیو|ذخیره/iu;

/** Platform of a supported video URL, or null for anything else. */
export function videoPlatform(raw: string): VideoPlatform | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.toLowerCase();
  if (host === "youtu.be") return u.pathname.length > 1 ? "youtube" : null;
  if (host === "youtube.com" || host.endsWith(".youtube.com")) {
    return /^\/(?:watch|shorts|live|embed)\b/.test(u.pathname) ? "youtube" : null;
  }
  if (host === "youtube-nocookie.com" || host.endsWith(".youtube-nocookie.com")) {
    return /^\/embed\b/.test(u.pathname) ? "youtube" : null;
  }
  if (host === "tiktok.com" || host.endsWith(".tiktok.com")) {
    return u.pathname.length > 1 ? "tiktok" : null;
  }
  if (host === "instagram.com" || host.endsWith(".instagram.com") || host === "instagr.am" || host.endsWith(".instagr.am")) {
    return /^\/(?:reels?|p|tv)\/[^/]+/.test(u.pathname) ? "instagram" : null;
  }
  return null;
}

/** Adds https:// to supported links typed without a scheme so «youtu.be/…» also works. */
function normalizeLinks(text: string): string {
  return String(text || "").replace(BARE_URL, (_match: string, prefix: string, link: string) => prefix + "https://" + link);
}

/** Every supported video URL in the text, in order, without trailing punctuation. */
export function extractVideoUrls(text: string): string[] {
  const urls: string[] = [];
  for (const m of normalizeLinks(text).matchAll(URL_IN_TEXT)) {
    const raw = m[0].replace(TRAILING, "");
    if (videoPlatform(raw) && !urls.includes(raw)) urls.push(raw);
  }
  return urls;
}

/**
 * Turns a message into a download request when it carries a supported link and
 * either nothing else or a download/audio keyword. A plain question about the
 * link («این لینک رو خلاصه کن») stays a normal chat message.
 */
export function parseVideoRequest(text: string): VideoRequest | null {
  const source = String(text || "").trim();
  const urls = extractVideoUrls(source);
  if (!urls.length) return null;
  const rest = source.replace(URL_IN_TEXT, " ").replace(BARE_URL, "$1 ").trim();
  const bare = rest.replace(/[\s.!،,؟?…\-–—]+/gu, "");
  if (bare && EXPLAIN_OR_REWRITE.test(rest) && !EXPLICIT_DOWNLOAD.test(rest)) return null;
  if (bare && !DOWNLOAD_WORDS.test(rest)) return null;
  const platform = videoPlatform(urls[0]);
  if (!platform) return null;
  return { url: urls[0], platform, mode: AUDIO_ONLY.test(rest) ? "audio" : "video" };
}

export const isVideoDownloadRequest = (text: string): boolean => parseVideoRequest(text) !== null;

function decodeHeader(value: string | null): string {
  if (!value) return "";
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function positiveNumber(value: string | null): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Reads the worker's X-Nexa-* response headers (titles travel URL-encoded). */
export function videoMetaFromHeaders(get: (name: string) => string | null): VideoMeta {
  return {
    title: decodeHeader(get("x-nexa-title")),
    artist: decodeHeader(get("x-nexa-artist")),
    duration: positiveNumber(get("x-nexa-duration")),
    width: positiveNumber(get("x-nexa-width")),
    height: positiveNumber(get("x-nexa-height")),
    quality: decodeHeader(get("x-nexa-quality")) || undefined,
  };
}

export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(total / 3600),
    m = Math.floor((total % 3600) / 60),
    s = total % 60,
    ss = String(s).padStart(2, "0");
  return faDigits(h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`);
}

export function formatSize(bytes: number): string {
  const mb = Math.max(0, Number(bytes) || 0) / (1024 * 1024);
  return faDigits(mb.toFixed(mb >= 10 ? 0 : 1)) + " مگابایت";
}

/** Caption shown under the delivered video or audio file (Telegram allows 1024 chars). */
export function buildVideoCaption(meta: VideoMeta, mode: VideoMode, bytes: number): string {
  const clean = (value: unknown) => String(value || "").replace(/\s+/g, " ").trim();
  const title = Array.from(clean(meta.title)).slice(0, 180).join("") || (mode === "audio" ? "فایل صوتی" : "ویدئو");
  const facts: string[] = [];
  if (meta.duration && meta.duration > 0) facts.push("⏱ " + formatDuration(meta.duration));
  if (mode === "video" && meta.quality) facts.push("🎞 " + clean(meta.quality));
  facts.push("📦 " + formatSize(bytes));
  return [`${mode === "audio" ? "🎵" : "🎬"} ${title}`, facts.join(" · ")].join("\n").slice(0, 900);
}

const MESSAGES: Record<string, string> = {
  VIDEO_NOT_CONFIGURED: "🎬 دانلود ویدئو هنوز فعال نشده. مدیر باید سرویس دانلود (VIDEO_API_URL) رو تنظیم کنه.",
  VIDEO_UNSUPPORTED: "🎬 این لینک پشتیبانی نمی‌شه. لینک ویدئوی یوتیوب، تیک‌تاک یا اینستاگرام رو بفرست.",
  VIDEO_PRIVATE: "🔒 به این ویدئو دسترسی ندارم: خصوصیه، سن‌محدود داره یا حذف شده.",
  VIDEO_TOO_LARGE:
    "📦 این ویدئو با سقف ۵۰ مگابایتی تلگرام جور درنیومد. با «فقط صدا» امتحان کن یا ویدئوی کوتاه‌تر بفرست.",
  VIDEO_TOO_LONG:
    "⏱ این ویدئو برای سقف ۵۰ مگابایتی تلگرام خیلی طولانیه. با «فقط صدا» امتحان کن یا ویدئوی کوتاه‌تر بفرست.",
  VIDEO_TIMEOUT: "⏱ آماده‌سازی ویدئو طول کشید؛ دوباره امتحان کن.",
  VIDEO_BUSY: "⏳ سرویس دانلود الان شلوغه؛ چند لحظه بعد دوباره امتحان کن.",
  VIDEO_AUTH: "⚠️ سرویس دانلود جواب نداد؛ مدیر باید تنظیمات (VIDEO_API_URL و VIDEO_API_KEY) رو بررسی کنه.",
  VIDEO_SERVICE: "❌ سرویس دانلود در دسترس نیست؛ کمی بعد دوباره امتحان کن.",
  VIDEO_TELEGRAM: "⚠️ ویدئو آماده شد ولی تلگرام نتونست آپلودش کنه؛ دوباره امتحان کن.",
};

/** Precise Persian message for every worker/client error code. */
export function videoErrorMessage(code: string): string {
  return MESSAGES[String(code || "").toUpperCase()] || "❌ دانلود این ویدئو ممکن نشد؛ لینک رو چک کن و دوباره امتحان کن.";
}

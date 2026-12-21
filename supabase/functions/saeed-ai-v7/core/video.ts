/** Video-link downloads: calls the external downloader worker and sends the
 *  file through Telegram within the cloud Bot API's 50 MB upload limit. */
import {
  buildVideoCaption,
  VIDEO_FETCH_TIMEOUT_MS,
  VIDEO_MAX_BYTES,
  VIDEO_UPLOAD_TIMEOUT_MS,
  videoErrorMessage,
  videoMetaFromHeaders,
  type VideoMeta,
  type VideoMode,
  type VideoRequest,
} from "../../_shared/video-link.ts";
import { TOKEN, VIDEO_API_KEY, VIDEO_API_URL, tg } from "./state.ts";
import { send } from "./transport.ts";
import { charge } from "./work.ts";

const UPLOAD: Record<VideoMode, { method: string; field: string; mime: string; name: string }> = {
  video: { method: "sendVideo", field: "video", mime: "video/mp4", name: "nexa-video.mp4" },
  audio: { method: "sendAudio", field: "audio", mime: "audio/mpeg", name: "nexa-audio.mp3" },
};

/** multipart upload to Telegram's sendVideo / sendAudio (50 MB ceiling). */
async function uploadMedia(
  chat: number,
  mode: VideoMode,
  bytes: Uint8Array<ArrayBuffer>,
  meta: VideoMeta,
  caption: string,
) {
  const spec = UPLOAD[mode];
  const form = new FormData();
  form.append("chat_id", String(chat));
  form.append("caption", caption);
  if (meta.duration && meta.duration > 0)
    form.append("duration", String(Math.max(1, Math.round(meta.duration))));
  if (mode === "video") {
    form.append("supports_streaming", "true");
    if (meta.width) form.append("width", String(Math.round(meta.width)));
    if (meta.height) form.append("height", String(Math.round(meta.height)));
  } else {
    if (meta.title) form.append("title", meta.title.slice(0, 64));
    if (meta.artist) form.append("performer", meta.artist.slice(0, 64));
  }
  form.append(spec.field, new Blob([bytes], { type: spec.mime }), spec.name);
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${spec.method}`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(VIDEO_UPLOAD_TIMEOUT_MS),
  });
  let result: { ok?: boolean; description?: string } | null = null;
  try {
    result = await r.json();
  } catch { /* non-JSON error page */ }
  if (r.ok && result?.ok) return;
  const description = String(result?.description || "");
  if (r.status === 413 || /too big|too large|file size/i.test(description)) throw Error("VIDEO_TOO_LARGE");
  throw Error("VIDEO_TELEGRAM");
}

function errorCode(e: unknown): string {
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) return "VIDEO_TIMEOUT";
  if (e instanceof Error && /^VIDEO_[A-Z_]+$/.test(e.message) && e.message !== "VIDEO_EMPTY") return e.message;
  return "VIDEO_SERVICE";
}

/**
 * Handles one link request end to end. Errors are turned into precise Persian
 * messages here, so the router's generic failure handler never fires.
 */
export async function handleVideo(id: number, chat: number, update: number, req: VideoRequest) {
  if (!VIDEO_API_URL) {
    await send(chat, videoErrorMessage("VIDEO_NOT_CONFIGURED"));
    return;
  }
  if (!(await charge(id, chat, update))) return;
  tg("sendChatAction", { chat_id: chat, action: req.mode === "audio" ? "upload_voice" : "upload_video" }).catch(() => {});
  let progress = 0;
  try {
    const m = await tg("sendMessage", {
      chat_id: chat,
      text: req.mode === "audio"
        ? "🎵 دارم صدا رو آماده می‌کنم…"
        : "🎬 دارم ویدئو رو آماده می‌کنم… (سقف تلگرام: ۵۰ مگابایت)",
    });
    progress = Number(m?.message_id) || 0;
  } catch { /* progress message is optional */ }
  const clearProgress = async () => {
    if (progress) {
      try {
        await tg("deleteMessage", { chat_id: chat, message_id: progress });
      } catch { /* best effort */ }
    }
  };
  try {
    const r = await fetch(VIDEO_API_URL + "/download", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(VIDEO_API_KEY ? { Authorization: "Bearer " + VIDEO_API_KEY } : {}),
      },
      body: JSON.stringify({ url: req.url, mode: req.mode }),
      signal: AbortSignal.timeout(VIDEO_FETCH_TIMEOUT_MS),
    });
    if (!r.ok) {
      let code = r.status === 401 || r.status === 403
        ? "VIDEO_AUTH"
        : r.status === 429
          ? "VIDEO_BUSY"
          : r.status === 408 || r.status === 504
            ? "VIDEO_TIMEOUT"
            : r.status === 413
              ? "VIDEO_TOO_LARGE"
              : "VIDEO_SERVICE";
      try {
        const body = (await r.json()) as { error?: unknown };
        if (typeof body?.error === "string" && /^VIDEO_[A-Z_]+$/.test(body.error)) code = body.error;
      } catch { /* not a JSON error body */ }
      console.error("VIDEO_WORKER", r.status, code);
      await send(chat, videoErrorMessage(code));
      await clearProgress();
      return;
    }
    const declared = Number(r.headers.get("content-length") || 0);
    if (declared > VIDEO_MAX_BYTES) {
      await r.body?.cancel().catch(() => {});
      await send(chat, videoErrorMessage("VIDEO_TOO_LARGE"));
      await clearProgress();
      return;
    }
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (!bytes.byteLength) throw Error("VIDEO_EMPTY");
    if (bytes.byteLength > VIDEO_MAX_BYTES) {
      await send(chat, videoErrorMessage("VIDEO_TOO_LARGE"));
      await clearProgress();
      return;
    }
    const meta = videoMetaFromHeaders((name) => r.headers.get(name));
    await uploadMedia(chat, req.mode, bytes, meta, buildVideoCaption(meta, req.mode, bytes.byteLength));
    await clearProgress();
  } catch (e) {
    const code = errorCode(e);
    console.error("VIDEO", e instanceof Error ? e.message.slice(0, 60) : "ERR");
    await send(chat, videoErrorMessage(code)).catch(() => {});
    await clearProgress();
  }
}

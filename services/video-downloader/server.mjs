#!/usr/bin/env node
/**
 * Nexa video downloader worker.
 *
 * POST /download { url, mode: "video" | "audio" } with an optional
 * Authorization: Bearer <API_KEY>. Downloads a YouTube / TikTok / Instagram
 * link with yt-dlp and returns a ready-to-send file that fits Telegram's
 * 50 MB Bot API upload limit (video: MP4, audio: MP3). No npm dependencies:
 * Node 22+, yt-dlp and ffmpeg/ffprobe must be installed.
 */
import http from "node:http";
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";

const PORT = Number(process.env.PORT || 8080);
const API_KEY = process.env.API_KEY || "";
const MAX_CONCURRENT = Math.max(1, Number(process.env.MAX_CONCURRENT || 2));
const MAX_BYTES = Math.max(1024 * 1024, Number(process.env.MAX_BYTES || 46 * 1024 * 1024));
const JOB_TIMEOUT_MS = Math.max(5000, Number(process.env.JOB_TIMEOUT_MS || 65000));
const YTDLP = process.env.YTDLP_BIN || "yt-dlp";
const FFMPEG = process.env.FFMPEG_BIN || "ffmpeg";
const FFPROBE = process.env.FFPROBE_BIN || "ffprobe";
const COOKIES_FILE = process.env.COOKIES_FILE || "";

let active = 0;

class JobError extends Error {
  constructor(code, detail = "") {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

/** Host/path allowlist, identical to the bot's parser. Also blocks SSRF to internal hosts. */
export function platformOf(raw) {
  let u;
  try {
    u = new URL(String(raw || ""));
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

/** Maps yt-dlp stderr to a stable error code the bot can explain in Persian. */
export function ytErrorCode(stderr) {
  const s = String(stderr || "").toLowerCase();
  if (/private video|sign in|login required|confirm your age|age-restricted|members-only|not available in your country|geo.?restrict|login|use --cookies/.test(s)) {
    return "VIDEO_PRIVATE";
  }
  if (/unsupported url|is not a valid url|no video formats/.test(s)) return "VIDEO_UNSUPPORTED";
  if (/file is larger than max-filesize/.test(s)) return "VIDEO_TOO_LARGE";
  return "VIDEO_UNAVAILABLE";
}

/**
 * Picks the output resolution and bitrates so a video of `durationSec` fits in
 * `maxBytes`. Returns null when the video is too long to fit (use audio mode).
 */
export function videoBitratePlan(durationSec, maxBytes = MAX_BYTES) {
  const duration = Number(durationSec) || 0;
  if (duration <= 0) return null;
  const totalKbps = Math.floor((maxBytes * 8 * 0.96) / duration / 1000);
  const audioKbps = 96;
  const videoKbps = totalKbps - audioKbps - 8;
  if (videoKbps < 120) return null;
  const height = videoKbps >= 900 ? 720 : videoKbps >= 450 ? 480 : videoKbps >= 220 ? 360 : 240;
  return { videoKbps, audioKbps, height };
}

/** Runs a child process with a shared job deadline; always resolves or rejects, never hangs. */
function run(bin, args, deadline) {
  return new Promise((resolve, reject) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(new JobError("VIDEO_TIMEOUT"));
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "",
      stderr = "",
      timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, remaining);
    child.stdout.on("data", (d) => {
      if (stdout.length < 8 * 1024 * 1024) stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr = (stderr + d.toString()).slice(-8000);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new JobError(err && err.code === "ENOENT" ? "VIDEO_SERVICE" : "VIDEO_UNAVAILABLE", String(err)));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut || deadline - Date.now() <= 0) return reject(new JobError("VIDEO_TIMEOUT"));
      resolve({ code, stdout, stderr });
    });
  });
}

function ytArgs(deadline) {
  const args = [
    "--no-playlist",
    "--no-warnings",
    "--no-progress",
    "--no-config",
    "--socket-timeout",
    "15",
    "--retries",
    "1",
    "--fragment-retries",
    "1",
    // yt-dlp 2025.11+ needs a JS runtime for full YouTube support; Node runs this worker.
    "--js-runtimes",
    "node",
  ];
  if (COOKIES_FILE) args.push("--cookies", COOKIES_FILE);
  return args;
}

async function probe(url, deadline) {
  const r = await run(YTDLP, [...ytArgs(deadline), "--dump-single-json", "--skip-download", url], deadline);
  if (r.code !== 0) throw new JobError(ytErrorCode(r.stderr), r.stderr.slice(-300));
  let meta;
  try {
    meta = JSON.parse(r.stdout || "{}");
  } catch {
    throw new JobError("VIDEO_UNAVAILABLE", "bad metadata");
  }
  if (meta && Array.isArray(meta.entries) && meta.entries.length && !meta.duration) meta = meta.entries[0];
  return meta || {};
}

async function largestFile(dir) {
  let best = null,
    size = -1;
  for (const name of await readdir(dir)) {
    if (name.startsWith(".") || /\.(?:part|ytdl|temp)$/i.test(name)) continue;
    const full = path.join(dir, name);
    const st = await stat(full).catch(() => null);
    if (st && st.isFile() && st.size > size) {
      best = full;
      size = st.size;
    }
  }
  if (!best) throw new JobError("VIDEO_UNAVAILABLE", "no output file");
  return best;
}

async function mediaInfo(file, deadline) {
  try {
    const r = await run(
      FFPROBE,
      ["-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", file],
      deadline,
    );
    if (r.code !== 0) return {};
    const j = JSON.parse(r.stdout || "{}");
    const v = (j.streams || []).find((s) => s.codec_type === "video");
    return {
      duration: Number(j.format && j.format.duration) || 0,
      width: Number(v && v.width) || 0,
      height: Number(v && v.height) || 0,
    };
  } catch (e) {
    if (e instanceof JobError && e.code === "VIDEO_TIMEOUT") throw e;
    return {};
  }
}

/** Downloads a video no taller than the chosen cap (720p for clips, lower for long videos). */
async function fetchVideoFile(url, meta, dir, deadline) {
  const duration = Number(meta.duration) || 0;
  const maxHeight = duration > 600 ? 360 : duration > 180 ? 480 : 720;
  const selector = [
    `bv*[ext=mp4][height<=${maxHeight}]+ba[ext=m4a]`,
    `b[ext=mp4][height<=${maxHeight}]`,
    `bv*[height<=${maxHeight}]+ba`,
    `b[height<=${maxHeight}]`,
    "bv*+ba",
    "b",
  ].join("/");
  const r = await run(
    YTDLP,
    [...ytArgs(deadline), "-f", selector, "--merge-output-format", "mp4", "-o", path.join(dir, "source.%(ext)s"), url],
    deadline,
  );
  if (r.code !== 0) throw new JobError(ytErrorCode(r.stderr), r.stderr.slice(-300));
  return largestFile(dir);
}

/** Re-encodes a video to fit MAX_BYTES with H.264 + AAC in MP4. */
async function compressVideo(src, out, info, deadline) {
  const plan = videoBitratePlan(info.duration);
  if (!plan) throw new JobError("VIDEO_TOO_LONG");
  const vf = `scale=-2:trunc(min(ih\\,${plan.height})/2)*2`;
  for (const factor of [1, 0.85]) {
    const videoKbps = Math.max(80, Math.floor(plan.videoKbps * factor));
    const r = await run(
      FFMPEG,
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        src,
        "-vf",
        vf,
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-pix_fmt",
        "yuv420p",
        "-b:v",
        `${videoKbps}k`,
        "-maxrate",
        `${videoKbps}k`,
        "-bufsize",
        `${videoKbps * 2}k`,
        "-c:a",
        "aac",
        "-b:a",
        `${plan.audioKbps}k`,
        "-movflags",
        "+faststart",
        out,
      ],
      deadline,
    );
    if (r.code !== 0) throw new JobError("VIDEO_UNAVAILABLE", r.stderr.slice(-200));
    const st = await stat(out);
    if (st.size <= MAX_BYTES) return out;
  }
  throw new JobError("VIDEO_TOO_LARGE");
}

/** Best audio track → MP3 at the highest bitrate that fits MAX_BYTES. */
async function makeAudio(url, meta, dir, deadline) {
  const r = await run(YTDLP, [...ytArgs(deadline), "-f", "ba/b", "-o", path.join(dir, "source.%(ext)s"), url], deadline);
  if (r.code !== 0) throw new JobError(ytErrorCode(r.stderr), r.stderr.slice(-300));
  const src = await largestFile(dir);
  const info = await mediaInfo(src, deadline);
  const duration = info.duration || Number(meta.duration) || 0;
  if (!(duration > 0)) throw new JobError("VIDEO_UNAVAILABLE", "unknown duration");
  const kbps = Math.max(48, Math.min(192, Math.floor((MAX_BYTES * 8 * 0.95) / duration / 1000)));
  const title = String(meta.title || "").slice(0, 200);
  const artist = String(meta.uploader || meta.artist || meta.channel || "").slice(0, 200);
  const out = path.join(dir, "audio.mp3");
  const ff = await run(
    FFMPEG,
    [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      src,
      "-vn",
      "-c:a",
      "libmp3lame",
      "-b:a",
      `${kbps}k`,
      "-metadata",
      `title=${title}`,
      "-metadata",
      `artist=${artist}`,
      out,
    ],
    deadline,
  );
  if (ff.code !== 0) throw new JobError("VIDEO_UNAVAILABLE", ff.stderr.slice(-200));
  const st = await stat(out);
  if (st.size > MAX_BYTES) throw new JobError("VIDEO_TOO_LARGE");
  return { file: out, title, artist, duration };
}

async function processJob(body, dir) {
  const deadline = Date.now() + JOB_TIMEOUT_MS;
  const url = String(body && body.url ? body.url : "").trim();
  const mode = body && body.mode === "audio" ? "audio" : "video";
  if (!platformOf(url)) throw new JobError("VIDEO_UNSUPPORTED");
  const meta = await probe(url, deadline);
  const title = String(meta.title || "").slice(0, 300);
  if (mode === "audio") {
    const a = await makeAudio(url, meta, dir, deadline);
    return {
      file: a.file,
      mime: "audio/mpeg",
      title: a.title || title || "audio",
      artist: a.artist,
      duration: a.duration,
      width: 0,
      height: 0,
      quality: "MP3",
    };
  }
  let file = await fetchVideoFile(url, meta, dir, deadline);
  if (path.extname(file).toLowerCase() !== ".mp4") {
    // Telegram clients reliably play MP4; remux when possible, otherwise convert.
    const remuxed = path.join(dir, "remux.mp4");
    const rr = await run(
      FFMPEG,
      ["-y", "-hide_banner", "-loglevel", "error", "-i", file, "-c", "copy", "-movflags", "+faststart", remuxed],
      deadline,
    );
    if (rr.code === 0) file = remuxed;
    else file = await compressVideo(file, path.join(dir, "converted.mp4"), await mediaInfo(file, deadline), deadline);
  }
  let st = await stat(file);
  let info = await mediaInfo(file, deadline);
  if (st.size > MAX_BYTES) {
    if (!info.duration) throw new JobError("VIDEO_TOO_LARGE");
    file = await compressVideo(file, path.join(dir, "compressed.mp4"), info, deadline);
    st = await stat(file);
    info = await mediaInfo(file, deadline);
  }
  if (st.size > MAX_BYTES) throw new JobError("VIDEO_TOO_LARGE");
  const height = Math.round(info.height || 0);
  return {
    file,
    mime: "video/mp4",
    title: title || "video",
    artist: "",
    duration: info.duration || Number(meta.duration) || 0,
    width: Math.round(info.width || 0),
    height,
    quality: height ? `${height}p` : "MP4",
  };
}

function authorized(req) {
  if (!API_KEY) return true;
  const header = String(req.headers.authorization || "");
  const given = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(given),
    b = Buffer.from(API_KEY);
  return a.length === b.length && timingSafeEqual(a, b);
}

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function errorStatus(code) {
  if (code === "VIDEO_TIMEOUT") return 504;
  if (code === "VIDEO_BUSY") return 429;
  if (code === "VIDEO_TOO_LARGE" || code === "VIDEO_TOO_LONG") return 413;
  if (code === "VIDEO_SERVICE") return 503;
  return 422;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/health") {
      return json(res, 200, { ok: true, service: "nexa-video-downloader", max_mb: Math.round(MAX_BYTES / 1048576) });
    }
    if (req.method !== "POST" || url.pathname !== "/download") return json(res, 404, { error: "NOT_FOUND" });
    if (!authorized(req)) return json(res, 401, { error: "VIDEO_AUTH" });
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 8192) return json(res, 413, { error: "BAD_REQUEST" });
    }
    let body;
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      return json(res, 400, { error: "BAD_REQUEST" });
    }
    const link = String(body && body.url ? body.url : "").trim();
    if (!platformOf(link) || link.length > 2048) return json(res, 400, { error: "VIDEO_UNSUPPORTED" });
    if (active >= MAX_CONCURRENT) return json(res, 429, { error: "VIDEO_BUSY" });
    active++;
    let dir = "";
    try {
      dir = await mkdtemp(path.join(tmpdir(), "nexa-video-"));
      const out = await processJob(body, dir);
      const st = await stat(out.file);
      if (st.size > MAX_BYTES) throw new JobError("VIDEO_TOO_LARGE");
      res.writeHead(200, {
        "Content-Type": out.mime,
        "Content-Length": String(st.size),
        "Cache-Control": "no-store",
        "X-Nexa-Title": encodeURIComponent(out.title || ""),
        "X-Nexa-Artist": encodeURIComponent(out.artist || ""),
        "X-Nexa-Duration": String(Math.round(out.duration || 0)),
        "X-Nexa-Width": String(Math.round(out.width || 0)),
        "X-Nexa-Height": String(Math.round(out.height || 0)),
        "X-Nexa-Quality": encodeURIComponent(out.quality || ""),
      });
      await new Promise((resolve) => {
        const stream = createReadStream(out.file);
        stream.on("error", () => {
          res.destroy();
          resolve();
        });
        res.on("close", resolve);
        stream.pipe(res);
      });
      console.log("JOB ok", path.basename(dir), out.mime, st.size);
    } catch (e) {
      const code = e instanceof JobError ? e.code : "VIDEO_SERVICE";
      if (!res.headersSent) json(res, errorStatus(code), { error: code });
      else res.destroy();
      console.error("JOB error", code, String((e instanceof JobError && e.detail) || e).slice(0, 300));
    } finally {
      active--;
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    return;
  } catch (e) {
    console.error("SERVER", String(e).slice(0, 200));
    if (!res.headersSent) json(res, 500, { error: "VIDEO_SERVICE" });
  }
});

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  server.listen(PORT, "0.0.0.0", () => {
    console.log(
      `Nexa video downloader on :${PORT} (max ${Math.round(MAX_BYTES / 1048576)} MB, concurrency ${MAX_CONCURRENT}, ` +
        `timeout ${Math.round(JOB_TIMEOUT_MS / 1000)} s${API_KEY ? ", auth on" : ", auth off"})`,
    );
  });
}

export { server };

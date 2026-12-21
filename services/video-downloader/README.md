# Nexa video downloader

Small HTTP worker that turns a YouTube, TikTok or Instagram link into a file
that fits Telegram's 50 MB Bot API upload limit. The bot (`saeed-ai-v7`) calls
it over HTTPS; Supabase Edge Functions cannot run `yt-dlp` and `ffmpeg`
themselves.

## Run it

```bash
docker build -t nexa-video-downloader services/video-downloader
docker run -d --name nexa-video --restart unless-stopped \
  -p 8080:8080 \
  -e API_KEY="<long-random-secret>" \
  nexa-video-downloader
```

Put it behind HTTPS (Caddy, Nginx or any reverse proxy), then set two Supabase
secrets for the Edge Functions:

```bash
supabase secrets set VIDEO_API_URL="https://video.example.com" VIDEO_API_KEY="<same secret>"
```

`VIDEO_API_URL` must be an `https://` base URL without a trailing slash. The
bot calls `POST {VIDEO_API_URL}/download`.

## API

- `GET /health` → `{ "ok": true, ... }`
- `POST /download` with `Authorization: Bearer <API_KEY>` and
  `{ "url": "https://...", "mode": "video" | "audio" }`

Success returns the file bytes (`video/mp4` or `audio/mpeg`) plus headers
`X-Nexa-Title`, `X-Nexa-Artist`, `X-Nexa-Duration`, `X-Nexa-Width`,
`X-Nexa-Height` and `X-Nexa-Quality` (text values are URL-encoded).

Errors return JSON `{ "error": "VIDEO_..." }`:

| Code | HTTP | Meaning |
| --- | --- | --- |
| `VIDEO_UNSUPPORTED` | 400 | Not a supported YouTube/TikTok/Instagram link |
| `VIDEO_PRIVATE` | 422 | Private, age-restricted, deleted or login required |
| `VIDEO_UNAVAILABLE` | 422 | Platform refused or removed the media |
| `VIDEO_TOO_LARGE` / `VIDEO_TOO_LONG` | 413 | Cannot fit under the 50 MB Telegram limit |
| `VIDEO_BUSY` | 429 | All worker slots are busy |
| `VIDEO_TIMEOUT` | 504 | Job exceeded `JOB_TIMEOUT_MS` |
| `VIDEO_AUTH` | 401 | Missing or wrong `API_KEY` |

## How it fits the limit

- **Video:** downloads at most 720p (480p/360p for longer clips). If the file
  is still above `MAX_BYTES`, it is re-encoded with H.264/AAC at a bitrate
  chosen from its duration. Videos that cannot fit even at low bitrate fail
  with `VIDEO_TOO_LONG`; the bot suggests «فقط صدا».
- **Audio:** downloads the best audio track and encodes MP3 at the highest
  bitrate (48–192 kbps) that fits `MAX_BYTES`.

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8080` | Listen port |
| `API_KEY` | empty | Bearer token; set it in production |
| `MAX_BYTES` | `48234496` (46 MiB) | Output size ceiling; keep below Telegram's 50 MB |
| `MAX_CONCURRENT` | `2` | Parallel jobs; extra requests get `VIDEO_BUSY` |
| `JOB_TIMEOUT_MS` | `65000` | Whole job deadline; the bot waits up to 80 s |
| `COOKIES_FILE` | empty | Optional Netscape `cookies.txt` for login-only content |

## Limits to know

- Private, age-restricted or region-locked media fails. TikTok and Instagram
  often block datacenter IPs or need cookies; pass a `cookies.txt` file and
  mount it into the container if needed.
- Downloading may conflict with the platforms' terms and copyright. Use it for
  personal content or content you have the right to save.
- YouTube changes often; rebuild the image to pick up a newer `yt-dlp`.
- The server has no storage: every temp file is deleted when the request ends.

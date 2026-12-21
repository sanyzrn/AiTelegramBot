import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildVideoCaption,
  extractVideoUrls,
  formatDuration,
  isVideoDownloadRequest,
  parseVideoRequest,
  TELEGRAM_UPLOAD_LIMIT_MB,
  VIDEO_MAX_BYTES,
  videoErrorMessage,
  videoMetaFromHeaders,
  videoPlatform,
} from '../supabase/functions/_shared/video-link.ts';
import { mustForward } from '../supabase/functions/_shared/gateway-route.ts';
import { GUIDE_TEXT } from '../supabase/functions/_shared/guide.ts';
import { platformOf, videoBitratePlan, ytErrorCode } from '../services/video-downloader/server.mjs';

const repo = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, repo), 'utf8');
const fn = (path) => readFileSync(new URL('supabase/functions/' + path, repo), 'utf8');

test('video links: YouTube, TikTok and Instagram URLs are recognized; other pages are not', () => {
  const valid = {
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ': 'youtube',
    'https://youtu.be/dQw4w9WgXcQ': 'youtube',
    'https://youtube.com/shorts/abc123': 'youtube',
    'https://m.youtube.com/watch?v=abc': 'youtube',
    'https://music.youtube.com/watch?v=abc': 'youtube',
    'https://www.youtube.com/live/abc': 'youtube',
    'https://www.youtube.com/embed/abc': 'youtube',
    'https://www.tiktok.com/@user/video/7123456789': 'tiktok',
    'https://vm.tiktok.com/ZMabc123/': 'tiktok',
    'https://www.instagram.com/reel/CxYz123/': 'instagram',
    'https://instagram.com/p/abc/': 'instagram',
    'http://www.instagram.com/tv/abc/': 'instagram',
  };
  for (const [url, platform] of Object.entries(valid)) {
    assert.equal(videoPlatform(url), platform, url);
    assert.equal(platformOf(url), platform, `worker allows ${url}`);
  }
  for (const url of [
    'https://www.youtube.com/@channel',
    'https://www.youtube.com/feed/subscriptions',
    'https://www.youtube.com/',
    'https://instagram.com/someuser/',
    'https://example.com/watch?v=1',
    'https://www.tiktok.com/',
    'http://127.0.0.1/watch?v=1',
    'file:///etc/passwd',
    'javascript:alert(1)',
  ]) {
    assert.equal(videoPlatform(url), null, url);
    assert.equal(platformOf(url), null, `worker refuses ${url}`);
  }
});

test('a bare link or a download request becomes a download; a question about the link stays chat', () => {
  const bare = parseVideoRequest('https://www.youtube.com/watch?v=abc');
  assert.deepEqual(bare, { url: 'https://www.youtube.com/watch?v=abc', platform: 'youtube', mode: 'video' });
  assert.equal(parseVideoRequest('اینو دانلود کن https://youtu.be/abc')?.mode, 'video');
  assert.equal(parseVideoRequest('لینک تیک‌تاک رو برام بگیر https://vm.tiktok.com/ZMabc/')?.platform, 'tiktok');
  assert.equal(parseVideoRequest('لطفاً https://www.instagram.com/reel/CxYz123/')?.platform, 'instagram');
  // Scheme-less links typed by hand still work.
  assert.equal(parseVideoRequest('youtu.be/abc')?.platform, 'youtube');

  // Audio-only variants.
  for (const text of [
    'فقط صداش رو بده https://www.tiktok.com/@a/video/1',
    'دانلود mp3 از https://www.youtube.com/watch?v=abc',
    'audio only https://youtu.be/abc',
    'فقط صدا https://instagram.com/reel/abc/',
  ]) {
    assert.equal(parseVideoRequest(text)?.mode, 'audio', text);
  }
  // A normal question about the link must not start a download.
  for (const text of [
    'این ویدئو رو خلاصه کن https://youtu.be/abc',
    'درباره این لینک توضیح بده https://youtu.be/abc',
    'فقط این لینک رو خلاصه کن https://youtu.be/abc',
  ]) {
    assert.equal(parseVideoRequest(text), null, text);
  }
  assert.equal(parseVideoRequest('https://example.com/video'), null);
  assert.equal(parseVideoRequest('سلام، حالت چطوره؟'), null);
});

test('URLs are cleaned of trailing punctuation and multiple links pick the first supported one', () => {
  assert.deepEqual(extractVideoUrls('ببین (https://youtu.be/abc).'), ['https://youtu.be/abc']);
  assert.deepEqual(
    extractVideoUrls('https://example.com/x و https://www.instagram.com/reel/AbC123/، ممنون'),
    ['https://www.instagram.com/reel/AbC123/'],
  );
  assert.equal(isVideoDownloadRequest('https://youtu.be/abc'), true);
  assert.equal(isVideoDownloadRequest('سلام'), false);
});

test('gateway forwards video-link messages to the processor', () => {
  assert.equal(mustForward({ text: 'https://youtu.be/abc' }), true);
  assert.equal(mustForward({ text: 'اینو دانلود کن https://www.instagram.com/reel/abc/' }), true);
  assert.equal(mustForward({ text: 'فقط صدا https://vm.tiktok.com/ZMabc/' }), true);
  assert.equal(mustForward({ text: 'این ویدئو رو خلاصه کن https://youtu.be/abc' }), false);
  assert.equal(mustForward({ text: 'سلام' }), false);
});

test('size limit stays under Telegram 50 MB and messages explain every failure', () => {
  assert.equal(TELEGRAM_UPLOAD_LIMIT_MB, 50);
  assert.ok(VIDEO_MAX_BYTES < 50 * 1000 * 1000, 'bot cap leaves room below the 50 MB Telegram upload ceiling');
  assert.match(videoErrorMessage('VIDEO_TOO_LARGE'), /۵۰ مگابایت/);
  assert.match(videoErrorMessage('VIDEO_TOO_LONG'), /۵۰ مگابایت/);
  assert.match(videoErrorMessage('VIDEO_NOT_CONFIGURED'), /VIDEO_API_URL/);
  for (const code of [
    'VIDEO_PRIVATE',
    'VIDEO_UNSUPPORTED',
    'VIDEO_TIMEOUT',
    'VIDEO_BUSY',
    'VIDEO_AUTH',
    'VIDEO_SERVICE',
    'VIDEO_TELEGRAM',
  ]) {
    assert.ok(videoErrorMessage(code).length > 20, code);
  }
  assert.match(videoErrorMessage('SOMETHING_ELSE'), /دانلود این ویدئو ممکن نشد/);
});

test('response headers become metadata and a caption within Telegram limits', () => {
  const headers = {
    'x-nexa-title': encodeURIComponent('یک ویدئوی آزمایشی'),
    'x-nexa-artist': encodeURIComponent('کانال تست'),
    'x-nexa-duration': '65',
    'x-nexa-width': '1280',
    'x-nexa-height': '720',
    'x-nexa-quality': encodeURIComponent('720p'),
  };
  const meta = videoMetaFromHeaders((name) => headers[name] ?? null);
  assert.equal(meta.title, 'یک ویدئوی آزمایشی');
  assert.equal(meta.artist, 'کانال تست');
  assert.equal(meta.duration, 65);
  assert.equal(meta.width, 1280);
  assert.equal(meta.height, 720);
  assert.equal(meta.quality, '720p');
  const bad = videoMetaFromHeaders((name) => (name === 'x-nexa-duration' ? '0' : name === 'x-nexa-width' ? 'abc' : null));
  assert.equal(bad.duration, undefined);
  assert.equal(bad.width, undefined);

  const caption = buildVideoCaption(meta, 'video', 9.4 * 1024 * 1024);
  assert.match(caption, /^🎬 یک ویدئوی آزمایشی/);
  assert.match(caption, /۱:۰۵/);
  assert.match(caption, /720p/);
  assert.match(caption, /۹\.۴ مگابایت/);
  const audioCaption = buildVideoCaption(meta, 'audio', 2 * 1024 * 1024);
  assert.match(audioCaption, /^🎵 /);
  assert.doesNotMatch(audioCaption, /720p/, 'audio files do not show a video quality');
  const longCaption = buildVideoCaption({ ...meta, title: 'x'.repeat(500) }, 'video', 1024);
  assert.ok(longCaption.length <= 900);
  assert.equal(formatDuration(65), '۱:۰۵');
  assert.equal(formatDuration(3661), '۱:۰۱:۰۱');
});

test('worker chooses a resolution that fits and maps yt-dlp errors', () => {
  const max = 46 * 1024 * 1024;
  assert.equal(videoBitratePlan(60, max).height, 720);
  assert.equal(videoBitratePlan(600, max).height, 480);
  assert.ok(videoBitratePlan(1200, max).videoKbps < 220);
  assert.equal(videoBitratePlan(1800, max), null, 'too long for video; audio mode still works');
  assert.equal(videoBitratePlan(0, max), null);

  assert.equal(ytErrorCode('ERROR: Private video. Sign in if you have been granted access'), 'VIDEO_PRIVATE');
  assert.equal(ytErrorCode('ERROR: Unsupported URL: https://example.com/'), 'VIDEO_UNSUPPORTED');
  assert.equal(ytErrorCode('ERROR: Video unavailable'), 'VIDEO_UNAVAILABLE');
});

test('video download is wired into the processor, gateway, guide and config', () => {
  const processor = fn('saeed-ai-v7/index.ts');
  assert.match(processor, /parseVideoRequest/);
  assert.match(processor, /handleVideo\(id, chat, update, videoRequest\)/);
  assert.match(processor, /video_download: true/);
  const gateway = fn('saeed-ai-ui/index.ts');
  assert.match(gateway, /video_download: true/);
  const state = fn('saeed-ai-v7/core/state.ts');
  assert.match(state, /VIDEO_API_URL/);
  assert.match(state, /VIDEO_API_KEY/);
  assert.match(state, /https:/, 'worker URL must be https');
  const video = fn('saeed-ai-v7/core/video.ts');
  assert.match(video, /sendVideo/);
  assert.match(video, /sendAudio/);
  assert.match(video, /VIDEO_MAX_BYTES/);
  assert.match(video, /\/download/);
  assert.doesNotMatch(video, /@ts-(?:nocheck|ignore|expect-error)/);
  const env = read('.env.example');
  assert.match(env, /^VIDEO_API_URL=$/m);
  assert.match(env, /^VIDEO_API_KEY=$/m);
  assert.match(GUIDE_TEXT, /دانلود ویدئو/);
  assert.ok(GUIDE_TEXT.length < 3500);
  const docker = read('services/video-downloader/Dockerfile');
  assert.match(docker, /yt-dlp/);
  assert.match(docker, /ffmpeg/);
  assert.match(read('supabase/functions/_shared/version.ts'), /APP_VERSION = "10\.16\.\d+"/);
});

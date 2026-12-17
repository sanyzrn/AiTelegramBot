import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { systemPrompt, toneGuide } from '../supabase/functions/_shared/tone.ts';
import { selectToolIntent, needsClassifier, isCasualChat, CLASSIFY_DEADLINE_MS } from '../supabase/functions/_shared/intent-model.ts';
import { markdownToTelegramHtml, stripMarkdown } from '../supabase/functions/_shared/format.ts';
import { failMessage } from '../supabase/functions/_shared/ai-errors.ts';
import { generate } from '../supabase/functions/_shared/ai.ts';

const src = (p) => readFileSync(new URL('../supabase/functions/' + p, import.meta.url), 'utf8');

test('system prompt carries the local date/time and tighter answer rules', () => {
  const now = new Date('2026-12-17T20:30:00Z'); // 00:00 on Dec 18 in Tehran (UTC+3:30)
  const p = systemPrompt({ tone: 'friendly', language: 'fa', answer_length: 'balanced' }, [], { now, timeZone: 'Asia/Tehran' });
  assert.match(p, /2026-12-18/);
  assert.match(p, /00:00/);
  assert.match(p, /Asia\/Tehran/);
  assert.match(p, /آذر|دی|۱۴۰۵/);
  assert.match(p, /Start directly with the answer/);
  assert.match(p, /LaTeX/);
  assert.doesNotMatch(systemPrompt({}), /remember/);
  for (const t of ['friendly', 'formal', 'romantic', 'professional', 'creative', 'witty', 'mystic'])
    assert.ok(toneGuide(t).length > 60, t);
});

test('casual chat skips the extra classifier call; hints and actionable phrases stay intact', async () => {
  assert.equal(isCasualChat('امروز حالم بده'), true);
  assert.equal(isCasualChat('به نظرت چیه؟'), true);
  assert.equal(isCasualChat('فردا ساعت ۵ چی داریم'), false);
  assert.equal(isCasualChat('امروز یه کتاب خوب معرفی کن'), false);
  assert.equal(needsClassifier('امروز حالم بده'), true, 'the hint still matches; the skip happens before any call');
  let calls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { calls++; return new Response('{}', { status: 500 }); };
  try {
    assert.equal(await selectToolIntent('امروز حالم بده', { provider: 'gemini', gemini: 'm', openrouter: 'o' }, { gemini: 'k' }), 'chat');
    assert.equal(calls, 0, 'no model call for a casual message');
    assert.ok(CLASSIFY_DEADLINE_MS <= 3500);
  } finally { globalThis.fetch = realFetch; }
});

test('pipe tables become readable Telegram bullets instead of raw pipes', () => {
  const html = markdownToTelegramHtml('| نام | قیمت |\n|---|---|\n| چای | ۵۰ |\n| قهوه | ۸۰ |');
  assert.match(html, /<b>نام — قیمت<\/b>/);
  assert.match(html, /• چای · ۵۰/);
  assert.match(html, /• قهوه · ۸۰/);
  assert.doesNotMatch(html, /\|/);
  assert.equal(stripMarkdown('این *مهم* است'), 'این مهم است');
});

test('provider failures explain themselves clearly in Persian', () => {
  assert.match(failMessage(Error('AI_503')), /جواب نداد/);
  assert.match(failMessage(new Error('The operation was aborted due to timeout')), /قطع شد/);
  assert.match(failMessage(Error('EMPTY')), /جوابی نداد/);
  assert.match(failMessage(Error('BOT_API_POOL_READ')), /تنظیمات/);
});

test('OpenRouter requests carry the app title header while custom endpoints do not', async () => {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), headers: init.headers });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
  };
  await generate({ provider: 'openrouter', gemini: 'g', openrouter: 'x/y' }, { gemini: '', openrouter: 'or-key' }, [{ role: 'user', parts: [{ text: 'x' }] }], 's', { fetcher });
  await generate({ provider: 'custom', gemini: 'g', openrouter: 'o/m', custom: 'm', customBaseUrl: 'https://llm.example.com/v1' }, { gemini: '', openrouter: '', custom: 'key' }, [{ role: 'user', parts: [{ text: 'x' }] }], 's', { fetcher });
  assert.equal(calls[0].headers['X-Title'], 'Nexa');
  assert.equal(calls[1].headers['X-Title'], undefined);
});

test('latency wins are wired: parallel pre-flight, reused gateway context, cached dashboard', () => {
  const gateway = src('saeed-ai-ui/index.ts');
  assert.match(gateway, /max_connections: 40/);
  assert.match(gateway, /Promise\.all\(\[/);
  assert.match(gateway, /reply\(m, update\.update_id, null, preloaded\)/);
  const conversation = src('saeed-ai-ui/core/conversation.ts');
  const chatEngine = src('_shared/chat-engine.ts');
  assert.match(conversation, /loadChatContext/);
  assert.match(chatEngine, /userTimeZone\(db, id\)/);
  assert.match(conversation, /systemPrompt\(pref, memories, \{ now: new Date\(\), timeZone \}\)/);
  const work = src('saeed-ai-v7/core/work.ts');
  assert.match(work, /Promise\.all\(\[\s*preloaded\.userAi[\s\S]{0,160}preloaded\.p[\s\S]{0,120}pref\(id\)/);
  assert.match(work, /bookkeeping/);
  const webapp = src('_shared/webapp.ts');
  assert.match(webapp, /First wave/);
  const dashboard = readFileSync(new URL('../webapp/index.html', import.meta.url), 'utf8');
  assert.match(dashboard, /readCache/);
  assert.match(dashboard, /callSummary/);
});

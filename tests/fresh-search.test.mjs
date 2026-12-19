import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inferToolIntent } from '../supabase/functions/_shared/tool-intent.ts';
import { selectToolIntent } from '../supabase/functions/_shared/intent-model.ts';
import { isFreshInfoQuestion, isFollowUpQuestion, needsSearchFollowUp } from '../supabase/functions/_shared/fresh-search.ts';
import { webQuery, chatErrorMessage } from '../supabase/functions/_shared/chat-engine.ts';
import { groundedSearch, searchMessage, extractSources } from '../supabase/functions/_shared/web-search.ts';

const src = (p) => readFileSync(new URL('../supabase/functions/' + p, import.meta.url), 'utf8');
const turn = (role, text) => ({ role, parts: [{ text }] });

async function withMockFetch(fetcher, run) {
  const original = globalThis.fetch;
  globalThis.fetch = fetcher;
  try { return await run(); } finally { globalThis.fetch = original; }
}

test('direct fresh-info question routes to web in both paths without a model call', async () => {
  const q = 'مدل جدید گوگل چطوره؟';
  assert.equal(isFreshInfoQuestion(q), true);
  assert.equal(inferToolIntent(q), 'web');
  let calls = 0;
  await withMockFetch(async () => { calls++; return new Response('{}', { status: 500 }); }, async () => {
    const intent = await selectToolIntent(q, { provider: 'gemini', gemini: 'm', openrouter: 'o' }, { gemini: 'k' });
    assert.equal(intent, 'web');
  });
  assert.equal(calls, 0, 'deterministic fresh-info routing needs no classifier call');
  const conversation = src('saeed-ai-ui/core/conversation.ts');
  const work = src('saeed-ai-v7/core/work.ts');
  for (const file of [conversation, work]) {
    assert.match(file, /isFreshInfoQuestion/);
    assert.match(file, /needsSearchFollowUp/);
    assert.match(file, /systemPrompt\((?:pref|p), \[\], \{/);
  }
});

test('follow-up uses only the previous user question as search context, never memories or full chat', () => {
  const history = [
    turn('user', 'سلام قدیمی درباره چیز خصوصی من'),
    turn('model', 'جواب قدیمی'),
    turn('user', 'مدل جدید گوگل چطوره؟'),
    turn('model', 'جواب کامل قبلی با جزئیات زیاد'),
  ];
  const follow = 'مثلاً یکی رو بگو';
  assert.equal(isFollowUpQuestion(follow), true);
  assert.equal(needsSearchFollowUp(history, follow), true);
  const query = webQuery(history, follow);
  assert.match(query, /Previous user question \(context only\):\nمدل جدید گوگل چطوره؟/);
  assert.match(query, /Current question:\nمثلاً یکی رو بگو/);
  assert.doesNotMatch(query, /جواب کامل قبلی|سلام قدیمی|جواب قدیمی/, 'assistant text and older turns are not sent');
  assert.doesNotMatch(query, /حافظه|memory/i);

  const direct = webQuery(history, 'قیمت دلار امروز چنده؟');
  assert.equal(direct, 'Current question:\nقیمت دلار امروز چنده؟');
  assert.equal(webQuery([], 'تنها'), 'Current question:\nتنها');
  assert.equal(needsSearchFollowUp([turn('user', 'چه فیلمی ببینم؟'), turn('model', 'یه فیلم خوب')], follow), false);
});

test('missing sources refuse to answer instead of falling back to a model guess', async () => {
  let calls = 0;
  await withMockFetch(async () => {
    calls++;
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'پاسخ بدون منبع' }] } }] }), { status: 200 });
  }, async () => {
    await assert.rejects(
      groundedSearch('مدل جدید گوگل چطوره؟', 'answer', { provider: 'gemini', gemini: 'gemini-3.5-flash', openrouter: 'x/y', search: 'gemini-3.5-flash' }, { gemini: 'key' }),
      /SEARCH_NO_SOURCES/,
    );
  });
  assert.ok(calls > 0);
  for (const reason of ['SEARCH_NO_SOURCES', 'SEARCH_EMPTY', 'SEARCH_HTTP_403', 'SEARCH_HTTP_429']) {
    assert.match(searchMessage(reason), /نتونستم تأیید کنم/);
  }
  assert.match(searchMessage('SEARCH_NO_SOURCES'), /لینک منبع معتبر/);
  assert.match(chatErrorMessage('SEARCH_NO_SOURCES', { provider: 'gemini', gemini: 'g', openrouter: 'o', daily: 40, chatSearch: false }), /نتونستم تأیید کنم/);
  assert.match(src('_shared/web-search.ts'), /cannot verify the answer, say exactly: نتونستم تأیید کنم/);
});

test('grounded answer keeps source link, publication time when present and check time', async () => {
  const reply = {
    candidates: [{
      content: { parts: [{ text: 'مدل جدید تأییدشده' }] },
      groundingMetadata: {
        groundingChunks: [{ web: { uri: 'https://example.com/new-model', title: 'خبر فناوری', publishedAt: '2026-12-18T10:00:00Z' } }],
      },
    }],
  };
  await withMockFetch(async () => new Response(JSON.stringify(reply), { status: 200 }), async () => {
    const r = await groundedSearch('مدل جدید گوگل چطوره؟', 'answer', { provider: 'gemini', gemini: 'gemini-3.5-flash', openrouter: 'x/y', search: 'gemini-3.5-flash' }, { gemini: 'key' }, undefined, { timeZone: 'Asia/Tehran' });
    assert.match(r.text, /https:\/\/example\.com\/new-model/);
    assert.match(r.text, /⏱ زمان بررسی/);
    assert.match(r.text, /🕒 زمان انتشار\/به‌روزرسانی/);
  });
  assert.deepEqual(extractSources({ groundingChunks: [{ web: { uri: 'javascript:alert(1)' } }] }), []);
});

test('normal chat stays on chat and does not auto-search', async () => {
  assert.equal(isFreshInfoQuestion('سلام، امروز حالم بده'), false);
  assert.equal(isFreshInfoQuestion('امروز یه کتاب خوب معرفی کن'), false);
  assert.equal(isFreshInfoQuestion('چطور یادآور بسازم؟'), false);
  assert.equal(inferToolIntent('سلام، امروز حالم بده'), 'chat');
  assert.equal(inferToolIntent('چطور یادآور بسازم؟'), 'chat');
  assert.equal(needsSearchFollowUp([turn('user', 'سلام'), turn('model', 'سلام حاجی!')], 'یکی رو بگو'), false);
  let calls = 0;
  await withMockFetch(async () => { calls++; return new Response('{}', { status: 500 }); }, async () => {
    const intent = await selectToolIntent('امروز حالم بده', { provider: 'gemini', gemini: 'm', openrouter: 'o' }, { gemini: 'k' });
    assert.equal(intent, 'chat');
  });
  assert.equal(calls, 0);
});

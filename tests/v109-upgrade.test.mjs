import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { generate } from '../supabase/functions/_shared/ai.ts';
import { selectToolIntent, needsClassifier, CLASSIFY_DEADLINE_MS } from '../supabase/functions/_shared/intent-model.ts';
import { encodeTimings, decodeTimings } from '../supabase/functions/_shared/latency.ts';
import { createStreamDraft, canFinalizeSingle } from '../supabase/functions/_shared/stream-draft.ts';

const src = (p) => readFileSync(new URL('../supabase/functions/' + p, import.meta.url), 'utf8');
const tick = () => new Promise((r) => setTimeout(r, 0));

function sse(chunks) {
  return new Response(new ReadableStream({
    start(controller) {
      const enc = new TextEncoder();
      for (const chunk of chunks) controller.enqueue(enc.encode(chunk));
      controller.close();
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test('stage timings round-trip in a compact marker and ignore real error codes', () => {
  const encoded = encodeTimings({ classify: 850, model: 1400, total: 2520 });
  assert.ok(encoded.length <= 35, 'must fit the metrics error_code column');
  assert.deepEqual(decodeTimings(encoded), { classify: 850, model: 1400, total: 2520 });
  assert.equal(decodeTimings('AI_503'), null);
  assert.equal(decodeTimings('EMPTY'), null);
  assert.equal(decodeTimings(null), null);
  assert.equal(decodeTimings(encodeTimings({ classify: 5, model: 5, total: 1 })).total, 10);
});

test('Gemini streaming accumulates SSE chunks and reports usage', async () => {
  const deltas = [];
  let calledUrl = '';
  const fetcher = async (url) => {
    calledUrl = String(url);
    return sse([
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'سلام ' }] } }] })}\n\n`,
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'دنیا' }] } }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } })}\n\n`,
    ]);
  };
  const r = await generate(
    { provider: 'gemini', gemini: 'gemini-3.5-flash-lite', openrouter: '' },
    { gemini: 'key' },
    [{ role: 'user', parts: [{ text: 'x' }] }],
    'sys',
    { fetcher, onDelta: (full) => deltas.push(full) },
  );
  assert.match(calledUrl, /:streamGenerateContent\?alt=sse$/);
  assert.equal(r.text, 'سلام دنیا');
  assert.deepEqual(deltas, ['سلام ', 'سلام دنیا']);
  assert.equal(r.usage.input, 3);
  assert.equal(r.usage.output, 2);
});

test('OpenRouter streaming sends stream flags and parses delta usage', async () => {
  const bodies = [];
  const deltas = [];
  const fetcher = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return sse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'یک' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: ' دو' } }], usage: { prompt_tokens: 4, completion_tokens: 2 } })}\n\n`,
      'data: [DONE]\n\n',
    ]);
  };
  const r = await generate(
    { provider: 'openrouter', gemini: 'g', openrouter: 'x/m' },
    { gemini: '', openrouter: 'k' },
    [{ role: 'user', parts: [{ text: 'x' }] }],
    'sys',
    { fetcher, onDelta: (full) => deltas.push(full) },
  );
  assert.equal(bodies[0].stream, true);
  assert.equal(bodies[0].stream_options.include_usage, true);
  assert.equal(bodies[0]['X-Title'], undefined);
  assert.equal(r.text, 'یک دو');
  assert.deepEqual(deltas, ['یک', 'یک دو']);
  assert.equal(r.usage.input, 4);
  assert.equal(r.usage.output, 2);
});

test('a stream that cannot start falls back to the normal non-streaming request', async () => {
  let calls = 0;
  const deltas = [];
  const fetcher = async (url) => {
    calls++;
    if (String(url).includes(':streamGenerateContent')) return new Response('{}', { status: 400 });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'پاسخ کامل' }] } }] }), { status: 200 });
  };
  const r = await generate(
    { provider: 'gemini', gemini: 'g', openrouter: '' },
    { gemini: 'k' },
    [{ role: 'user', parts: [{ text: 'x' }] }],
    'sys',
    { fetcher, retry: true, onDelta: (full) => deltas.push(full) },
  );
  assert.equal(calls, 2);
  assert.equal(r.text, 'پاسخ کامل');
  assert.equal(deltas.length, 0, 'fallback shows only the final message');
});

test('stream draft sends once, edits with throttle, finalizes and never deletes the final message', async () => {
  const calls = [];
  let id = 1;
  const tg = async (method, payload) => {
    calls.push({ method, payload });
    return method === 'sendMessage' ? { message_id: id++ } : true;
  };
  const draft = createStreamDraft(tg, 9, { minIntervalMs: 0, minChars: 1 });
  draft.push('سلام این یک تست');
  await tick();
  assert.equal(calls.at(-1).method, 'sendMessage');
  draft.push('سلام این یک تست ادامه دارد');
  await tick();
  assert.equal(calls.at(-1).method, 'editMessageText');
  assert.equal(await draft.finalize('**پایان**'), true);
  assert.equal(calls.at(-1).method, 'editMessageText');
  assert.match(calls.at(-1).payload.text, /<b>پایان<\/b>/);
  await draft.discard();
  assert.ok(!calls.some((c) => c.method === 'deleteMessage'), 'consumed draft must stay visible');

  const calls2 = [];
  const tg2 = async (method, payload) => {
    calls2.push({ method, payload });
    return method === 'sendMessage' ? { message_id: 5 } : true;
  };
  const draft2 = createStreamDraft(tg2, 9, { minIntervalMs: 0, minChars: 1 });
  draft2.push('متن نیمه‌کاره');
  await tick();
  await draft2.discard();
  assert.ok(calls2.some((c) => c.method === 'deleteMessage' && c.payload.message_id === 5));
});

test('single-message finalize only applies to plain prose that fits one message', () => {
  assert.equal(canFinalizeSingle('یک پاسخ کوتاه', 'chat', 'سلام'), true);
  assert.equal(canFinalizeSingle('```js\nx\n```', 'chat', 'کد'), false);
  assert.equal(canFinalizeSingle('خلاصه', 'chat', 'خلاصه‌اش کن'), false);
  assert.equal(canFinalizeSingle('متن', 'translate', 'ترجمه کن'), false);
  assert.equal(canFinalizeSingle('آ'.repeat(4000), 'chat', 'طولانی'), false);
});

test('intent routing has a tighter deadline, skips how-to questions and drops noisy hint words', async () => {
  assert.ok(CLASSIFY_DEADLINE_MS <= 2000);
  assert.equal(needsClassifier('یه شعر درباره آب بگو'), false);
  assert.equal(needsClassifier('هفته پیش رفتم پارک'), false);
  assert.equal(needsClassifier('فردا ساعت ۵ چی داریم'), true);
  let calls = 0;
  const fetcher = async () => {
    calls++;
    return new Response('{}', { status: 200 });
  };
  const intent = await selectToolIntent(
    'چطور ساعت هوشمند بخرم',
    { provider: 'openrouter', gemini: 'g', openrouter: 'o' },
    { gemini: '', openrouter: 'k' },
    fetcher,
  );
  assert.equal(intent, 'chat');
  assert.equal(calls, 0, 'how-to questions never trigger the classifier');
});

test('timings, streaming and admin latency report are wired into the entrypoints', () => {
  const gateway = src('saeed-ai-ui/index.ts');
  assert.match(gateway, /timings: \{ started: startedAt, classify: classifyMs \}/);
  assert.match(gateway, /v10_9_progressive_replies: true/);
  const conversation = src('saeed-ai-ui/core/conversation.ts');
  assert.match(conversation, /createStreamDraft/);
  assert.match(conversation, /encodeTimings/);
  const work = src('saeed-ai-v7/core/work.ts');
  assert.match(work, /createStreamDraft/);
  assert.match(work, /encodeTimings/);
  assert.match(src('saeed-ai-v7/core/admin.ts'), /decodeTimings/);
  assert.match(src('saeed-ai-v7/index.ts'), /v10_9_stage_timings: true/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// Imported first: registers the module hooks before any bot module loads.
import { runBotPath } from './helpers/bot-path-mock.mjs';
const { inferToolIntent } = await import('../supabase/functions/_shared/tool-intent.ts');
const { selectToolIntent } = await import('../supabase/functions/_shared/intent-model.ts');
const { isFreshInfoQuestion, isFollowUpQuestion, needsSearchFollowUp, isVerifiedSearchAnswer } = await import('../supabase/functions/_shared/fresh-search.ts');
const { webQuery, planWebTurn, chatErrorMessage, SEARCH_CLARIFY } = await import('../supabase/functions/_shared/chat-engine.ts');
const { groundedSearch, searchMessage, extractSources } = await import('../supabase/functions/_shared/web-search.ts');

const src = (p) => readFileSync(new URL('../supabase/functions/' + p, import.meta.url), 'utf8');
const turn = (role, text) => ({ role, parts: [{ text }] });

async function withMockFetch(fetcher, run) {
  const original = globalThis.fetch;
  globalThis.fetch = fetcher;
  try { return await run(); } finally { globalThis.fetch = original; }
}

const SEARCH_ANSWER = 'گوگل مدل Gemini 4 Helium را معرفی کرد.\n\n📚 منابع:\nhttps://example.com/helium\n⏱ زمان بررسی: ۱۴۰۵/۰۹/۲۸';

async function captureSearch(input, provider = 'gemini') {
  let captured;
  const fetcher = async (url, init) => {
    captured = { url: String(url), body: JSON.parse(init.body) };
    if (provider === 'gemini') {
      return new Response(JSON.stringify({
        candidates: [{
          content: { parts: [{ text: 'پاسخ' }] },
          groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.com/ok', title: 'منبع' } }] },
        }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      choices: [{
        message: {
          content: 'پاسخ',
          annotations: [{ url_citation: { url: 'https://example.com/ok', title: 'منبع' } }],
        },
      }],
    }), { status: 200 });
  };
  const cfg = provider === 'gemini'
    ? { provider: 'gemini', gemini: 'gemini-3.5-flash', openrouter: 'x/y', search: 'gemini-3.5-flash' }
    : { provider: 'openrouter', gemini: 'g', openrouter: 'x/y', search: 's' };
  const keys = provider === 'gemini' ? { gemini: 'k' } : { gemini: 'k', openrouter: 'ok' };
  const r = await groundedSearch(input, 'public system without memory', cfg, keys, fetcher, { timeZone: 'Asia/Tehran' });
  const sent = provider === 'gemini'
    ? captured.body.contents[0].parts[0].text
    : captured.body.messages.at(-1).content;
  const system = provider === 'gemini'
    ? captured.body.systemInstruction.parts[0].text
    : captured.body.messages[0].content;
  return { sent, system, text: r.text };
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
    assert.match(file, /planWebTurn\(history, prompt, query\)/);
    assert.match(file, /systemPrompt\((?:pref|p), \[\], \{/);
  }
});

test('«جمنای ۴ هلیوم اومده؟» searches without «جدید» in both bot paths', async () => {
  const q = 'جمنای ۴ هلیوم اومده؟';
  assert.equal(isFreshInfoQuestion(q), true);
  assert.equal(isFollowUpQuestion(q), false);
  assert.equal(inferToolIntent(q), 'web');
  let calls = 0;
  await withMockFetch(async () => { calls++; return new Response('{}', { status: 500 }); }, async () => {
    const intent = await selectToolIntent(q, { provider: 'gemini', gemini: 'm', openrouter: 'o' }, { gemini: 'k' });
    assert.equal(intent, 'web');
  });
  assert.equal(calls, 0, 'no classifier call is needed');
  const history = [turn('user', 'متن خصوصی خانوادگی'), turn('model', 'جواب خصوصی')];
  for (const path of ['gateway', 'processor']) {
    const entry = path === 'gateway' ? src('saeed-ai-ui/core/conversation.ts') : src('saeed-ai-v7/core/work.ts');
    assert.match(entry, /planWebTurn\(history, prompt, query\)/, `${path} must use the shared planner`);
    const plan = planWebTurn(history, q, q);
    assert.equal(plan.route, 'web', `${path} routes the fresh question to web`);
    assert.equal(plan.input, 'Current question:\n' + q, `${path} sends only the current question`);
    for (const provider of ['gemini', 'openrouter']) {
      const captured = await captureSearch(plan.input, provider);
      assert.equal(captured.sent, plan.input, `${path}/${provider} sends the exact search text`);
      assert.doesNotMatch(captured.sent + captured.system, /متن خصوصی|جواب خصوصی/);
    }
  }
});

test('an independent request after a search stays in normal chat in both bot paths', async () => {
  const history = [
    turn('user', 'متن خصوصی خانوادگی'),
    turn('model', 'جواب خصوصی'),
    turn('user', 'مدل جدید گوگل چطوره؟'),
    turn('model', SEARCH_ANSWER),
  ];
  const q = 'مثلاً یه پیام تولد برای خواهرم بنویس';
  assert.equal(isFreshInfoQuestion(q), false);
  assert.equal(isFollowUpQuestion(q), false);
  assert.equal(needsSearchFollowUp(history, q), false);
  assert.equal(inferToolIntent(q), 'chat');
  for (const path of ['gateway', 'processor']) {
    const plan = planWebTurn(history, q, q);
    assert.equal(plan.route, 'chat', `${path} keeps it in chat`);
    assert.equal(plan.clarify, undefined, `${path} does not ask the user for a reference`);
    let calls = 0;
    await withMockFetch(async () => { calls++; return new Response('{}', { status: 500 }); }, async () => {
      const intent = await selectToolIntent(q, { provider: 'gemini', gemini: 'm', openrouter: 'o' }, { gemini: 'k' });
      assert.equal(intent, 'chat');
    });
    assert.equal(calls, 0, `${path} does not call search or classifier`);
  }
});

test('follow-up chain keeps topic and relevant result with minimal context, never private history', async () => {
  const followAnswer = 'مثلاً Gemini 4 Helium؛ مدل تازه گوگل.\n\n📚 منابع:\nhttps://example.com/helium2\n⏱ زمان بررسی: ۱۴۰۵/۰۹/۲۸';
  const history = [
    turn('user', 'سلام قدیمی درباره چیز خصوصی من'),
    turn('model', 'جواب قدیمی'),
    turn('user', 'مدل جدید گوگل چطوره؟'),
    turn('model', SEARCH_ANSWER),
    turn('user', 'مثلاً یکی رو بگو'),
    turn('model', followAnswer),
  ];
  const first = 'مثلاً یکی رو بگو';
  assert.equal(isFollowUpQuestion(first), true);
  assert.equal(needsSearchFollowUp(history.slice(0, 4), first), true);
  const plan1 = planWebTurn(history.slice(0, 4), first, first);
  assert.equal(plan1.route, 'web');
  assert.match(plan1.input, /Previous user question \(context only\):\nمدل جدید گوگل چطوره؟/);
  assert.doesNotMatch(plan1.input, /سلام قدیمی|جواب قدیمی|جواب خصوصی/);

  const link = 'لینکشو بده';
  assert.equal(isFollowUpQuestion(link), true);
  assert.equal(needsSearchFollowUp(history, link), true);
  for (const path of ['gateway', 'processor']) {
    const entry = path === 'gateway' ? src('saeed-ai-ui/core/conversation.ts') : src('saeed-ai-v7/core/work.ts');
    assert.match(entry, /planWebTurn\(history, prompt, query\)/, `${path} must use the shared planner`);
    const plan = planWebTurn(history, link, link);
    assert.equal(plan.route, 'web', `${path} searches for the link follow-up`);
    assert.match(plan.input, /Previous user question \(context only\):\nمدل جدید گوگل چطوره؟/, 'topic is kept');
    assert.match(plan.input, /Relevant previous result \(context only\):\nمثلاً Gemini 4 Helium؛ مدل تازه گوگل\./, 'relevant result is kept');
    assert.match(plan.input, /Current question:\nلینکشو بده/);
    assert.doesNotMatch(plan.input, /سلام قدیمی|جواب قدیمی|جواب خصوصی|متن خصوصی/, 'private/unrelated and full history are not sent');
    assert.ok(plan.input.length < 1400, 'context stays bounded');
    for (const provider of ['gemini', 'openrouter']) {
      const captured = await captureSearch(plan.input, provider);
      assert.equal(captured.sent, plan.input, `${path}/${provider} sends the exact minimal context`);
      assert.doesNotMatch(captured.system, /خصوصی/);
    }
  }
});

test('an unclear follow-up reference asks the user instead of searching', () => {
  const link = 'لینکشو بده';
  assert.equal(isFollowUpQuestion(link), true);
  const casual = planWebTurn([turn('user', 'سلام'), turn('model', 'سلام حاجی!')], link, link);
  assert.equal(casual.route, 'chat');
  assert.equal(casual.clarify, SEARCH_CLARIFY);
  assert.match(casual.clarify, /؟/);
  const failed = planWebTurn([
    turn('user', 'مدل جدید گوگل چطوره؟'),
    turn('model', '❌ نتونستم تأیید کنم'),
  ], link, link);
  assert.equal(failed.route, 'chat');
  assert.equal(failed.clarify, SEARCH_CLARIFY);
});

test('follow-up uses only the verified search topic and result, never older chat', () => {
  const history = [
    turn('user', 'سلام قدیمی درباره چیز خصوصی من'),
    turn('model', 'جواب قدیمی'),
    turn('user', 'مدل جدید گوگل چطوره؟'),
    turn('model', SEARCH_ANSWER),
  ];
  const follow = 'مثلاً یکی رو بگو';
  assert.equal(isFollowUpQuestion(follow), true);
  assert.equal(isVerifiedSearchAnswer(SEARCH_ANSWER), true);
  assert.equal(needsSearchFollowUp(history, follow), true);
  const query = webQuery(history, follow);
  assert.match(query, /Previous user question \(context only\):\nمدل جدید گوگل چطوره؟/);
  assert.match(query, /Relevant previous result \(context only\):\nگوگل مدل Gemini 4 Helium را معرفی کرد\./);
  assert.match(query, /Current question:\nمثلاً یکی رو بگو/);
  assert.doesNotMatch(query, /سلام قدیمی|جواب قدیمی/, 'older unrelated turns are not sent');
  assert.doesNotMatch(query, /https:\/\/example\.com/, 'source block is not copied');
  assert.doesNotMatch(query, /حافظه|memory/i);

  const unverified = [turn('user', 'مدل جدید گوگل چطوره؟'), turn('model', 'جواب کامل قبلی با جزئیات زیاد')];
  assert.equal(needsSearchFollowUp(unverified, follow), false);
  assert.doesNotMatch(webQuery(unverified, follow), /Previous user question|Relevant previous result/);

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

const VERIFIED = 'گوگل مدل Gemini 4 Helium را عرضه کرد.\n\n📚 منابع:\nمنبع\nhttps://example.com/helium\n⏱ زمان بررسی: ۱۴۰۵/۰۹/۲۸';
const NOTE = 'یادداشت خصوصی درباره خواستگاری خواهرم';
const ACK = 'باشه، این یادداشت خصوصی می‌مونه.';
const FOLLOW_VERIFIED = 'مثلاً Gemini 4 Helium؛ مدل تازه گوگل.\n\n📚 منابع:\nhttps://example.com/helium2\n⏱ زمان بررسی: ۱۴۰۵/۰۹/۲۸';

async function bothPaths(history, prompt, provider = 'gemini') {
  const out = {};
  for (const path of ['gateway', 'processor']) {
    out[path] = await runBotPath(path, { history, prompt, provider });
  }
  return out;
}

test('both bot paths send only the current question for fresh-info input', async () => {
  for (const q of ['مدل جدید گوگل چطوره؟', 'جمنای ۴ هلیوم اومده؟']) {
    const history = [turn('user', NOTE), turn('model', ACK)];
    for (const provider of ['gemini', 'openrouter']) {
      const runs = await bothPaths(history, q, provider);
      for (const [path, r] of Object.entries(runs)) {
        assert.equal(r.searchCalls.length, 1, `${path}/${provider} reaches grounded search`);
        assert.equal(r.generateCalls.length, 0, `${path}/${provider} does not call chat`);
        const call = r.searchCalls[0];
        assert.equal(call.sent, 'Current question:\n' + q, `${path}/${provider} sends the exact question`);
        assert.doesNotMatch(call.sent + call.system + JSON.stringify(call.body), /خواستگاری|یادداشت خصوصی|باشه، این یادداشت/);
      }
    }
  }
});

test('both bot paths keep an independent request after search in normal chat', async () => {
  const history = [turn('user', NOTE), turn('model', ACK), turn('user', 'مدل جدید گوگل چطوره؟'), turn('model', VERIFIED)];
  const q = 'مثلاً یه پیام تولد برای خواهرم بنویس';
  for (const provider of ['gemini', 'openrouter']) {
    const runs = await bothPaths(history, q, provider);
    for (const [path, r] of Object.entries(runs)) {
      assert.equal(r.searchCalls.length, 0, `${path}/${provider} does not search`);
      assert.equal(r.generateCalls.length, 1, `${path}/${provider} calls normal chat`);
      assert.match(r.generateCalls[0].contents.at(-1).parts.at(-1).text, /بنویس/);
      assert.ok(r.delivered.length > 0, `${path}/${provider} delivers the chat answer`);
    }
  }
});

test('both bot paths keep the previous follow-up chain linked to the same verified search', async () => {
  const history = [
    turn('user', NOTE), turn('model', ACK),
    turn('user', 'مدل جدید گوگل چطوره؟'), turn('model', VERIFIED),
    turn('user', 'مثلاً یکی رو بگو'), turn('model', FOLLOW_VERIFIED),
  ];
  const link = 'لینکشو بده';
  for (const provider of ['gemini', 'openrouter']) {
    const runs = await bothPaths(history, link, provider);
    for (const [path, r] of Object.entries(runs)) {
      assert.equal(r.searchCalls.length, 1, `${path}/${provider} searches the link follow-up`);
      assert.equal(r.generateCalls.length, 0);
      const call = r.searchCalls[0];
      assert.equal(call.sent,
        'Previous user question (context only):\nمدل جدید گوگل چطوره؟\n\n' +
        'Relevant previous result (context only):\nمثلاً Gemini 4 Helium؛ مدل تازه گوگل.\n\n' +
        'Current question:\nلینکشو بده',
        `${path}/${provider} sends topic, relevant result and current question only`);
      assert.doesNotMatch(call.sent + call.system + JSON.stringify(call.body), /خواستگاری|یادداشت خصوصی|باشه، این یادداشت|https:\/\//);
    }
  }
});

test('after a private note, the search→link scenario links only to that verified search', async () => {
  const history = [turn('user', NOTE), turn('model', ACK), turn('user', 'کدوم مدل جدید گوگل عرضه شده؟'), turn('model', VERIFIED)];
  for (const provider of ['gemini', 'openrouter']) {
    const runs = await bothPaths(history, 'لینکشو بده', provider);
    for (const [path, r] of Object.entries(runs)) {
      assert.equal(r.searchCalls.length, 1, `${path}/${provider} searches`);
      const call = r.searchCalls[0];
      assert.equal(call.sent,
        'Previous user question (context only):\nکدوم مدل جدید گوگل عرضه شده؟\n\n' +
        'Relevant previous result (context only):\nگوگل مدل Gemini 4 Helium را عرضه کرد.\n\n' +
        'Current question:\nلینکشو بده',
        `${path}/${provider} links only to the verified search`);
      assert.doesNotMatch(call.sent + call.system + JSON.stringify(call.body), /خواستگاری|یادداشت خصوصی|باشه، این یادداشت/, 'the private note never reaches the web request');
    }
  }
});

test('a «📚 منابع» label without a real source link is not search evidence', async () => {
  const fake = 'پاسخ عادی\n\n📚 منابع:\nمنبع معتبری برای این پاسخ ثبت نشده.';
  assert.equal(isVerifiedSearchAnswer(fake), false);
  const history = [turn('user', NOTE), turn('model', ACK), turn('user', 'مدل جدید گوگل چطوره؟'), turn('model', fake)];
  const runs = await bothPaths(history, 'لینکشو بده');
  for (const [path, r] of Object.entries(runs)) {
    assert.equal(r.searchCalls.length, 0, `${path} does not search without verified context`);
    assert.equal(r.generateCalls.length, 0, `${path} does not guess`);
    assert.ok(r.delivered.includes(SEARCH_CLARIFY), `${path} asks the user`);
    assert.doesNotMatch(r.delivered.join('\n'), /خواستگاری|یادداشت خصوصی/);
  }
});

test('«بیشتر توضیح بده» after a normal answer and «کدوم رنگ به این طرح میاد؟» after search stay chat in both paths', async () => {
  const cases = [
    { history: [turn('user', NOTE), turn('model', ACK), turn('user', 'مدل جدید گوگل چطوره؟'), turn('model', 'پاسخ عادی بدون منبع')], prompt: 'بیشتر توضیح بده' },
    { history: [turn('user', 'مدل جدید گوگل چطوره؟'), turn('model', VERIFIED)], prompt: 'کدوم رنگ به این طرح میاد؟' },
  ];
  for (const c of cases) {
    const runs = await bothPaths(c.history, c.prompt);
    for (const [path, r] of Object.entries(runs)) {
      assert.equal(r.searchCalls.length, 0, `${path}: «${c.prompt}» must not search`);
      assert.equal(r.generateCalls.length, 1, `${path}: «${c.prompt}» must use normal chat`);
      assert.ok(!r.delivered.includes(SEARCH_CLARIFY), `${path}: «${c.prompt}» must not ask for a search reference`);
    }
  }
});

test('both paths do not walk back to an older search when the last answer is chat', async () => {
  const history = [turn('user', 'مدل جدید گوگل چطوره؟'), turn('model', VERIFIED), turn('user', 'سلام'), turn('model', 'سلام! چطوری؟')];
  const runs = await bothPaths(history, 'لینکشو بده');
  for (const [path, r] of Object.entries(runs)) {
    assert.equal(r.searchCalls.length, 0, `${path} does not reuse an older search`);
    assert.equal(r.generateCalls.length, 0, `${path} does not guess`);
    assert.ok(r.delivered.includes(SEARCH_CLARIFY), `${path} asks the user`);
  }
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

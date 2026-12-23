import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { installGateway, resetGateway, state } from './helpers/gateway-inline-mock.mjs';
import { fakeDb } from './helpers/fake-db.mjs';
import { INLINE_SYSTEM } from '../supabase/functions/_shared/inline-mode.ts';

const handler = await installGateway();
let updateId = 1000;

function postInline({ uid, id, query, update, target = handler }) {
  const req = new Request('https://example.test/functions/v1/saeed-ai-ui', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'secret' },
    body: JSON.stringify({
      update_id: update ?? ++updateId,
      inline_query: { id, from: { id: uid }, query, offset: '' },
    }),
  });
  return target(req);
}

const answers = () => state.telegram.filter((x) => x.method === 'answerInlineQuery');
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const until = async (cond, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw Error('condition timeout');
    await new Promise((r) => setTimeout(r, 15));
  }
};

test('inline webhook denies unauthorized users without any model call', async () => {
  resetGateway({ accessVerdict: 'denied' });
  const res = await postInline({ uid: 101, id: 'q-deny', query: 'خلاصه یک متن مهم' });
  assert.equal(res.status, 200);
  await Promise.all(state.pending);
  assert.equal(state.generateCalls.length, 0, 'no paid model request for a denied user');
  assert.equal(answers().length, 1);
  assert.deepEqual(answers()[0].payload.results, []);
});

test('inline webhook answers an allowed user with the fake model and passes its deadline/signal', async () => {
  resetGateway();
  await postInline({ uid: 102, id: 'q-ok', query: 'خلاصه این متن طولانی درباره هوش مصنوعی است' });
  await Promise.all(state.pending);
  assert.equal(state.generateCalls.length, 1);
  const call = state.generateCalls[0];
  assert.equal(call.system, INLINE_SYSTEM);
  assert.match(call.contents[0].parts[0].text, /Summarize/);
  assert.equal(call.opts.search, false);
  assert.equal(call.opts.timeoutMs, 8000, 'provider request gets the inline deadline');
  assert.ok(call.opts.signal instanceof AbortSignal, 'provider request is cancellable');
  assert.equal(answers().length, 1);
  const payload = answers()[0].payload;
  assert.equal(payload.inline_query_id, 'q-ok');
  assert.equal(payload.cache_time, 300);
  assert.equal(payload.is_personal, true);
  assert.equal(payload.results.length, 1);
  assert.equal(payload.results[0].input_message_content.message_text, 'پاسخ آزمایشی');
});

test('inline enforces rate limit and the daily model usage cap before any model call', async () => {
  resetGateway({ rateOk: false });
  await postInline({ uid: 103, id: 'q-rate', query: 'خلاصه یک متن تستی' });
  await Promise.all(state.pending);
  assert.equal(state.generateCalls.length, 0);
  assert.match(answers().at(-1).payload.results[0].input_message_content.message_text, /آروم‌تر/);

  const now = new Date().toISOString();
  resetGateway({
    db: fakeDb({
      saeed_ai_metrics: [{
        telegram_user_id: 104, provider: 'gemini', model: 'mock', input_tokens: 600000,
        output_tokens: 0, status: 'success', created_at: now,
      }],
    }),
  });
  await postInline({ uid: 104, id: 'q-cap', query: 'خلاصه یک متن تستی' });
  await Promise.all(state.pending);
  assert.equal(state.generateCalls.length, 0, 'over the daily cap: no paid inline call');
  assert.match(answers().at(-1).payload.results[0].input_message_content.message_text, /سقف مصرف امروزت/);

  // A personal API key is exempt from the bot-wide daily cap, like chat.
  resetGateway({ personal: true });
  await postInline({ uid: 105, id: 'q-byok', query: 'خلاصه یک متن تستی' });
  await Promise.all(state.pending);
  assert.equal(state.generateCalls.length, 1);
});

test('an unreadable usage table blocks inline instead of allowing a paid request', async () => {
  resetGateway();
  state.db = {
    from: () => {
      const q = {
        select: () => q, eq: () => q, gte: () => q,
        limit: async () => ({ data: null, error: { code: 'DB_DOWN' } }),
      };
      return q;
    },
    rpc: async () => ({ data: null, error: null }),
  };
  await postInline({ uid: 106, id: 'q-usage-down', query: 'خلاصه یک متن تستی' });
  await Promise.all(state.pending);
  assert.equal(state.generateCalls.length, 0);
  assert.match(answers().at(-1).payload.results[0].input_message_content.message_text, /نمی‌تونم آمار مصرف/);
});

test('fast typing answers only the newest inline query and cancels the older paid request', async () => {
  resetGateway();
  await postInline({ uid: 107, id: 'q-a', query: 'خلاصه متن اول' });
  await postInline({ uid: 107, id: 'q-b', query: 'ترجمه Hello world' });
  await Promise.all(state.pending);
  assert.equal(state.generateCalls.length, 1, 'debounce drops the superseded keystroke before the model');
  assert.equal(answers().length, 1);
  assert.equal(answers()[0].payload.inline_query_id, 'q-b');
  assert.match(answers()[0].payload.results[0].title, /ترجمه/);

  // Newer query arriving while the older model call is already in flight.
  resetGateway({
    model: (_contents, _system, opts) => {
      const n = state.generateCalls.length;
      if (n === 1) {
        return new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => reject(Error('ABORTED')));
        });
      }
      return Promise.resolve({ text: 'جواب تازه', usage: {}, model: 'mock', provider: 'gemini', sources: 0 });
    },
  });
  await postInline({ uid: 108, id: 'q-old', query: 'خلاصه متن قدیمی' });
  await until(() => state.generateCalls.length === 1);
  await postInline({ uid: 108, id: 'q-new', query: 'ترجمه Good morning' });
  await until(() => answers().length >= 1, 4000);
  await flush();
  assert.equal(state.generateCalls.length, 2);
  assert.equal(state.generateCalls[0].opts.signal.aborted, true, 'old paid model request was aborted');
  assert.equal(answers().length, 1, 'no stale answer or stale error was posted');
  assert.equal(answers()[0].payload.inline_query_id, 'q-new');
  assert.equal(answers()[0].payload.results[0].input_message_content.message_text, 'جواب تازه');
});

test('inline skips a superseded query whose persistent claim completes late', async () => {
  const oldUpdate = ++updateId;
  const newUpdate = ++updateId;
  const database = fakeDb();
  const originalRpc = database.rpc;
  let claimWaiting = false;
  let releaseClaim;
  const claimGate = new Promise((resolve) => { releaseClaim = resolve; });
  database.rpc = async (name, args) => {
    const result = await originalRpc(name, args);
    if (name === 'saeed_ai_inline_claim' && args.p_update_id === oldUpdate) {
      claimWaiting = true;
      await claimGate;
    }
    return result;
  };
  resetGateway({
    db: database,
    model: () => Promise.resolve({
      text: 'پاسخ جدید', usage: { input: 20, output: 10 }, model: 'mock-model', provider: 'gemini', sources: 0,
    }),
  });
  try {
    await postInline({ uid: 124, id: 'q-delayed-claim', query: 'خلاصه متن قدیمی', update: oldUpdate });
    await until(() => claimWaiting);
    assert.equal(state.generateCalls.length, 0);
    await postInline({ uid: 124, id: 'q-latest-claim', query: 'ترجمه Hello world', update: newUpdate });
    await until(() => state.generateCalls.length === 1);
  } finally {
    releaseClaim();
    await Promise.all(state.pending);
  }
  assert.equal(state.generateCalls.length, 1, 'no paid model call for the stale query');
  assert.equal(answers().length, 1);
  assert.equal(answers()[0].payload.inline_query_id, 'q-latest-claim');
  const rows = database.rows('saeed_ai_metrics');
  const oldRow = rows.find((r) => r.telegram_update_id === oldUpdate);
  const newRow = rows.find((r) => r.telegram_update_id === newUpdate);
  assert.equal(oldRow?.status, 'failed');
  assert.equal(oldRow?.error_code, 'INLINE_SUPERSEDED');
  assert.equal(oldRow?.input_tokens, null);
  assert.equal(oldRow?.output_tokens, null);
  assert.equal(newRow?.status, 'success');
  assert.equal(newRow?.input_tokens, 20);
  assert.equal(newRow?.output_tokens, 10);
});

test('inline timeout aborts the model request and returns a short error result', async () => {
  resetGateway({
    model: (_contents, _system, opts) => new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => reject(Error('ABORTED')));
    }),
  });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await postInline({ uid: 109, id: 'q-slow', query: 'خلاصه یک متن کند' });
    await Promise.all([Promise.resolve()]);
    mock.timers.tick(500); // debounce ends, model starts
    await flush();
    assert.equal(state.generateCalls.length, 1);
    mock.timers.tick(8000); // hard deadline fires and aborts the request
    await flush();
    assert.equal(state.generateCalls[0].opts.signal.aborted, true, 'timed-out provider call is aborted');
    assert.equal(answers().length, 1);
    assert.equal(answers()[0].payload.inline_query_id, 'q-slow');
    assert.match(answers()[0].payload.results[0].input_message_content.message_text, /نتونستم جواب بدم/);
  } finally {
    mock.timers.reset();
  }
});

test('inline records real token usage like chat and never double counts a repeated update', async () => {
  resetGateway({
    model: () => Promise.resolve({
      text: 'پاسخ مصرفی', usage: { input: 120, output: 30 }, model: 'mock-model', provider: 'gemini', sources: 0,
    }),
  });
  const update = ++updateId;
  await postInline({ uid: 111, id: 'q-usage', query: 'خلاصه یک متن تستی', update });
  await Promise.all(state.pending);
  const rows = state.db.rows('saeed_ai_metrics');
  assert.equal(rows.length, 1, 'one usage row for the inline request');
  assert.equal(rows[0].telegram_update_id, update);
  assert.equal(rows[0].telegram_user_id, 111);
  assert.equal(rows[0].status, 'success');
  assert.equal(rows[0].input_tokens, 120);
  assert.equal(rows[0].output_tokens, 30);
  assert.equal(rows[0].model, 'mock-model');
  assert.equal(rows[0].provider, 'gemini');

  // Telegram re-delivers the same update: no second model call and no second row.
  await postInline({ uid: 111, id: 'q-usage', query: 'خلاصه یک متن تستی', update });
  await Promise.all(state.pending);
  assert.equal(state.generateCalls.length, 1, 'duplicate update does not call the model again');
  assert.equal(state.db.rows('saeed_ai_metrics').length, 1, 'duplicate update is not recorded twice');

  // The recorded row counts toward the same daily cap that chat checks.
  resetGateway({
    db: fakeDb({
      saeed_ai_metrics: [{ telegram_update_id: 9001, telegram_user_id: 112, provider: 'gemini', model: 'mock', input_tokens: 600000, output_tokens: 0, status: 'success', created_at: new Date().toISOString() }],
    }),
  });
  await postInline({ uid: 112, id: 'q-after-usage', query: 'خلاصه یک متن تستی' });
  await Promise.all(state.pending);
  assert.equal(state.generateCalls.length, 0, 'usage recorded by inline is visible to the daily cap');
});

test('inline keeps recorded model usage when Telegram delivery fails', async () => {
  resetGateway({
    telegramFail: (method) => method === 'answerInlineQuery',
    model: () => Promise.resolve({
      text: 'پاسخ مصرفی', usage: { input: 120, output: 30 }, model: 'mock-model', provider: 'gemini', sources: 0,
    }),
  });
  const update = ++updateId;
  await postInline({ uid: 121, id: 'q-send-fail', query: 'خلاصه یک متن تستی', update });
  await Promise.all(state.pending);
  const rows = state.db.rows('saeed_ai_metrics');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].telegram_update_id, update);
  assert.equal(rows[0].status, 'success', 'usage is stored even when the answer could not be sent');
  assert.equal(rows[0].input_tokens, 120);
  assert.equal(rows[0].output_tokens, 30);
});

test('inline keeps recorded model usage when a newer query supersedes the answer', async () => {
  let releaseOld;
  resetGateway({
    model: (_contents, _system, _opts) => {
      if (state.generateCalls.length === 1) {
        return new Promise((resolve) => {
          releaseOld = () => resolve({
            text: 'جواب قدیمی', usage: { input: 70, output: 20 }, model: 'mock-model', provider: 'gemini', sources: 0,
          });
        });
      }
      return Promise.resolve({
        text: 'جواب جدید', usage: { input: 10, output: 5 }, model: 'mock-model', provider: 'gemini', sources: 0,
      });
    },
  });
  const oldUpdate = ++updateId;
  await postInline({ uid: 122, id: 'q-old-usage', query: 'خلاصه متن قدیمی', update: oldUpdate });
  await until(() => state.generateCalls.length === 1);
  await postInline({ uid: 122, id: 'q-new-usage', query: 'ترجمه Hello world' });
  releaseOld();
  await until(() => state.db.rows('saeed_ai_metrics')
    .some((r) => r.telegram_update_id === oldUpdate && r.status === 'success'), 4000);
  const oldRow = state.db.rows('saeed_ai_metrics').find((r) => r.telegram_update_id === oldUpdate);
  assert.equal(oldRow.input_tokens, 70);
  assert.equal(oldRow.output_tokens, 20);
  await until(() => answers().some((a) => a.payload.inline_query_id === 'q-new-usage'), 4000);
  assert.equal(answers().some((a) => a.payload.inline_query_id === 'q-old-usage'), false,
    'the stale answer is not posted');
});

test('a repeated inline update on another service instance never calls the model twice', async () => {
  const update = ++updateId;
  resetGateway({
    model: () => {
      const row = state.db.rows('saeed_ai_metrics').find((r) => r.telegram_update_id === update);
      assert.equal(row?.status, 'running', 'update id is persisted before the model call');
      return Promise.resolve({
        text: 'پاسخ آزمایشی', usage: {}, model: 'mock', provider: 'gemini', sources: 0,
      });
    },
  });
  const otherInstance = await installGateway({ fresh: true });
  await postInline({ uid: 123, id: 'q-two-instances', query: 'خلاصه یک متن تستی', update });
  await Promise.all(state.pending);
  assert.equal(state.generateCalls.length, 1);
  state.pending = [];
  // A fresh module instance has an empty in-memory map; only the persistent claim stops the retry.
  await postInline({ uid: 123, id: 'q-two-instances', query: 'خلاصه یک متن تستی', update, target: otherInstance });
  await Promise.all(state.pending);
  assert.equal(state.generateCalls.length, 1, 'duplicate update on another instance does not call the model');
  assert.equal(state.db.rows('saeed_ai_metrics').length, 1);
});

test('a normal chat message through the same webhook never enters the inline path', async () => {
  resetGateway();
  const req = new Request('https://example.test/functions/v1/saeed-ai-ui', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'secret' },
    body: JSON.stringify({
      update_id: ++updateId,
      message: { message_id: 10, from: { id: 110 }, chat: { id: 110, type: 'private' }, text: 'سلام' },
    }),
  });
  const res = await handler(req);
  assert.equal(res.status, 200);
  await Promise.all(state.pending);
  assert.equal(answers().length, 0);
  assert.ok(state.replyCalls.length >= 1, 'normal chat goes to reply()');
});

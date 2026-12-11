import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { generate } from '../supabase/functions/_shared/ai.ts';
import { checkAccess, isAllowed } from '../supabase/functions/_shared/access.ts';
import { userAiContext } from '../supabase/functions/_shared/user-ai.ts';
import { failMessage } from '../supabase/functions/_shared/ai-errors.ts';
import {
  INTERRUPTED_GRACE_MS,
  claimRetry,
  classifyAttempt,
  releaseInterrupted,
} from '../supabase/functions/_shared/recovery.ts';
import { fakeDb } from './helpers/fake-db.mjs';

const read = (p) => readFileSync(fileURLToPath(new URL('../supabase/functions/' + p, import.meta.url)), 'utf8');
const ago = (ms) => new Date(Date.now() - ms).toISOString();

// ---------- interrupted requests ----------

test('an old unanswered attempt is interrupted; a young or answered one is not', async () => {
  const db = fakeDb({
    telegram_chat_messages: [
      { id: 1, telegram_user_id: 7, role: 'user', body: 'سلام', telegram_update_id: 100, created_at: ago(INTERRUPTED_GRACE_MS + 5000) },
      { id: 2, telegram_user_id: 7, role: 'user', body: 'دوباره', telegram_update_id: 101, created_at: ago(INTERRUPTED_GRACE_MS + 5000) },
      { id: 3, telegram_user_id: 7, role: 'model', body: 'جواب', created_at: ago(1000) },
      { id: 4, telegram_user_id: 7, role: 'user', body: 'الان', telegram_update_id: 102, created_at: ago(5000) },
    ],
  });
  assert.equal(await classifyAttempt(db, 7, 100), 'interrupted', 'the next row is another request, not an answer');
  assert.equal(await classifyAttempt(db, 7, 101), 'answered', 'a model reply follows it, so the user was served');
  assert.equal(await classifyAttempt(db, 7, 102), 'in-flight', 'a young attempt may still answer: never duplicate it');
  assert.equal(await classifyAttempt(db, 7, 999), 'unknown', 'nothing stored: the earlier attempt cleaned up after itself');
});

test('an unverifiable age or answer read never announces a failure', async () => {
  const broken = fakeDb({ telegram_chat_messages: [{ id: 1, telegram_user_id: 7, role: 'user', telegram_update_id: 100, created_at: 'not-a-date' }] });
  assert.equal(await classifyAttempt(broken, 7, 100), 'in-flight');
  const answerError = {
    from() {
      const q = {
        select: () => q, eq: () => q, gt: () => q, order: () => q, limit: () => q,
        maybeSingle: async () => ({ data: { id: 1, created_at: ago(INTERRUPTED_GRACE_MS + 5000) }, error: null }),
        then: (res, rej) => Promise.resolve({ data: null, error: { message: 'read failed' } }).then(res, rej),
      };
      return q;
    },
  };
  assert.equal(await classifyAttempt(answerError, 7, 100), 'in-flight');
});

test('an interrupted processor row is handed back to the retry keyboard exactly once', async () => {
  const db = fakeDb({
    saeed_ai_retry: [
      { original_update_id: 100, telegram_user_id: 7, telegram_chat_id: 7, status: 'processing', tool: 'chat', source_message: {} },
      { original_update_id: 101, telegram_user_id: 7, telegram_chat_id: 7, status: 'completed', tool: 'chat', source_message: {} },
    ],
  });
  assert.equal(await releaseInterrupted(db, 7, 100), true);
  assert.equal(db.rows('saeed_ai_retry')[0].status, 'failed');
  assert.equal(await releaseInterrupted(db, 7, 100), false, 'a second takeover finds nothing to release');
  assert.equal(await releaseInterrupted(db, 7, 101), false, 'a completed request is never reopened');
});

// ---------- duplicate replies ----------

test('two retry taps can only claim one failed request', async () => {
  const db = fakeDb({
    saeed_ai_retry: [{ original_update_id: 100, telegram_user_id: 7, telegram_chat_id: 7, status: 'failed', tool: 'chat', source_message: {} }],
  });
  const [a, b] = await Promise.all([claimRetry(db, 7, 7, 100), claimRetry(db, 7, 7, 100)]);
  assert.equal([a, b].filter(Boolean).length, 1, 'the row is consumed by a single claim');
  assert.equal(db.rows('saeed_ai_retry')[0].status, 'retrying');
});

test('a retry claim never crosses users or chats', async () => {
  const db = fakeDb({
    saeed_ai_retry: [{ original_update_id: 100, telegram_user_id: 7, telegram_chat_id: 7, status: 'failed', tool: 'chat', source_message: {} }],
  });
  assert.equal(await claimRetry(db, 8, 7, 100), false);
  assert.equal(await claimRetry(db, 7, 8, 100), false);
  assert.equal(db.rows('saeed_ai_retry')[0].status, 'failed');
});

// ---------- access verdicts ----------

const accessDb = (table, result) => ({
  from(t) {
    const q = {
      select: () => q, eq: () => q, maybeSingle: async () => (t === table ? result : { data: null, error: null }),
    };
    return q;
  },
});

test('an unresolvable access check is unknown, not a silent refusal', async () => {
  const env = { adminId: '1', legacy: [] };
  const failing = accessDb('telegram_bot_user_access', { data: null, error: { message: 'db down' } });
  assert.equal(await checkAccess(failing, env, 5, { type: 'private', id: 5 }), 'unknown');
  assert.equal(await isAllowed(failing, env, 5, { type: 'private', id: 5 }), false, 'the boolean form stays conservative');
  const keyFailing = accessDb('telegram_bot_user_api', { data: null, error: { message: 'db down' } });
  assert.equal(await checkAccess(keyFailing, env, 5, { type: 'private', id: 5 }), 'unknown');
});

test('explicit bans and structural denials stay authoritative', async () => {
  const env = { adminId: '1', legacy: ['2'] };
  const banned = accessDb('telegram_bot_user_access', { data: { enabled: false }, error: null });
  assert.equal(await checkAccess(banned, env, 5, { type: 'private', id: 5 }), 'denied');
  assert.equal(await checkAccess(banned, env, 5, { type: 'group', id: 5 }), 'denied');
  assert.equal(await checkAccess(banned, env, 1, { type: 'private', id: 1 }), 'allowed', 'the env admin is never locked out');
});

// ---------- BYOK never silently overridden ----------

test('an unreadable personal credential fails closed instead of using the bot key', async () => {
  const base = { provider: 'gemini', gemini: 'g', openrouter: 'o', search: 's', daily: 40, chatSearch: true };
  const failing = { async rpc() { return { data: null, error: { code: 'PGRST301' } }; } };
  await assert.rejects(userAiContext(failing, 42, base, { gemini: 'bot-key' }), /USER_API_READ/);
  const throwing = { async rpc() { throw new Error('connection reset'); } };
  await assert.rejects(userAiContext(throwing, 42, base, { gemini: 'bot-key' }), /USER_API_READ/);
  assert.match(failMessage(Error('USER_API_READ')), /کلید شخصی/);
});

test('a user without a personal credential still uses the bot credential', async () => {
  const base = { provider: 'gemini', gemini: 'g', openrouter: 'o', search: 's', daily: 40, chatSearch: true };
  const db = { async rpc(name) { return name === 'nexa_user_api_get' ? { data: [], error: null } : { data: [], error: null }; } };
  const ctx = await userAiContext(db, 42, base, { gemini: 'bot-key' });
  assert.equal(ctx.personal, false);
  assert.equal(ctx.keys.gemini, 'bot-key');
});

// ---------- transient provider failures ----------

const OR = { provider: 'openrouter', gemini: 'g', openrouter: 'x/y' };
const OR_KEYS = { gemini: '', openrouter: 'or-key' };
const PROMPT = [{ role: 'user', parts: [{ text: 'سلام' }] }];
const OK = () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });

test('a request the provider never accepted is repeated exactly once', async () => {
  const statuses = [503, 200];
  const calls = [];
  const fetcher = async (url) => { calls.push(String(url)); const s = statuses.shift(); return s === 200 ? OK() : new Response('{}', { status: s }); };
  const r = await generate(OR, OR_KEYS, PROMPT, 'sys', { fetcher, retry: true });
  assert.equal(r.text, 'ok');
  assert.equal(calls.length, 2);
});

test('a repeated failure is final: no runaway retries', async () => {
  let calls = 0;
  const fetcher = async () => { calls++; return new Response('{}', { status: 500 }); };
  await assert.rejects(generate(OR, OR_KEYS, PROMPT, 'sys', { fetcher, retry: true }), /AI_500/);
  assert.equal(calls, 2, 'one repeat only');
});

test('a final provider error and an opt-out path are never repeated', async () => {
  let calls = 0;
  const bad = async () => { calls++; return new Response('{}', { status: 400 }); };
  await assert.rejects(generate(OR, OR_KEYS, PROMPT, 'sys', { fetcher: bad, retry: true }), /AI_400/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(generate(OR, OR_KEYS, PROMPT, 'sys', { fetcher: bad }), /AI_400/);
  assert.equal(calls, 1, 'retry stays opt-in so the classifier keeps its single call');
});

// ---------- the silent paths are gone ----------

test('a duplicate update is never dropped without a word', () => {
  for (const file of ['saeed-ai-v7/core/work.ts', 'saeed-ai-ui/core/conversation.ts']) {
    const src = read(file);
    assert.doesNotMatch(src, /if \(error\?\.code === "23505"\) return;/, `${file} must recover instead of returning silently`);
    assert.match(src, /classifyAttempt/, `${file} classifies the earlier attempt`);
  }
});

test('both entrypoints separate an unresolvable access check from a refusal', () => {
  assert.match(read('saeed-ai-ui/index.ts'), /verdict === "unknown"/);
  assert.match(read('saeed-ai-v7/index.ts'), /verdict === "unknown"/);
});

test('a failure the user must act on never tells them to press /start', () => {
  assert.doesNotMatch(read('saeed-ai-ui/index.ts'), /\/start رو دوباره بزن/);
  assert.doesNotMatch(read('saeed-ai-v7/index.ts'), /این بخش قاطی کرد/);
});

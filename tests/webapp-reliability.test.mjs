import test from 'node:test';
import assert from 'node:assert/strict';
import { signInitData, handleWebApp } from '../supabase/functions/_shared/webapp.ts';
import { fakeDb } from './helpers/fake-db.mjs';

const TOKEN = '123456:TEST';
const env = { adminId: '1', legacy: [] };
const init = await signInitData({
  auth_date: String(Math.floor(Date.now() / 1000)),
  query_id: 'AAE',
  user: JSON.stringify({ id: 1, first_name: 'سعید' }),
}, TOKEN);
const call = (db, action, extra = {}) => handleWebApp(db, env, TOKEN, init, { action, ...extra });

/** Inject one deterministic PostgREST result without network access. */
function inject(db, table, op, result) {
  const originalFrom = db.from;
  let pending = true;
  db.from = (candidate) => {
    const query = originalFrom(candidate);
    if (candidate !== table) return query;
    const original = query[op].bind(query);
    query[op] = (...args) => {
      original(...args);
      if (pending) {
        pending = false;
        query.then = (resolve, reject) => Promise.resolve(result).then(resolve, reject);
      }
      return query;
    };
    return query;
  };
}

test('single-row mutations surface read/write errors and zero affected rows', async () => {
  const db = fakeDb({ saeed_ai_tasks: [{ id: 1, telegram_user_id: 1, task: 'نان', done: false }] });

  inject(db, 'saeed_ai_tasks', 'select', { data: null, error: { message: 'mock read' } });
  await assert.rejects(call(db, 'task_toggle', { id: 1 }), /WEBAPP_TASK_SAVE/);

  inject(db, 'saeed_ai_tasks', 'update', { data: null, error: { message: 'mock update' } });
  await assert.rejects(call(db, 'task_toggle', { id: 1 }), /WEBAPP_TASK_SAVE/);
  assert.equal(db.rows('saeed_ai_tasks')[0].done, false);

  inject(db, 'saeed_ai_tasks', 'update', { data: [], error: null });
  assert.equal((await call(db, 'task_toggle', { id: 1 })).status, 404);
  assert.equal(db.rows('saeed_ai_tasks')[0].done, false);

  assert.equal((await call(db, 'task_delete', { id: 999 })).status, 404);
  inject(db, 'saeed_ai_tasks', 'delete', { data: null, error: { message: 'mock delete' } });
  await assert.rejects(call(db, 'task_delete', { id: 1 }), /WEBAPP_TASK_SAVE/);
});

test('clear, preference and batch writes reject missing database confirmations', async () => {
  const clearing = fakeDb({ saeed_ai_tasks: [{ id: 1, telegram_user_id: 1, task: 'نان', done: true }] });
  inject(clearing, 'saeed_ai_tasks', 'delete', { data: null, error: { message: 'mock clear' } });
  await assert.rejects(call(clearing, 'task_clear', { done_only: true }), /WEBAPP_TASK_SAVE/);

  const prefs = fakeDb({
    saeed_ai_briefing_preferences: [{ telegram_user_id: 1, enabled: false, send_hour: 7, timezone: 'Asia/Tehran' }],
  });
  inject(prefs, 'saeed_ai_briefing_preferences', 'update', { data: [], error: null });
  await assert.rejects(call(prefs, 'timezone_set', { timezone: 'Europe/Berlin' }), /WEBAPP_PREF/);

  const batch = fakeDb({ saeed_ai_expenses: [] });
  inject(batch, 'saeed_ai_expenses', 'insert', { data: [{ id: 1 }], error: null });
  await assert.rejects(call(batch, 'expenses_add', {
    items: [{ description: 'میوه', amount: 900000 }, { description: 'برنج', amount: 2800000 }],
  }), /WEBAPP_EXPENSE_SAVE/);
});

test('a committed write returns success with an explicit stale-summary warning', async () => {
  const db = fakeDb({ saeed_ai_tasks: [] });
  inject(db, 'saeed_ai_memories', 'select', { data: null, error: { message: 'mock summary read' } });
  const result = await call(db, 'task_add', { text: 'تماس با بانک' });
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.summary_error, true);
  assert.equal(result.body.tasks, undefined, 'no partial summary is presented as fresh');
  assert.equal(db.rows('saeed_ai_tasks').length, 1, 'the committed task remains saved');
});

test('share invite survives summary failure and summary-only reads still fail loudly', async () => {
  const db = fakeDb({ saeed_ai_shopping_invites: [] });
  inject(db, 'saeed_ai_watchers', 'select', { data: null, error: { message: 'mock summary read' } });
  const shared = await call(db, 'shop_share');
  assert.equal(shared.status, 200);
  assert.equal(shared.body.ok, true);
  assert.equal(shared.body.summary_error, true);
  assert.match(String(shared.body.code), /^\d{6}$/);
  assert.equal(db.rows('saeed_ai_shopping_invites').length, 1);
  inject(db, 'saeed_ai_watchers', 'select', { data: null, error: { message: 'mock summary read' } });
  await assert.rejects(call(db, 'summary'), /WEBAPP_READ/);
});

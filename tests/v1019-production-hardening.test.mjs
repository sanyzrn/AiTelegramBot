import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fakeDb, fakeCtx } from './helpers/fake-db.mjs';
import { createInboxDraft, inboxCallback } from '../supabase/functions/_shared/inbox.ts';
import { renderDayCard, dayCardCallback } from '../supabase/functions/_shared/day-card.ts';
import { memorySourceText, usedMemories } from '../supabase/functions/_shared/memory-visible.ts';
import { openSearchHit } from '../supabase/functions/_shared/archive-search.ts';
import { formatLiveSource, formatLiveSources } from '../supabase/functions/_shared/live-sources.ts';
import { briefingExternalSections, fetchCityWeather } from '../supabase/functions/_shared/briefing-sources.ts';
import { groundedSearch } from '../supabase/functions/_shared/web-search.ts';
import { SCHEMA_VERSION } from '../supabase/functions/_shared/version.ts';

/* ------------------------- inbox: crash-safe confirmation ------------------------- */

test('inbox confirm is one atomic RPC: an error leaves no rows and the draft pending for a safe retry', async () => {
  const db = fakeDb();
  const originalRpc = db.rpc;
  let fail = true;
  db.rpc = async (name, args) => {
    if (name === 'saeed_ai_inbox_confirm' && fail) {
      fail = false;
      return { data: null, error: { code: 'NETWORK_DROP' } };
    }
    return originalRpc(name, args);
  };
  const { c, sent } = fakeCtx(db);
  const now = Date.parse('2026-12-19T10:00:00.000Z');
  const id = await createInboxDraft(c, 7, 77, 'forward', 'یادداشت و کار', [
    { kind: 'note', text: 'یادداشت اول', selected: true },
    { kind: 'task', text: 'کار اول', selected: true },
  ], { sourceMessageId: 555 });

  await inboxCallback(c, 7, 77, 'ok', id, NaN, undefined, now);
  assert.equal(db.rows('saeed_ai_notes').length, 0, 'failed confirmation saves nothing');
  assert.equal(db.rows('saeed_ai_tasks').length, 0, 'failed confirmation saves nothing');
  assert.equal(db.rows('saeed_ai_inbox_pending').find((r) => r.id === id).status, 'pending', 'draft is not stuck in processing');
  assert.match(sent.at(-1).text, /هیچ موردی ذخیره نشد/);

  await inboxCallback(c, 7, 77, 'ok', id, NaN, undefined, now);
  assert.equal(db.rows('saeed_ai_notes').length, 1);
  assert.equal(db.rows('saeed_ai_tasks').length, 1);
  assert.equal(db.rows('saeed_ai_notes')[0].source_ref, `inbox:${id}:0`, 'note has its own inbox item reference');
  assert.equal(db.rows('saeed_ai_notes')[0].message_ref, 'tg:77:555', 'note keeps the real Telegram message reference');
  assert.equal(db.rows('saeed_ai_inbox_pending').find((r) => r.id === id).items[0].saved.created, true, 'inserted note is marked created');
  assert.equal(db.rows('saeed_ai_inbox_pending').find((r) => r.id === id).status, 'done');

  // Repeated tap after success never duplicates.
  await inboxCallback(c, 7, 77, 'ok', id, NaN, undefined, now);
  assert.equal(db.rows('saeed_ai_notes').length, 1);
  assert.equal(db.rows('saeed_ai_tasks').length, 1);
});

test('inbox notes from one source message save independently and undo keeps pre-existing notes', async () => {
  const db = fakeDb({
    saeed_ai_notes: [{ id: 90, telegram_user_id: 7, body: 'یادداشت قبلی', source_kind: 'text', source_ref: 'manual:1', message_ref: 'tg:77:555' }],
  });
  const { c } = fakeCtx(db);
  const now = Date.parse('2026-12-19T10:00:00.000Z');
  const id = await createInboxDraft(c, 7, 77, 'forward', 'دو یادداشت', [
    { kind: 'note', text: 'یادداشت اول', selected: true },
    { kind: 'note', text: 'یادداشت دوم', selected: true },
  ], { sourceMessageId: 555 });

  await inboxCallback(c, 7, 77, 'ok', id, NaN, undefined, now);
  const notes = db.rows('saeed_ai_notes');
  assert.equal(notes.length, 3, 'two new notes plus the pre-existing note');
  assert.equal(new Set(notes.map((n) => n.source_ref)).size, 3, 'each note has its own item reference');
  assert.ok(notes.every((n) => n.message_ref === 'tg:77:555'), 'all notes keep the same message reference');
  const draftRow = db.rows('saeed_ai_inbox_pending').find((r) => r.id === id);
  assert.deepEqual(draftRow.items.map((it) => it.saved.created), [true, true]);

  await inboxCallback(c, 7, 77, 'ok', id, NaN, undefined, now);
  assert.equal(db.rows('saeed_ai_notes').length, 3, 'repeat confirm never duplicates');

  await inboxCallback(c, 7, 77, 'undo', id, NaN, undefined, now + 1000);
  assert.equal(db.rows('saeed_ai_notes').length, 1, 'undo removes only notes created by this draft');
  assert.equal(db.rows('saeed_ai_notes')[0].id, 90, 'pre-existing note with the same message reference survives');
});

test('inbox confirm reuses an existing row without owning it for undo', async () => {
  const db = fakeDb();
  const { c } = fakeCtx(db);
  const now = Date.parse('2026-12-19T10:00:00.000Z');
  const id = await createInboxDraft(c, 7, 77, 'text', 'یادداشت', [
    { kind: 'note', text: 'یادداشت جدید', selected: true },
  ]);
  await db.from('saeed_ai_notes').insert({
    telegram_user_id: 7, body: 'یادداشت از قبل موجود', source_kind: 'text', source_ref: `inbox:${id}:0`, message_ref: null,
  });
  const existingId = db.rows('saeed_ai_notes')[0].id;
  await inboxCallback(c, 7, 77, 'ok', id, NaN, undefined, now);
  assert.equal(db.rows('saeed_ai_notes').length, 1, 'existing row is reused, not duplicated');
  const draftRow = db.rows('saeed_ai_inbox_pending').find((r) => r.id === id);
  assert.equal(draftRow.items[0].saved.id, existingId);
  assert.equal(draftRow.items[0].saved.created, false, 'reused row is not marked created');
  await inboxCallback(c, 7, 77, 'undo', id, NaN, undefined, now + 1000);
  assert.equal(db.rows('saeed_ai_notes').length, 1, 'undo keeps the pre-existing row');
  assert.equal(db.rows('saeed_ai_notes')[0].body, 'یادداشت از قبل موجود');
});

test('inbox confirm lost after commit: retry sees done without duplicates', async () => {
  const db = fakeDb();
  const originalRpc = db.rpc;
  let dropResponse = true;
  db.rpc = async (name, args) => {
    const result = await originalRpc(name, args);
    if (name === 'saeed_ai_inbox_confirm' && dropResponse) {
      dropResponse = false;
      return { data: null, error: { code: 'CONNECTION_RESET' } };
    }
    return result;
  };
  const { c, sent } = fakeCtx(db);
  const now = Date.parse('2026-12-19T10:00:00.000Z');
  const id = await createInboxDraft(c, 7, 77, 'text', 'متن', [
    { kind: 'task', text: 'کار مهم', selected: true },
  ]);
  await inboxCallback(c, 7, 77, 'ok', id, NaN, undefined, now);
  assert.equal(db.rows('saeed_ai_tasks').length, 1, 'server committed before the response was lost');
  assert.match(sent.at(-1).text, /هیچ موردی ذخیره نشد/);

  await inboxCallback(c, 7, 77, 'ok', id, NaN, undefined, now);
  assert.equal(db.rows('saeed_ai_tasks').length, 1, 'retry does not duplicate');
  const done = db.rows('saeed_ai_inbox_pending').find((r) => r.id === id);
  assert.equal(done.status, 'done');
  assert.ok(done.items[0].saved?.id);
});

test('inbox confirm path never writes items outside the single transactional RPC', () => {
  const source = readFileSync(new URL('../supabase/functions/_shared/inbox.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\.from\("saeed_ai_(?:tasks|reminders|expenses|notes)"\)\s*\.insert/);
  assert.doesNotMatch(source, /update\(\{\s*status:\s*"processing"/);
  assert.match(source, /db\.rpc\("saeed_ai_inbox_confirm"/);
  assert.match(source, /db\.rpc\("saeed_ai_inbox_undo"/);
});

test('inbox undo failure deletes nothing; retry removes only that draft and double undo is harmless', async () => {
  const db = fakeDb({
    saeed_ai_tasks: [{ id: 99, telegram_user_id: 7, task: 'کار قدیمی', done: false }],
    saeed_ai_notes: [{ id: 50, telegram_user_id: 8, body: 'یادداشت کاربر دیگر', source_ref: null }],
  });
  const originalRpc = db.rpc;
  let failUndo = true;
  db.rpc = async (name, args) => {
    if (name === 'saeed_ai_inbox_undo' && failUndo) {
      failUndo = false;
      return { data: null, error: { code: 'UNDO_DROP' } };
    }
    return originalRpc(name, args);
  };
  const { c, sent } = fakeCtx(db);
  const now = Date.parse('2026-12-19T10:00:00.000Z');
  const id = await createInboxDraft(c, 7, 77, 'voice', 'ویس', [
    { kind: 'task', text: 'کار اول', selected: true },
    { kind: 'expense', text: 'ناهار', amount_toman: '200000', selected: true },
  ]);
  await inboxCallback(c, 7, 77, 'ok', id, NaN, undefined, now);
  assert.equal(db.rows('saeed_ai_tasks').length, 2);
  assert.equal(db.rows('saeed_ai_expenses').length, 1);

  await inboxCallback(c, 7, 77, 'undo', id, NaN, undefined, now);
  assert.equal(db.rows('saeed_ai_tasks').length, 2, 'failed undo deletes nothing');
  assert.equal(db.rows('saeed_ai_expenses').length, 1);
  assert.match(sent.at(-1).text, /هیچ موردی پاک نشد/);
  assert.equal(db.rows('saeed_ai_inbox_pending').find((r) => r.id === id).status, 'done');

  await inboxCallback(c, 7, 77, 'undo', id, NaN, undefined, now);
  assert.deepEqual(db.rows('saeed_ai_tasks').map((r) => r.task), ['کار قدیمی']);
  assert.equal(db.rows('saeed_ai_expenses').length, 0);
  assert.deepEqual(db.rows('saeed_ai_notes').map((r) => r.body), ['یادداشت کاربر دیگر']);
  await inboxCallback(c, 7, 77, 'undo', id, NaN, undefined, now);
  assert.equal(db.rows('saeed_ai_tasks').length, 1);
});

test('legacy processing draft is retried after the timeout, recent processing refuses a duplicate', async () => {
  const now = Date.parse('2026-12-19T10:00:00.000Z');
  const db = fakeDb({
    saeed_ai_inbox_pending: [{
      id: 5, telegram_user_id: 7, telegram_chat_id: 77, source_kind: 'text', source_message_id: null,
      items: [{ kind: 'task', text: 'کار گیرکرده', selected: true }], status: 'processing',
      updated_at: new Date(now - 5 * 60000).toISOString(), expires_at: new Date(now + 3600000).toISOString(),
    }],
  });
  const { c, sent } = fakeCtx(db);
  await inboxCallback(c, 7, 77, 'ok', 5, NaN, undefined, now);
  assert.equal(db.rows('saeed_ai_tasks').length, 1, 'stale processing draft is recovered once');
  assert.equal(db.rows('saeed_ai_inbox_pending')[0].status, 'done');

  const db2 = fakeDb({
    saeed_ai_inbox_pending: [{
      id: 6, telegram_user_id: 7, telegram_chat_id: 77, source_kind: 'text', source_message_id: null,
      items: [{ kind: 'task', text: 'در حال ثبت', selected: true }], status: 'processing',
      updated_at: new Date(now - 5000).toISOString(), expires_at: new Date(now + 3600000).toISOString(),
    }],
  });
  const ctx2 = fakeCtx(db2);
  await inboxCallback(ctx2.c, 7, 77, 'ok', 6, NaN, undefined, now);
  assert.equal(db2.rows('saeed_ai_tasks').length, 0, 'active processing is not claimed twice');
  assert.match(ctx2.sent.at(-1).text, /در حال انجام/);
});

/* ----------------------------- migration + deploy gate ---------------------------- */

test('migration order, version marker and deploy object gate stay in sync', () => {
  const dir = new URL('../supabase/migrations/', import.meta.url);
  const files = readdirSync(dir).filter((name) => /^\d{14}_.+\.sql$/.test(name)).sort();
  const newest = files.at(-1);
  assert.equal(newest.slice(0, 14), '20261221000000');
  assert.equal(newest.slice(0, 14), SCHEMA_VERSION);
  assert.ok(newest.slice(0, 14) > '20261211150000', 'new migration is after the previous marker');
  assert.ok(!files.some((name) => name.startsWith('20261211130000_')), 'old premature migration name is gone');

  const migration = readFileSync(new URL(newest, dir), 'utf8');
  assert.match(migration, /saeed_ai_schema_version\(\)[\s\S]*?SELECT '20261221000000'/);
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.saeed_ai_memory_correct/);
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.saeed_ai_inline_claim/);
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.saeed_ai_inline_finish/);
  assert.match(migration, /pg_advisory_xact_lock/);
  const featureMigration = readFileSync(new URL('20261211160000_nexa_v1016_inbox_memory_day_search_sources.sql', dir), 'utf8');
  for (const object of [
    'saeed_ai_notes', 'saeed_ai_inbox_pending', 'saeed_ai_memory_uses',
    'auto_memory_enabled', 'pending_ref', 'day_snooze_at', 'source_kind', 'source_ref', 'message_ref',
    'saeed_ai_inbox_confirm', 'saeed_ai_inbox_undo',
  ]) assert.ok(featureMigration.includes(object), `migration defines ${object}`);
  assert.match(featureMigration, /CREATE OR REPLACE FUNCTION public\.saeed_ai_inbox_confirm/);
  assert.match(featureMigration, /CREATE OR REPLACE FUNCTION public\.saeed_ai_inbox_undo/);
  assert.match(featureMigration, /FOR UPDATE/);

  const workflow = readFileSync(new URL('../.github/workflows/deploy-supabase.yml', import.meta.url), 'utf8');
  const gate = workflow.split('Refuse to deploy onto a database that lacks the required migrations', 2)[1];
  assert.ok(gate, 'deploy gate step exists');
  for (const object of [
    'public.saeed_ai_notes', 'public.saeed_ai_inbox_pending', 'public.saeed_ai_memory_uses',
    "saeed_ai_inbox_confirm(bigint,bigint,bigint,jsonb,timestamptz)", 'saeed_ai_inbox_undo(bigint,bigint)',
    'auto_memory_enabled', 'pending_ref', 'day_snooze_at', 'source_kind', 'source_ref', 'message_ref', 'inbox_edit', 'memory_edit',
  ]) assert.ok(gate.includes(object), `deploy gate checks ${object}`);
  assert.match(gate, /\[ -z "\$missing" \]/);
  assert.match(gate, /exit 1/);

  const shell = readFileSync(new URL('./sql/check-migrations.sh', import.meta.url), 'utf8');
  assert.match(shell, /upgrade-seed\.sql/);
  assert.match(shell, /upgrade-verify\.sql/);
  assert.match(shell, /inbox-notes\.sql/);
  assert.match(shell, /new_migration/);
});

test('normal chat refuses silent default preferences when the preference read fails', () => {
  const gateway = readFileSync(new URL('../supabase/functions/saeed-ai-ui/index.ts', import.meta.url), 'utf8');
  const gatewayPart = gateway.split('const [rateOk, adminFlow, prefRead, userAi]', 2)[1];
  const errorCheck = gatewayPart.indexOf('if (prefRead.error) throw Error("PREF")');
  const use = gatewayPart.indexOf('const p = prefRead.data');
  assert.ok(errorCheck > 0 && use > errorCheck, 'gateway checks prefRead.error before using p');
  const conversation = readFileSync(new URL('../supabase/functions/saeed-ai-ui/core/conversation.ts', import.meta.url), 'utf8');
  assert.match(conversation, /if \(prefRead\.error\) throw Error\("PREF"\)/);
  assert.match(conversation, /groundedSearch\([\s\S]{0,160}\{ timeZone \}/, 'gateway live sources use the user timezone');
  const work = readFileSync(new URL('../supabase/functions/saeed-ai-v7/core/work.ts', import.meta.url), 'utf8');
  assert.match(work, /groundedSearch\(input, system, s, aiKeys, fetch, \{ timeZone \}\)/);
});

/* ------------------------------- search + memory --------------------------------- */

test('memory provenance never claims use from question overlap alone, and unknown stays unknown', () => {
  const rows = [
    { id: 1, fact: 'قهوه دوست دارم', source_kind: 'explicit' },
    { id: 2, fact: 'اهل تبریزم', source_kind: null },
  ];
  const overlapOnly = usedMemories('قهوه دوست داری؟', 'بله، دوست دارم.', rows);
  assert.deepEqual(overlapOnly, [], 'question overlap is not evidence of memory use');
  const answered = usedMemories('اهل کجایی؟', 'تو اهل تبریزم هستی.', rows);
  assert.deepEqual(answered.map((x) => x.id), [2]);
  assert.match(memorySourceText({ source_kind: null, source_ref: null }), /نامعلوم/);
  assert.match(memorySourceText({ source_kind: 'explicit' }), /ثبت صریح خودت/);
});

test('opening a retained hit reopens the real user message/file when a valid reference exists, otherwise says stored text only', async () => {
  const db = fakeDb({
    saeed_ai_notes: [
      { id: 1, telegram_user_id: 7, body: 'یادداشت با مرجع', source_kind: 'photo', source_ref: 'inbox:1:0', message_ref: 'tg:77:555', created_at: '2026-12-19T10:00:00.000Z' },
      { id: 2, telegram_user_id: 7, body: 'یادداشت بدون مرجع', source_kind: 'text', source_ref: 'inbox:1:1', message_ref: null, created_at: '2026-12-19T10:00:00.000Z' },
      { id: 3, telegram_user_id: 7, body: 'مرجع چت دیگر', source_kind: 'forward', source_ref: 'inbox:1:2', message_ref: 'tg:88:999', created_at: '2026-12-19T10:00:00.000Z' },
      { id: 5, telegram_user_id: 7, body: 'یادداشت قدیمی با مرجع در source_ref', source_kind: 'text', source_ref: 'tg:77:557', created_at: '2026-12-19T10:00:00.000Z' },
    ],
    saeed_ai_memories: [
      { id: 4, telegram_user_id: 7, fact: 'حافظه بی‌منبع', source_kind: null, source_ref: null, created_at: '2026-12-19T10:00:00.000Z' },
    ],
  });
  const { c, telegram, sent } = fakeCtx(db);
  await openSearchHit(c, 7, 77, 'note', 1);
  assert.equal(telegram.at(-1).method, 'copyMessage');
  assert.deepEqual(telegram.at(-1).payload, { chat_id: 77, from_chat_id: 77, message_id: 555 });
  assert.match(sent.at(-1).text, /یادداشت با مرجع/);

  await openSearchHit(c, 7, 77, 'note', 2);
  assert.match(sent.at(-1).text, /فقط همین متن ذخیره‌شده موجوده/);
  assert.match(sent.at(-1).text, /مرجع معتبر پیام یا فایل اصلی/);

  const before = telegram.length;
  await openSearchHit(c, 7, 77, 'note', 3);
  assert.equal(telegram.length, before, 'reference to another chat is never opened');
  assert.match(sent.at(-1).text, /فقط همین متن ذخیره‌شده موجوده/);

  await openSearchHit(c, 7, 77, 'note', 5);
  assert.equal(telegram.at(-1).method, 'copyMessage');
  assert.deepEqual(telegram.at(-1).payload, { chat_id: 77, from_chat_id: 77, message_id: 557 });
  assert.match(sent.at(-1).text, /یادداشت قدیمی با مرجع/);

  await openSearchHit(c, 7, 77, 'memory', 4);
  assert.match(sent.at(-1).text, /نامعلوم/);

  const { c: c2, telegram: tg2, sent: sent2 } = fakeCtx(db, {
    tg: async (method, payload) => {
      if (method === 'copyMessage') throw new Error('message to copy not found');
      tg2.push({ method, payload });
      return { message_id: 1 };
    },
  });
  await openSearchHit(c2, 7, 77, 'note', 1);
  assert.match(sent2.at(-1).text, /فقط متن ذخیره‌شده موجوده/);
});

/* -------------------------- day card + live sources e2e -------------------------- */

test('day card renders and edits the same message in the user timezone with local-day boundaries', async () => {
  const now = new Date('2026-12-19T22:30:00.000Z'); // 23:30 Berlin, Dec 19
  const db = fakeDb({
    saeed_ai_briefing_preferences: [{ telegram_user_id: 7, timezone: 'Europe/Berlin' }],
    saeed_ai_tasks: [
      { id: 1, telegram_user_id: 7, task: 'کار مهم', done: false, priority: 1, due_at: '2026-12-19T09:00:00.000Z' },
    ],
    saeed_ai_reminders: [
      { id: 2, telegram_user_id: 7, telegram_chat_id: 77, note: 'یادآور امشب', remind_at: '2026-12-19T22:45:00.000Z', sent: false, canceled: false },
      { id: 3, telegram_user_id: 7, telegram_chat_id: 77, note: 'یادآور فردا', remind_at: '2026-12-20T00:15:00.000Z', sent: false, canceled: false },
    ],
  });
  const { c, telegram } = fakeCtx(db);
  await renderDayCard(c, 7, 77, 33, now);
  assert.equal(telegram.at(-1).method, 'editMessageText');
  assert.equal(telegram.at(-1).payload.message_id, 33, 'card updates the same message');
  assert.equal(telegram.at(-1).payload.chat_id, 77);
  assert.match(telegram.at(-1).payload.text, /یادآور امشب/);
  assert.match(telegram.at(-1).payload.text, /23:45|۲۳:۴۵/);
  assert.doesNotMatch(telegram.at(-1).payload.text, /یادآور فردا/);

  await dayCardCallback(c, 7, 77, 'tdone', 1, 33, now.getTime());
  assert.equal(db.rows('saeed_ai_tasks')[0].done, true);
  assert.equal(telegram.at(-1).method, 'editMessageText');
  assert.equal(telegram.at(-1).payload.message_id, 33, 'action edits the same card message');
  // A second tap is a no-op and still refreshes the same message.
  await dayCardCallback(c, 7, 77, 'tdone', 1, 33, now.getTime() + 1000);
  assert.equal(telegram.at(-1).method, 'editMessageText');
  assert.equal(telegram.at(-1).payload.message_id, 33);
});

test('day card falls back to one fresh message only when editing the original fails', async () => {
  const db = fakeDb({
    saeed_ai_briefing_preferences: [{ telegram_user_id: 7, timezone: 'Asia/Tehran' }],
    saeed_ai_tasks: [{ id: 1, telegram_user_id: 7, task: 'کار', done: false, priority: 1, due_at: null }],
  });
  const calls = [];
  const c = {
    db,
    send: async (chat, text) => { calls.push({ method: 'send', chat, text }); },
    tg: async (method, payload) => {
      if (method === 'editMessageText') throw new Error('message to edit not found');
      calls.push({ method, payload });
      return { message_id: 99 };
    },
  };
  await renderDayCard(c, 7, 77, 33, new Date('2026-12-19T10:00:00.000Z'));
  assert.equal(calls.filter((x) => x.method === 'editMessageText').length, 0);
  assert.equal(calls.filter((x) => x.method === 'sendMessage').length, 1);
  assert.equal(calls.at(-1).payload.chat_id, 77);
});

test('live sources refuse to invent a link, label stale data and format check time in the user timezone', async () => {
  const missing = formatLiveSource({ title: 'منبع ناموجود', uri: '', stale: true }, new Date('2026-12-19T12:00:00.000Z'), 'Europe/Berlin');
  assert.match(missing, /منبع معتبر در دسترس نیست/);
  assert.doesNotMatch(missing, /https?:\/\//);
  assert.match(missing, /13:00|۱۳:۰۰/, 'check time is shown in Berlin local time');
  assert.match(missing, /زمان انتشار\/به‌روزرسانی منبع مشخص نیست/);
  assert.match(missing, /قدیمی/);

  const empty = formatLiveSources([], { checkedAt: new Date('2026-12-19T12:00:00.000Z'), tz: 'Europe/Berlin' });
  assert.match(empty, /منبع معتبری برای این پاسخ ثبت نشده/);

  const fetcher = async () => new Response(JSON.stringify({
    timezone: 'Europe/Berlin',
    current: { temperature_2m: 5, time: '2026-12-19T10:00' },
    daily: { time: ['2026-12-19'], temperature_2m_min: [2], temperature_2m_max: [8], precipitation_probability_max: [10] },
  }), { status: 200 });
  const weather = await fetchCityWeather({ lat: 52.5, lon: 13.4, label: 'برلین' }, fetcher, Date.parse('2026-12-19T10:00:00.000Z'));
  assert.ok(weather);
  assert.match(weather.line, /11:00|۱۱:۰۰/, 'weather check time uses the city/source timezone');
  assert.match(weather.line, /https:\/\/open-meteo\.com\//);

  const offline = async () => { throw new Error('OFFLINE'); };
  const sections = await briefingExternalSections(offline, Date.parse('2026-12-19T10:00:00.000Z'));
  assert.match(sections, /منبع معتبر فعلاً در دسترس نیست/);
  assert.match(sections, /نرخ تازه و قابل‌تأیید در دسترس نیست/);
  assert.doesNotMatch(sections, /https?:\/\//);
  assert.doesNotMatch(sections, /\d{3,}/, 'no invented numbers when sources are unavailable');
});

test('grounded live answers show the check time in the user timezone and never fabricate a publication time', async () => {
  const reply = {
    candidates: [{
      content: { parts: [{ text: 'خبر تأییدشده' }] },
      groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.com/live', title: 'منبع زنده' } }] },
    }],
  };
  const fmtBerlin = () => new Intl.DateTimeFormat('fa-IR', {
    timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).format(new Date());
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify(reply), { status: 200 });
  try {
    const before = fmtBerlin();
    const result = await groundedSearch(
      'خبر امروز',
      'answer',
      { provider: 'gemini', gemini: 'gemini-3.5-flash', openrouter: 'x/y', search: 'gemini-3.5-flash' },
      { gemini: 'test-key' },
      undefined,
      { timeZone: 'Europe/Berlin' },
    );
    const after = fmtBerlin();
    assert.match(result.text, /https:\/\/example\.com\/live/);
    assert.match(result.text, /⏱ زمان بررسی/);
    assert.match(result.text, /زمان انتشار\/به‌روزرسانی منبع مشخص نیست/);
    assert.ok(result.text.includes(before) || result.text.includes(after), 'check time is formatted in the user timezone');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('stale weather data is labelled instead of presented as current', async () => {
  const now = Date.parse('2026-12-19T20:00:00.000Z');
  const fetcher = async () => new Response(JSON.stringify({
    timezone: 'Europe/Berlin',
    current: { temperature_2m: 4, time: '2026-12-19T08:00' },
    daily: { time: ['2026-12-19'], temperature_2m_min: [1], temperature_2m_max: [6], precipitation_probability_max: [5] },
  }), { status: 200 });
  const weather = await fetchCityWeather({ lat: 52.5, lon: 13.4, label: 'برلین' }, fetcher, now);
  assert.ok(weather);
  assert.match(weather.line, /دادهٔ هوا قدیمی است/);
});

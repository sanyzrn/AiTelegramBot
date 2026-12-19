import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extractAutoFacts, rememberAutoFacts } from '../supabase/functions/_shared/auto-memory.ts';
import {
  checkUsage,
  readDailyUsage,
  usageUnavailableMessage,
  usageUnavailableSnapshot,
} from '../supabase/functions/_shared/usage.ts';
import { buildAgenda } from '../supabase/functions/_shared/life-calendar.ts';
import { handleLifeMessage, handleLifeCallback } from '../supabase/functions/_shared/life.ts';
import { fakeDb, fakeCtx } from './helpers/fake-db.mjs';

const src = (p) => readFileSync(new URL('../supabase/functions/' + p, import.meta.url), 'utf8');

test('auto memory never stores questions, quotes, examples or "do not save" messages', async () => {
  assert.deepEqual(extractAutoFacts('اسم دخترم سارا هست؟'), [], 'a question is checked before punctuation removal');
  assert.deepEqual(extractAutoFacts('دخترم سارا هست؟'), []);
  assert.deepEqual(extractAutoFacts('من فوتبال دوست دارم؟'), []);
  assert.deepEqual(extractAutoFacts('اسم دخترم سارا هست'), ['اسم دخترش سارا است']);

  assert.deepEqual(extractAutoFacts('این جمله رو ببین: «اسم دخترم سارا هست»'), [], 'quoted text is not a fact');
  assert.deepEqual(extractAutoFacts('مثلاً اسم دخترم سارا هست'), [], 'examples are not facts');
  assert.deepEqual(extractAutoFacts('اسم دخترم سارا هست، ذخیره نکن'), [], '"do not save" is respected');
  assert.deepEqual(extractAutoFacts('اینو ثبت نکن: دخترم سارا هست'), []);

  const db = fakeDb();
  assert.deepEqual(await rememberAutoFacts(db, 1, 'اسم دخترم سارا هست؟'), []);
  assert.equal(db.rows('saeed_ai_memories').length, 0);
});

test('explicit memory save and delete stay unchanged', async () => {
  const db = fakeDb();
  const { c, telegram } = fakeCtx(db);
  assert.equal(await handleLifeMessage(c, 1, 1, 'یادت باشه من گیاه‌خوارم', 1), true);
  assert.equal(db.rows('saeed_ai_memories')[0].fact, 'من گیاه‌خوارم');
  await handleLifeMessage(c, 1, 1, 'حافظه‌هام', 2);
  const buttons = telegram.at(-1).payload.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(buttons.includes('mem:clear:0'));
  await handleLifeCallback(c, 1, 1, 'mem:clear:0', 3);
  assert.equal(db.rows('saeed_ai_memories').length, 0);
});

const failingUsageDb = {
  from: () => ({
    select: () => ({
      eq: () => ({
        gte: () => ({
          limit: async () => ({ data: null, error: { code: 'DB_DOWN' } }),
        }),
      }),
    }),
  }),
};

test('usage read errors are never counted as zero usage', async () => {
  const now = Date.parse('2026-12-19T10:00:00Z');
  await assert.rejects(() => readDailyUsage(failingUsageDb, 1, now), /USAGE_READ/);

  const snap = await checkUsage(failingUsageDb, 1, { now });
  assert.equal(snap.unavailable, true);
  assert.equal(snap.allowed, false, 'an unreadable cap must not allow a paid request');
  assert.equal(snap.warning, false);
  assert.match(usageUnavailableMessage(), /الان/);
  assert.match(usageUnavailableMessage(), /دوباره/);

  const unavailable = usageUnavailableSnapshot(now);
  assert.equal(unavailable.unavailable, true);
  assert.equal(unavailable.allowed, false);

  const personal = await checkUsage(failingUsageDb, 1, { personal: true, now });
  assert.equal(personal.exempt, true);
  assert.equal(personal.allowed, true);
  const admin = await checkUsage(failingUsageDb, 1, { admin: true, now });
  assert.equal(admin.exempt, true);
  assert.equal(admin.allowed, true);
});

test('text, voice and shorter/longer paths block when usage cannot be checked', () => {
  const conversation = src('saeed-ai-ui/core/conversation.ts');
  const work = src('saeed-ai-v7/core/work.ts');

  assert.match(conversation, /return usageUnavailableSnapshot\(\)/);
  assert.match(conversation, /guard\.unavailable \? usageUnavailableMessage\(\) : usageLimitMessage\(guard\)/);
  assert.match(conversation, /usageUnavailableMessage/);
  assert.match(conversation, /status: "unavailable",\s*error_code: guard\.unavailable \? "USAGE_READ" : "USAGE_LIMIT"/);
  assert.match(conversation, /saeed_ai_refund_daily/);
  assert.match(conversation, /telegram_chat_messages"\)\.delete\(\)\.eq\("id", row\.id\)/);

  assert.match(work, /return usageUnavailableSnapshot\(\)/);
  assert.match(work, /usageGuard\.unavailable \? usageUnavailableMessage\(\) : usageLimitMessage\(usageGuard\)/);
  assert.match(work, /usageGuard\.unavailable \? "USAGE_READ" : "USAGE_LIMIT"/);
  assert.match(work, /await refund\(update\)/);
  assert.match(work, /telegram_chat_messages"\)\.delete\(\)\.eq\("id", row\.id\)/);

  const transform = work.split('export async function transformAnswer', 2)[1].split('export async function speak', 1)[0];
  assert.ok(transform.indexOf('checkUsage(') < transform.indexOf('charge('), 'shorter/longer checks usage before charging quota');
  assert.match(transform, /guard\.unavailable \? usageUnavailableMessage\(\) : usageLimitMessage\(guard\)/);

  const speak = work.split('export async function speak', 2)[1];
  assert.ok(speak.indexOf('checkUsage(') < speak.indexOf('charge('), 'speak checks usage before charging quota');
  assert.match(speak, /guard\.unavailable \? usageUnavailableMessage\(\) : usageLimitMessage\(guard\)/);

  const voice = src('saeed-ai-v7/core/voice.ts');
  assert.match(voice, /startWork\(/, 'voice paths go through the guarded startWork');
});

test('week calendar keeps dated tasks outside the seven-day range out of "undated"', () => {
  const tz = 'America/Los_Angeles'; // PST (UTC-8) in December
  const now = new Date('2026-12-19T20:00:00Z'); // 12:00 local, Dec 19
  const reminders = [
    { note: 'دقیقاً شروع بازه', remind_at: '2026-12-19T08:00:00Z' }, // Dec 19 00:00 local
    { note: 'قبل از شروع', remind_at: '2026-12-19T07:59:00Z' }, // Dec 18 23:59 local
    { note: 'دقیقاً پایان بازه', remind_at: '2026-12-26T08:00:00Z' }, // Dec 26 00:00 local
    { note: 'یک دقیقه به پایان', remind_at: '2026-12-26T07:59:00Z' }, // Dec 25 23:59 local
  ];
  const tasks = [
    { task: 'کار داخل بازه', due_at: '2026-12-20T20:00:00Z' }, // Dec 20 12:00 local
    { task: 'کار بعد از بازه', due_at: '2026-12-27T08:00:00Z' }, // Dec 27 00:00 local
    { task: 'کار قبل از بازه', due_at: '2026-12-18T08:00:00Z' }, // Dec 18 00:00 local
    { task: 'کار بدون تاریخ', due_at: null },
  ];
  const text = buildAgenda(now, tz, reminders, tasks);

  assert.match(text, /دقیقاً شروع بازه/);
  assert.match(text, /یک دقیقه به پایان/);
  assert.doesNotMatch(text, /قبل از شروع/);
  assert.doesNotMatch(text, /دقیقاً پایان بازه/);

  assert.match(text, /کار داخل بازه/);
  assert.match(text, /کار بدون تاریخ/);
  assert.doesNotMatch(text, /کار بعد از بازه/, 'a future dated task is not shown as undated');
  assert.doesNotMatch(text, /کار قبل از بازه/, 'a past dated task is not shown as undated');
  const undatedSection = text.split('کارهای باز بدون تاریخ')[1] || '';
  assert.doesNotMatch(undatedSection, /کار بعد از بازه|کار قبل از بازه/);
  assert.match(text, /۳ مورد توی هفته‌ی آینده/, 'two reminders and one task are inside the week');
});

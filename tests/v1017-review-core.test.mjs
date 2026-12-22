import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extractAutoFacts, rememberAutoFacts } from '../supabase/functions/_shared/auto-memory.ts';
import { parseBankMessage, isBankMessage, renderMonthly, buildMonthly } from '../supabase/functions/_shared/finance-assistant.ts';
import { parseNaturalReminder } from '../supabase/functions/_shared/natural-reminder.ts';
import { parseWatcher, tempTriggered } from '../supabase/functions/_shared/life-watchers.ts';
import { dispatchWatchers } from '../supabase/functions/_shared/dispatch.ts';
import { handleLifeMessage, handleLifeCallback } from '../supabase/functions/_shared/life.ts';
import { proposeReceipt } from '../supabase/functions/_shared/receipt.ts';
import { mustForward } from '../supabase/functions/_shared/gateway-route.ts';
import { parseVideoRequest, isVideoDownloadRequest } from '../supabase/functions/_shared/video-link.ts';
import { isContinueRequest } from '../supabase/functions/_shared/continuing.ts';
import { fakeDb, fakeCtx } from './helpers/fake-db.mjs';

/* --------------------------- memory review --------------------------- */

test('negative statements, questions, quotes, examples and «do not save» never become facts', () => {
  for (const text of [
    'اهل تبریزم نیستم',
    'شغلم مهندس نیست',
    'اسم دخترم سارا نیست',
    'اسم گربه‌م پشمک نیست',
    'من مهندس نیستم',
    'من فوتبال دوست ندارم',
    'من فوتبال بازی نمی‌کنم',
    'اینو سیوش نکن: من فوتبال دوست دارم',
    'اینو ثبتش نکن: اهل شیرازم',
    'یادت نباشه: اهل تبریزم',
    'اسم دخترم سارا هست؟',
    'مثال: «اسم دخترم سارا هست»',
    'مثلاً اسم دخترم سارا هست',
  ]) assert.deepEqual(extractAutoFacts(text), [], text);
  // Explicit dislikes are still remembered as dislikes, not inverted to likes.
  assert.deepEqual(extractAutoFacts('از سوسک خوشم نمیاد'), ['از سوسک خوشش نمی‌آید']);
  assert.deepEqual(extractAutoFacts('اهل تبریزم'), ['اهل تبریز است']);
});

test('correcting an old fact replaces it instead of creating a contradiction', async () => {
  const db = fakeDb();
  assert.deepEqual(await rememberAutoFacts(db, 1, 'من اهل تبریزم'), ['اهل تبریز است']);
  assert.deepEqual(await rememberAutoFacts(db, 1, 'من اهل تهرونم'), ['اهل تهرون است']);
  assert.deepEqual(db.rows('saeed_ai_memories').map((r) => r.fact), ['اهل تهرون است']);

  await rememberAutoFacts(db, 1, 'شغلم معلم است');
  await rememberAutoFacts(db, 1, 'من مهندسم');
  await rememberAutoFacts(db, 1, 'اسم دخترم سارا هست');
  await rememberAutoFacts(db, 1, 'اسم دخترم زهرا هست');
  await rememberAutoFacts(db, 1, 'من فوتبال دوست دارم');
  const facts = db.rows('saeed_ai_memories').map((r) => r.fact);
  assert.ok(facts.includes('شغلش مهندس است'));
  assert.ok(!facts.includes('شغلش معلم است'), 'old job is gone');
  assert.ok(facts.includes('اسم دخترش زهرا است'));
  assert.ok(!facts.includes('اسم دخترش سارا است'), 'old daughter name is gone');
  assert.ok(facts.includes('اهل تهرون است'), 'unrelated facts stay');
  assert.ok(facts.includes('فوتبال را دوست دارد'), 'unrelated interests stay');

  // An older explicitly saved fact is also replaced by a correction in chat.
  const seeded = fakeDb({
    saeed_ai_memories: [{ id: 1, telegram_user_id: 2, fact: 'اسم دخترش سارا است', source_kind: 'explicit' }],
  });
  await rememberAutoFacts(seeded, 2, 'اسم دخترم زهرا هست');
  assert.deepEqual(seeded.rows('saeed_ai_memories').map((r) => r.fact), ['اسم دخترش زهرا است']);
});

test('a failed memory transaction keeps the previous fact', async () => {
  const base = fakeDb({
    saeed_ai_memories: [{ id: 1, telegram_user_id: 3, fact: 'اهل تبریز است', source_kind: 'auto' }],
  });
  // The single correction RPC fails: no partial write may exist and the old fact stays.
  const failingTx = {
    ...base,
    rpc: async (name, args) => (name === 'saeed_ai_memory_correct'
      ? { data: null, error: { code: 'TX_FAILED' } }
      : base.rpc(name, args)),
  };
  assert.deepEqual(await rememberAutoFacts(failingTx, 3, 'من اهل تهرونم'), []);
  assert.deepEqual(base.rows('saeed_ai_memories').map((r) => r.fact), ['اهل تبریز است']);

  // The RPC itself rolls back a failed delete/insert; the previous value is the only slot value.
  const throwingTx = {
    ...base,
    rpc: async (name, args) => (name === 'saeed_ai_memory_correct'
      ? { data: null, error: { code: 'ROLLBACK' } }
      : base.rpc(name, args)),
  };
  assert.deepEqual(await rememberAutoFacts(throwingTx, 3, 'من اهل شیرازم'), []);
  assert.deepEqual(base.rows('saeed_ai_memories').map((r) => r.fact), ['اهل تبریز است']);
});

test('memory correction uses one transactional RPC, not separate save/delete/rollback writes', () => {
  const source = readFileSync(new URL('../supabase/functions/_shared/auto-memory.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\.from\("saeed_ai_memories"\)\s*\.(?:upsert|delete|insert)/);
  assert.match(source, /db\.rpc\("saeed_ai_memory_correct"/);
});

test('two simultaneous corrections for one field leave only one value', async () => {
  const db = fakeDb({
    saeed_ai_memories: [
      { id: 1, telegram_user_id: 5, fact: 'اهل تبریز است', source_kind: 'auto' },
      { id: 2, telegram_user_id: 5, fact: 'فوتبال را دوست دارد', source_kind: 'auto' },
    ],
  });
  await Promise.all([
    rememberAutoFacts(db, 5, 'من اهل شیرازم'),
    rememberAutoFacts(db, 5, 'من اهل مشهدم'),
  ]);
  const facts = db.rows('saeed_ai_memories')
    .filter((r) => r.telegram_user_id === 5).map((r) => r.fact);
  const originFacts = facts.filter((f) => f.startsWith('اهل '));
  assert.equal(originFacts.length, 1, 'only one value remains for the corrected slot');
  assert.ok(originFacts[0] === 'اهل شیراز است' || originFacts[0] === 'اهل مشهد است', originFacts[0]);
  assert.ok(!facts.includes('اهل تبریز است'), 'the old value is gone');
  assert.ok(facts.includes('فوتبال را دوست دارد'), 'unrelated facts stay');
});

/* --------------------------- finance review --------------------------- */

test('bank parser handles debit/credit, rial/toman and Persian digits without touching normal expenses', () => {
  const cases = [
    ['بانک ملت: برداشت از حساب شما به مبلغ 1,250,000 ریال انجام شد. مانده: 9,000,000 ریال', 'expense', '125000'],
    ['بانک ملی: واریز ۱۲٬۵۰۰٬۰۰۰ ریال به حساب شما', 'income', '1250000'],
    ['بانک سامان: برداشت ۵۰۰٬۰۰۰ تومان از حساب', 'expense', '500000'],
    ['خرید اینترنتی با کارت ۶۰۳۷****۱۲۳۴ مبلغ ۲۵۰ هزار تومان', 'expense', '250000'],
    ['واریز حقوق مبلغ ۱۲ میلیون تومان به حساب', 'income', '12000000'],
    ['بانک ملت: برداشت از حساب 1234 به مبلغ 1250000 ریال', 'expense', '125000'],
  ];
  for (const [text, kind, amount] of cases) {
    const parsed = parseBankMessage(text);
    assert.ok(parsed, text);
    assert.equal(parsed.kind, kind, text);
    assert.equal(parsed.amount.toString(), amount, text);
  }
  // Rial amounts must convert to an exact number of toman.
  assert.equal(parseBankMessage('بانک ملت: برداشت ۱۲۳ ریال'), null);
  assert.equal(parseBankMessage('مانده حساب شما ۹٬۰۰۰٬۰۰۰ ریال است'), null);
  // Ordinary typed expenses stay in the expense flow, not the bank flow.
  assert.equal(parseBankMessage('ناهار ۴۸۰ هزار تومان'), null);
  assert.equal(parseBankMessage('خرید میوه ۹۰۰ هزار تومان'), null);
  assert.equal(parseBankMessage('شیرینی ۵۰ هزار تومان برای مهمونی'), null, 'normal text without bank words');
  assert.equal(isBankMessage('بانک ملت: برداشت ۵۰۰ هزار تومان'), true);
});

test('a bank SMS is saved only after confirmation and a repeated tap never saves twice', async () => {
  const db = fakeDb();
  const { c, telegram, sent } = fakeCtx(db);
  await proposeReceipt(c, 7, 77, { description: 'برداشت بانکی', amount: 125000n }, 'پیام بانکی');
  assert.equal(db.rows('saeed_ai_expenses').length, 0, 'nothing saved before confirmation');
  const callback = telegram[0].payload.reply_markup.inline_keyboard[0][0].callback_data;
  const key = Number(callback.split(':')[2]);
  assert.equal(await handleLifeCallback(c, 7, 77, `rcpt:ok:${key}`, 99), true);
  assert.equal(await handleLifeCallback(c, 7, 77, `rcpt:ok:${key}`, 99), true);
  assert.equal(db.rows('saeed_ai_expenses').length, 1, 'double confirmation inserts one expense');
  assert.match(sent.at(-1).text, /منقضی|قبلاً/);
});

test('monthly report uses the user timezone for the month boundary (Tehran)', async () => {
  const now = new Date('2026-12-05T10:00:00Z'); // 13:30 Tehran, day 5
  const card = renderMonthly({
    now, tz: 'Asia/Tehran',
    expenses: [
      { description: 'نان', amount_toman: '500000', created_at: '2026-11-30T20:30:00Z' }, // Dec 1 00:00 Tehran → current month
      { description: 'شیر', amount_toman: '200000', created_at: '2026-10-31T20:30:00Z' }, // Nov 1 00:00 Tehran → previous month
      { description: 'قبل ماه قبل', amount_toman: '700000', created_at: '2026-10-31T20:29:00Z' }, // Oct 31 23:59 → ignored
      { description: 'بعد از بازه', amount_toman: '900000', created_at: '2026-11-10T10:00:00Z' }, // after same-period cutoff
    ],
  });
  assert.match(card, /خرج این ماه: ۵۰۰٬۰۰۰ تومان/);
  assert.match(card, /ماه قبل تا همین روز: ۲۰۰٬۰۰۰ تومان/);
  assert.doesNotMatch(card, /۹۰۰٬۰۰۰/, 'expense after the same-day cutoff is not compared');
  assert.doesNotMatch(card, /۷۰۰٬۰۰۰/, 'expense before the previous month boundary is not counted');

  // buildMonthly reads the stored user timezone and filters from the previous month start.
  const db = fakeDb({
    saeed_ai_briefing_preferences: [{ telegram_user_id: 7, telegram_chat_id: 77, timezone: 'Asia/Tehran' }],
    saeed_ai_expenses: [
      { id: 1, telegram_user_id: 7, description: 'نان', amount_toman: '500000', created_at: '2026-11-30T20:30:00Z' },
      { id: 2, telegram_user_id: 7, description: 'شیر', amount_toman: '200000', created_at: '2026-10-31T20:30:00Z' },
    ],
  });
  const { c } = fakeCtx(db);
  const built = await buildMonthly(c, 7, now);
  assert.match(built, /خرج این ماه: ۵۰۰٬۰۰۰ تومان/);
  assert.match(built, /ماه قبل تا همین روز: ۲۰۰٬۰۰۰ تومان/);
  assert.equal(await handleLifeMessage(c, 7, 77, 'گزارش ماهانه', 5), true);
});

test('monthly same-period comparison stays correct across a DST change', () => {
  const now = new Date('2026-12-21T10:00:00Z'); // 05:00 EST
  const card = renderMonthly({
    now, tz: 'America/New_York',
    expenses: [
      { description: 'الان', amount_toman: '100000', created_at: '2026-12-10T15:00:00Z' },
      // Nov 21 04:30 EST — before the 05:00 local cutoff, so it must be included.
      { description: 'قبل برش', amount_toman: '300000', created_at: '2026-11-21T09:30:00Z' },
      // Nov 21 05:01 EST — after the cutoff.
      { description: 'بعد برش', amount_toman: '700000', created_at: '2026-11-21T10:01:00Z' },
    ],
  });
  assert.match(card, /ماه قبل تا همین روز: ۳۰۰٬۰۰۰ تومان/);
  assert.doesNotMatch(card, /۷۰۰٬۰۰۰/);
});

/* -------------------------- reminders review -------------------------- */

test('natural reminders: first run, explicit time required, half-hour and exact note', () => {
  const tz = 'Asia/Tehran';
  // Thursday 09:00 Tehran: a reminder on Thursday 07:30 still fires today.
  const early = new Date('2026-12-24T04:00:00Z'); // Thu 07:30 Tehran
  assert.equal(parseNaturalReminder('هر پنجشنبه ساعت ۹ جلسه', early, tz)?.when.toISOString(), '2026-12-24T05:30:00.000Z');
  // Thursday 09:30 Tehran: 09:00 has passed, so the first run is next week.
  const late = new Date('2026-12-24T06:00:00Z'); // Thu 09:30 Tehran
  assert.equal(parseNaturalReminder('هر پنجشنبه ساعت ۹ جلسه', late, tz)?.when.toISOString(), '2026-12-31T05:30:00.000Z');

  // Daily first run: today if still ahead, tomorrow if passed.
  const morning = parseNaturalReminder('هر روز ساعت ۹ قرص', new Date('2026-12-21T04:30:00Z'), tz); // Mon 08:00
  assert.equal(morning?.when.toISOString(), '2026-12-21T05:30:00.000Z');
  const noon = parseNaturalReminder('هر روز ساعت ۹ قرص', new Date('2026-12-21T07:00:00Z'), tz); // Mon 10:30
  assert.equal(noon?.when.toISOString(), '2026-12-22T05:30:00.000Z');

  // Clear time is mandatory: never guess a default hour/day.
  const now = new Date('2026-12-21T10:00:00Z');
  for (const text of [
    'هر روز قرصم رو یادم بنداز',
    'هر شب قرصم',
    'هر پنجشنبه جلسه',
    'هر پنجشنبه ۹ جلسه',
    'هر روز ساعت ۲۵',
    'هر پنجشنبه ساعت ۹:۳۰ و نیم جلسه',
  ]) assert.equal(parseNaturalReminder(text, now, tz), null, text);

  // «هر روز ۹:۳۰ شب» without the word «ساعت» is 21:30, not 09:30.
  const night = parseNaturalReminder('هر روز ۹:۳۰ شب قرص', now, tz);
  assert.equal(night?.when.toISOString(), '2026-12-21T18:00:00.000Z', '21:30 Tehran today');
  assert.equal(night?.note, 'قرص');
  assert.equal(parseNaturalReminder('هر روز ۹:۳۰ صبح قرص', now, tz)?.when.toISOString(), '2026-12-22T06:00:00.000Z', '09:30 Tehran');
  assert.equal(parseNaturalReminder('هر روز ۹:۳۰ قرص', now, tz)?.when.toISOString(), '2026-12-22T06:00:00.000Z', '24h 09:30');

  // «و نیم» must be 30 minutes, not ignored.
  const half = parseNaturalReminder('هر پنجشنبه ساعت ۹ و نیم جلسه', now, tz);
  assert.equal(half?.when.toISOString(), '2026-12-24T06:00:00.000Z', 'Thursday 09:30 Tehran');
  assert.equal(half?.note, 'جلسه');

  // The parsed clock time is removed from the note, not another number in the text.
  const pill = parseNaturalReminder('هر روز ۵ تا قرص ساعت ۸ صبح', now, tz);
  assert.equal(pill?.when.toISOString(), '2026-12-22T04:30:00.000Z', '08:00 Tehran');
  assert.equal(pill?.note, '5 تا قرص');
});

const watcherDeps = (db, extra = {}) => {
  const sent = [];
  return {
    sent,
    d: {
      db,
      send: async (chat, text) => { sent.push({ chat, text }); },
      sendHtml: async () => {},
      now: extra.now || (() => new Date('2026-09-23T03:40:00Z')), // 07:10 Tehran
      fetcher: extra.fetcher,
    },
  };
};

test('temperature watchers stay silent when the weather source fails or returns no reading', async () => {
  const now = () => new Date('2026-09-23T03:40:00Z');
  const db = fakeDb({
    saeed_ai_watchers: [
      { id: 1, telegram_user_id: 5, telegram_chat_id: 5, kind: 'temp_below', threshold: 10, note: 'سرد شد', active: true, last_fired_day: null },
      { id: 2, telegram_user_id: 6, telegram_chat_id: 6, kind: 'temp_above', threshold: 35, note: 'گرم شد', active: true, last_fired_day: null },
    ],
  });
  // Source is down (503): nothing fires, nothing is consumed, no false confirmation.
  const down = watcherDeps(db, { now, fetcher: async () => new Response('{}', { status: 503 }) });
  assert.equal((await dispatchWatchers(down.d)).fired, 0);
  assert.equal(down.sent.length, 0);
  assert.equal(db.rows('saeed_ai_watchers')[0].active, true);
  assert.equal(db.rows('saeed_ai_watchers')[0].last_fired_day ?? null, null);

  // Source answers but the current temperature is null: still no guess (0°C must not fire).
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now());
  const nullTemp = watcherDeps(db, {
    now,
    fetcher: async (url) => new Response(JSON.stringify({
      timezone: 'Asia/Tehran', current: { temperature_2m: null, time: '2026-09-23T03:00' },
      daily: { time: [today], temperature_2m_min: [null], temperature_2m_max: [null], precipitation_probability_max: [null] },
    })),
  });
  assert.equal((await dispatchWatchers(nullTemp.d)).fired, 0);
  assert.equal(nullTemp.sent.length, 0);

  // Verified 8°C reading fires the below-10 watcher exactly once and keeps it for the next day.
  const cold = watcherDeps(db, {
    now,
    fetcher: async (url) => new Response(JSON.stringify({
      timezone: 'Asia/Tehran', current: { temperature_2m: 8, time: '2026-09-23T03:00' },
      daily: { time: [today], temperature_2m_min: [6], temperature_2m_max: [14], precipitation_probability_max: [10] },
    })),
  });
  const first = await dispatchWatchers(cold.d);
  assert.equal(first.fired, 1);
  assert.match(cold.sent[0].text, /🌡/);
  assert.match(cold.sent[0].text, /Open-Meteo/);
  assert.equal(db.rows('saeed_ai_watchers')[0].active, true, 'temperature watcher remains active for later days');
  assert.equal(db.rows('saeed_ai_watchers')[1].active, true);
  const second = await dispatchWatchers(cold.d);
  assert.equal(second.fired, 0, 'does not fire twice on the same local day');
});

test('temperature parser and trigger keep verified boundaries', () => {
  assert.equal(parseWatcher('اگه دما زیر ۱۰ درجه شد خبرم کن')?.kind, 'temp_below');
  assert.equal(parseWatcher('اگه هوا بالای ۳۵ درجه شد یادم بنداز')?.kind, 'temp_above');
  assert.equal(tempTriggered('temp_below', 10, null), false);
  assert.equal(tempTriggered('temp_below', 10, undefined), false);
  assert.equal(tempTriggered('temp_below', 10, 10), true);
  assert.equal(tempTriggered('temp_above', 35, 35), true);
  assert.equal(parseWatcher('اگه هوا سرد شد خبرم کن'), null, 'no number: no guess');
});

/* --------------------------- routing review --------------------------- */

test('routing keeps bank SMS, reminders, continuation and video links separate', () => {
  const link = 'دانلود ویدئو https://www.youtube.com/watch?v=dQw4w9WgXcQ';
  assert.equal(mustForward({ text: link }), true, 'video link still routes to the processor');
  assert.ok(parseVideoRequest(link), 'video link still parses');
  assert.equal(isVideoDownloadRequest(link), true);
  assert.equal(parseBankMessage(link), null, 'a video link is never a bank SMS');
  assert.equal(parseNaturalReminder(link), null, 'a video link is never a reminder');
  assert.equal(isContinueRequest(link), false);

  // Ambiguous «هر روز ...» chat is NOT hijacked into the reminder fast path.
  assert.equal(mustForward({ text: 'هر روز صبح بیدار می‌شم و می‌رم باشگاه' }), false);
  assert.equal(mustForward({ text: 'هر روز قرصم رو یادم بنداز' }), false, 'no time: asks in normal chat instead of guessing');
  assert.equal(mustForward({ text: 'هر پنجشنبه ساعت ۹ جلسه' }), true, 'a clear weekly reminder goes to the processor');
  assert.equal(mustForward({ text: 'بعدی' }), false, 'continuation stays in normal chat');
  assert.ok(mustForward({ text: 'بانک ملت: برداشت از حساب شما به مبلغ 1250000 ریال' }));
});

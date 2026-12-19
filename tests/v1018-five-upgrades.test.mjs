import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeDb, fakeCtx } from './helpers/fake-db.mjs';
import { buildDayCard, dayCardCallback } from '../supabase/functions/_shared/day-card.ts';
import {
  createInboxDraft,
  extractInboxItems,
  handleInboxEditInput,
  inboxCallback,
} from '../supabase/functions/_shared/inbox.ts';
import {
  addMemory,
  memoryCallback,
} from '../supabase/functions/_shared/life-memories.ts';
import {
  autoMemoryCommand,
  handleMemoryEditInput,
  recordMemoryUse,
  startMemoryEdit,
  usedMemories,
  whyMemory,
} from '../supabase/functions/_shared/memory-visible.ts';
import {
  formatSearchResults,
  openSearchHit,
  searchRetained,
} from '../supabase/functions/_shared/archive-search.ts';
import { inferToolIntent } from '../supabase/functions/_shared/tool-intent.ts';
import { formatLiveSource, formatLiveSources } from '../supabase/functions/_shared/live-sources.ts';
import { fetchCityWeather, fetchIranMarket } from '../supabase/functions/_shared/briefing-sources.ts';
import { dispatchWatchers } from '../supabase/functions/_shared/dispatch.ts';

const TEHRAN = 'Asia/Tehran';

/* ---------------------------- 1) Telegram inbox ---------------------------- */

test('inbox extraction suggests expense/reminder/task and never guesses ambiguous time/amount', () => {
  const now = new Date('2026-12-19T10:00:00.000Z'); // 13:30 Tehran
  const items = extractInboxItems(
    'ناهار ۲۰۰ هزار تومان\nفردا ساعت ۸ جلسه\nخرید نان\nیادم بنداز شیر بخرم\nکتاب حدود ۱۵۰ هزار تومان',
    now,
    TEHRAN,
  );
  const expense = items.find((x) => x.kind === 'expense' && x.text.includes('ناهار'));
  assert.equal(expense.amount_toman, '200000');
  assert.equal(expense.selected, true);
  const rem = items.find((x) => x.kind === 'reminder' && x.text.includes('جلسه'));
  assert.ok(rem && rem.remind_at, 'explicit tomorrow + hour becomes a reminder with exact time');
  assert.equal(rem.selected, true);
  assert.ok(items.some((x) => x.kind === 'task' || x.kind === 'note') && items.some((x) => x.text.includes('نان')));
  const vagueRem = items.find((x) => x.kind === 'reminder' && x.text.includes('شیر'));
  assert.ok(vagueRem && vagueRem.ambiguous && vagueRem.selected === false, 'missing time is flagged, not guessed');
  const vagueAmount = items.find((x) => x.kind === 'expense' && x.text.includes('کتاب'));
  assert.ok(vagueAmount && vagueAmount.ambiguous && vagueAmount.selected === false, 'approximate amount is flagged');
});

test('inbox confirm saves only selected items, double tap adds nothing, undo removes only that draft', async () => {
  const db = fakeDb({
    saeed_ai_tasks: [{ id: 99, telegram_user_id: 7, task: 'کار قدیمی', done: false }],
    saeed_ai_notes: [{ id: 50, telegram_user_id: 8, body: 'یادداشت کاربر دیگر', source_ref: null }],
  });
  const { c, telegram, sent } = fakeCtx(db);
  const id = await createInboxDraft(c, 7, 77, 'voice', 'ویس', [
    { kind: 'expense', text: 'ناهار', amount_toman: '200000', selected: true },
    { kind: 'task', text: 'خرید نان', selected: true },
  ], { sourceMessageId: 11 });
  assert.ok(id);
  assert.equal(db.rows('saeed_ai_expenses').length, 0, 'nothing saved before confirmation');
  assert.equal(db.rows('saeed_ai_tasks').length, 1);

  // Deselect the expense (index 0), then confirm the remaining task.
  await inboxCallback(c, 7, 77, 'toggle', id, 0, 1);
  await inboxCallback(c, 7, 77, 'ok', id, NaN, 1);
  assert.equal(db.rows('saeed_ai_expenses').length, 0);
  assert.equal(db.rows('saeed_ai_tasks').length, 2);
  assert.equal(db.rows('saeed_ai_tasks').at(-1).task, 'خرید نان');

  // Double tap on confirm: no duplicate task.
  await inboxCallback(c, 7, 77, 'ok', id, NaN, 1);
  assert.equal(db.rows('saeed_ai_tasks').length, 2);

  // Another user cannot undo this draft.
  await inboxCallback(c, 8, 88, 'undo', id, NaN, 2);
  assert.equal(db.rows('saeed_ai_tasks').length, 2);
  assert.equal(db.rows('saeed_ai_notes').length, 1);

  // Undo deletes only the row this draft saved; old task and other user's note stay.
  await inboxCallback(c, 7, 77, 'undo', id, NaN, 1);
  assert.deepEqual(db.rows('saeed_ai_tasks').map((r) => r.task), ['کار قدیمی']);
  assert.deepEqual(db.rows('saeed_ai_notes').map((r) => r.body), ['یادداشت کاربر دیگر']);
  const done = db.rows('saeed_ai_inbox_pending').find((r) => r.id === id);
  assert.equal(done.status, 'undone');

  // Double undo is harmless.
  await inboxCallback(c, 7, 77, 'undo', id, NaN, 1);
  assert.equal(db.rows('saeed_ai_tasks').length, 1);
  assert.ok(telegram.length + sent.length > 0);
});

test('inbox edit asks for replacement text and rejects ambiguous expense/reminder input', async () => {
  const db = fakeDb();
  const { c } = fakeCtx(db);
  const id = await createInboxDraft(c, 7, 77, 'text', 'متن', [
    { kind: 'expense', text: 'ناهار', amount_toman: '200000', selected: true },
    { kind: 'reminder', text: 'جلسه', remind_at: '2026-12-20T04:30:00.000Z', selected: true },
  ]);
  await inboxCallback(c, 7, 77, 'edit', id, 0, 1);
  assert.equal(db.rows('telegram_bot_preferences')[0].pending_tool, 'inbox_edit');
  assert.equal(await handleInboxEditInput(c, 7, 77, 'فقط متن بدون مبلغ'), true);
  assert.equal(db.rows('saeed_ai_inbox_pending')[0].items[0].amount_toman, '200000', 'ambiguous edit keeps old preview');
  assert.equal(await handleInboxEditInput(c, 7, 77, 'ناهار ۳۰۰ هزار تومان'), true);
  assert.equal(db.rows('saeed_ai_inbox_pending')[0].items[0].amount_toman, '300000');
  assert.equal(db.rows('telegram_bot_preferences')[0].pending_tool, 'chat');
});

test('inbox edit fallback sends one new preview when Telegram edit fails (disconnect)', async () => {
  const db = fakeDb();
  const calls = [];
  const c = {
    db,
    send: async (chat, text) => { calls.push({ kind: 'send', chat, text }); },
    tg: async (method, payload) => {
      if (method === 'editMessageText') throw new Error('message to edit not found');
      calls.push({ kind: method, payload });
      return { message_id: 123 };
    },
  };
  const id = await createInboxDraft(c, 7, 77, 'forward', 'یادداشت', [
    { kind: 'note', text: 'فایل قیمت‌گذاری', selected: true },
  ]);
  await inboxCallback(c, 7, 77, 'toggle', id, 0, 555);
  const sends = calls.filter((x) => x.kind === 'sendMessage');
  assert.ok(sends.length >= 2, 'initial preview plus one fallback preview');
  assert.equal(sends.at(-1).payload.reply_markup.inline_keyboard.length > 0, true);
});

/* -------------------------- 2) Visible memory ----------------------------- */

test('only memories actually linked to the reply are recorded and explained with honest source', async () => {
  const db = fakeDb({
    saeed_ai_memories: [
      { id: 1, telegram_user_id: 7, fact: 'نام دخترم سارا است', source_kind: 'explicit', source_ref: null },
      { id: 2, telegram_user_id: 7, fact: 'گیاه‌خوارم', source_kind: null, source_ref: null },
      { id: 3, telegram_user_id: 8, fact: 'نام دخترم نگار است', source_kind: 'explicit' },
    ],
  });
  const { c, telegram, sent } = fakeCtx(db);
  const rows = db.rows('saeed_ai_memories').filter((r) => r.telegram_user_id === 7);
  const used = usedMemories('اسم دخترم چیه؟', 'دخترت سارا است.', rows);
  assert.deepEqual(used.map((x) => x.id), [1]);
  await recordMemoryUse(db, 7, 77, used, 'اسم دخترم چیه؟');
  await whyMemory(c, 7, 77);
  const msg = telegram.at(-1).payload;
  assert.match(msg.text, /سارا/);
  assert.match(msg.text, /ثبت صریح خودت/);
  assert.doesNotMatch(msg.text, /گیاه‌خوارم/);
  const cbs = msg.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(cbs.includes('mem:edit:1') && cbs.includes('mem:delete:1'));

  // Unknown source is stated explicitly, not invented.
  db.rows('saeed_ai_memories')[1].source_kind = null;
  await recordMemoryUse(db, 7, 77, [{ id: 2, fact: 'گیاه‌خوارم', source_kind: null, source_ref: null }], 'شام چی بخورم؟');
  await whyMemory(c, 7, 77);
  assert.match(telegram.at(-1).payload.text, /منبع دقیقش ثبت نشده/);

  // No memory used by last reply: explicit honest answer.
  await recordMemoryUse(db, 7, 77, [], 'سلام');
  await whyMemory(c, 7, 77);
  assert.match(sent.at(-1).text, /تکیه نکردم/);
});

test('memory edit/delete stays scoped to its owner and auto-memory defaults off', async () => {
  const db = fakeDb({
    saeed_ai_memories: [
      { id: 5, telegram_user_id: 7, fact: 'قهوه بدون شکر دوست دارم', source_kind: 'explicit' },
      { id: 6, telegram_user_id: 8, fact: 'حافظه کاربر دیگر', source_kind: 'explicit' },
    ],
  });
  const { c, sent } = fakeCtx(db);
  // User 8 cannot edit user 7's memory.
  assert.equal(await startMemoryEdit(c, 8, 88, 5), false);
  assert.equal(db.rows('saeed_ai_memories').find((r) => r.id === 5).fact, 'قهوه بدون شکر دوست دارم');

  assert.equal(await startMemoryEdit(c, 7, 77, 5), true);
  assert.equal(await handleMemoryEditInput(c, 7, 77, 'چای بدون شکر دوست دارم'), true);
  assert.equal(db.rows('saeed_ai_memories').find((r) => r.id === 5).fact, 'چای بدون شکر دوست دارم');
  assert.equal(db.rows('saeed_ai_memories').find((r) => r.id === 5).source_kind, 'explicit');
  assert.equal(db.rows('saeed_ai_memories').find((r) => r.id === 6).fact, 'حافظه کاربر دیگر');

  await memoryCallback(c, 7, 77, 'delete', 5, undefined);
  assert.equal(db.rows('saeed_ai_memories').some((r) => r.id === 5), false);
  assert.ok(db.rows('saeed_ai_memories').some((r) => r.id === 6));

  // Explicit memory registration still works.
  assert.equal(await addMemory(c, 7, 77, 'اهل تبریزم'), true);
  assert.ok(db.rows('saeed_ai_memories').some((r) => r.telegram_user_id === 7 && r.fact === 'اهل تبریزم'));

  // Auto memory is off by default and only the explicit command enables it.
  assert.equal(await autoMemoryCommand(c, 7, 77, 'حافظه خودکار'), true);
  assert.match(sent.at(-1).text, /خاموشه/);
  assert.equal(await autoMemoryCommand(c, 7, 77, 'حافظه خودکار روشن'), true);
  assert.equal(db.rows('telegram_bot_preferences').find((r) => r.telegram_user_id === 7).auto_memory_enabled, true);
});

/* ------------------------------ 3) Day card ------------------------------- */

test('day card includes important tasks and today reminders in local time with distinct actions', () => {
  const now = new Date('2026-12-19T18:00:00.000Z'); // 21:30 Tehran
  const card = buildDayCard(now, TEHRAN, [
    { id: 1, task: 'کار مهم', priority: 1, done: false },
    { id: 2, task: 'کار معمولی', priority: 2, done: false },
    { id: 3, task: 'انجام‌شده', priority: 1, done: true },
  ], [
    { id: 4, note: 'یادآور امروز', remind_at: '2026-12-19T15:00:00.000Z' },
    { id: 5, note: 'یادآور فردا', remind_at: '2026-12-20T08:00:00.000Z' },
  ]);
  assert.match(card.text, /کار مهم/);
  assert.doesNotMatch(card.text, /کار معمولی|انجام‌شده|یادآور فردا/);
  assert.match(card.text, /یادآور امروز/);
  assert.match(card.text, /18:30|۱۸:۳۰/);
  const cbs = card.keyboard.flat().map((b) => b.callback_data);
  assert.ok(cbs.includes('day:tdone:1') && cbs.includes('day:tmorrow:1') && cbs.includes('day:rsnooze:4'));
  assert.ok(card.keyboard.flat().some((b) => b.text.includes('انجام شد')));
  assert.ok(card.keyboard.flat().some((b) => b.text.includes('فردا')));
  assert.ok(card.keyboard.flat().some((b) => b.text.includes('۱۰ دقیقه')));
});

test('day card actions are idempotent on double tap and respect local day boundary', async () => {
  const now = Date.parse('2026-12-19T10:00:00.000Z'); // 13:30 Tehran
  const db = fakeDb({
    saeed_ai_tasks: [{ id: 1, telegram_user_id: 7, task: 'کار مهم', done: false, priority: 1, due_at: null }],
    saeed_ai_reminders: [{
      id: 2, telegram_user_id: 7, telegram_chat_id: 77, note: 'جلسه', remind_at: '2026-12-19T11:00:00.000Z',
      sent: false, canceled: false, repeat_rule: 'none', day_snooze_at: null,
    }],
  });
  const { c } = fakeCtx(db);
  await dayCardCallback(c, 7, 77, 'tmorrow', 1, 10, now);
  const moved = db.rows('saeed_ai_tasks')[0].due_at;
  assert.equal(new Date(moved).toISOString(), '2026-12-20T05:30:00.000Z', 'tomorrow 09:00 Tehran');
  await dayCardCallback(c, 7, 77, 'tmorrow', 1, 10, now + 1000);
  assert.equal(db.rows('saeed_ai_tasks')[0].due_at, moved, 'double tap does not move another day');

  await dayCardCallback(c, 7, 77, 'rsnooze', 2, 10, now);
  const after1 = db.rows('saeed_ai_reminders')[0].remind_at;
  assert.equal(new Date(after1).toISOString(), '2026-12-19T11:10:00.000Z');
  await dayCardCallback(c, 7, 77, 'rsnooze', 2, 10, now + 1000);
  assert.equal(db.rows('saeed_ai_reminders')[0].remind_at, after1, 'double tap snoozes only once');

  await dayCardCallback(c, 7, 77, 'tdone', 1, 10, now + 2000);
  assert.equal(db.rows('saeed_ai_tasks')[0].done, true);
  // A task belonging to another user is never touched.
  db.rows('saeed_ai_tasks')[0].done = false;
  await dayCardCallback(c, 8, 88, 'tdone', 1, 20, now);
  assert.equal(db.rows('saeed_ai_tasks')[0].done, false);

  const late = new Date('2026-12-19T20:45:00.000Z'); // 00:15 next day Tehran
  const card = buildDayCard(late, TEHRAN, [], [
    { id: 9, note: 'دیروز', remind_at: '2026-12-19T20:00:00.000Z' },
    { id: 10, note: 'امروز جدید', remind_at: '2026-12-19T21:00:00.000Z' },
  ]);
  assert.doesNotMatch(card.text, /دیروز/);
  assert.match(card.text, /امروز جدید/);
});

/* ------------------------- 4) Search retained content --------------------- */

test('archive search returns multiple user-scoped hits and explains absence of Telegram history', async () => {
  const db = fakeDb({
    saeed_ai_notes: [
      { id: 1, telegram_user_id: 7, body: 'فایل قیمت‌گذاری هفتهٔ پیش — نسخه نهایی', created_at: '2026-12-12T10:00:00.000Z' },
      { id: 2, telegram_user_id: 7, body: 'یادداشت قیمت‌گذاری محصول', created_at: '2026-12-10T10:00:00.000Z' },
      { id: 3, telegram_user_id: 8, body: 'فایل قیمت‌گذاری هفتهٔ پیش — کاربر دیگر', created_at: '2026-12-12T10:00:00.000Z' },
    ],
    saeed_ai_tasks: [
      { id: 4, telegram_user_id: 7, task: 'بررسی قیمت‌گذاری هفتهٔ پیش', done: false, created_at: '2026-12-11T10:00:00.000Z' },
    ],
  });
  const query = 'فایل قیمت‌گذاری هفتهٔ پیش رو پیدا کن';
  assert.equal(inferToolIntent(query), 'archive');
  assert.equal(inferToolIntent('قیمت دلار امروز چنده؟'), 'web');
  const hits = await searchRetained(db, 7, query);
  assert.ok(hits.length >= 2, 'several plausible results are offered');
  assert.ok(hits.every((h) => db.rows('saeed_ai_notes').concat(db.rows('saeed_ai_tasks')).find((r) => r.id === h.id && r.telegram_user_id === 7)));
  assert.ok(!hits.some((h) => h.id === 3), 'other user data is excluded');
  const text = formatSearchResults(query, hits, TEHRAN);
  assert.match(text, /نتیجهٔ محتمل|نتیجه‌ی محتمل/);
  assert.match(text, /قیمت‌گذاری/);

  const none = formatSearchResults('فایل نایاب', [], TEHRAN);
  assert.match(none, /تاریخچهٔ تلگرام/);

  const { c, sent } = fakeCtx(db);
  await openSearchHit(c, 8, 88, 'note', 1);
  assert.match(sent.at(-1).text, /نیست|پیدا نشد/, 'cannot open another user’s saved item');
  await openSearchHit(c, 7, 77, 'note', 1);
  assert.match(sent.at(-1).text, /قیمت‌گذاری/);
  assert.match(sent.at(-1).text, /بازکردن مستقیم|تاریخ|📅/);
});

/* ---------------------- 5) Followable live sources ------------------------ */

test('live source blocks separate check time from publication/update time and label stale or unknown', () => {
  const checked = new Date('2026-12-19T12:00:00.000Z');
  const block = formatLiveSources([
    { title: 'Source A', uri: 'https://example.com/a', publishedAt: '2026-12-18T10:00:00.000Z' },
    { title: 'Source B', uri: 'https://example.com/b' },
  ], { checkedAt: checked, tz: TEHRAN });
  assert.match(block, /https:\/\/example\.com\/a/);
  assert.match(block, /⏱ زمان بررسی/);
  assert.match(block, /🕒 زمان انتشار\/به‌روزرسانی/);
  assert.match(block, /زمان انتشار\/به‌روزرسانی منبع مشخص نیست/);
  assert.notEqual(
    block.indexOf('⏱ زمان بررسی'),
    block.indexOf('🕒 زمان انتشار/به‌روزرسانی'),
  );
  const stale = formatLiveSource({
    title: 'Old', uri: 'https://example.com/old', publishedAt: '2026-12-18T00:00:00.000Z', stale: true,
  }, checked, TEHRAN);
  assert.match(stale, /قدیمی/);
});

test('weather and market lines carry real source links, check time, update time and stale warning', async () => {
  const now = new Date('2026-12-19T10:00:00.000Z');
  const stamp = Math.floor(now.getTime() / 1000) - 8 * 3600; // 8 hours old → stale
  const fetcher = async (url) => {
    const u = String(url);
    if (u.includes('forecast')) {
      return new Response(JSON.stringify({
        timezone: 'Asia/Tehran',
        current: { temperature_2m: 12, time: '2026-12-19T09:00' },
        daily: {
          time: ['2026-12-19'], temperature_2m_min: [8], temperature_2m_max: [15], precipitation_probability_max: [20],
        },
      }), { status: 200 });
    }
    if (u.endsWith('fiat.json')) return new Response(JSON.stringify({ usd: { value: 95000, date: stamp } }), { status: 200 });
    if (u.endsWith('gold.json')) {
      return new Response(JSON.stringify({ '18ayar': { value: 5200000, date: stamp } }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  const weather = await fetchCityWeather({ lat: 35.7, lon: 51.4, label: 'تهران' }, fetcher, now.getTime());
  assert.ok(weather);
  assert.match(weather.line, /https:\/\/open-meteo\.com\//);
  assert.match(weather.line, /⏱ زمان بررسی/);
  assert.match(weather.line, /🕒 زمان به‌روزرسانی داده/);
  const market = await fetchIranMarket(fetcher, now.getTime());
  assert.ok(market);
  assert.match(market.line, /https:\/\/github\.com\/HosseinOdd\/Navasan-API/);
  assert.match(market.line, /⏱ زمان بررسی/);
  assert.match(market.line, /🕒 زمان قدیمی‌ترین نرخ/);
  assert.match(market.line, /قدیمی/);

  const db = fakeDb({
    saeed_ai_watchers: [{
      id: 1, telegram_user_id: 7, telegram_chat_id: 77, kind: 'usd_above', threshold: 90000,
      note: 'دلار از ۹۰ هزار رد شد', active: true, lease_until: null, delivery_started_at: null,
    }],
    telegram_bot_user_access: [{ telegram_user_id: 7, enabled: true }],
  });
  const out = [];
  await dispatchWatchers({
    db,
    send: async (chat, text) => { out.push({ chat, text }); },
    sendHtml: async () => {},
    fetcher,
    now: () => now,
  });
  assert.equal(out.length, 1);
  assert.match(out[0].text, /https:\/\/github\.com\/HosseinOdd\/Navasan-API/);
  assert.match(out[0].text, /⏱ زمان بررسی/);
  assert.match(out[0].text, /🕒 زمان انتشار\/به‌روزرسانی/);
  assert.match(out[0].text, /قدیمی/);
});

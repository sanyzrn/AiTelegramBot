import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fakeDb, fakeCtx } from './helpers/fake-db.mjs';
import { extractAutoFacts, rememberAutoFacts } from '../supabase/functions/_shared/auto-memory.ts';
import { isBankMessage, parseBankMessage, renderMonthly, buildMonthly } from '../supabase/functions/_shared/finance-assistant.ts';
import { parseNaturalReminder } from '../supabase/functions/_shared/natural-reminder.ts';
import { parseWatcher, tempTriggered } from '../supabase/functions/_shared/life-watchers.ts';
import { handleLifeMessage } from '../supabase/functions/_shared/life.ts';
import { proposeReceipt, receiptCallback } from '../supabase/functions/_shared/receipt.ts';
import { isContinueRequest, continueOrKeep, CONTINUE_PROMPT } from '../supabase/functions/_shared/continuing.ts';
import { inlinePrompt, inlineResult, parseInlineQuery, INLINE_MAX_RESULT } from '../supabase/functions/_shared/inline-mode.ts';
import { mustForward } from '../supabase/functions/_shared/gateway-route.ts';
import { GUIDE_TEXT } from '../supabase/functions/_shared/guide.ts';

const root = resolve('supabase/functions');
const read = (p) => readFileSync(resolve(root, p), 'utf8');

/* --------------------------- 3) smarter memory --------------------------- */

test('automatic memory also learns origin, job, age and pet names', () => {
  assert.deepEqual(extractAutoFacts('اهل تبریزم'), ['اهل تبریز است']);
  assert.deepEqual(extractAutoFacts('اهل مشهد هستم'), ['اهل مشهد است']);
  assert.deepEqual(extractAutoFacts('من مهندسم'), ['شغلش مهندس است']);
  assert.deepEqual(extractAutoFacts('شغلم معلم است'), ['شغلش معلم است']);
  assert.deepEqual(extractAutoFacts('من ۳۰ سالمه'), ['سنش ۳۰ سال است']);
  assert.deepEqual(extractAutoFacts('اسم گربه‌م پشمک'), ['اسم گربه‌اش پشمک است']);
  // Existing behaviour stays intact.
  assert.deepEqual(extractAutoFacts('اسم دخترم سارا هست'), ['اسم دخترش سارا است']);
  assert.deepEqual(extractAutoFacts('من فوتبال دوست دارم'), ['فوتبال را دوست دارد']);
  assert.deepEqual(extractAutoFacts('اسم دخترم چیه؟'), []);
  assert.deepEqual(extractAutoFacts('پسرم ۵ ساله است'), [], 'a child age is not the user age');
});

test('new auto-memory facts save once and respect the cap', async () => {
  const db = fakeDb();
  assert.deepEqual(await rememberAutoFacts(db, 1, 'من ۳۰ سالمه'), ['سنش ۳۰ سال است']);
  assert.deepEqual(await rememberAutoFacts(db, 1, 'من ۳۰ سالمه'), []);
  assert.equal(db.rows('saeed_ai_memories').length, 1);
});

/* -------------------------- 4) financial assistant ------------------------ */

test('bank SMS is parsed into a debit/credit without confusing normal expenses', () => {
  const debit = parseBankMessage('بانک ملت: برداشت از حساب شما به مبلغ 1,250,000 ریال انجام شد. مانده: 9,000,000 ریال');
  assert.deepEqual(debit, { kind: 'expense', amount: 125000n, description: 'برداشت بانکی' });
  const buy = parseBankMessage('خرید اینترنتی با کارت ۶۰۳۷****۱۲۳۴ مبلغ ۲٬۵۰۰٬۰۰۰ ریال');
  assert.equal(buy?.kind, 'expense');
  assert.equal(buy?.amount, 250000n);
  assert.equal(buy?.description, 'خرید بانکی');
  const deposit = parseBankMessage('واریز به حساب شما ۵٬۰۰۰٬۰۰۰ ریال');
  assert.equal(deposit?.kind, 'income');
  assert.equal(deposit?.amount, 500000n);
  assert.equal(parseBankMessage('مانده حساب شما ۹٬۰۰۰٬۰۰۰ ریال است'), null, 'a balance is not a transaction');
  assert.equal(parseBankMessage('ناهار ۴۸۰ هزار تومان'), null);
  assert.equal(parseBankMessage('خرید میوه ۹۰۰ هزار تومان'), null, 'a normal expense line is not a bank SMS');
  assert.equal(isBankMessage('برداشت ۵۰۰ هزار تومان'), true);
  assert.ok(mustForward({ text: 'بانک ملت: برداشت از حساب شما به مبلغ 1250000 ریال' }));
  assert.ok(mustForward({ text: 'گزارش ماهانه' }));
  assert.ok(mustForward({ text: 'هر پنجشنبه ساعت ۹ یادم بنداز جلسه' }));
});

test('bank SMS becomes a confirmed expense, not an automatic save', async () => {
  const db = fakeDb();
  const { c, telegram, sent } = fakeCtx(db);
  await proposeReceipt(c, 7, 77, { description: 'برداشت بانکی', amount: 125000n }, 'پیام بانکی');
  assert.equal(db.rows('saeed_ai_expenses').length, 0, 'nothing saved before confirmation');
  assert.match(telegram[0].payload.text, /از پیام بانکی/);
  assert.match(telegram[0].payload.text, /۱۲۵٬۰۰۰|125/);
  const ok = telegram[0].payload.reply_markup.inline_keyboard[0][0].callback_data;
  assert.match(ok, /^rcpt:ok:\d+$/);
  await receiptCallback(c, 7, 77, 'ok', Number(ok.split(':')[2]));
  assert.equal(db.rows('saeed_ai_expenses').length, 1);
  assert.equal(db.rows('saeed_ai_expenses')[0].amount_toman, '125000');
  assert.match(sent.at(-1).text, /ثبت شد/);
});

test('monthly report shows total, chart, categories and the more-than-last-month alert', async () => {
  const now = new Date('2026-12-21T10:00:00Z'); // 13:30 Tehran, day 21
  const card = renderMonthly({
    now, tz: 'Asia/Tehran',
    expenses: [
      { description: 'ناهار رستوران', amount_toman: '500000', created_at: '2026-12-10T10:00:00Z' },
      { description: 'تاکسی', amount_toman: '100000', created_at: '2026-12-11T10:00:00Z' },
      { description: 'ناهار قدیمی', amount_toman: '240000', created_at: '2026-11-10T10:00:00Z' },
    ],
  });
  assert.match(card, /گزارش ماهانه/);
  assert.match(card, /۶۰۰٬۰۰۰ تومان|600/);
  assert.match(card, /ناهار: /);
  assert.match(card, /تاکسی: /);
  assert.match(card, /ماه قبل تا همین روز/);
  assert.match(card, /بیشتر از ماه قبل خرج کردی/);
  assert.match(card, /[▁▂▃▄▅▆▇█]/);

  const less = renderMonthly({
    now, tz: 'Asia/Tehran',
    expenses: [
      { description: 'ناهار', amount_toman: '100000', created_at: '2026-12-10T10:00:00Z' },
      { description: 'ناهار', amount_toman: '500000', created_at: '2026-11-10T10:00:00Z' },
    ],
  });
  assert.match(less, /کمتر از ماه قبل خرج کردی/);
  const empty = renderMonthly({ now, tz: 'Asia/Tehran', expenses: [] });
  assert.match(empty, /هنوز خرجی ثبت نکردی/);

  const db = fakeDb({
    saeed_ai_expenses: [
      { id: 1, telegram_user_id: 7, description: 'ناهار', amount_toman: '500000', created_at: '2026-12-10T10:00:00Z' },
    ],
  });
  const { c, sent } = fakeCtx(db);
  assert.equal(await handleLifeMessage(c, 7, 77, 'گزارش ماهانه', 5), true);
  assert.match(sent.at(-1).text, /گزارش ماهانه/);
  assert.match(await buildMonthly(c, 7), /خرج این ماه/);
});

/* --------------------------- 5) smart reminders --------------------------- */

test('«هر پنجشنبه ساعت ۹» and daily times parse without a model call', () => {
  const now = new Date('2026-12-21T10:00:00Z'); // Monday 13:30 Tehran
  const weekly = parseNaturalReminder('هر پنجشنبه ساعت ۹ جلسه هفتگی', now, 'Asia/Tehran');
  assert.ok(weekly);
  assert.equal(weekly.rule, 'weekly');
  assert.equal(weekly.when.toISOString(), '2026-12-24T05:30:00.000Z', 'Thursday 09:00 Tehran');
  assert.equal(weekly.note, 'جلسه هفتگی');

  const daily = parseNaturalReminder('هر روز ۸ صبح قرصم رو یادم بنداز', now, 'Asia/Tehran');
  assert.ok(daily);
  assert.equal(daily.rule, 'daily');
  assert.equal(daily.when.toISOString(), '2026-12-22T04:30:00.000Z', 'tomorrow 08:00 Tehran');
  assert.match(daily.note, /قرصم/);

  const night = parseNaturalReminder('هر شب ساعت ۱۱ بخوابم', now, 'Asia/Tehran');
  assert.equal(night?.rule, 'daily');
  assert.equal(night?.when.toISOString(), '2026-12-21T19:30:00.000Z', 'today 23:00 Tehran');
  assert.match(night?.note || '', /بخوابم/);

  // Half-hour and Persian digits.
  const half = parseNaturalReminder('هر جمعه ساعت ۹:۳۰ ورزش', now, 'Asia/Tehran');
  assert.equal(half?.when.toISOString(), '2026-12-25T06:00:00.000Z', 'Friday 09:30 Tehran');

  assert.equal(parseNaturalReminder('هر پنجشنبه جلسه', now, 'Asia/Tehran'), null, 'a weekday needs a time');
  assert.equal(parseNaturalReminder('فردا ساعت ۹ جلسه', now, 'Asia/Tehran'), null);
  assert.equal(parseNaturalReminder('سلام', now, 'Asia/Tehran'), null);
});

test('temperature watchers parse and trigger against the verified forecast value', async () => {
  const cold = parseWatcher('اگه دما زیر ۱۰ درجه شد خبرم کن');
  assert.equal(cold?.kind, 'temp_below');
  assert.equal(cold?.threshold, 10);
  const hot = parseWatcher('اگر فردا هوا بالای ۳۵ درجه شد یادم بنداز');
  assert.equal(hot?.kind, 'temp_above');
  assert.equal(hot?.threshold, 35);
  assert.equal(parseWatcher('اگر فردا بارون اومد یادم بنداز')?.kind, 'rain', 'rain still wins');
  assert.equal(tempTriggered('temp_below', 10, 8), true);
  assert.equal(tempTriggered('temp_below', 10, 12), false);
  assert.equal(tempTriggered('temp_above', 35, 36), true);
  assert.equal(tempTriggered('temp_above', 35, null), false);

  const db = fakeDb();
  const { c, sent } = fakeCtx(db);
  assert.equal(await handleLifeMessage(c, 7, 77, 'اگه دما زیر ۱۰ درجه شد خبرم کن', 6), true);
  assert.equal(db.rows('saeed_ai_watchers')[0].kind, 'temp_below');
  assert.match(sent.at(-1).text, /Open-Meteo/);
});

/* ---------------------------- 7) voice flow ------------------------------ */

test('«بعدی» continues the previous answer only when an answer exists', async () => {
  for (const t of ['بعدی', 'ادامه', 'ادامه بده', 'continue', 'بعدی رو بگو']) assert.ok(isContinueRequest(t), t);
  for (const t of ['بعدی چیه؟', 'سلام', 'ادامه‌ی مطلب رو توضیح بده']) assert.equal(isContinueRequest(t), false, t);
  const db = fakeDb();
  assert.equal(await continueOrKeep(db, 7, 'بعدی'), 'بعدی', 'no previous answer keeps the text');
  db.rows('telegram_chat_messages').push({ id: 1, telegram_user_id: 7, role: 'model', body: 'قسمت اول' });
  assert.equal(await continueOrKeep(db, 7, 'بعدی'), CONTINUE_PROMPT);

  const conversation = read('saeed-ai-ui/core/conversation.ts');
  const processor = read('saeed-ai-v7/index.ts');
  const work = read('saeed-ai-v7/core/work.ts');
  assert.match(conversation, /continueOrKeep\(db, id, prompt, chatId\)/);
  assert.match(processor, /isContinueRequest\(text\)/);
  assert.match(processor, /continueOrKeep\(db, id, text, chat\)/);
  assert.match(work, /Voice in → voice out/);
  assert.match(work, /sendVoice\(TOKEN, chat, spoken\.mp3, spoken\.seconds\)/);
});

/* ----------------------------- 8) inline mode ----------------------------- */

test('inline queries split into summarize / translate / ask and produce one safe result', () => {
  const s = parseInlineQuery('خلاصه این متن طولانی درباره‌ی هوش مصنوعی است');
  assert.deepEqual(s, { mode: 'summarize', text: 'این متن طولانی درباره‌ی هوش مصنوعی است' });
  const t = parseInlineQuery('ترجمه Hello world');
  assert.deepEqual(t, { mode: 'translate', text: 'Hello world' });
  const a = parseInlineQuery('قیمت دلار امروز چنده؟');
  assert.equal(a?.mode, 'ask');
  assert.equal(parseInlineQuery('  '), null);
  assert.equal(parseInlineQuery('ab'), null);
  assert.match(inlinePrompt('summarize', 'X'), /Summarize/);
  assert.match(inlinePrompt('translate', 'X'), /Translate/);
  assert.match(inlinePrompt('ask', 'X'), /Question: X/);

  const result = inlineResult('translate', 'سلام دنیا', 'q1');
  assert.equal(result.type, 'article');
  assert.equal(result.input_message_content.message_text, 'سلام دنیا');
  assert.match(result.title, /ترجمه/);
  const huge = inlineResult('ask', 'x'.repeat(5000));
  assert.equal(huge.input_message_content.message_text.length, INLINE_MAX_RESULT);
});

test('gateway handles inline updates, registers the update type and reports the new flags', () => {
  const gateway = read('saeed-ai-ui/index.ts');
  const processor = read('saeed-ai-v7/index.ts');
  assert.match(gateway, /if \(update\.inline_query\)/);
  assert.match(gateway, /answerInlineQuery/);
  assert.match(gateway, /parseInlineQuery\(iq\.query/);
  assert.match(gateway, /allowed_updates: \["message", "callback_query", "inline_query"\]/);
  for (const file of [gateway, processor]) {
    assert.match(file, /v10_17_finance: true/);
    assert.match(file, /v10_17_smart_reminders: true/);
    assert.match(file, /v10_17_voice_flow: true/);
    assert.match(file, /inline_mode: true/);
  }
  assert.match(readFileSync(resolve('supabase/functions/_shared/version.ts'), 'utf8'), /APP_VERSION = "10\.17\.\d+"/);
  assert.ok(GUIDE_TEXT.length < 3500);
  assert.match(GUIDE_TEXT, /گزارش ماهانه/);
  assert.match(GUIDE_TEXT, /هر پنجشنبه ساعت ۹/);
  assert.match(GUIDE_TEXT, /حالت Inline/);
});

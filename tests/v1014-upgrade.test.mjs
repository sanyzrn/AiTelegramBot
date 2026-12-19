import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { reminderKind, formatReminder } from '../supabase/functions/_shared/reminder-tone.ts';
import { extractAutoFacts, rememberAutoFacts } from '../supabase/functions/_shared/auto-memory.ts';
import { pickReaction } from '../supabase/functions/_shared/reactions.ts';
import { buildAgenda, addDays, BUSY_WEEK_THRESHOLD } from '../supabase/functions/_shared/life-calendar.ts';
import { handleLifeMessage } from '../supabase/functions/_shared/life.ts';
import { isLifeCommand, REMEMBER_THIS } from '../supabase/functions/_shared/life-commands.ts';
import { mustForward } from '../supabase/functions/_shared/gateway-route.ts';
import { dispatchReminders } from '../supabase/functions/_shared/dispatch.ts';
import { systemPrompt } from '../supabase/functions/_shared/tone.ts';
import { fakeDb, fakeCtx } from './helpers/fake-db.mjs';

const src = (p) => readFileSync(new URL('../supabase/functions/' + p, import.meta.url), 'utf8');

// Telegram's ReactionTypeEmoji allow-list (Bot API).
const ALLOWED = new Set([
  '❤', '👍', '👎', '🔥', '🥰', '👏', '😁', '🤔', '🤯', '😱', '🤬', '😢', '🎉', '🤩', '🤮', '💩',
  '🙏', '👌', '🕊', '🤡', '🥱', '🥴', '😍', '🐳', '❤‍🔥', '🌚', '🌭', '💯', '🤣', '⚡', '🍌', '🏆',
  '💔', '🤨', '😐', '🍓', '🍾', '💋', '😈', '😴', '😭', '🤓', '👻', '👨‍💻', '👀', '🎃', '🙈', '😇',
  '😨', '🤝', '✍', '🤗', '🫡', '🎅', '🎄', '☃', '💅', '🤪', '🗿', '🆒', '💘', '🙉', '🦄', '😘',
  '💊', '🙊', '😎', '👾', '🤷‍♂', '🤷', '🤷‍♀', '😡', '🖕',
]);

test('reminder wording follows the task type: serious meeting, motivating sport, kind medicine', () => {
  assert.equal(reminderKind('جلسه مهم با مدیر'), 'meeting');
  assert.equal(reminderKind('وقت دکتر'), 'meeting');
  assert.equal(reminderKind('ورزش صبحگاهی'), 'exercise');
  assert.equal(reminderKind('باشگاه'), 'exercise');
  assert.equal(reminderKind('قرص فشار خون'), 'medicine');
  assert.equal(reminderKind('داروی ویتامین'), 'medicine');
  assert.equal(reminderKind('خرید نان'), 'general');

  assert.match(formatReminder('جلسه مهم'), /^⏰ یادآور مهم: جلسه مهم/);
  assert.match(formatReminder('جلسه مهم'), /جدی/);
  assert.match(formatReminder('ورزش'), /^💪 یادآور ورزش: ورزش/);
  assert.match(formatReminder('ورزش'), /تو می‌تونی/);
  assert.match(formatReminder('قرص'), /^💊 یادآور دارو: قرص/);
  assert.match(formatReminder('قرص'), /عزیزم/);
  assert.equal(formatReminder('خرید نان'), '⏰ یادآور: خرید نان');
});

test('dispatcher sends each reminder with the matching tone', async () => {
  const past = new Date(Date.now() - 60000).toISOString();
  const claimRpc = {
    saeed_ai_claim_due_reminders: (_args, { rows }) => {
      const due = rows('saeed_ai_reminders').filter((r) => !r.sent && !r.canceled);
      for (const r of due) r.status = 'processing';
      return { data: due.map((r) => ({ id: r.id, telegram_chat_id: r.telegram_chat_id, note: r.note, attempt_count: 1 })), error: null };
    },
  };
  const db = fakeDb({
    saeed_ai_reminders: [
      { id: 1, telegram_user_id: 5, telegram_chat_id: 5, note: 'جلسه مهم', remind_at: past, repeat_rule: 'none', sent: false, canceled: false, status: 'pending', attempt_count: 0 },
      { id: 2, telegram_user_id: 5, telegram_chat_id: 5, note: 'ورزش', remind_at: past, repeat_rule: 'none', sent: false, canceled: false, status: 'pending', attempt_count: 0 },
      { id: 3, telegram_user_id: 5, telegram_chat_id: 5, note: 'قرص شب', remind_at: past, repeat_rule: 'none', sent: false, canceled: false, status: 'pending', attempt_count: 0 },
    ],
  }, { rpc: claimRpc });
  const sent = [];
  const d = { db, send: async (chat, text, rid) => sent.push({ chat, text, rid }), sendHtml: async () => {} };
  const r = await dispatchReminders(d);
  assert.equal(r.sent, 3);
  assert.match(sent[0].text, /^⏰ یادآور مهم: جلسه مهم/);
  assert.match(sent[1].text, /^💪 یادآور ورزش: ورزش/);
  assert.match(sent[2].text, /^💊 یادآور دارو: قرص شب/);
});

test('smart memory extracts family names and interests and ignores questions and commands', () => {
  assert.deepEqual(extractAutoFacts('اسم دخترم سارا هست'), ['اسم دخترش سارا است']);
  assert.deepEqual(extractAutoFacts('دخترم سارا هست'), ['اسم دخترش سارا است']);
  assert.deepEqual(extractAutoFacts("My son's name is Ali"), ['اسم پسرش Ali است']);
  assert.deepEqual(extractAutoFacts('من فوتبال دوست دارم'), ['فوتبال را دوست دارد']);
  assert.deepEqual(extractAutoFacts('قهوه تلخ دوست دارم'), ['قهوه تلخ را دوست دارد']);
  assert.deepEqual(extractAutoFacts('به موسیقی علاقه دارم'), ['به موسیقی علاقه دارد']);
  assert.deepEqual(extractAutoFacts('از سوسک خوشم نمیاد'), ['از سوسک خوشش نمی‌آید']);
  assert.deepEqual(extractAutoFacts('I love coffee'), ['coffee را دوست دارد']);

  assert.deepEqual(extractAutoFacts('اسم دخترم چیه؟'), []);
  assert.deepEqual(extractAutoFacts('یادت باشه من قهوه دوست دارم'), [], 'explicit memory command is not doubled');
  assert.deepEqual(extractAutoFacts('دخترم خوبه'), [], 'adjectives are not names');
  assert.deepEqual(extractAutoFacts('تو رو دوست دارم'), [], 'the bot itself is not an interest');
  assert.deepEqual(extractAutoFacts('دوست دارم برم سفر'), [], 'intent phrases are not interests');
  assert.deepEqual(extractAutoFacts('فردا ساعت ۸ ورزش دارم'), [], 'reminders with times are not memories');
});

test('smart memory saves once, respects the cap and feeds the next reply prompt', async () => {
  const db = fakeDb();
  assert.deepEqual(await rememberAutoFacts(db, 1, 'من فوتبال دوست دارم'), ['فوتبال را دوست دارد']);
  assert.deepEqual(await rememberAutoFacts(db, 1, 'من فوتبال دوست دارم'), [], 'duplicates are skipped');
  assert.equal(db.rows('saeed_ai_memories').length, 1);

  const full = fakeDb({
    saeed_ai_memories: Array.from({ length: 30 }, (_, i) => ({ id: i + 1, telegram_user_id: 1, fact: `f${i}aaaa` })),
  });
  assert.deepEqual(await rememberAutoFacts(full, 1, 'من شنا دوست دارم'), [], 'a full memory is never exceeded');
  assert.equal(full.rows('saeed_ai_memories').length, 30);

  const prompt = systemPrompt({}, ['فوتبال را دوست دارد']);
  assert.match(prompt, /Known facts about the user/);
  assert.match(prompt, /فوتبال را دوست دارد/);
  assert.doesNotMatch(prompt, /remember/i);
});

test('reactions vary by mood and time of day using only Telegram-allowed emoji', () => {
  const morning = new Date('2026-12-19T06:00:00Z'); // 09:30 Tehran
  const night = new Date('2026-12-19T19:30:00Z'); // 23:00 Tehran
  assert.equal(pickReaction({ prompt: 'سلام', now: morning, timeZone: 'Asia/Tehran' }), '🤗');
  assert.equal(pickReaction({ prompt: 'سلام', now: night, timeZone: 'Asia/Tehran' }), '🌚');
  assert.equal(pickReaction({ prompt: 'سلام', now: morning, timeZone: 'America/New_York' }), '🌚');
  assert.equal(pickReaction({ prompt: 'تبریک! قبول شدی' }), '🎉');
  assert.equal(pickReaction({ prompt: 'یه خبر خوب دارم' }), '🎉');
  assert.equal(pickReaction({ tool: 'remind', ok: true }), '👌');
  assert.equal(pickReaction({ tool: 'joke', ok: true }), '🤣');
  assert.equal(pickReaction({ ok: false }), '🤔');
  for (const emoji of [
    pickReaction(), pickReaction({ now: morning }), pickReaction({ now: night }),
    pickReaction({ prompt: 'تبریک' }), pickReaction({ prompt: 'مرسی' }),
  ]) assert.ok(ALLOWED.has(emoji), `not an allowed reaction: ${emoji}`);
});

test('week calendar shows tasks and dates together and calls a busy week busy', () => {
  const now = new Date('2026-12-19T10:00:00Z'); // Saturday 13:30 Tehran
  const tz = 'Asia/Tehran';
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  const calm = buildAgenda(
    now,
    tz,
    [{ note: 'جلسه مهم', remind_at: '2026-12-20T06:00:00Z' }],
    [{ task: 'خرید نان', due_at: null }],
  );
  assert.match(calm, /تقویم هفته/);
  assert.match(calm, /جلسه مهم/);
  assert.match(calm, /خرید نان/);
  assert.match(calm, /سبکه/);

  const reminders = Array.from({ length: BUSY_WEEK_THRESHOLD }, (_, i) => ({
    note: `کار ${i + 1}`,
    remind_at: new Date(Date.UTC(2026, 11, 20 + i, 8)).toISOString(),
  }));
  const busy = buildAgenda(now, tz, reminders, []);
  assert.match(busy, /هفتهٔ شلوغی داری/);
  assert.match(busy, /۵ کار و یادآور/);
});

test('«نکسا، اینو یادم باشه» and «تقویم هفته» are routed, saved and rendered', async () => {
  assert.ok(isLifeCommand('تقویم هفته'));
  assert.ok(isLifeCommand('برنامه این هفته'));
  assert.ok(isLifeCommand('نکسا، اینو یادم باشه: قهوه بدون شکر می‌خورم'));
  assert.ok(!isLifeCommand('سلام'));
  assert.ok(mustForward({ text: 'تقویم هفته' }));
  assert.ok(mustForward({ text: 'نکسا اینو یادم باشه', reply_to_message: { text: 'اسم دخترم سارا هست' } }));
  assert.ok(!mustForward({ text: 'نکسا اینو یادم باشه' }), 'no reply and no fact stays chat');
  assert.ok(REMEMBER_THIS.test('نکسا، اینو یادم باشه'));

  const db = fakeDb({
    saeed_ai_reminders: [{
      id: 1, telegram_user_id: 1, telegram_chat_id: 1, note: 'جلسه مهم',
      remind_at: new Date(Date.now() + 3600000).toISOString(), repeat_rule: 'none', sent: false, canceled: false,
    }],
    saeed_ai_tasks: [{ id: 1, telegram_user_id: 1, task: 'خرید نان', done: false, due_at: null }],
  });
  const { c, sent } = fakeCtx(db);
  assert.equal(await handleLifeMessage(c, 1, 1, 'نکسا، اینو یادم باشه: قهوه بدون شکر می‌خورم', 2), true);
  assert.equal(db.rows('saeed_ai_memories').length, 1);
  assert.match(sent[0].text, /قهوه بدون شکر/);

  assert.equal(await handleLifeMessage(c, 1, 1, 'تقویم هفته', 3), true);
  assert.match(sent.at(-1).text, /جلسه مهم/);
  assert.match(sent.at(-1).text, /خرید نان/);
});

test('reminder tone, smart memory, reactions and calendar are wired into the app', () => {
  const dispatch = src('_shared/dispatch.ts');
  const conversation = src('saeed-ai-ui/core/conversation.ts');
  const work = src('saeed-ai-v7/core/work.ts');
  const processor = src('saeed-ai-v7/index.ts');
  const gateway = src('saeed-ai-ui/index.ts');
  const menu = readFileSync(new URL('../supabase/functions/_shared/menu.ts', import.meta.url), 'utf8');
  const webapp = readFileSync(new URL('../webapp/index.html', import.meta.url), 'utf8');

  assert.match(dispatch, /formatReminder\(String\(r\.note\)\)/);
  assert.match(conversation, /rememberAutoFacts\(db, id, prompt\)/);
  assert.match(conversation, /timeZone,/);
  assert.match(work, /rememberAutoFacts\(db, id, prompt\)/);
  assert.match(work, /pickReaction\(\{ tool, prompt, ok: true, now: new Date\(\), timeZone \}\)/);
  assert.match(processor, /REMEMBER_THIS/);
  assert.match(menu, /📅 تقویم هفته/);
  assert.match(webapp, /خودکار یاد می‌گیره/);
  for (const file of [gateway, processor]) {
    assert.match(file, /v10_14_reminder_tone: true/);
    assert.match(file, /v10_14_auto_memory: true/);
    assert.match(file, /v10_14_reactions: true/);
    assert.match(file, /v10_14_calendar: true/);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { detectPersonaCommand, personaAppliedMessage, PERSONAS, PERSONA_HELP } from '../supabase/functions/_shared/persona.ts';
import { computeStreak, previousDay, successDays, milestoneMessage, maybeCelebrateStreak, resetStreakClaims, STREAK_MILESTONES } from '../supabase/functions/_shared/streak.ts';
import { answerKeyboardMarkup, parseAnswerAction, answerTransformPrompt } from '../supabase/functions/_shared/answer-actions.ts';
import { deliverAnswer } from '../supabase/functions/_shared/delivery.ts';
import { fakeDb } from './helpers/fake-db.mjs';

const src = (p) => readFileSync(new URL('../supabase/functions/' + p, import.meta.url), 'utf8');

test('persona commands switch to the four tones and ignore ordinary chat', () => {
  assert.equal(detectPersonaCommand('حالت شوخ')?.tone, 'friendly');
  assert.equal(detectPersonaCommand('حالت طنز')?.tone, 'friendly');
  assert.equal(detectPersonaCommand('حالت شاعر')?.tone, 'romantic');
  assert.equal(detectPersonaCommand('حالت مربی')?.tone, 'formal');
  assert.equal(detectPersonaCommand('حالت coach')?.tone, 'formal');
  assert.equal(detectPersonaCommand('شخصیت رسمی رو فعال کن')?.tone, 'formal');
  assert.equal(detectPersonaCommand('حالت عاشقانه')?.tone, 'romantic');
  assert.equal(detectPersonaCommand('حالت بداخلاق')?.tone, 'creative');
  assert.equal(detectPersonaCommand('حالت بی‌ادب')?.tone, 'creative');
  assert.equal(detectPersonaCommand('برگرد به حالت عادی')?.tone, 'friendly');
  assert.equal(detectPersonaCommand('حالت خوبه؟'), null);
  assert.equal(detectPersonaCommand('حالت شاعر چیه؟'), null);
  assert.equal(detectPersonaCommand('حالت چطوره'), null);
  assert.equal(detectPersonaCommand('/start'), null);
  assert.equal(detectPersonaCommand(''), null);
  const p = PERSONAS.friendly;
  assert.match(personaAppliedMessage(p), /شوخ/);
  assert.match(personaAppliedMessage(p), /حالت عادی/);
  assert.match(PERSONA_HELP, /رسمی/);
  assert.match(PERSONA_HELP, /بداخلاق/);
  assert.equal(Object.keys(PERSONAS).length, 4);
});

test('streak counting handles consecutive days, gaps and yesterday', () => {
  assert.equal(previousDay('2026-12-17'), '2026-12-16');
  assert.equal(previousDay('2026-01-01'), '2025-12-31');
  assert.equal(computeStreak([], '2026-12-17'), 0);
  assert.equal(computeStreak(['2026-12-17'], '2026-12-17'), 1);
  assert.equal(computeStreak(['2026-12-15', '2026-12-16', '2026-12-17'], '2026-12-17'), 3);
  assert.equal(computeStreak(['2026-12-14', '2026-12-15', '2026-12-16'], '2026-12-17'), 3, 'yesterday ends the streak until today is used');
  assert.equal(computeStreak(['2026-12-13', '2026-12-15', '2026-12-17'], '2026-12-17'), 1, 'a gap resets the streak');
  assert.equal(computeStreak(['2026-12-10'], '2026-12-17'), 0, 'old days do not count');

  const rows = [
    { status: 'success', created_at: '2026-12-17T10:00:00Z' },
    { status: 'failed', created_at: '2026-12-16T10:00:00Z' },
    { status: 'success', created_at: '2026-12-16T10:00:00Z' },
  ];
  assert.deepEqual(successDays(rows).sort(), ['2026-12-16', '2026-12-17']);
  assert.deepEqual([...STREAK_MILESTONES].slice(0, 3), [7, 30, 100]);
  assert.match(milestoneMessage(7), /۷/);
  assert.match(milestoneMessage(30), /۳۰/);
  assert.match(milestoneMessage(100), /۱۰۰/);
  assert.match(milestoneMessage(365), /۳۶۵/);
});

test('milestone celebration sends one message per user per day and only at milestones', async () => {
  resetStreakClaims();
  const now = Date.parse('2026-12-17T10:00:00Z'); // 2026-12-17 in Tehran
  const day = (offset) => new Date(now - offset * 86400000).toISOString();
  const mk = (userId, days) => Array.from({ length: days }, (_, i) => ({
    telegram_user_id: userId, status: 'success', created_at: day(i),
  }));
  const db = fakeDb({
    saeed_ai_metrics: [...mk(1, 7), ...mk(2, 3)],
  });
  const sent = [];
  const send = async (text) => { sent.push(text); return true; };

  assert.equal(await maybeCelebrateStreak(db, 2, send, now), 3);
  assert.equal(sent.length, 0, 'three days is not a milestone');
  assert.equal(await maybeCelebrateStreak(db, 1, send, now), 7);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /۷ روز پیاپی/);
  assert.equal(await maybeCelebrateStreak(db, 1, send, now), 0, 'already checked today');
  assert.equal(sent.length, 1);
  resetStreakClaims();
});

test('answer actions build keyboards, parse callbacks and make rewrite prompts', () => {
  const markup = answerKeyboardMarkup(12345);
  assert.equal(markup.inline_keyboard[0][0].callback_data, 'ans:less:12345');
  assert.equal(markup.inline_keyboard[0][1].callback_data, 'ans:more:12345');
  assert.match(markup.inline_keyboard[0][0].text, /کوتاه/);
  assert.match(markup.inline_keyboard[0][1].text, /بیشتر/);
  assert.equal(answerKeyboardMarkup(0), null);
  assert.equal(answerKeyboardMarkup('x'), null);

  assert.deepEqual(parseAnswerAction('ans:less:12345'), { mode: 'less', originalUpdate: 12345 });
  assert.deepEqual(parseAnswerAction('ans:more:9'), { mode: 'more', originalUpdate: 9 });
  assert.equal(parseAnswerAction('ans:less:0'), null);
  assert.equal(parseAnswerAction('ans:other:5'), null);
  assert.equal(parseAnswerAction('retry:1'), null);
  assert.equal(parseAnswerAction(undefined), null);

  const less = answerTransformPrompt('less', 'سؤال من', 'پاسخ قبلی');
  assert.match(less, /کوتاه‌تر/);
  assert.match(less, /سؤال من/);
  assert.match(less, /پاسخ قبلی/);
  const more = answerTransformPrompt('more', 'سؤال من', 'پاسخ قبلی');
  assert.match(more, /کامل‌تر/);
  assert.match(more, /پاسخ قبلی/);
});

test('delivery attaches the inline keyboard only to the last message', async () => {
  const calls = [];
  const tg = async (method, payload) => { calls.push({ method, payload }); return { message_id: calls.length }; };
  const markup = answerKeyboardMarkup(77);
  await deliverAnswer(tg, 5, 'مقدمه\n\n```js\nconsole.log(1);\n```', 'chat', 'بگو', { reply_markup: markup });
  assert.equal(calls.length, 2, 'prose + code block');
  assert.equal(calls[0].payload.reply_markup, undefined);
  assert.deepEqual(calls[1].payload.reply_markup, markup);
  calls.length = 0;
  await deliverAnswer(tg, 5, 'فقط یک متن ساده', 'chat', 'بگو', { reply_markup: markup });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].payload.reply_markup, markup);
});

test('persona, streak and answer actions are wired across entrypoints', () => {
  const gateway = src('saeed-ai-ui/index.ts');
  const gatewayConv = src('saeed-ai-ui/core/conversation.ts');
  const processor = src('saeed-ai-v7/index.ts');
  const work = src('saeed-ai-v7/core/work.ts');
  const draft = src('_shared/stream-draft.ts');

  assert.match(gateway, /_shared\/persona\.ts/);
  assert.match(gateway, /detectPersonaCommand\(text\)/);
  assert.match(processor, /_shared\/persona\.ts/);
  assert.match(processor, /detectPersonaCommand\(text\)/);
  assert.match(processor, /parseAnswerAction\(a\)/);
  assert.match(processor, /transformAnswer\(id, chat, update/);
  assert.match(work, /export async function transformAnswer/);
  assert.match(work, /answerTransformer|answerTransformPrompt\(/);
  assert.match(work, /answerKeyboardMarkup\(original\)/);
  assert.match(gatewayConv, /answerKeyboardMarkup\(update\)/);
  assert.match(draft, /finalize\(answer: string, extra/);
  assert.match(work, /maybeCelebrateStreak\(/);
  assert.match(gatewayConv, /maybeCelebrateStreak\(/);
  for (const file of [gateway, processor]) {
    assert.match(file, /v10_13_persona: true/);
    assert.match(file, /v10_13_streak: true/);
    assert.match(file, /v10_13_answer_actions: true/);
  }
});

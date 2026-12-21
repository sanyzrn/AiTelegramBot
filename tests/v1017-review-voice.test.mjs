import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// Registers module hooks first so both entrypoints use the real engine with fake providers.
import { runBotPath } from './helpers/bot-path-mock.mjs';
import { fakeDb } from './helpers/fake-db.mjs';
const { continueOrKeep, CONTINUE_PROMPT, isContinueRequest } = await import('../supabase/functions/_shared/continuing.ts');

const src = (p) => readFileSync(new URL('../supabase/functions/' + p, import.meta.url), 'utf8');
const turn = (role, text) => ({ role, parts: [{ text }] });

test('«بعدی» only continues the conversation it was sent in', async () => {
  const db = fakeDb({
    telegram_chat_messages: [
      { id: 1, telegram_user_id: 7, telegram_chat_id: 10, role: 'model', body: 'قسمت اول' },
      { id: 2, telegram_user_id: 8, telegram_chat_id: 11, role: 'model', body: 'گفت‌وگوی کاربر دیگر' },
    ],
  });
  assert.equal(await continueOrKeep(db, 7, 'بعدی', 10), CONTINUE_PROMPT, 'same chat continues');
  assert.equal(await continueOrKeep(db, 7, 'بعدی', 20), 'بعدی', 'another chat must not continue chat 10');
  assert.equal(await continueOrKeep(db, 7, 'بعدی', 11), 'بعدی', 'must not use another user conversation');
  assert.equal(await continueOrKeep(db, 8, 'بعدی', 11), CONTINUE_PROMPT);
  assert.equal(await continueOrKeep(db, 7, 'بعدی', 30), 'بعدی', 'no previous answer keeps the text');
  // Other commands never look like a continuation.
  for (const t of ['بعدی چیه؟', 'سلام', 'ادامه‌ی مطلب رو توضیح بده', 'گزارش ماهانه', 'تایمر ۵ دقیقه بذار']) {
    assert.equal(isContinueRequest(t), false, t);
  }
});

test('gateway «بعدی» continues normal chat but does not hijack a web-search mode', async () => {
  const history = [turn('user', 'یه لیست بلند بده'), turn('model', 'قسمت اول جواب')];
  const chat = await runBotPath('gateway', { history, prompt: 'بعدی', hasModelAnswer: true });
  assert.equal(chat.generateCalls.length, 1);
  assert.equal(chat.generateCalls[0].contents.at(-1).parts.at(-1).text, CONTINUE_PROMPT);
  assert.ok(JSON.stringify(chat.generateCalls[0].contents).includes('قسمت اول جواب'), 'previous answer stays in context');
  assert.equal(chat.searchCalls.length, 0);
  assert.ok(!chat.delivered.some((x) => /منظورت کدوم/.test(x)), 'continuation is not answered with a search clarification');

  // In web mode the same word must stay a search query, never become a model instruction.
  const web = await runBotPath('gateway', { history, prompt: 'بعدی', hasModelAnswer: true, pref: { pending_tool: 'web' } });
  const sent = JSON.stringify([web.generateCalls, web.searchCalls]);
  assert.ok(!sent.includes('جواب قبلی‌ات'), 'continuation prompt must not reach search');
  assert.equal(web.generateCalls.length, 0);

  // A normal message with previous answers never becomes a continuation.
  const normal = await runBotPath('gateway', { history, prompt: 'سلام', hasModelAnswer: true });
  assert.match(normal.generateCalls[0].contents.at(-1).parts.at(-1).text, /سلام/);
});

test('processor continuation stays scoped to chat and to the plain chat mode', () => {
  const processor = src('saeed-ai-v7/index.ts');
  assert.match(processor, /p\.pending_tool === "chat" && isContinueRequest\(text\)/);
  assert.match(processor, /continueOrKeep\(db, id, text, chat\)/);
  const conversation = src('saeed-ai-ui/core/conversation.ts');
  assert.match(conversation, /pref\.pending_tool === "chat"\) prompt = await continueOrKeep\(db, id, prompt, chatId\)/);
});

test('a spoken message keeps its text answer when voice synthesis fails', async () => {
  const ok = await runBotPath('processor', { prompt: 'یه شعر کوتاه بگو', voice: true });
  assert.ok(ok.delivered.length > 0, 'text answer delivered');
  assert.equal(ok.voiceSent, 1, 'spoken reply sent when TTS works');

  const broken = await runBotPath('processor', { prompt: 'یه شعر کوتاه بگو', voice: true, speakError: true });
  assert.ok(broken.delivered.length > 0, 'text answer still delivered when TTS fails');
  assert.match(broken.delivered.join('\n'), /جواب عادی/);
  assert.equal(broken.voiceSent, 0, 'no voice sent after a TTS failure');

  const work = src('saeed-ai-v7/core/work.ts');
  const block = work.slice(work.indexOf('Voice in → voice out'), work.indexOf('// Bookkeeping runs after delivery'));
  assert.match(block, /try \{/);
  assert.match(block, /catch \(voiceError\)/);
  assert.match(block, /synthesize\(result\.text/);
});

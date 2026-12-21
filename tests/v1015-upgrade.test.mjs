import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MAX_BROADCAST_CHARS,
  normalizeBroadcastText,
  readBroadcastRecipients,
  broadcastToUsers,
} from '../supabase/functions/_shared/broadcast.ts';
import {
  detectFunGame,
  funPrompt,
  isFunDuplicate,
  pickFunBank,
  resetFunUsed,
  rememberFun,
  createWordGame,
  createMovieGame,
  funUsed,
  JOKE_BANK,
  STORY_BANK,
  ROAST_BANK,
  TWENTY_BANK,
  TWENTY_QUESTIONS,
  guessTwentyItem,
} from '../supabase/functions/_shared/fun.ts';
import {
  GAME_STATE_CHAT,
  parsePickGameJson,
  startPickGame,
  startTwentyGame,
  handleGameCallback,
} from '../supabase/functions/_shared/fun-games.ts';
import { systemPrompt, toneGuide, toneKey } from '../supabase/functions/_shared/tone.ts';
import { TONES, MENU, toneLabel, allButtons } from '../supabase/functions/_shared/menu.ts';
import { detectPersonaCommand, PERSONAS } from '../supabase/functions/_shared/persona.ts';
import { sections } from '../supabase/functions/_shared/delivery.ts';
import { mustForward } from '../supabase/functions/_shared/gateway-route.ts';
import { fakeDb } from './helpers/fake-db.mjs';

const src = (p) => readFileSync(new URL('../supabase/functions/' + p, import.meta.url), 'utf8');

test('broadcast validates text, reads enabled users with the admin, and counts failures', async () => {
  assert.equal(normalizeBroadcastText('   '), null);
  assert.equal(normalizeBroadcastText('x'.repeat(MAX_BROADCAST_CHARS + 1)), null);
  assert.equal(normalizeBroadcastText(' سلام\r\nبچه‌ها '), 'سلام\nبچه‌ها');

  const db = fakeDb({
    telegram_bot_user_access: [
      { telegram_user_id: 10, enabled: true },
      { telegram_user_id: 20, enabled: true },
      { telegram_user_id: 30, enabled: false },
    ],
  });
  const recipients = await readBroadcastRecipients(db, 99);
  assert.deepEqual(recipients, [10, 20, 99]);

  const delivered = [];
  const res = await broadcastToUsers(recipients, 'سلام', async (chat) => {
    delivered.push(chat);
    if (chat === 20) throw new Error('blocked');
  });
  assert.deepEqual(delivered, [10, 20, 99]);
  assert.deepEqual(res, { total: 3, sent: 2, failed: 1 });
});

test('fun detection, dedupe and offline bank avoid repeats', () => {
  assert.equal(detectFunGame('حدس کلمه'), 'word');
  assert.equal(detectFunGame('🎯 حدس کلمه'), 'word');
  assert.equal(detectFunGame('بازی حدس فیلم'), 'movie');
  assert.equal(detectFunGame('۲۱ سؤال'), 'twenty');
  assert.equal(detectFunGame('/quiz21'), 'twenty');
  assert.equal(detectFunGame('حدس کلمه چطور بازیه؟'), null, 'a question is not a game start');
  assert.equal(detectFunGame('سلام'), null);

  resetFunUsed();
  const first = 'چرا برنامه‌نویس‌ها عینک می‌زنن؟ چون نمی‌تونن C# کنن!';
  assert.equal(isFunDuplicate(first, [first]), true);
  assert.equal(isFunDuplicate(first, ['یه چیز کاملاً متفاوت درباره‌ی آشپزی']), false);

  const recent = [JOKE_BANK[0]];
  const joke = pickFunBank('joke', { userId: 5, recent, seed: 'fixed-seed' });
  assert.ok(JOKE_BANK.includes(joke));
  assert.notEqual(joke, JOKE_BANK[0], 'recent joke is skipped');

  rememberFun(5, 'story', STORY_BANK[1]);
  const story = pickFunBank('story', { userId: 5, recent: [STORY_BANK[0]], seed: 'seed-2' });
  assert.ok(STORY_BANK.includes(story));
  assert.ok(!funUsed(5, 'story').includes(story.slice(0, 20)) || story !== STORY_BANK[1]);

  for (const tool of ['trivia', 'horoscope', 'joke', 'story', 'roast']) {
    const text = pickFunBank(tool, { userId: 9, seed: 'bank-' + tool });
    assert.ok(text.length > 20, tool);
    if (tool === 'trivia') assert.match(text, /پاسخ:/, 'trivia fallback keeps the spoiler format');
  }
  assert.ok(ROAST_BANK.length >= 4 && JOKE_BANK.length >= 10 && STORY_BANK.length >= 4);

  const prompt = funPrompt('trivia', '', [first], 'seed-9');
  assert.match(prompt, /Do NOT repeat/);
  assert.match(prompt, /Variation seed/);
  assert.match(prompt, /پاسخ:/);
});

test('tone system offers exactly four tones with full guides and legacy aliases', () => {
  const keys = Object.keys(TONES);
  assert.deepEqual(keys, ['friendly', 'romantic', 'formal', 'creative']);
  assert.equal(TONES.friendly, '😄 شوخ، بازیگوش و خلاق');
  assert.equal(TONES.romantic, '❤️ عاشقانه و صمیمی');
  assert.equal(TONES.formal, '👔 رسمی و تخصصی');
  assert.equal(TONES.creative, '😤 بداخلاق و بی‌ادب');

  // Legacy saved values map to the nearest new voice, never the fallback text.
  assert.equal(toneKey('witty'), 'playful');
  assert.equal(toneKey('professional'), 'formal');
  assert.equal(toneKey('mystic'), 'romantic');
  assert.equal(toneKey('creative'), 'grumpy');
  for (const t of ['friendly', 'witty', 'romantic', 'mystic', 'formal', 'professional', 'creative'])
    assert.doesNotMatch(toneGuide(t), /Follow the selected tone naturally/, t);
  assert.match(toneGuide('friendly'), /cheeky/i);
  assert.match(toneGuide('friendly'), /حاجی/);
  assert.match(toneGuide('formal'), /formal Persian/i);
  assert.match(toneGuide('mystic'), /poetic/i);
  assert.match(toneGuide('creative'), /rude/i);
  assert.match(toneGuide('creative'), /no hate|never/i);
  assert.equal(toneLabel('mystic'), TONES.romantic);
  assert.equal(toneLabel('witty'), TONES.friendly);

  assert.equal(MENU.tones.flat().filter((x) => Object.values(TONES).includes(x)).length, 4);
  const prompt = systemPrompt({ tone: 'creative', language: 'fa', answer_length: 'short' });
  assert.match(prompt, /grumpy and rude/i);
  assert.doesNotMatch(prompt, /Never be rude/);

  assert.equal(detectPersonaCommand('حالت شوخ')?.tone, 'friendly');
  assert.equal(detectPersonaCommand('حالت عاشقانه')?.tone, 'romantic');
  assert.equal(detectPersonaCommand('حالت رسمی')?.tone, 'formal');
  assert.equal(detectPersonaCommand('حالت بداخلاق')?.tone, 'creative');
  assert.equal(Object.keys(PERSONAS).length, 4);
});

test('answer delivery supports tilde fences and explicit copyable requests', () => {
  let parts = sections('مقدمه\n~~~py\nprint(1)\n~~~', 'chat', 'بگو');
  assert.deepEqual(parts, [['text', 'مقدمه', ''], ['code', 'print(1)', 'py']]);

  parts = sections('متن ساده برای کپی', 'chat', 'این متن رو قابل کپی بده');
  assert.deepEqual(parts, [['code', 'متن ساده برای کپی', '']]);

  parts = sections('متن معمولی', 'chat', 'یه سؤال معمولی');
  assert.deepEqual(parts, [['text', 'متن معمولی', '']]);

  parts = sections('خلاصه:\n- یک\n- دو', 'chat', 'این متن رو خلاصه کن');
  assert.equal(parts[0][0], 'text');
  assert.equal(parts[1][0], 'code');
});

test('word and movie games generate through AI JSON with bank fallback and buttons', async () => {
  resetFunUsed();
  const valid = parsePickGameJson(
    '{"answer":"کتاب","clues":["از کاغذ درست شده","توش گم می‌شی","کتابخونه پره ازش"],"decoys":["مداد","دفتر","قاشق"]}',
    'seed',
  );
  assert.equal(valid.answer, 'کتاب');
  assert.equal(valid.options.length, 4);
  assert.equal(valid.options[valid.correct], 'کتاب');
  assert.equal(parsePickGameJson('{"answer":"x","clues":["a"],"decoys":[]}', 'seed'), null);
  assert.equal(parsePickGameJson('not json', 'seed'), null);

  const db = fakeDb();
  const calls = [];
  const tg = async (method, payload) => { calls.push({ method, payload }); return { message_id: calls.length }; };
  const askAi = async () => '{"answer":"کتاب","clues":["از کاغذ درست شده","توش گم می‌شی","کتابخونه پره ازش"],"decoys":["مداد","دفتر","قاشق"]}';
  const deps = { db, tg, userId: 7, chatId: 7, askAi, recent: [] };
  const state = await startPickGame(deps, 'word');
  assert.equal(state.answer, 'کتاب');
  assert.equal(calls[0].method, 'sendMessage');
  assert.match(calls[0].payload.text, /🎯 حدس کلمه/);
  assert.equal(calls[0].payload.reply_markup.inline_keyboard.length, 5, '4 options + one more');

  // Wrong pick removes that option and keeps the game alive.
  const wrong = state.options.findIndex((_, i) => i !== state.correct);
  await handleGameCallback(deps, `fg:pick:${state.id}:${wrong}`, 10);
  const editWrong = calls.at(-1);
  assert.equal(editWrong.method, 'editMessageText');
  assert.match(editWrong.payload.text, /دوباره فکر کن/);
  const remaining = editWrong.payload.reply_markup.inline_keyboard.flat().length;
  assert.equal(remaining, 3, '2 remaining wrong options + one more');
  const remainingData = editWrong.payload.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(!remainingData.includes(`fg:pick:${state.id}:${wrong}`), 'the wrong option is gone');
  assert.ok(!remainingData.includes(`fg:pick:${state.id}:${state.correct}`), 'the correct answer is never shown early');

  // Correct pick reveals the answer and offers a new game.
  await handleGameCallback(deps, `fg:pick:${state.id}:${state.correct}`, 10);
  const editRight = calls.at(-1);
  assert.match(editRight.payload.text, /درست بود/);
  assert.match(editRight.payload.text, /کتاب/);
  assert.equal(editRight.payload.reply_markup.inline_keyboard[0][0].callback_data, 'fg:new:word');

  // AI failure falls back to the offline bank without throwing.
  const failing = { ...deps, userId: 8, askAi: async () => { throw new Error('down'); } };
  const bankState = await startPickGame(failing, 'movie');
  assert.ok(bankState.answer && bankState.clues.length === 3);
  assert.equal(bankState.options[bankState.correct], bankState.answer);

  // Expired/missing game state gets a clear message instead of a crash.
  await handleGameCallback(deps, `fg:pick:deadbeef:0`, 10);
  assert.match(calls.at(-1).payload.text, /منقضی/);
});

test('21 questions asks yes/no questions, handles answers and celebrates a correct guess', async () => {
  resetFunUsed();
  const db = fakeDb();
  const calls = [];
  const tg = async (method, payload) => { calls.push({ method, payload }); return { message_id: calls.length }; };
  let aiStep = 0;
  const askAi = async () => {
    aiStep++;
    if (aiStep === 1) return '{"question":"آیا خوردنیه؟","guess":null}';
    if (aiStep === 2) return '{"question":"آیا توی خونه پیدا می‌شه؟","guess":null}';
    return '{"question":null,"guess":"سیب"}';
  };
  const deps = { db, tg, userId: 3, chatId: 3, askAi, recent: [] };
  const state = await startTwentyGame(deps);
  assert.equal(state.kind, 'twenty');
  assert.match(calls[0].payload.text, /۲۱ سؤال/);
  assert.match(calls[0].payload.text, /آیا خوردنیه/);
  assert.deepEqual(calls[0].payload.reply_markup.inline_keyboard[0].map((b) => b.callback_data), [
    `fg:q:${state.id}:1`,
    `fg:q:${state.id}:0`,
    `fg:q:${state.id}:2`,
  ]);
  // State row is stored under the fixed negative chat id.
  const stateRows = db.rows('telegram_chat_messages').filter((r) => r.telegram_chat_id === GAME_STATE_CHAT);
  assert.equal(stateRows.length, 1);
  assert.match(stateRows[0].body, /^FUNGAME:/);

  await handleGameCallback(deps, `fg:q:${state.id}:1`, 20);
  assert.match(calls.at(-1).payload.text, /سؤال ۲/);
  assert.match(calls.at(-1).payload.text, /توی خونه/);
  await handleGameCallback(deps, `fg:q:${state.id}:1`, 21);
  assert.match(calls.at(-1).payload.text, /حدس می‌زنم «سیب»/);
  assert.equal(calls.at(-1).payload.reply_markup.inline_keyboard[0][0].callback_data, `fg:q:${state.id}:3`);
  await handleGameCallback(deps, `fg:q:${state.id}:3`, 22);
  assert.match(calls.at(-1).payload.text, /درست حدس زدم/);
  assert.equal(db.rows('telegram_chat_messages').filter((r) => r.telegram_chat_id === GAME_STATE_CHAT).length, 0);

  // Offline fallback: no AI → fixed attribute questions and a bank guess.
  const offline = { db: fakeDb(), tg, userId: 4, chatId: 4, askAi: async () => '' };
  const offState = await startTwentyGame(offline);
  assert.match(calls.at(-1).payload.text, /خوردنیه/);
  // Unknown/missing game expiry path.
  await handleGameCallback(offline, `fg:q:${offState.id}:0`, 30);
  assert.ok(calls.length > 0);
  const item = guessTwentyItem([1, 0, 1, 0, 0, 1]);
  assert.ok(TWENTY_BANK.some((x) => x.item === item));
  assert.equal(TWENTY_QUESTIONS.length, 6);
});

test('games, broadcast, fresh fun and four tones are wired across the app', () => {
  const gateway = src('saeed-ai-ui/index.ts');
  const processor = src('saeed-ai-v7/index.ts');
  const work = src('saeed-ai-v7/core/work.ts');
  const admin = src('saeed-ai-v7/core/admin.ts');
  const funCore = src('saeed-ai-v7/core/fun.ts');
  const menu = src('_shared/menu.ts');
  const route = src('_shared/gateway-route.ts');

  assert.match(admin, /export async function broadcast/);
  assert.match(admin, /broadcastToUsers\(recipients/);
  assert.match(admin, /readBroadcastRecipients\(db, id\)/);
  assert.match(processor, /\/\^\\\/broadcast/);
  assert.match(processor, /return broadcast\(id, chat, broadcastCmd\[1\]/);
  assert.match(menu, /📢 پیام همگانی/);
  assert.match(processor, /handleFunCallback\(id, chat, a, c\.message\.message_id, update\)/);
  assert.match(processor, /startFunGame\(id, chat, gameTap\[text\], update\)/);
  assert.match(processor, /detectFunGame\(text\)/);
  assert.match(funCore, /handleGameStart\(await gameDeps\(id, chat\), kind\)/);
  assert.match(funCore, /handleGameCallback\(await gameDeps\(id, chat\), data, messageId\)/);
  assert.match(route, /detectFunGame\(text\)/);
  assert.match(work, /funPrompt\(tool, prompt \|\| "", funRecent, funSeed\)/);
  assert.match(work, /pickFunBank\(tool as FunTool/);
  assert.match(work, /isFunDuplicate\(result\.text, funRecent\)/);
  assert.match(work, /rememberFun\(id, tool, result\.text\)/);
  assert.match(menu, /🎯 حدس کلمه/);
  assert.match(menu, /🎬 حدس فیلم/);
  assert.match(menu, /❓ ۲۱ سؤال/);
  for (const label of ['🎯 حدس کلمه', '🎬 حدس فیلم', '❓ ۲۱ سؤال', '📢 پیام همگانی'])
    assert.ok(allButtons().includes(label), label);
  assert.ok(mustForward({ text: 'حدس کلمه' }));
  assert.ok(mustForward({ text: '۲۱ سؤال' }));

  for (const file of [gateway, processor]) {
    for (const flag of [
      'v10_15_broadcast',
      'v10_15_games',
      'v10_15_fun_fresh',
      'v10_15_answer_format',
      'v10_15_four_tones',
    ]) assert.match(file, new RegExp(flag + ': true'));
  }
  const version = readFileSync(new URL('../supabase/functions/_shared/version.ts', import.meta.url), 'utf8');
  assert.match(version, /APP_VERSION = "10\.17\.\d+"/);
  assert.match(version, /SCHEMA_VERSION = "\d{14}"/, 'schema version points to the newest migration');
});

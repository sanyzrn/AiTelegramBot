import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { inferToolIntent } from '../supabase/functions/_shared/tool-intent.ts';
import { pickReaction, react, REACTION_THINKING, REACTION_ERROR } from '../supabase/functions/_shared/reactions.ts';
import { systemPrompt } from '../supabase/functions/_shared/tone.ts';

const root = new URL('../supabase/functions/', import.meta.url);
const src = (p) => readFileSync(new URL(p, root), 'utf8');

// Telegram's ReactionTypeEmoji allow-list (Bot API).
const ALLOWED = new Set([
  '❤', '👍', '👎', '🔥', '🥰', '👏', '😁', '🤔', '🤯', '😱', '🤬', '😢', '🎉', '🤩', '🤮', '💩',
  '🙏', '👌', '🕊', '🤡', '🥱', '🥴', '😍', '🐳', '❤‍🔥', '🌚', '🌭', '💯', '🤣', '⚡', '🍌', '🏆',
  '💔', '🤨', '😐', '🍓', '🍾', '💋', '😈', '😴', '😭', '🤓', '👻', '👨‍💻', '👀', '🎃', '🙈', '😇',
  '😨', '🤝', '✍', '🤗', '🫡', '🎅', '🎄', '☃', '💅', '🤪', '🗿', '🆒', '💘', '🙉', '🦄', '😘',
  '💊', '🙊', '😎', '👾', '🤷‍♂', '🤷', '🤷‍♀', '😡', '🖕',
]);

test('reminder intent survives typos, missing spaces and casual spelling', () => {
  for (const utterance of [
    'حاجی یه ریمایندر واسه شنبه ساعت ۹ صبح بذار جلسه با دکتر حاجتی',
    'ادم بنداز شنبه ساعت ۹ صبح جلسه با دکتر حاجتی',
    'یادم بذار فردا ۸ صبح جلسه',
    'ری مایندر برای فردا صبح بذار',
    'ریمندر یادآوری کن فردا ساعت ۱۰',
    'یه ریمایندر برای پنجشنبه ساعت ۵',
    'remind me tomorrow at 9',
  ]) {
    assert.equal(inferToolIntent(utterance), 'remind', utterance);
  }
  for (const utterance of ['ریمایندر چیه؟', 'یادآور چیست', 'چطور یادآور بسازم؟']) {
    assert.equal(inferToolIntent(utterance), 'chat', utterance);
  }
});

test('reaction picker only uses Telegram-allowed emoji and matches the tool/mood', () => {
  const samples = [
    pickReaction(),
    pickReaction({ tool: 'remind' }),
    pickReaction({ tool: 'joke' }),
    pickReaction({ tool: 'story' }),
    pickReaction({ tool: 'translate' }),
    pickReaction({ tool: 'web' }),
    pickReaction({ tool: 'chat', prompt: 'مرسی از تو' }),
    pickReaction({ tool: 'chat', prompt: 'دوستت دارم' }),
    pickReaction({ tool: 'chat', ok: false }),
    REACTION_THINKING,
    REACTION_ERROR,
  ];
  for (const emoji of samples) assert.ok(ALLOWED.has(emoji), `not an allowed reaction: ${emoji}`);
  assert.equal(pickReaction({ tool: 'remind', ok: true }), '👌');
  assert.equal(pickReaction({ tool: 'web', ok: true }), '⚡');
  assert.equal(pickReaction({ tool: 'joke', ok: true }), '🤣');
  assert.equal(pickReaction({ ok: false }), '🤔');
});

test('react sends setMessageReaction with the right payload and never throws', async () => {
  const calls = [];
  const tg = async (method, body) => {
    calls.push({ method, body });
  };
  assert.equal(await react(tg, 42, 7, '👀'), true);
  assert.deepEqual(calls[0], {
    method: 'setMessageReaction',
    body: { chat_id: 42, message_id: 7, reaction: [{ type: 'emoji', emoji: '👀' }], is_big: false },
  });
  const failing = async () => {
    throw new Error('BAD_REQUEST');
  };
  assert.equal(await react(failing, 42, 7, '👍'), false);
  const before = calls.length;
  assert.equal(await react(tg, 42, undefined, '👍'), false);
  assert.equal(calls.length, before);
});

test('reactions and typo-tolerant intent are wired into both entrypoints', () => {
  const gateway = src('saeed-ai-ui/index.ts');
  assert.match(gateway, /REACTION_THINKING/);
  assert.match(gateway, /v10_10_reactions: true/);
  const conversation = src('saeed-ai-ui/core/conversation.ts');
  assert.match(conversation, /pickReaction/);
  assert.match(conversation, /REACTION_ERROR/);
  const work = src('saeed-ai-v7/core/work.ts');
  assert.match(work, /setFinalReaction\(update, pickReaction/);
  assert.match(work, /setFinalReaction\(update, REACTION_ERROR\)/);
  const index = src('saeed-ai-v7/index.ts');
  assert.match(index, /takeFinalReaction\(update\.update_id\)/);
  assert.match(index, /await react\(tg, chat\.id, m\.message_id/);
  assert.match(src('saeed-ai-v7/core/reaction.ts'), /export function takeFinalReaction/);
});

test('assistant prompt is playable, reads typos charitably and no longer demands an exact phrase', () => {
  const prompt = systemPrompt({});
  assert.match(prompt, /cheeky/);
  assert.match(prompt, /misspell/);
  assert.match(prompt, /Infer the intended meaning/);
  assert.doesNotMatch(prompt, /tell them the exact phrase/i);
  assert.match(prompt, /Start directly with the answer/);
  assert.match(prompt, /LaTeX/);
  assert.doesNotMatch(prompt, /remember/);
});

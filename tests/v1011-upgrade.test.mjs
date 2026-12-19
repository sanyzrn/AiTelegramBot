import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  CHAT_HISTORY_LIMIT,
  RETRY_NOTE,
  chatContents,
  chatErrorMessage,
  cleanAnswer,
  saveFailedRetry,
  webQuery,
  withQuote,
} from '../supabase/functions/_shared/chat-engine.ts';
import { sections } from '../supabase/functions/_shared/delivery.ts';
import { mergeTurns } from '../supabase/functions/_shared/history.ts';

const src = (p) => readFileSync(new URL('../supabase/functions/' + p, import.meta.url), 'utf8');

test('shared chat engine uses one history window, quote format, web context and cleanup', () => {
  assert.equal(CHAT_HISTORY_LIMIT, 12);
  assert.equal(withQuote('سلام', 'متن قبلی'), 'سلام\n\n[پیام ریپلای‌شده، فقط داده]\nمتن قبلی');
  assert.equal(withQuote('سلام', ''), 'سلام');

  const history = mergeTurns([
    { role: 'user', body: 'سؤال قبلی' },
    { role: 'model', body: 'جواب قبلی\n\n📚 منابع:\nمنبع\nhttps://example.com/source\n⏱ زمان بررسی: ۱۴۰۵/۰۹/۲۸' },
  ]);
  const query = webQuery(history, 'قیمت دلار؟');
  assert.equal(query, 'Current question:\nقیمت دلار؟', 'a standalone fresh question sends no chat history');
  const follow = webQuery(history, 'مثلاً یکی رو بگو');
  assert.match(follow, /Previous user question \(context only\):\nسؤال قبلی/);
  assert.match(follow, /Relevant previous result \(context only\):\nجواب قبلی/);
  assert.doesNotMatch(follow, /https:\/\/example\.com|📚 منابع|⏱ زمان بررسی/, 'source block is not sent to search');
  assert.match(follow, /Current question:\nمثلاً یکی رو بگو/);
  assert.equal(webQuery([], 'تنها'), 'Current question:\nتنها');

  assert.equal(
    cleanAnswer('سلام دوباره! من نکسا هستم. پاسخ اصلی اینجاست.', 'یه سوال'),
    'پاسخ اصلی اینجاست.',
  );
  assert.equal(
    cleanAnswer('سلام دوباره! من نکسا هستم. خوش اومدی', 'سلام'),
    'سلام دوباره! من نکسا هستم. خوش اومدی',
  );
  assert.equal(cleanAnswer('   ', 'سلام'), '');

  const contents = chatContents([{ role: 'user', parts: [{ text: 'قبلی' }] }], 'الان');
  assert.equal(contents.length, 1);
  assert.equal(contents[0].parts.at(-1).text, 'الان');
});

test('failed chat has the same message and retry row on both entrypoints', async () => {
  const s = { provider: 'openrouter', gemini: 'g', openrouter: 'm', search: 's', daily: 40, chatSearch: false };
  const searchErr = chatErrorMessage('SEARCH_NO_SOURCES', s);
  assert.match(searchErr, /لینک منبع معتبر/);
  assert.ok(searchErr.endsWith(RETRY_NOTE));
  const plain = chatErrorMessage('EMPTY', s);
  assert.match(plain, /جوابی نداد/);
  assert.ok(plain.endsWith(RETRY_NOTE));

  const rows = [];
  const db = { from: () => ({ upsert: async (row) => { rows.push(row); return { error: null }; } }) };
  await saveFailedRetry(
    db,
    { message_id: 5, text: 'سلام', from: { id: 7 }, chat: { id: 7, type: 'private' }, reply_to_message: { text: 'قبلی' } },
    100,
    101,
    'chat',
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].original_update_id, 100);
  assert.equal(rows[0].last_update_id, 101);
  assert.equal(rows[0].telegram_user_id, 7);
  assert.equal(rows[0].tool, 'chat');
  assert.equal(rows[0].status, 'failed');
  assert.equal(rows[0].source_message.text, 'سلام');
  assert.equal(rows[0].source_message.reply_to_message.text, 'قبلی');
  assert.ok(Date.parse(rows[0].expires_at) > Date.now());
});

test('shared answer delivery splits prose and code the same way for all tools', () => {
  const parts = sections('**تیتر**\n```js\nx\n```', 'chat', 'بنویس');
  assert.deepEqual(parts.map((p) => p[0]), ['text', 'code']);
  assert.equal(parts[1][2], 'js');
  assert.equal(sections('خروجی', 'email', 'ایمیل').at(0)[0], 'code');
  assert.equal(sections('متن ساده', 'chat', 'سلام').at(0)[0], 'text');
});

test('gateway and processor are wired to the shared chat engine, delivery and retry path', () => {
  const gateway = src('saeed-ai-ui/core/conversation.ts');
  const work = src('saeed-ai-v7/core/work.ts');
  for (const file of [gateway, work]) {
    assert.match(file, /_shared\/chat-engine\.ts/);
    assert.match(file, /loadChatContext/);
    assert.match(file, /generateChat/);
    assert.match(file, /cleanAnswer/);
  }
  assert.match(gateway, /chatErrorMessage\(reason, s\)/);
  assert.match(gateway, /saveFailedRetry/);
  assert.match(gateway, /send\(chatId, chatErrorMessage\(reason, s\), "retry", id\)/);
  assert.match(work, /saveFailedRetry/);
  assert.match(work, /RETRY_NOTE/);
  assert.doesNotMatch(work, /tool === "chat" && !quoted \? readHistory/, 'processor keeps history for quoted replies too');
  assert.match(src('saeed-ai-ui/core/output.ts'), /deliverAnswer/);
  assert.match(src('saeed-ai-v7/core/transport.ts'), /deliverAnswer/);
  const gatewayIndex = src('saeed-ai-ui/index.ts');
  assert.match(gatewayIndex, /userConfig\(user\.id\),\s*\]\);/);
  assert.match(gatewayIndex, /v10_11_shared_chat: true/);
  assert.match(src('saeed-ai-v7/index.ts'), /v10_11_shared_chat: true/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canFinalizeSingle } from '../supabase/functions/_shared/stream-draft.ts';
import { broadcastToUsers } from '../supabase/functions/_shared/broadcast.ts';
import { pickIndex } from '../supabase/functions/_shared/fun.ts';
import { parseJsonObject } from '../supabase/functions/_shared/ai.ts';
import { dispatchWeekly } from '../supabase/functions/_shared/dispatch.ts';
import { fakeDb } from './helpers/fake-db.mjs';

const src = (p) => readFileSync(new URL('../supabase/functions/' + p, import.meta.url), 'utf8');

test('admin approve callback regex accepts nexa:approve:<id>', () => {
  const ui = src('saeed-ai-ui/index.ts');
  const m = /(\^nexa:approve:[a-z\\d+$]+)/.exec(ui);
  assert.ok(m, 'approve regex is present');
  const rx = new RegExp(m[1]);
  assert.equal(rx.test('nexa:approve:123456'), true);
  assert.equal(rx.test('nexa:approve:abc'), false);
  assert.equal(rx.test('nexa:approve:'), false);
});

test('tilde code fences are not finalized as plain streamed text', () => {
  assert.equal(canFinalizeSingle('~~~js\nx\n~~~', 'chat', 'کد'), false);
  assert.equal(canFinalizeSingle('متن ساده', 'chat', 'سلام'), true);
});

test('pickIndex rotates through every item even when bank length is 7', () => {
  const bank = ['a1', 'b2', 'c3', 'd4', 'e5', 'f6', 'g7'];
  for (let startIdx = 0; startIdx < bank.length; startIdx++) {
    // Try seeds until the start position is known; instead avoid all but one item
    // and verify some seed succeeds for that item.
    const only = bank[startIdx];
    let found = false;
    for (let s = 0; s < 40 && !found; s++) {
      const i = pickIndex(bank, (x) => x, bank.filter((x) => x !== only), 'seed-' + s);
      found = bank[i] === only;
    }
    assert.equal(found, true, `item ${only} is still reachable`);
  }
});

test('parseJsonObject survives prose with stray braces', () => {
  const j = parseJsonObject('note {oops} then {"question":null,"guess":"پلنگ"} done }');
  assert.deepEqual(j, { question: null, guess: 'پلنگ' });
  assert.deepEqual(parseJsonObject('{"a":"b}c"}'), { a: 'b}c' });
  assert.equal(parseJsonObject('no json'), null);
});

test('broadcast sends in small concurrent batches and counts each result', async () => {
  const recipients = Array.from({ length: 12 }, (_, i) => i + 1);
  const started = [];
  const releases = [];
  const pending = broadcastToUsers(recipients, 'سلام', (chat) => {
    started.push(chat);
    return new Promise((resolve, reject) => releases.push(chat === 7 ? () => reject(Error('blocked')) : resolve));
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(started.length, 5, 'first batch starts concurrently');
  while (started.length < recipients.length) {
    const before = started.length;
    for (const r of releases.splice(0)) r();
    await new Promise((r) => setTimeout(r, 0));
    if (started.length === before) break;
  }
  for (const r of releases.splice(0)) r();
  const res = await pending;
  assert.deepEqual(res, { total: 12, sent: 11, failed: 1 });
});

test('weekly card is not resent when acknowledgement throws after a successful send', async () => {
  let now = new Date('2026-09-25T16:40:00Z');
  const db = fakeDb({
    saeed_ai_briefing_preferences: [
      { telegram_user_id: 5, telegram_chat_id: 5, timezone: 'Asia/Tehran', weekly_enabled: true, last_weekly_day: null },
    ],
  });
  const originalFrom = db.from;
  db.from = (table) => {
    const query = originalFrom(table);
    if (table !== 'saeed_ai_briefing_preferences') return query;
    const update = query.update.bind(query);
    query.update = (patch) => {
      if (patch.last_weekly_day === '2026-09-25') throw Error('ACK_THROW');
      return update(patch);
    };
    return query;
  };
  let sends = 0;
  const d = {
    db,
    now: () => now,
    send: async () => { sends++; },
    sendHtml: async () => {},
    fetcher: async () => new Response('{}', { status: 503 }),
  };
  assert.equal((await dispatchWeekly(d)).sent, 0);
  const row = db.rows('saeed_ai_briefing_preferences')[0];
  assert.equal(sends, 1);
  assert.ok(row.weekly_delivery_started_at, 'ambiguous delivery stays quarantined');
  assert.equal(row.last_weekly_day, null);
  now = new Date(now.getTime() + 2 * 3600000);
  row.weekly_lease_until = new Date(now.getTime() - 1000).toISOString();
  assert.equal((await dispatchWeekly(d)).sent, 0);
  assert.equal(sends, 1, 'no duplicate weekly card');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { notifyStaleReplies, watchReply } from '../supabase/functions/_shared/reply-watchdog.ts';
import { SCHEMA_VERSION } from '../supabase/functions/_shared/version.ts';

function fixture() {
  const receipts = new Map();
  return {
    receipts,
    db: {
      from(table) {
        assert.equal(table, 'saeed_ai_pending_reply');
        return {
          async upsert(row) {
            receipts.set(row.telegram_update_id, row.telegram_user_id);
            return {};
          },
          delete() {
            return { eq: (key, update) => ({ async eq(userKey, user) {
              assert.equal(key, 'telegram_update_id');
              assert.equal(userKey, 'telegram_user_id');
              if (receipts.get(update) === user) receipts.delete(update);
              return {};
            } }) };
          }
        };
      },
      async rpc(name) {
        assert.equal(name, 'saeed_ai_take_stale_replies');
        const data = [...receipts.values()].map(telegram_user_id => ({ telegram_user_id, notify: true }));
        receipts.clear();
        return { data };
      },
    },
  };
}

test('an interrupted AI job yields one delayed notice without a re-delivered Telegram update', async () => {
  const { db, receipts } = fixture();
  let attempts = 0;
  await assert.rejects(watchReply(db, 42, 7, async () => {
    assert.equal(receipts.get(42), 7);
    attempts++;
    throw Error('worker interrupted before delivery');
  }));
  const notices = [];
  const notify = () => notifyStaleReplies(db, async () => true, async (...args) => { notices.push(args); });
  await Promise.all([notify(), notify()]);
  assert.equal(attempts, 1, 'never replay an AI/tool request');
  assert.equal(notices.length, 1);
  assert.equal(notices[0][0], 7);
  assert.match(notices[0][1], /تأیید/);
});

test('a handled request clears its receipt; access is rechecked for pending notices', async () => {
  const { db, receipts } = fixture();
  await watchReply(db, 42, 7, async () => {});
  assert.equal(receipts.size, 0);
  receipts.set(43, 7);
  assert.deepEqual(await notifyStaleReplies(db, async () => false,
    async () => assert.fail('revoked user')), { sent: 0, failed: 0 });
});

test('deploy schema version points to the latest migration and that migration sets it', () => {
  const dir = new URL('../supabase/migrations/', import.meta.url);
  const newest = readdirSync(dir).filter(name => /^\d{14}_.+\.sql$/.test(name)).sort().at(-1);
  assert.equal(newest.slice(0, 14), SCHEMA_VERSION);
  const migration = readFileSync(new URL(newest, dir), 'utf8');
  assert.match(migration, new RegExp("saeed_ai_schema_version\\(\\)[\\s\\S]*?SELECT '" + SCHEMA_VERSION + "'"));
});

test('the gateway awaits async routing within its error handler', () => {
  const gateway = readFileSync(new URL('../supabase/functions/saeed-ai-ui/index.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(gateway, /return (forward|reply)\(/);
  assert.match(gateway, /return await reply\(m, update\.update_id(?:, [^;]*)?\);/);
});

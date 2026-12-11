import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dispatchBriefings, dispatchReminders, dispatchWatchers, dispatchWeekly } from '../supabase/functions/_shared/dispatch.ts';
import { fakeDb } from './helpers/fake-db.mjs';

const past = () => new Date(Date.now() - 60000).toISOString();
const reminder = (id, uid) => ({
  id, telegram_user_id: uid, telegram_chat_id: uid, note: `reminder-${id}`, remind_at: past(),
  repeat_rule: 'none', repeat_every_hours: null, repeat_anchor_day: null,
  sent: false, canceled: false, status: 'pending', attempt_count: 0,
});

function deps(db, extra = {}) {
  const sent = [], html = [];
  return {
    sent, html,
    d: {
      db,
      send: async (chat, text, rid) => { sent.push({ chat, text, rid }); },
      sendHtml: async (chat, h) => { html.push({ chat, h }); },
      fetcher: async () => new Response('{}', { status: 503 }),
      ...extra,
    },
  };
}

/** Behavioral mock of the new claim RPC, including access and ambiguous-delivery filtering. */
const reminderClaimRpc = {
  saeed_ai_claim_due_reminders: (_args, { rows }) => {
    const now = new Date();
    const stamp = now.toISOString();
    const access = new Map(rows('telegram_bot_user_access').map((r) => [r.telegram_user_id, r.enabled]));
    const due = rows('saeed_ai_reminders').filter((r) =>
      !r.sent && !r.canceled && access.get(r.telegram_user_id) !== false
      && ['pending', 'processing'].includes(r.status) && r.delivery_started_at == null
      && r.remind_at <= stamp && (!r.lease_until || r.lease_until < stamp) && r.attempt_count < 5);
    for (const r of due) {
      r.status = 'processing';
      r.lease_until = new Date(now.getTime() + 300000).toISOString();
      r.delivery_started_at = stamp;
      r.attempt_count++;
    }
    return { data: due.map((r) => ({ id: r.id, telegram_chat_id: r.telegram_chat_id, note: r.note, attempt_count: r.attempt_count })), error: null };
  },
};

function failAckUpdates(db, table, matches) {
  const originalFrom = db.from;
  db.from = (name) => {
    const query = originalFrom(name);
    if (name !== table) return query;
    const update = query.update.bind(query);
    query.update = (patch) => {
      if (!matches(patch)) return update(patch);
      const failed = update({});
      failed.select = async () => ({ data: [], error: { code: 'ACK_DOWN' } });
      return failed;
    };
    return query;
  };
}

const marketFetcher = (at, usd = 96000) => async (url) => {
  if (String(url).includes('api.open-meteo.com')) {
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
    return new Response(JSON.stringify({
      timezone: 'Asia/Tehran', current: { temperature_2m: 18, time: `${day}T07:10` },
      daily: { time: [day], temperature_2m_min: [12], temperature_2m_max: [20], precipitation_probability_max: [80] },
    }));
  }
  const time = Math.floor(at.getTime() / 1000) - 60;
  if (String(url).includes('fiat')) return new Response(JSON.stringify({ usd: { value: usd, date: time } }));
  if (String(url).includes('gold')) return new Response(JSON.stringify({ '18ayar': { value: 23000000, date: time } }));
  return new Response('{}', { status: 404 });
};

test('reminder acknowledgement outage cannot resend after the processing lease expires', async () => {
  const db = fakeDb({ saeed_ai_reminders: [reminder(1, 5)] }, { rpc: reminderClaimRpc });
  failAckUpdates(db, 'saeed_ai_reminders', (patch) => patch.sent === true);
  const { d, sent } = deps(db);

  assert.deepEqual(await dispatchReminders(d), { claimed: 1, sent: 1, failed: 0 });
  const row = db.rows('saeed_ai_reminders')[0];
  assert.equal(row.status, 'processing');
  assert.ok(row.delivery_started_at, 'successful Telegram delivery remains marked until acknowledged');
  assert.equal(row.note, 'reminder-1', 'user data is preserved');

  row.lease_until = new Date(Date.now() - 1000).toISOString();
  assert.deepEqual(await dispatchReminders(d), { claimed: 0, sent: 0, failed: 0 });
  assert.equal(sent.length, 1, 'expired lease is not permission to duplicate an uncertain delivery');
});

test('briefing acknowledgement outage cannot resend after the processing lease expires', async () => {
  let now = new Date('2026-09-23T03:40:00Z');
  const claim = (_args, { rows }) => {
    const stamp = now.toISOString();
    const due = rows('saeed_ai_briefing_preferences').filter((p) => p.enabled
      && p.last_sent_day !== '2026-09-23' && p.delivery_started_at == null
      && (!p.lease_until || p.lease_until < stamp));
    for (const p of due) {
      p.lease_until = new Date(now.getTime() + 300000).toISOString();
      p.delivery_started_at = stamp;
    }
    return { data: due.map((p) => ({ telegram_user_id: p.telegram_user_id, telegram_chat_id: p.telegram_chat_id, local_day: '2026-09-23' })), error: null };
  };
  const db = fakeDb({
    saeed_ai_briefing_preferences: [{ telegram_user_id: 5, telegram_chat_id: 5, enabled: true, timezone: 'Asia/Tehran', voice: false }],
  }, { rpc: { saeed_ai_claim_briefings: claim, nexa_admin_api_active: () => ({ data: [], error: null }) } });
  failAckUpdates(db, 'saeed_ai_briefing_preferences', (patch) => patch.last_sent_day === '2026-09-23');
  const { d, sent, html } = deps(db, { now: () => now });

  assert.deepEqual(await dispatchBriefings(d), { claimed: 1, sent: 1, failed: 0 });
  const row = db.rows('saeed_ai_briefing_preferences')[0];
  assert.equal(row.last_sent_day, undefined);
  assert.ok(row.delivery_started_at);
  row.lease_until = new Date(now.getTime() - 1000).toISOString();
  now = new Date(now.getTime() + 60000);
  assert.deepEqual(await dispatchBriefings(d), { claimed: 0, sent: 0, failed: 0 });
  assert.equal(sent.length, 1);
  assert.equal(html.length, 1, 'extras are not repeated either');
});

test('explicitly disabled users receive no reminders while enabled users still do', async () => {
  const db = fakeDb({
    telegram_bot_user_access: [{ telegram_user_id: 5, enabled: false }, { telegram_user_id: 6, enabled: true }],
    saeed_ai_reminders: [reminder(1, 5), reminder(2, 6)],
  }, { rpc: reminderClaimRpc });
  const { d, sent } = deps(db);
  const result = await dispatchReminders(d);
  assert.equal(result.claimed, 1);
  assert.deepEqual(sent.map((x) => x.chat), [6]);
  assert.equal(db.rows('saeed_ai_reminders')[0].status, 'pending');
  assert.equal(db.rows('saeed_ai_reminders')[0].sent, false);
});

test('explicitly disabled users receive no market or rain watchers', async () => {
  const now = new Date('2026-09-23T03:40:00Z');
  const db = fakeDb({
    telegram_bot_user_access: [{ telegram_user_id: 5, enabled: false }, { telegram_user_id: 6, enabled: true }],
    saeed_ai_watchers: [
      { id: 1, telegram_user_id: 5, telegram_chat_id: 5, kind: 'usd_above', threshold: 95000, note: 'disabled market', active: true },
      { id: 2, telegram_user_id: 6, telegram_chat_id: 6, kind: 'usd_above', threshold: 95000, note: 'enabled market', active: true },
      { id: 3, telegram_user_id: 5, telegram_chat_id: 5, kind: 'rain', note: 'disabled rain', target_day: '2026-09-23', last_fired_day: null, active: true },
      { id: 4, telegram_user_id: 6, telegram_chat_id: 6, kind: 'rain', note: 'enabled rain', target_day: '2026-09-23', last_fired_day: null, active: true },
    ],
  });
  const { d, sent } = deps(db, { now: () => now, fetcher: marketFetcher(now) });
  assert.equal((await dispatchWatchers(d)).fired, 2);
  assert.ok(sent.every((x) => x.chat === 6));
  const rows = db.rows('saeed_ai_watchers');
  assert.equal(rows[0].active, true);
  assert.equal(rows[2].active, true);
  assert.equal(rows[2].last_fired_day, null);
  assert.equal(rows[1].active, false);
  assert.equal(rows[3].active, false);
});

test('explicitly disabled users receive no weekly scheduled card', async () => {
  const now = new Date('2026-09-25T16:40:00Z');
  const db = fakeDb({
    telegram_bot_user_access: [{ telegram_user_id: 5, enabled: false }, { telegram_user_id: 6, enabled: true }],
    saeed_ai_briefing_preferences: [
      { telegram_user_id: 5, telegram_chat_id: 5, timezone: 'Asia/Tehran', weekly_enabled: true, last_weekly_day: null },
      { telegram_user_id: 6, telegram_chat_id: 6, timezone: 'Asia/Tehran', weekly_enabled: true, last_weekly_day: null },
    ],
  });
  const { d, sent } = deps(db, { now: () => now });
  assert.equal((await dispatchWeekly(d)).sent, 1);
  assert.deepEqual(sent.map((x) => x.chat), [6]);
  assert.equal(db.rows('saeed_ai_briefing_preferences')[0].last_weekly_day, null);
});

test('market watcher send failure preserves state and retries only after backoff', async () => {
  let now = new Date('2026-09-22T10:10:00Z');
  const db = fakeDb({ saeed_ai_watchers: [
    { id: 1, telegram_user_id: 5, telegram_chat_id: 5, kind: 'usd_above', threshold: 95000, note: 'market', active: true },
  ] });
  let calls = 0;
  const { d, sent } = deps(db, {
    now: () => now,
    fetcher: async (url) => marketFetcher(now)(url),
    send: async () => { calls++; if (calls === 1) throw Error('TELEGRAM_500'); sent.push({ chat: 5 }); },
  });
  assert.equal((await dispatchWatchers(d)).fired, 0);
  let row = db.rows('saeed_ai_watchers')[0];
  assert.equal(row.active, true);
  assert.equal(row.fired_at, undefined);
  assert.equal(row.delivery_started_at, null);
  assert.ok(Date.parse(row.lease_until) > now.getTime());

  await dispatchWatchers(d);
  assert.equal(calls, 1, 'lease backoff prevents an immediate retry');
  now = new Date('2026-09-22T10:20:00Z');
  assert.equal((await dispatchWatchers(d)).fired, 1);
  row = db.rows('saeed_ai_watchers')[0];
  assert.equal(row.active, false);
  assert.ok(row.fired_at);
  assert.equal(sent.length, 1);
});

test('rain source and send failures do not consume the alert', async () => {
  let now = new Date('2026-09-23T03:40:00Z');
  const db = fakeDb({ saeed_ai_watchers: [
    { id: 1, telegram_user_id: 5, telegram_chat_id: 5, kind: 'rain', note: 'rain', target_day: '2026-09-23', last_fired_day: null, active: true },
  ] });
  let available = false;
  let calls = 0;
  const sent = [];
  const { d } = deps(db, {
    now: () => now,
    fetcher: async (url) => available ? marketFetcher(now)(url) : new Response('{}', { status: 503 }),
    send: async () => { calls++; if (calls === 1) throw Error('TELEGRAM_500'); sent.push('ok'); },
  });
  await dispatchWatchers(d);
  let row = db.rows('saeed_ai_watchers')[0];
  assert.equal(row.active, true);
  assert.equal(row.last_fired_day, null);
  assert.equal(row.delivery_started_at ?? null, null, 'source generation happens before the delivery lease');

  available = true;
  await dispatchWatchers(d);
  row = db.rows('saeed_ai_watchers')[0];
  assert.equal(row.active, true);
  assert.equal(row.last_fired_day, null);
  assert.equal(row.delivery_started_at, null);
  now = new Date(now.getTime() + 6 * 60000);
  assert.equal((await dispatchWatchers(d)).fired, 1);
  assert.equal(sent.length, 1);
  assert.equal(db.rows('saeed_ai_watchers')[0].last_fired_day, '2026-09-23');
  assert.equal(db.rows('saeed_ai_watchers')[0].active, false);
});

test('weekly generation and send failures do not consume the week', async () => {
  let now = new Date('2026-09-25T16:40:00Z');
  const db = fakeDb({ saeed_ai_briefing_preferences: [
    { telegram_user_id: 5, telegram_chat_id: 5, timezone: 'Asia/Tehran', weekly_enabled: true, last_weekly_day: null },
  ] });
  const originalFrom = db.from;
  let failReads = true;
  db.from = (table) => {
    const query = originalFrom(table);
    if (table !== 'saeed_ai_expenses' || !failReads) return query;
    const then = query.then.bind(query);
    query.then = (resolve, reject) => then((result) => resolve({ ...result, data: null, error: { code: 'READ_DOWN' } }), reject);
    return query;
  };
  let calls = 0;
  const { d, sent } = deps(db, {
    now: () => now,
    send: async () => { calls++; if (calls === 1) throw Error('TELEGRAM_500'); sent.push({ chat: 5 }); },
  });
  assert.equal((await dispatchWeekly(d)).sent, 0);
  let row = db.rows('saeed_ai_briefing_preferences')[0];
  assert.equal(row.last_weekly_day, null);
  assert.equal(row.weekly_delivery_started_at ?? null, null, 'read failure occurs before claiming');

  failReads = false;
  assert.equal((await dispatchWeekly(d)).sent, 0);
  row = db.rows('saeed_ai_briefing_preferences')[0];
  assert.equal(row.last_weekly_day, null);
  assert.equal(row.weekly_delivery_started_at, null);
  await dispatchWeekly(d);
  assert.equal(calls, 1, 'failed sends back off instead of retrying every tick');
  now = new Date(now.getTime() + 6 * 60000);
  assert.equal((await dispatchWeekly(d)).sent, 1);
  assert.equal(sent.length, 1);
  assert.equal(db.rows('saeed_ai_briefing_preferences')[0].last_weekly_day, '2026-09-25');
});

test('watcher and weekly acknowledgement outages do not cause automatic duplicates', async () => {
  let watchNow = new Date('2026-09-22T10:10:00Z');
  const watchDb = fakeDb({ saeed_ai_watchers: [
    { id: 1, telegram_user_id: 5, telegram_chat_id: 5, kind: 'usd_above', threshold: 95000, note: 'market', active: true },
  ] });
  failAckUpdates(watchDb, 'saeed_ai_watchers', (patch) => patch.active === false && patch.fired_at);
  const watch = deps(watchDb, { now: () => watchNow, fetcher: async (url) => marketFetcher(watchNow)(url) });
  assert.equal((await dispatchWatchers(watch.d)).fired, 1);
  watchDb.rows('saeed_ai_watchers')[0].lease_until = new Date(watchNow.getTime() - 1000).toISOString();
  watchNow = new Date('2026-09-22T10:20:00Z');
  assert.equal((await dispatchWatchers(watch.d)).fired, 0);
  assert.equal(watch.sent.length, 1);
  assert.equal(watchDb.rows('saeed_ai_watchers')[0].active, true, 'ambiguous row is preserved for reconciliation');

  let weeklyNow = new Date('2026-09-25T16:40:00Z');
  const weeklyDb = fakeDb({ saeed_ai_briefing_preferences: [
    { telegram_user_id: 5, telegram_chat_id: 5, timezone: 'Asia/Tehran', weekly_enabled: true, last_weekly_day: null },
  ] });
  failAckUpdates(weeklyDb, 'saeed_ai_briefing_preferences', (patch) => patch.last_weekly_day === '2026-09-25');
  const weekly = deps(weeklyDb, { now: () => weeklyNow });
  assert.equal((await dispatchWeekly(weekly.d)).sent, 1);
  weeklyDb.rows('saeed_ai_briefing_preferences')[0].weekly_lease_until = new Date(weeklyNow.getTime() - 1000).toISOString();
  weeklyNow = new Date(weeklyNow.getTime() + 60000);
  assert.equal((await dispatchWeekly(weekly.d)).sent, 0);
  assert.equal(weekly.sent.length, 1);
});

test('scheduler migration claim RPCs filter disabled users and in-flight deliveries', () => {
  const sql = readFileSync(new URL('../supabase/migrations/20261211120000_scheduler_delivery_safety.sql', import.meta.url), 'utf8');
  assert.match(sql, /coalesce\(a\.enabled, true\)/g);
  assert.match(sql, /r\.delivery_started_at IS NULL/);
  assert.match(sql, /p\.delivery_started_at IS NULL/);
  assert.match(sql, /delivery_started_at = now\(\)/g);
  assert.doesNotMatch(sql, /CREATE OR REPLACE FUNCTION public\.saeed_ai_schema_version/, 'release-owned schema version is not changed');
});

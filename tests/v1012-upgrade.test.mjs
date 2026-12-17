import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  aggregateHealth,
  errorCategory,
  healthReportLines,
  isTimeoutCode,
  maybeAlertAdminFailure,
  resetAlertCooldown,
  ALERT_COOLDOWN_MS,
} from '../supabase/functions/_shared/error-monitor.ts';
import {
  DEFAULT_DAILY_COST_LIMIT_USD,
  DEFAULT_DAILY_TOKEN_LIMIT,
  checkUsage,
  claimUsageWarning,
  estimateCostUsd,
  usageLimitMessage,
  usagePolicy,
  usageSnapshot,
  usageWarningMessage,
} from '../supabase/functions/_shared/usage.ts';
import { fakeDb } from './helpers/fake-db.mjs';

const src = (p) => readFileSync(new URL('../supabase/functions/' + p, import.meta.url), 'utf8');

test('usage policy defaults, prices and cost estimation are deterministic', () => {
  const policy = usagePolicy({ tokenLimit: 1000, costLimitUsd: 0.5 });
  assert.equal(policy.tokenLimit, 1000);
  assert.equal(policy.costLimitUsd, 0.5);
  assert.ok(policy.prices.gemini.inputPerM > 0 && policy.prices.gemini.outputPerM > 0);
  assert.ok(DEFAULT_DAILY_TOKEN_LIMIT > 0 && DEFAULT_DAILY_COST_LIMIT_USD > 0);

  const prices = {
    gemini: { inputPerM: 1, outputPerM: 2 },
    openrouter: { inputPerM: 4, outputPerM: 8 },
    custom: { inputPerM: 10, outputPerM: 20 },
  };
  assert.equal(estimateCostUsd('gemini', 'm', 1_000_000, 0, prices), 1);
  assert.equal(estimateCostUsd('openrouter', 'm', 0, 500_000, prices), 4);
  assert.equal(estimateCostUsd('custom', 'm', 100_000, 100_000, prices), 3);
  assert.equal(estimateCostUsd('gemini', 'm', -5, NaN, prices), 0);
});

test('usage snapshot enforces token and cost caps, warns at 80% and exempts special users', () => {
  const now = Date.parse('2026-12-17T10:00:00Z'); // 13:30 Tehran
  const rows = [{ provider: 'gemini', model: 'm', input_tokens: 700_000, output_tokens: 100_000 }];
  const opts = { now, tokenLimit: 1_000_000, costLimitUsd: 100, prices: { gemini: { inputPerM: 0.1, outputPerM: 0.1 }, openrouter: { inputPerM: 1, outputPerM: 1 }, custom: { inputPerM: 1, outputPerM: 1 } } };

  const mid = usageSnapshot(rows, opts);
  assert.equal(mid.tokens, 800_000);
  assert.equal(mid.allowed, true);
  assert.equal(mid.warning, true);
  assert.equal(mid.ratio, 0.8);
  assert.equal(mid.day, '2026-12-17');
  assert.match(usageWarningMessage(mid), /۸۰٪/);

  const overTokens = usageSnapshot([{ provider: 'gemini', model: 'm', input_tokens: 1_000_000, output_tokens: 0 }], opts);
  assert.equal(overTokens.allowed, false);
  assert.equal(overTokens.warning, false);
  assert.match(usageLimitMessage(overTokens), /سقف مصرف امروز/);
  assert.match(usageLimitMessage(overTokens), /API شخصی/);

  const overCost = usageSnapshot([{ provider: 'openrouter', model: 'm', input_tokens: 200_000, output_tokens: 0 }], {
    ...opts,
    prices: { gemini: { inputPerM: 0.1, outputPerM: 0.1 }, openrouter: { inputPerM: 10, outputPerM: 0 }, custom: { inputPerM: 0, outputPerM: 0 } },
    costLimitUsd: 1,
  });
  assert.equal(overCost.costUsd, 2);
  assert.equal(overCost.allowed, false);
  assert.match(usageLimitMessage(overCost), /هزینه تخمینی/);

  const exempt = usageSnapshot([{ provider: 'gemini', model: 'm', input_tokens: 9_000_000, output_tokens: 9_000_000 }], { ...opts, exempt: true });
  assert.equal(exempt.allowed, true);
  assert.equal(exempt.exempt, true);
  assert.equal(exempt.warning, false);
});

test('checkUsage reads today rows from saeed_ai_metrics and skips DB for exempt users', async () => {
  const now = Date.parse('2026-12-17T10:00:00Z');
  const since = '2026-12-16T20:30:00.000Z'; // start of 2026-12-17 in Asia/Tehran
  const db = fakeDb({
    saeed_ai_metrics: [
      { telegram_user_id: 1, provider: 'gemini', model: 'm', input_tokens: 200_000, output_tokens: 50_000, status: 'success', created_at: new Date(now - 60_000).toISOString() },
      { telegram_user_id: 2, provider: 'gemini', model: 'm', input_tokens: 999_999, output_tokens: 999_999, status: 'success', created_at: new Date(now - 60_000).toISOString() },
      { telegram_user_id: 1, provider: 'gemini', model: 'm', input_tokens: 999_999, output_tokens: 999_999, status: 'success', created_at: new Date(now - 3 * 86400000).toISOString() },
    ],
  });
  const snap = await checkUsage(db, 1, { now });
  assert.equal(snap.tokens, 250_000);
  assert.equal(snap.allowed, true);
  // 250k of the 500k default is 50%, below the 80% warning threshold.
  assert.equal(snap.warning, false);
  const exempt = await checkUsage(db, 1, { personal: true, now });
  assert.equal(exempt.exempt, true);
  assert.equal(exempt.tokens, 0);
  const admin = await checkUsage(db, 1, { admin: true, now });
  assert.equal(admin.exempt, true);
  assert.ok(Date.parse(since) === Date.parse('2026-12-16T20:30:00.000Z'));
});

test('warnings are claimed once per user per day', () => {
  assert.equal(claimUsageWarning(123456, '2026-12-17'), true);
  assert.equal(claimUsageWarning(123456, '2026-12-17'), false);
  assert.equal(claimUsageWarning(123456, '2026-12-18'), true);
});

test('error monitor classifies errors and aggregates by provider/model', () => {
  assert.equal(isTimeoutCode('AI_TIMEOUT'), true);
  assert.equal(isTimeoutCode('AbortError'), true);
  assert.equal(isTimeoutCode('AI_500'), false);
  assert.equal(errorCategory('AI_TIMEOUT'), 'timeout');
  assert.equal(errorCategory('AI_429'), 'rate_limit');
  assert.equal(errorCategory('AI_401'), 'auth');
  assert.equal(errorCategory('AI_402'), 'billing');
  assert.equal(errorCategory('AI_503'), 'upstream');
  assert.equal(errorCategory('SEARCH_NO_SOURCES'), 'search');
  assert.equal(errorCategory('EMPTY'), 'empty');
  assert.equal(errorCategory('WEIRD'), 'other');

  const now = Date.parse('2026-12-17T10:00:00Z');
  const recent = new Date(now - 5 * 60_000).toISOString();
  const old = new Date(now - 2 * 86400000).toISOString();
  const rows = [
    { provider: 'gemini', model: 'g1', status: 'success', error_code: 'lat c=1,m=2,t=3', created_at: recent },
    { provider: 'gemini', model: 'g1', status: 'failed', error_code: 'AI_TIMEOUT', created_at: recent },
    { provider: 'gemini', model: 'g1', status: 'failed', error_code: 'AI_500', created_at: recent },
    { provider: 'openrouter', model: 'o1', status: 'success', created_at: recent },
    { provider: 'openrouter', model: 'o1', status: 'unavailable', error_code: 'USAGE_LIMIT', created_at: recent },
    { provider: 'gemini', model: 'g1', status: 'failed', error_code: 'AI_TIMEOUT', created_at: old },
  ];
  const h = aggregateHealth(rows, now);
  assert.equal(h.requests, 5);
  assert.equal(h.success, 2);
  assert.equal(h.failed, 2);
  assert.equal(h.unavailable, 1);
  assert.equal(h.errorRate, 50);
  assert.equal(h.timeouts, 1);
  const g1 = h.byModel.find((m) => m.model === 'g1');
  assert.equal(g1.provider, 'gemini');
  assert.equal(g1.failed, 2);
  assert.equal(g1.attempted, 3);
  assert.equal(g1.topErrors[0].code, 'AI_500', 'ties sort by code');
  assert.ok(g1.topErrors.some((x) => x.code === 'AI_TIMEOUT' && x.count === 1 && x.category === 'timeout'));
  assert.match(healthReportLines(h), /سلامت خطاها/);
  assert.match(healthReportLines(h), /gemini · g1/);
  assert.match(healthReportLines(aggregateHealth([], now)), /خطای ثبت‌شده در ۲۴ ساعت اخیر: ۰/);
});

test('maybeAlertAdminFailure alerts once within cooldown and only for real spikes', async () => {
  resetAlertCooldown();
  const now = Date.parse('2026-12-17T10:00:00Z');
  const recent = (offset = 0) => new Date(now - 60_000 - offset).toISOString();
  const db = fakeDb({
    saeed_ai_metrics: [
      { provider: 'openrouter', model: 'm1', status: 'failed', error_code: 'AI_TIMEOUT', created_at: recent(1) },
      { provider: 'openrouter', model: 'm1', status: 'failed', error_code: 'AI_TIMEOUT', created_at: recent(2) },
      { provider: 'openrouter', model: 'm1', status: 'failed', error_code: 'AI_500', created_at: recent(3) },
      { provider: 'openrouter', model: 'm2', status: 'failed', error_code: 'AI_500', created_at: recent(4) },
      { provider: 'openrouter', model: 'm2', status: 'success', error_code: 'lat', created_at: recent(5) },
      { provider: 'openrouter', model: 'm2', status: 'success', error_code: 'lat', created_at: recent(6) },
      { provider: 'openrouter', model: 'm2', status: 'success', error_code: 'lat', created_at: recent(7) },
    ],
  });
  const notes = [];
  const notify = async (text) => { notes.push(text); return true; };
  const alert = (model, at = now) => maybeAlertAdminFailure(db, { provider: 'openrouter', model, reason: 'AI_TIMEOUT', notify, now: at });

  assert.equal(await alert('m2'), false, 'one failure out of four is not a spike');
  assert.equal(await alert('m1'), true);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /هشدار خطای Nexa/);
  assert.match(notes[0], /openrouter · m1/);
  assert.match(notes[0], /AI_TIMEOUT/);
  assert.equal(await alert('m1', now + 60_000), false, 'cooldown suppresses repeats');
  assert.equal(notes.length, 1);
  assert.equal(await alert('m1', now + ALERT_COOLDOWN_MS + 1), true, 'alerts again after cooldown');
  assert.equal(notes.length, 2);
  resetAlertCooldown();
});

test('cost guard, error monitor and admin reporting are wired across entrypoints', () => {
  const conversation = src('saeed-ai-ui/core/conversation.ts');
  const work = src('saeed-ai-v7/core/work.ts');
  const uiIndex = src('saeed-ai-ui/index.ts');
  const v7Index = src('saeed-ai-v7/index.ts');
  const admin = src('saeed-ai-v7/core/admin.ts');
  const adminApi = src('nexa-admin/index.ts');

  for (const file of [conversation, work]) {
    assert.match(file, /_shared\/usage\.ts/);
    assert.match(file, /_shared\/error-monitor\.ts/);
    assert.match(file, /checkUsage\(/);
    assert.match(file, /usageLimitMessage\(/);
    assert.match(file, /claimUsageWarning\(/);
    assert.match(file, /usageWarningMessage\(/);
    assert.match(file, /maybeAlertAdminFailure\(/);
    assert.match(file, /USAGE_LIMIT/);
  }
  assert.match(conversation, /!aiContext\.personal && !admin\(id\)/);
  assert.match(conversation, /saeed_ai_refund_daily/);
  assert.match(conversation, /notify: \(text\) => send\(Number\(ACCESS\.adminId\), text\)/);
  assert.match(work, /!userAi\.personal && !admin\(id\)/);
  assert.match(work, /refund\(update\)/);
  for (const file of [uiIndex, v7Index]) {
    assert.match(file, /v10_12_error_monitor: true/);
    assert.match(file, /v10_12_cost_guard: true/);
    assert.match(file, /v10_12_fa_eval: true/);
  }
  assert.match(admin, /_shared\/error-monitor\.ts/);
  assert.match(admin, /_shared\/usage\.ts/);
  assert.match(admin, /healthReportLines\(aggregateHealth\(a\)\)/);
  assert.match(admin, /error_code,provider,model,created_at/);
  assert.match(admin, /سقف روزانه هر کاربر با کلید مدیر/);
  assert.match(adminApi, /aggregateHealth\(/);
  assert.match(adminApi, /estimateCostUsd\(/);
  assert.match(adminApi, /usage_limits/);
  assert.match(adminApi, /cost_usd/);
});

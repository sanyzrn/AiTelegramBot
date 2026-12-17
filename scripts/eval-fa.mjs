#!/usr/bin/env node
/**
 * Persian quality baseline for Nexa.
 *
 *   node scripts/eval-fa.mjs          # offline: routing + dataset check (no network)
 *   node scripts/eval-fa.mjs --live   # also ask the configured model for every case
 *
 * Live mode reads GEMINI_API_KEY (or OPENROUTER_API_KEY with EVAL_PROVIDER=openrouter)
 * and EVAL_MODEL; it prints rubric flags per answer and a per-category summary.
 */
import { CATEGORIES, EVAL_CASES, answerIssues } from '../tests/fixtures/fa-eval-cases.mjs';
import { inferToolIntent } from '../supabase/functions/_shared/tool-intent.ts';
import { systemPrompt } from '../supabase/functions/_shared/tone.ts';
import { generate } from '../supabase/functions/_shared/ai.ts';

const live = process.argv.includes('--live');
const strict = process.argv.includes('--strict');
const provider = (process.env.EVAL_PROVIDER || (process.env.GEMINI_API_KEY ? 'gemini' : 'openrouter')).toLowerCase();
const keys = {
  gemini: process.env.GEMINI_API_KEY || '',
  openrouter: process.env.OPENROUTER_API_KEY || '',
  custom: process.env.CUSTOM_API_KEY || '',
};
const model = process.env.EVAL_MODEL || '';
const cfg = {
  provider,
  gemini: provider === 'gemini' ? model || 'gemini-2.5-flash' : 'gemini-2.5-flash',
  openrouter: provider === 'openrouter' ? model || 'openai/gpt-4o-mini' : 'openai/gpt-4o-mini',
  custom: model,
  customBaseUrl: '',
  search: '',
  daily: 40,
  chatSearch: false,
};

const toolCases = EVAL_CASES.filter((c) => c.category === 'tool_selection');
const routeFails = toolCases.filter((c) => inferToolIntent(c.prompt) !== c.expectTool);
console.log(`Offline routing: ${toolCases.length - routeFails.length}/${toolCases.length} pass`);
for (const c of routeFails) console.log(`  ROUTE FAIL ${c.id}: "${c.prompt}" → ${inferToolIntent(c.prompt)} (expected ${c.expectTool})`);
console.log(`Dataset: ${EVAL_CASES.length} cases · ${CATEGORIES.map((k) => `${k}=${EVAL_CASES.filter((c) => c.category === k).length}`).join(' · ')}`);

if (!live) {
  console.log('Offline dry run complete. Re-run with --live (and an API key) to evaluate real model answers.');
  process.exit(routeFails.length ? 1 : 0);
}

if (!keys[provider]) {
  console.error(`Missing API key for provider ${provider} (set GEMINI_API_KEY or OPENROUTER_API_KEY).`);
  process.exit(2);
}

const system = systemPrompt({ tone: 'friendly', answer_length: 'balanced', language: 'fa' }, [], {
  now: new Date(),
  timeZone: 'Asia/Tehran',
});
const summary = Object.fromEntries(CATEGORIES.map((k) => [k, { total: 0, clean: 0 }]));
let flagged = 0;
for (const c of EVAL_CASES) {
  if (c.category === 'tool_selection') continue;
  summary[c.category].total++;
  try {
    const r = await generate(cfg, keys, [{ role: 'user', parts: [{ text: c.prompt }] }], system, {
      maxTokens: 700,
      timeoutMs: 60000,
    });
    const issues = answerIssues(r.text, c);
    if (issues.length === 0) {
      summary[c.category].clean++;
      console.log(`✅ ${c.id}`);
    } else {
      flagged++;
      console.log(`⚠️ ${c.id}: ${issues.join(', ')}\n   ${r.text.replace(/\n/g, ' ').slice(0, 220)}`);
    }
  } catch (e) {
    flagged++;
    console.log(`❌ ${c.id}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
console.log('\nLive rubric summary:');
for (const k of CATEGORIES) {
  if (k === 'tool_selection') continue;
  const s = summary[k];
  console.log(`  ${k}: ${s.clean}/${s.total} clean`);
}
console.log(`Flagged answers: ${flagged}`);
process.exit(strict && (flagged || routeFails.length) ? 1 : 0);

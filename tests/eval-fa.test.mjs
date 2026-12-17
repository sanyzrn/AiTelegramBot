import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CATEGORIES, EVAL_CASES, GLOBAL_FORBIDDEN, answerIssues } from './fixtures/fa-eval-cases.mjs';
import { inferToolIntent } from '../supabase/functions/_shared/tool-intent.ts';
import { systemPrompt, toneGuide } from '../supabase/functions/_shared/tone.ts';
import { markdownToTelegramHtml, escapeHtml } from '../supabase/functions/_shared/format.ts';
import { sections } from '../supabase/functions/_shared/delivery.ts';

test('Persian eval baseline has at least 35 unique cases across all four categories', () => {
  assert.ok(EVAL_CASES.length >= 35, `only ${EVAL_CASES.length} cases`);
  const ids = new Set(EVAL_CASES.map((c) => c.id));
  assert.equal(ids.size, EVAL_CASES.length, 'case ids must be unique');
  for (const category of CATEGORIES) {
    assert.ok(EVAL_CASES.some((c) => c.category === category), `missing category ${category}`);
  }
  for (const c of EVAL_CASES) {
    assert.ok(c.prompt && c.category, `incomplete case ${c.id}`);
  }
  const toolCases = EVAL_CASES.filter((c) => c.category === 'tool_selection');
  assert.ok(toolCases.length >= 12, 'need a solid tool-selection set');
  assert.ok(toolCases.every((c) => typeof c.expectTool === 'string'), 'tool cases declare expectTool');
});

test('deterministic tool routing matches the Persian eval baseline', () => {
  for (const c of EVAL_CASES.filter((x) => x.category === 'tool_selection')) {
    assert.equal(inferToolIntent(c.prompt), c.expectTool, `${c.id}: ${c.prompt}`);
  }
});

test('every eval case has a passing reference answer and its bad sample is caught', () => {
  for (const c of EVAL_CASES.filter((x) => x.category !== 'tool_selection')) {
    assert.ok(c.good, `${c.id} needs a reference answer`);
    assert.deepEqual(answerIssues(c.good, c), [], `${c.id} reference answer should pass`);
    if (c.bad) {
      assert.ok(answerIssues(c.bad, c).length > 0, `${c.id} bad sample must fail the rubric`);
    }
  }
});

test('rubric catches filler openers, tables, LaTeX, disclaimers and length', () => {
  for (const rule of GLOBAL_FORBIDDEN) assert.ok(rule.re instanceof RegExp);
  assert.ok(answerIssues('', {}) .includes('empty'));
  assert.ok(answerIssues('البته! این جواب است.', { forbidden: [{ name: 'filler_opener', re: /^\s*البته/iu }] }).includes('filler_opener'));
  assert.ok(answerIssues('| a | b |\n| --- | --- |', {}).includes('markdown_table'));
  assert.ok(answerIssues('فرمول \\(x^2\\) است', {}).includes('latex'));
  assert.ok(answerIssues('به عنوان یک هوش مصنوعی نمی‌دانم.', {}).includes('ai_disclaimer'));
  assert.ok(answerIssues('اگر سوال دیگری داری بپرس.', {}).includes('filler_closer'));
  assert.ok(answerIssues('سلام', { maxChars: 3 }).includes('too_long'));
  assert.ok(answerIssues('متن ساده بدون مشکل', {}).length === 0);
});

test('prompt and tone guides keep the intended Persian voice and anti-hallucination rules', () => {
  const prompt = systemPrompt({ tone: 'friendly', answer_length: 'short', language: 'fa' }, ['کاربر در تهران زندگی می‌کند'], {
    now: new Date('2026-12-17T10:00:00Z'),
    timeZone: 'Asia/Tehran',
  });
  assert.match(prompt, /Nexa/);
  assert.match(prompt, /cheeky/i);
  assert.match(prompt, /Infer the intended meaning/);
  assert.match(prompt, /Never invent sources/);
  assert.match(prompt, /Never use Markdown tables/);
  assert.match(prompt, /Current local date and time \(Asia\/Tehran\)/);
  assert.match(prompt, /کاربر در تهران زندگی می‌کند/);
  assert.doesNotMatch(prompt, /tell them the exact phrase/i);
  assert.match(toneGuide('friendly'), /cheeky|بامزه/);
  assert.match(toneGuide('formal'), /formal Persian/i);
  assert.match(toneGuide('mystic'), /Sufi|poetic/i);
  assert.notEqual(toneGuide('unknown-tone'), '');
});

test('Telegram formatting baseline: Markdown renders safely to HTML, no raw tables or HTML injection', () => {
  const html = markdownToTelegramHtml('**تیتر**\n\n- یک\n- دو\n\n| a | b |\n| --- | --- |\n| 1 | 2 |');
  assert.match(html, /<b>تیتر<\/b>/);
  assert.match(html, /• یک/);
  assert.doesNotMatch(html, /\|/);
  const xss = markdownToTelegramHtml('<script>alert(1)</script> & **x**');
  assert.ok(xss.includes('&lt;script&gt;'));
  assert.ok(!xss.includes('<script>'));
  assert.equal(escapeHtml('<&>'), '&lt;&amp;&gt;');
  assert.deepEqual(sections('**تیتر**\n```js\nx\n```', 'chat', 'بنویس').map((s) => s[0]), ['text', 'code']);
  assert.equal(sections('خروجی خلاصه', 'summarize', 'خلاصه کن').at(0)[0], 'code');
});

test('optional live eval script exists and stays offline unless --live is passed', () => {
  const script = readFileSync(new URL('../scripts/eval-fa.mjs', import.meta.url), 'utf8');
  assert.match(script, /--live/);
  assert.match(script, /EVAL_CASES/);
  assert.match(script, /GEMINI_API_KEY|OPENROUTER_API_KEY/);
  assert.match(script, /offline|dry/i);
});

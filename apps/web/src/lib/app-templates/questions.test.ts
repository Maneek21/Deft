import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { APP_TEMPLATES, getAppTemplate } from '../app-templates';
import { APP_TEMPLATE_QUESTIONS, appTemplateQuestions } from './questions';

test('every starter has its questions, at most three each', () => {
  for (const [key, questions] of Object.entries(APP_TEMPLATE_QUESTIONS)) {
    assert.ok(getAppTemplate(key), key);
    assert.ok(questions.length >= 1 && questions.length <= 3, key);
    assert.equal(new Set(questions.map(({ label }) => label)).size, questions.length, key);
  }
  for (const { key } of APP_TEMPLATES) assert.ok(APP_TEMPLATE_QUESTIONS[key], key);
});

test('each question says which day today is, and asks only for a list or a draft', () => {
  for (const [key, questions] of Object.entries(APP_TEMPLATE_QUESTIONS)) {
    for (const { label, text } of questions) {
      const name = `${key}: ${label}`;
      assert.match(text, /Today is the date on which I ask this, where I am\./, name);
      assert.match(text, /\b(List|Draft)\b/, name);
      assert.match(text, /Do not change or send anything\.$/, name);
      assert.match(text, /\{app\}/, name);
      assert.doesNotMatch(`${label} ${text}`, /\b(modules?|collections?|manifests?)\b/i, name);
    }
  }
});

test('days are said as the filters count them, and an order that the title promises is in the copied text', () => {
  for (const [key, questions] of Object.entries(APP_TEMPLATE_QUESTIONS)) {
    for (const { label, text } of questions) {
      const name = `${key}: ${label}`;
      assert.doesNotMatch(`${label} ${text}`, /this (week|month)/i, name);
      const said = /(next|last) (\d+) days/.exec(label);
      const counted = /one of the (\d+) days (after|before) it/.exec(text);
      assert.equal(counted?.[1], said ? String(Number(said[2]) - 1) : undefined, name);
      if (said) assert.equal(counted![2], said[1] === 'next' ? 'after' : 'before', name);
      if (/oldest first|in order/.test(label)) assert.match(text, /the oldest first|by date/, name);
      if (/newest first/.test(label)) assert.match(text, /the newest first/, name);
    }
  }
});

test('every name in quotes is a record type, a field or an option of that starter', () => {
  for (const [key, questions] of Object.entries(APP_TEMPLATE_QUESTIONS)) {
    const known = new Set(getAppTemplate(key)!.manifest.collections.flatMap((collection) => [
      collection.name,
      ...collection.fields.flatMap((field) => [field.label, ...('options' in field ? field.options.map((option) => option.label) : [])]),
    ]));
    for (const { text } of questions) {
      const quoted = [...text.matchAll(/“([^”]+)”/g)].map((match) => match[1]!).filter((name) => name !== '{app}');
      assert.ok(quoted.length > 0, `${key}: ${text}`);
      for (const name of quoted) assert.ok(known.has(name), `${key}: ${name}`);
    }
  }
});

// The API tests run these against the samples (apps/api/test/fixtures/app-starter-questions).
test('the questions of the newer starters are ones the samples are known to answer', () => {
  for (const key of ['client-work', 'customer-feedback', 'equipment', 'shoot-planner', 'event-planner', 'user-interviews']) {
    const file = JSON.parse(readFileSync(new URL(`../../../../api/test/fixtures/app-starter-questions/${key}.json`, import.meta.url), 'utf8'));
    const answered = (Array.isArray(file) ? file : file.questions).map(({ question }: { question: string }) => question);
    for (const { label } of APP_TEMPLATE_QUESTIONS[key]!) assert.ok(answered.includes(label), `${key}: ${label}`);
  }
});

test('a question names the app as the person named it', () => {
  const [first] = appTemplateQuestions('vendor-tracker', '  Suppliers $& ');
  assert.ok(first!.text.includes("“Suppliers $&”"));
  assert.doesNotMatch(first!.text, /\{app\}/);
  assert.match(appTemplateQuestions('vendor-tracker', '   ', 'Vendor tracker')[0]!.text, /“Vendor tracker”/);
  assert.deepEqual(appTemplateQuestions('not-a-starter', 'X'), []);
  assert.ok(APP_TEMPLATES.length > 0);
});

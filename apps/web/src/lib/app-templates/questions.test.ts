import test from 'node:test';
import assert from 'node:assert/strict';
import { APP_TEMPLATES, getAppTemplate } from '../app-templates';
import { APP_TEMPLATE_QUESTIONS, appTemplateQuestions } from './questions';

test('the questions belong to starters, at most three each, and the first ones have theirs', () => {
  for (const [key, questions] of Object.entries(APP_TEMPLATE_QUESTIONS)) {
    assert.ok(getAppTemplate(key), key);
    assert.ok(questions.length >= 1 && questions.length <= 3, key);
    assert.equal(new Set(questions.map(({ label }) => label)).size, questions.length, key);
  }
  for (const key of ['hiring-pipeline', 'vendor-tracker', 'content-calendar']) assert.equal(APP_TEMPLATE_QUESTIONS[key]?.length, 3, key);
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

test('a question names the app as the person named it', () => {
  const [first] = appTemplateQuestions('vendor-tracker', '  Suppliers $& ');
  assert.ok(first!.text.includes("“Suppliers $&”"));
  assert.doesNotMatch(first!.text, /\{app\}/);
  assert.match(appTemplateQuestions('vendor-tracker', '   ', 'Vendor tracker')[0]!.text, /“Vendor tracker”/);
  assert.deepEqual(appTemplateQuestions('not-a-starter', 'X'), []);
  assert.ok(APP_TEMPLATES.length > 0);
});

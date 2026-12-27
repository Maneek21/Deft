import assert from 'node:assert/strict';
import test from 'node:test';
import { describeRecordIssue } from '../src/module-issues.js';
import { validateModuleFieldValue, type ModuleFieldV2 } from '../src/modules.js';

const options = (count: number) => Array.from({ length: count }, (_, at) => ({ value: `v${at + 1}`, label: `Choice ${at + 1}` }));
const said = (field: Record<string, unknown>, value: unknown) => {
  const full = { key: 'field_key', label: 'Shown name', required: false, ...field } as unknown as ModuleFieldV2;
  const issue = validateModuleFieldValue(full, value);
  assert.ok(issue, 'the validator refuses the value');
  return describeRecordIssue(full, issue, value);
};

test('a refused value is explained by the field’s label, never by its key or the validator’s words', () => {
  assert.equal(said({ type: 'email' }, 'ola@nowhere'), 'Shown name must be a full email address, like name@example.com. Found "ola@nowhere".');
  assert.equal(said({ type: 'date' }, '31/12/2026'), 'Shown name must be a real date, written like 2026-12-31. Found "31/12/2026".');
  assert.equal(said({ type: 'text' }, 'x'.repeat(10_001)), 'Shown name is too long: 10,001 characters, and 10,000 is the most.');
  assert.equal(said({ type: 'text', required: true }, ''), 'Shown name is required.');
  assert.equal(said({ type: 'multi_select', options: options(2) }, ['v1', 'v1']), 'Shown name has "Choice 1" more than once.');
  assert.equal(said({ type: 'tags' }, ['a', 'a']), 'Shown name has the tag "a" more than once.');
  assert.match(said({ type: 'tags' }, ['y'.repeat(81)]), /has a tag that is too long: .* A tag can have 80 characters\.$/);
  for (const [type, value] of [['url', 'nope'], ['datetime', '2026-12-31'], ['number', 'x'], ['boolean', 'x'], ['member', ['a', 'a']]] as const) {
    const text = said({ type, ...(type === 'member' ? { multiple: true } : {}) }, value);
    assert.match(text, /^Shown name must /);
    assert.doesNotMatch(text, /field_key|finite|ISO|string|array|ID|declared|identifier/);
  }
});

test('a wrong choice is said with the value found and the choices allowed: the first few, then how many more', () => {
  assert.equal(said({ type: 'single_select', options: options(3) }, 'Lost'), 'Shown name can’t be "Lost". Choose from: Choice 1, Choice 2 and Choice 3.');
  assert.equal(said({ type: 'single_select', options: options(18) }, 'Lost'),
    'Shown name can’t be "Lost". Choose from: Choice 1, Choice 2, Choice 3, Choice 4, Choice 5, Choice 6 and 12 more.');
  assert.equal(said({ type: 'multi_select', options: options(1) }, ['v1', 'Lost', 'Gone']), 'Shown name can’t be "Lost", "Gone". Choose from: Choice 1.');
});

test('markup in a value does not reach the text, and reasons without a field are plain', () => {
  assert.doesNotMatch(said({ type: 'email' }, '<img src=x>'), /[<>]/);
  assert.equal(describeRecordIssue(undefined, { code: 'record_too_large', field: null }, undefined), 'This record is too large. Shorten its longest texts.');
  assert.equal(describeRecordIssue(undefined, { code: 'unknown_field', field: 'old' }, 'x'), 'This app has no field called "old".');
});

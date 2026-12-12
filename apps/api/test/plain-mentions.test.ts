/** Who a plain "@name" means (169): one person without doubt, or nobody. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plainMentionIds } from '../src/lib/plain-mentions.js';

const person = (id: string, name: string | null, email = `${id}@example.test`) => ({ id, name, email });
const people = [
  person('u-sam', 'Sam', 'first@example.test'), person('sam-lee', 'Sam Lee'), person('vale', 'Robin Vale'), person('marsh', 'Robin Marsh'),
  person('rosamund', 'Rosamund Grey'), person('jose', 'José Ruiz'), person('anne', 'Anne-Marie Holt'), person('t1', 'Casey Twin'), person('t2', 'Casey Twin'),
  person('u-77', 'Priya Nair', 'pnair@example.test'), person('nameless', null, 'quiet@example.test'),
];
const meant = (text: string) => plainMentionIds(text, people).sort();

test('a full name is exact, whatever its case, and the longest one wins', () => {
  assert.deepEqual(meant('@Sam please look'), ['u-sam']);
  assert.deepEqual(meant('thanks @sam lee!'), ['sam-lee']);
  assert.deepEqual(meant('thanks @Sam   Lee'), ['sam-lee']);
  assert.deepEqual(meant("@Robin Vale's draft"), ['vale']);
  assert.deepEqual(meant('@Sam, @Robin Marsh and @Sam Lee.'), ['marsh', 'sam-lee', 'u-sam']);
});

test('one word of a name counts only when one person has it', () => {
  assert.deepEqual(meant('@Robin can you?'), []);
  assert.deepEqual(meant('@Rosamund.'), ['rosamund']);
  assert.deepEqual(meant('@José'), ['jose']);
  assert.deepEqual(meant('@Anne-Marie'), ['anne']);
  assert.deepEqual(meant('@pnair @quiet'), ['nameless', 'u-77']);
  assert.deepEqual(meant('@Casey Twin'), []);
});

test('a piece of a name, a longer word and an email address mean nobody', () => {
  for (const text of ['@Rosa', '@Samuel', '@Sam-Lee-ish', '@Rob', 'write to me@sam', 'x@sam.example', '@', '@ Sam', '']) assert.deepEqual(meant(text), [], text);
});

test('an id means that person', () => assert.deepEqual(meant('@u-77 done'), ['u-77']));

test('a trailing underscore or combining mark cannot shorten a name to someone else’s', () => {
  const roster = [person('sam', 'Sam'), person('other', 'Sam_ Lee'), person('joe', 'Jose'), person('j', 'José Ruiz')];
  assert.deepEqual(plainMentionIds('@Sam_', roster), ['other']);
  assert.deepEqual(plainMentionIds('@Jose\u0301', roster), ['j']);
  assert.deepEqual(plainMentionIds('@Sam_ @Jose\u0301', [roster[0]!, roster[2]!]), []);
});

test('a very long text is read quickly', () => {
  const many = Array.from({ length: 2_000 }, (_, i) => person(`p${i}`, `Person Number${i}`));
  const started = Date.now();
  plainMentionIds('@Person Number7 '.repeat(50_000), many);
  plainMentionIds('@@@@'.repeat(50_000), many);
  assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
});

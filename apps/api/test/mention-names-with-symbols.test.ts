/** A mention is found whatever characters the name beside it holds (169). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMentions } from '../src/lib/mentions.js';

const ID = '0b9d2f34-8f5e-4d62-9f1c-2f8a6d0c1e11';
const chip = (attributes: string, label: string) => `<p>Hi <span ${attributes}>${label}</span> there</p>`;

test('a composer mention is found when the name holds ">"', () => {
  for (const html of [
    chip(`data-mention-name="Ops > Night shift" data-mention-uuid="${ID}"`, '@Ops &gt; Night shift'),
    chip(`data-mention-uuid="${ID}" data-mention-name="Ops > Night shift"`, '@Ops &gt; Night shift'),
    chip(`class="mention" title='a > b' data-mention-uuid='${ID}'`, '@Ops'),
    chip(`data-mention-name="It's > here" data-mention-uuid=${ID}`, '@x'),
  ]) assert.deepEqual(parseMentions(html).userIds, [ID], html);
});

test('a marker mention is found when the name holds ">" anywhere', () => {
  for (const name of ['Ops > Night shift', '> Night shift', 'Night shift >', '>']) {
    assert.deepEqual(parseMentions(`Hi <@${ID}|${name}> there`).userIds, [ID], name);
  }
});

test('an id that only appears inside another attribute, or in a tag never finished, is not a mention', () => {
  assert.deepEqual(parseMentions(chip(`title='data-mention-uuid="${ID}"'`, 'x')).userIds, []);
  assert.deepEqual(parseMentions(`<span data-mention-uuid="${ID}"`).userIds, []);
  assert.deepEqual(parseMentions('Hi <@|nobody> there').userIds, []);
});

test('hostile markup is read in one pass', () => {
  const started = Date.now();
  for (const piece of ['<span "', '<span data-mention-uuid="', "<span '", '<@a|', '<span ']) parseMentions(piece.repeat(40_000));
  assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
});

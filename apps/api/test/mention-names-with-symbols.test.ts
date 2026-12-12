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

test('an empty marker label cannot borrow a closing bracket from the next marker or tag', () => {
  assert.deepEqual(parseMentions('<@p|>').userIds, []);
  assert.deepEqual(parseMentions('<@p|> <@q|Quinn>').userIds, ['q']);
  assert.deepEqual(parseMentions('<p><@p|></p>').userIds, []);
});

test('a leading ">" belongs to a nonempty label with its own closing bracket', () => {
  assert.deepEqual(parseMentions('<@p|>>').userIds, ['p']);
  assert.deepEqual(parseMentions('<@p|> Pat> <@q|Quinn>').userIds, ['p', 'q']);
});

test('an id that only appears inside another attribute, or in a tag never finished, is not a mention', () => {
  assert.deepEqual(parseMentions(chip(`title='data-mention-uuid="${ID}"'`, 'x')).userIds, []);
  assert.deepEqual(parseMentions(`<span data-mention-uuid="${ID}"`).userIds, []);
  assert.deepEqual(parseMentions('Hi <@|nobody> there').userIds, []);
});

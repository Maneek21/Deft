/**
 * Release 167, #776 review round 2: @here / @all parsing. Made-up people only.
 *
 * Run: pnpm --filter @deft/api exec tsx --test test/chat-broadcast-r2-review-unit.test.ts
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBroadcast, parseMentions } from '../src/lib/mentions.js';

const none = { here: false, all: false };

test('long or deeply nested messages parse in time proportional to their length', () => {
  const size = 40_000;
  const inputs: Array<[string, string]> = [
    ['an unmatched backtick run before a long tail', 'x' + '`'.repeat(size) + 'a'.repeat(size)],
    ['many unmatched backtick runs of rising length', Array.from({ length: 600 }, (_, n) => '`'.repeat(n + 1) + 'a').join(' ')],
    ['deeply nested <code>', '<code>'.repeat(size / 5) + '@all' + '</code>'.repeat(size / 5)],
    ['deeply nested <pre> with no closings', '<pre>'.repeat(size / 3) + '@all'],
    ['many unfinished <code tags', '<code '.repeat(size / 3)],
    ['many legacy tokens with no closing', '<@a|b '.repeat(size / 3)],
    ['many legacy token starts with no bar', '<@ab '.repeat(size / 3)],
    ['many chip spans with no closing tag', '<span data-mention-uuid="u1">@all '.repeat(size / 20)],
    ['many span starts with no ">"', '<span data-mention-uuid=u1 '.repeat(size / 20)],
    ['many lone "<"', '<@<@<a <b '.repeat(size / 5)],
  ];
  for (const [name, input] of inputs) {
    const started = performance.now();
    parseBroadcast(input);
    const took = performance.now() - started;
    assert.ok(took < 1500, `${name}: ${Math.round(took)} ms for ${input.length} characters`);
  }
});

test('a fence inside a list item is code, closed or not', () => {
  for (const text of [
    '- ~~~\n  @all\n  ~~~',
    '- ```\n  @all',
    '* ```js\n  @here\n  ```',
    '1. ~~~\n   @here\n   ~~~',
    '2) ```\n   @all\n   ```',
    '> - ```\n>   @all\n>   ```',
    '- ~~~\r\n  @all\r\n  ~~~',
  ]) assert.deepEqual(parseBroadcast(text), none, JSON.stringify(text));
  assert.deepEqual(parseBroadcast('- ~~~\n  notes\n  ~~~\n@all fire drill'), { here: false, all: true }, 'after the fence closes');
  assert.deepEqual(parseBroadcast('- @here please check'), { here: true, all: false }, 'a list item that is not code');
  assert.deepEqual(parseBroadcast('1. @all read this'), { here: false, all: true }, 'an ordered list item that is not code');
});

test("a native person chip is that person, whatever its label says", () => {
  for (const text of [
    '<span data-deft-ref-kind="person" data-deft-ref-id="person-z">@All</span>',
    '<span data-deft-ref-kind="person" data-deft-ref-id="person-z">@here</span> ok?',
    '<span title="a>b" data-deft-ref-kind="person" data-deft-ref-id="person-z">@channel</span>',
    "<span data-deft-ref-kind='person' data-deft-ref-id='person-z'><span>@all</span></span>",
    '<p>Hi <span data-deft-ref-kind="person" data-deft-ref-id="person-z">@ALL</span></p>',
  ]) assert.deepEqual(parseBroadcast(text), none, text);
  assert.deepEqual(parseBroadcast('<span data-deft-ref-kind="person" data-deft-ref-id="person-z">@Pia</span> and @all'),
    { here: false, all: true }, 'a real @all next to a chip');
});

test('a legacy chip with a ">" inside a quoted attribute is that person', () => {
  for (const text of [
    '<span title="x>y" data-mention-uuid="u1">@all</span>',
    "<span data-label='a>b' data-mention-uuid='u1'>@here</span>",
  ]) assert.deepEqual(parseBroadcast(text), none, text);
  assert.deepEqual(parseBroadcast('<span title="x>y" data-mention-uuid="all">@all</span>'), { here: false, all: true },
    'the broadcast chip itself');
});

test('an unfinished tag hides the rest of a rich-text message; in a markdown message it is text', () => {
  assert.deepEqual(parseBroadcast('<b title="@all'), none, 'a rich-text message');
  // #776 r7: these two are markdown messages. The web renders them as the text 'see <i class="x" @here' and
  // 'note <!-- @all', checked with react-markdown + gfm + sanitize.
  assert.deepEqual(parseBroadcast('see <i class="x" @here'), { here: true, all: false });
  assert.deepEqual(parseBroadcast('note <!-- @all'), { here: false, all: true });
  assert.deepEqual(parseBroadcast('a < b and @all'), { here: false, all: true }, 'a "<" that starts no tag is text');
});

test('person mentions are unchanged next to the new parser', () => {
  const parsed = parseMentions('<@u-pia|Pia> <span data-mention-uuid="u-oren">@Oren</span> @all');
  assert.deepEqual(parsed.userIds.sort(), ['u-oren', 'u-pia']);
  assert.equal(parsed.all, true);
});

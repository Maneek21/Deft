/**
 * Release 167, #776 review round 3: @here / @all parsing reads the message once,
 * in order, and builds the visible text itself. Made-up people only.
 *
 * Run: pnpm --filter @deft/api exec tsx --test test/chat-broadcast-r3-review-unit.test.ts
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBroadcast } from '../src/lib/mentions.js';

const none = { here: false, all: false };
const all = { here: false, all: true };

// Every shape the round 2 review or the round 4 tester flagged, repeated to the size.
const SHAPES: Array<[string, string]> = [
  ['"<"', '<'],
  ['"<a "', '<a '],
  ['"<span "', '<span '],
  ['"<!--"', '<!--'],
  ['backtick runs of mixed length', '`a``b```c````d '],
  ['one long backtick run', '`'],
  ['quoted list fence', '> - ```text\n> @all\n> ```\n'],
  ['"<@x|"', '<@x|'],
  ['legacy label with an unclosed quoted tag', '<@x|<b title="'],
  ['legacy label with a quoted ">"', '<@person-z|<span title="x>y">@all</span>> '],
  ['person chip around a quoted ">"', '<span data-mention-uuid="person-z"><span title="x>y">@all</span></span> '],
  ['quoted ">" in a plain span', `<span title="'x>y'">Pia</span> `],
  ['quoted attribute naming a chip', '<span title=" data-mention-uuid=all " data-mention-uuid="person-z">@Pia</span> '],
  ['"<code><pre>"', '<code><pre>'],
  ['indented code in a list item', '-     @all\n'],
  ['comment between words', 'ops<!-- note -->@all '],
  ['backtick in a comment', '<!-- ` --> @all `tail` '],
  ['fence inside <pre>', '<pre>\n```\n</pre>\n@all\n'],
  ['backtick in an attribute', '<b title="`"> @all '],
  ['ordinary rich text', '<p>Hello <strong>team</strong>, see <code>x</code> @all</p>'],
];

test('every flagged shape costs time in proportion to its length: 100,000 and 1,000,000 characters, under 200 ms each', () => {
  parseBroadcast(SHAPES.map(([, piece]) => piece).join('').repeat(50)); // warm up
  for (const size of [100_000, 1_000_000]) {
    for (const [name, piece] of SHAPES) {
      const input = piece.repeat(Math.ceil(size / piece.length)).slice(0, size);
      const started = performance.now();
      parseBroadcast(input);
      const took = performance.now() - started;
      assert.ok(took < 200, `${name}: ${Math.round(took)} ms for ${size} characters`);
    }
  }
  const scripted = '<script><a title="' + '<a '.repeat(333_000) + '"> </script> @all';
  const started = performance.now();
  assert.deepEqual(parseBroadcast(scripted), all, 'the @all after the script is real');
  assert.ok(performance.now() - started < 200, 'a quoted attribute inside a script');
});

test('indented code inside a list item is code', () => {
  for (const text of ['-     @all', '1.      @here', '*      @channel', '> -     @all']) {
    assert.deepEqual(parseBroadcast(text), none, JSON.stringify(text));
  }
  // An ordinary list item is not code.
  assert.deepEqual(parseBroadcast('- @all'), all);
  assert.deepEqual(parseBroadcast('1.    @all'), all);
});

test('a quoted attribute value never stands in for a chip attribute', () => {
  assert.deepEqual(parseBroadcast('<span title=" data-mention-uuid=all " data-mention-uuid="person-z">@Pia</span>'), none);
  assert.deepEqual(parseBroadcast(`<span title=" data-mention-uuid='all'">Pia</span>`), none);
  // A real person chip still hides its label.
  assert.deepEqual(parseBroadcast('<span data-mention-uuid="person-z">@all</span>'), none);
});

test('doubtful, chosen quiet: a hand-built legacy person token with a tag and a quoted ">" in its label is all that person (the web cuts such a label at the first ">"; no composer writes one, and its sender may broadcast anyway)', () => {
  assert.deepEqual(parseBroadcast('<@person-z|<span title="x>y">@all</span>>'), none);
  assert.deepEqual(parseBroadcast('<@person-z|<b title="x>y">@here</b>> @all'), all);
});

test('a removed comment joins the words on either side, as the message reads', () => {
  assert.deepEqual(parseBroadcast('ops<!-- note -->@all'), none);
  assert.deepEqual(parseBroadcast('ops <!-- note -->@all'), all);
  // Inline tags join words too; block tags and line breaks separate them.
  assert.deepEqual(parseBroadcast('<b>ops</b>@all'), none);
  assert.deepEqual(parseBroadcast('<p>ops</p><p>@all</p>'), all);
  assert.deepEqual(parseBroadcast('ops<br>@all'), all);
});

test('whichever starts first wins: markup before a backtick or fence hides it', () => {
  // #776 r7: the web renders these two as nothing at all (HTML blocks), checked with react-markdown + gfm + sanitize.
  for (const text of ['<!-- ` --> @all `tail`', '<span data-mention-uuid="person-z">\n```\n</span>\n@all']) {
    assert.deepEqual(parseBroadcast(text), { here: false, all: false }, JSON.stringify(text));
  }
  for (const text of [
    '<code>`</code> @all `tail`',
    '<span data-mention-uuid="person-z">`</span> @all `tail`',
    '<b title="`">Pia</b> @all `tail`',
    '<pre>\n```\n</pre>\n@all',
    '<!--\n~~~\n-->\n@all',
  ]) {
    assert.deepEqual(parseBroadcast(text), all, JSON.stringify(text));
  }
  // And code that starts first hides markup inside it.
  assert.deepEqual(parseBroadcast('`<pre>` @all'), all);
  assert.deepEqual(parseBroadcast('`<!--` @all `-->`'), all);
});

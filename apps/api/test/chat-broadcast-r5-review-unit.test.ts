/**
 * Release 167, #776 review round 5: @here / @all count only where the reader
 * sees them as words. Made-up people only.
 *
 * - A plain-text message is shown as markdown: a link shows only its text,
 *   and an image or a link definition shows nothing.
 * - A template inside a template stays hidden to its own end.
 * - An entity is read inside its own piece of text; a comment between its
 *   halves ends it.
 * - Script, style, noscript and template add nothing, not even a gap.
 * - Code shows its characters as one word, so empty code adds nothing.
 *
 * Run: pnpm --filter @deft/api exec tsx --test test/chat-broadcast-r5-review-unit.test.ts
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { measureBroadcastScan } from './fixtures/broadcast-timing.js';
import { parseBroadcast } from '../src/lib/mentions.js';

const none = { here: false, all: false };
const all = { here: false, all: true };
const here = { here: true, all: false };

const CASES: Array<[string, string, typeof none]> = [
  // Finding 1: markdown links, images and definitions in a plain-text message.
  ['a link to @all shows only its text', '[manual](@all)', none],
  ['a link with a title', 'see [the notes](@here "for Rafa")', none],
  ['a link in angle brackets', '[ops](<@all>)', none],
  ['a link whose text holds brackets', '[a [b] c](@all)', none],
  ['an image shows no alt text', '![@all](https://example.test/p.png)', none],
  ['an image inside a link', '[![@all](https://example.test/p.png)](https://example.test)', none],
  ['a link whose text is @all shows @all', '[@all](https://example.test)', all],
  ['a link glued to a word joins it', 'x[@all](https://example.test)', none],
  ['a link and a real @here', '[x](@all) @here', here],
  ['a link definition shows nothing', '[ref]: @all', none],
  ['a link definition after a blank line', 'Notes for Imani\n\n[ref]: @all "x"', none],
  ['a definition cannot break into a paragraph, so it shows', 'Notes for Imani\n[ref]: @all', all],
  ['a reference link shows only its text', 'see [the plan][@all]\n\n[@all]: https://example.test', none],
  ['in a rich-text message the brackets are just text', '<p>[manual](@all)</p>', all],
  ['@**all** is doubtful, chosen quiet', '@**all**', none],
  // Finding 2: nested templates.
  ['a template inside a template', '<template><template>x</template>@all</template>', none],
  ['after both templates close', '<template><template>x</template></template> @all', all],
  // Finding 3: entities per piece of text.
  ['a comment splits an entity', '<p>&#6<!--x-->4;all</p>', none],
  ['a whole entity before a comment', '<p>&#64;<!--x-->all</p>', all],
  // Finding 4: elements never shown add nothing.
  ['a script between words joins them', 'ops<script>x</script>@all', none],
  ['a style between words joins them', '<p>ops<style>p{}</style>@all</p>', none],
  ['separate paragraphs around a script', '<p>ops</p><script>x</script><p>@all</p>', all],
  // Finding 5: code shows its characters.
  ['empty code adds nothing', '<p>@all<code></code></p>', all],
  ['code holding a space', '<p>@all<code> </code>today</p>', all],
  ['code glued after @all', '<p>@all<code>x</code></p>', none],
  ['code glued before @all', '<p><code>a b</code>@all</p>', none],
  ['code ending in a space', '<p><code>a </code>@all</p>', all],
  ['a space written as an entity in code', '<p><code>&#32;</code>@all</p>', all],
  ['a backtick span of one space', '@all` `', all],
  ['a backtick span drops one space each side', '@all` x `', none],
];

for (const [name, content, expected] of CASES) {
  test(`${name}: ${JSON.stringify(content)}`, () => {
    assert.deepEqual(parseBroadcast(content), expected);
  });
}

// The new shapes, repeated to size, alongside every shape the earlier rounds timed.
const SHAPES = ['[', '](', '[a](', '[a](b "', '![x](', '[a]: ', '[a][', '<template>', '<template></template>',
  '<code>a b</code>', '&#6<!---->4;', '<script></script>', '`x` ', '[a [b] c](d) ', '@**all** '];

test('the new shapes cost time in proportion to their length: 1,000,000 characters with bounded growth', () => {
  parseBroadcast(SHAPES.join('').repeat(50)); // warm up
  for (const shape of [...SHAPES, SHAPES.join('')]) {
    const content = shape.repeat(Math.ceil(1_000_000 / shape.length));
    const { took, pass } = measureBroadcastScan(content);
    assert.ok(pass, `${JSON.stringify(shape)} took ${took.toFixed(1)} ms at 1 MB`);
  }
});

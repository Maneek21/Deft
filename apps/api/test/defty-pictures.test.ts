/**
 * A picture from another site in a text Defty writes is stored as an ordinary link (src/lib/defty-pictures.ts).
 *
 * Run: pnpm --filter @deft/api test test/defty-pictures.test.ts
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { picturesAsLinks } from '../src/lib/defty-pictures.js';
import { env } from '../src/lib/env.js';

const same = (text: string, before?: string) => assert.equal(picturesAsLinks(text, before), text);
const CAT = '![a cat](https://pics.test/1.png)', LINK = '[\\[Image\\] a cat](https://pics.test/1.png)';

test('a picture is a link with its description, or with the name of the site', () => {
  assert.equal(picturesAsLinks(`See ${CAT}.`), `See ${LINK}.`);
  assert.equal(picturesAsLinks('![](https://www.pics.test/1.png "Title")'), '[\\[Image\\] pics.test](https://www.pics.test/1.png)');
  assert.equal(picturesAsLinks('![a *cat*]( <https://pics.test/a b.png> )'), '[\\[Image\\] a *cat*](https://pics.test/a%20b.png)');
  assert.equal(picturesAsLinks('![x](//pics.test/1.png) ![y](/\\pics.test/2.png)'), '[\\[Image\\] x](https://pics.test/1.png) [\\[Image\\] y](https://pics.test/2.png)');
});

test('a picture by reference is a link too', () => {
  const definition = '\n\n[r]: https://pics.test/1.png';
  for (const written of ['![r]', '![r][]', '![r][R]']) assert.equal(picturesAsLinks(written + definition), `[\\[Image\\] r](https://pics.test/1.png)${definition}`);
  same('![r]\n\nNo such name.');
});

test('in a heading, a list, a quote, a table and a footnote', () => {
  for (const [start, end] of [['# ', ''], ['- one\n  - ', ''], ['> a\n> ', ''], ['| A |\n| --- |\n| ', ' |'], ['See[^1]\n\n[^1]: Note\n\n    ', '']]) {
    assert.equal(picturesAsLinks(start + CAT + end), start + LINK + end);
  }
  assert.equal(picturesAsLinks('> ![a\n> cat](https://pics.test/1.png)'), `> ${LINK}`);
});

test('a picture inside a link leaves its words in that link, and one in a description its own', () => {
  assert.equal(picturesAsLinks(`[${CAT}](https://pages.test/)`), '[\\[Image\\] a cat](https://pages.test/)');
  assert.equal(picturesAsLinks('![one ![two](https://pics.test/2.png)](https://pics.test/1.png)'), '[\\[Image\\] one two](https://pics.test/1.png)');
  // The sign before it does not make it a picture again.
  assert.equal(picturesAsLinks(`!${CAT}`), `\\!${LINK}`);
});

test('HTML', () => {
  assert.equal(picturesAsLinks('<p>See <img class="x" src="https://pics.test/1.png?a=1&amp;b=2" alt="a &quot;cat&quot;"></p>'),
    '<p>See <a href="https://pics.test/1.png?a=1&amp;b=2">[Image] a &quot;cat&quot;</a></p>');
  assert.equal(picturesAsLinks('<p><a href="https://pages.test/"><img src=https://pics.test/1.png></a></p>'), '<p><a href="https://pages.test/">[Image] pics.test</a></p>');
  assert.equal(picturesAsLinks('See <IMG SRC=\'https://pics.test/1.png\' alt="a cat"/> here'), `See ${LINK} here`);
});

test('text inside code stays as written', () => {
  for (const text of [`\`${CAT}\``, `\`\`\`md\n${CAT}\n\`\`\``, `    ${CAT}`, `- a\n\n  ~~~\n  ${CAT}\n  ~~~`,
    '`<img src="https://pics.test/1.png">`', '<pre><code><img src="https://pics.test/1.png"></code></pre>', '\\![a cat](https://pics.test/1.png)']) same(text);
  assert.equal(picturesAsLinks(`\`${CAT}\` ${CAT}\r\n`), `\`${CAT}\` ${LINK}\r\n`);
});

test('pictures of this Deft stay, and addresses that ask no site', () => {
  same(`![a](/api/files/1) ![b](${env.NEXT_PUBLIC_APP_URL}/b.png) ![c](${env.NEXT_PUBLIC_API_URL}/api/files/2) ![d](data:image/png;base64,AAAA) ![e](blob:https://pics.test/1) ![](<>)`);
  same('<p><img src="/api/files/1"><img src="data:image/png;base64,AAAA"><img alt="x"></p>');
  same('Nothing here!');
});

test('a picture whose address was one on the page before stays a picture', () => {
  same(`More.\n\n${CAT}`, `<p><img src="https://pics.test/1.png"></p>`);
  same('![other words][r]\n\n[r]: https://pics.test/1.png', CAT);
  assert.equal(picturesAsLinks(`${CAT} ![new](https://pics.test/2.png)`, CAT), `${CAT} [\\[Image\\] new](https://pics.test/2.png)`);
  // A link to it, or its text in code, was no picture.
  for (const before of [LINK, `\`${CAT}\``]) assert.equal(picturesAsLinks(CAT, before), LINK);
});

test('a long text is read in time that grows with its length', () => {
  const started = performance.now();
  for (const text of [`${CAT}\n`.repeat(5_000), '!['.repeat(40_000) + '](https://pics.test/1.png)'.repeat(4_000), '<div><img src="https://pics.test/1.png">'.repeat(4_000), `[${CAT}](/y)`.repeat(4_000)]) picturesAsLinks(text);
  assert.ok(performance.now() - started < 5_000);
});

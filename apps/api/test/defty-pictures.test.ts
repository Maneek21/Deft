/**
 * A picture from another site in a text Defty writes is stored as an ordinary link (src/lib/defty-pictures.ts).
 *
 * Run: pnpm --filter @deft/api test test/defty-pictures.test.ts
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_READ_LENGTH, picturesAsLinks } from '../src/lib/defty-pictures.js';
import { env } from '../src/lib/env.js';

const same = (text: string, before?: string) => assert.equal(picturesAsLinks(text, before), text);
const CAT = '![a cat](https://pics.test/1.png)', LINK = '[\\[Image\\] a cat](https://pics.test/1.png)';

test('a picture is a link with its description, or with the name of the site', () => {
  assert.equal(picturesAsLinks(`See ${CAT}.`), `See ${LINK}.`);
  assert.equal(picturesAsLinks('![](https://www.pics.test/1.png "Title")'), '[\\[Image\\] pics.test](https://www.pics.test/1.png)');
  assert.equal(picturesAsLinks('![a *cat*]( <https://pics.test/a b.png> )'), '[\\[Image\\] a cat](https://pics.test/a%20b.png)');
  assert.equal(picturesAsLinks('![x](//pics.test/1.png) ![y](/\\pics.test/2.png)'), '[\\[Image\\] x](http://pics.test/1.png) [\\[Image\\] y](http://pics.test/2.png)');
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

test('HTML is text on the page and stays as written', () => {
  for (const text of ['<p>See <img src="https://pics.test/1.png" alt="a cat"></p>', 'See <IMG SRC=\'https://pics.test/1.png\'/> here', `<div>\n${CAT}\n</div>`]) same(text);
  assert.equal(picturesAsLinks(`<img src="https://pics.test/1.png"> ${CAT}`), `<img src="https://pics.test/1.png"> ${LINK}`);
});

test('a description that names another site is followed by the site of the link', () => {
  assert.equal(picturesAsLinks('![see bank.test](https://pics.test/1.png)'), '[\\[Image\\] see bank.test (pics.test)](https://pics.test/1.png)');
  assert.equal(picturesAsLinks('![from pics.test](https://www.pics.test/1.png)'), '[\\[Image\\] from pics.test](https://www.pics.test/1.png)');
  assert.equal(picturesAsLinks('[![bank.test](https://pics.test/1.png)](/y)'), '[\\[Image\\] bank.test (pics.test)](/y)');
});

test('the name of a site cannot end the link', () => {
  // A long address is cut at its start, and a bracket was left over: it closed the sign before it.
  const long = '![see bank.test](https://[2001:db8:1111:2222:3333:4444:5555:6666]/1.png)';
  const words = '\\[Image\\] see bank.test (…:1111:2222:3333:4444:5555:6666\\])';
  assert.equal(picturesAsLinks(long), `[${words}](<https://[2001:db8:1111:2222:3333:4444:5555:6666]/1.png>)`);
  assert.equal(picturesAsLinks(`![ [ ${long} ](https://pics.test/2.png)`), `![ [ ${words} ](https://pics.test/2.png)`);
  assert.equal(picturesAsLinks(`![ [ [${long}](/y) ](https://pics.test/2.png)`), `![ [ [${words}](/y) ](https://pics.test/2.png)`);
  assert.equal(picturesAsLinks('![bank.test](https://a`b.pics.test/1.png)'), '[\\[Image\\] bank.test (a&#96;b.pics.test)](https://a%60b.pics.test/1.png)');
});

test('every other character stays, whatever it is', () => {
  const signs = Array.from({ length: 0xf900 - 0xe000 }, (_, i) => String.fromCharCode(0xe000 + i)).join('');
  // Two halves, and all of them: that is longer than what is read.
  for (const some of [signs.slice(0, 3_200), signs.slice(3_200), signs]) assert.equal(picturesAsLinks(`${some} ${CAT}`), `${some} ${LINK}`);
  assert.equal(picturesAsLinks(`\uFEFF${CAT} a\r\nb\n\tc\r${CAT}  \r\n`), `\uFEFF${LINK} a\r\nb\n\tc\r${LINK}  \r\n`);
});

test('a name with a tag in it, and footnotes that are indented or in a quote or a list', () => {
  assert.equal(picturesAsLinks('![a cat][<img/]\n\n[<img/]: https://pics.test/1.png'), `${LINK}\n\n[<img/]: https://pics.test/1.png`);
  for (const start of ['   [^1]: ', '> [^1]: ', '- [^1]: ', '> - [^1]: Note\n>\n>       ']) {
    assert.equal(picturesAsLinks(`See[^1]\n\n${start}${CAT}`), `See[^1]\n\n${start}${LINK}`);
  }
});

test('text inside code stays as written', () => {
  for (const text of [`\`${CAT}\``, `\`\`\`md\n${CAT}\n\`\`\``, `    ${CAT}`, `- a\n\n  ~~~\n  ${CAT}\n  ~~~`,
    '\\![a cat](https://pics.test/1.png)']) same(text);
  assert.equal(picturesAsLinks(`\`${CAT}\` ${CAT}\r\n`), `\`${CAT}\` ${LINK}\r\n`);
});

test('pictures of this Deft stay, and addresses that ask no site', () => {
  same(`![a](/api/files/1) ![b](${env.NEXT_PUBLIC_APP_URL}/b.png) ![c](${env.NEXT_PUBLIC_API_URL}/api/files/2) ![d](data:image/png;base64,AAAA) ![e](blob:https://pics.test/1) ![](<>)`);
  // The whole origin counts, not only the host.
  const app = new URL(env.NEXT_PUBLIC_APP_URL!), other = `${app.protocol === 'https:' ? 'http:' : 'https:'}//${app.host}/b.png`;
  assert.equal(picturesAsLinks(`![b](${other})`), `[\\[Image\\] b](${other})`);
  same('Nothing here!');
});

test('a picture whose address was one on the page before stays a picture', () => {
  same(`More.\n\n${CAT}`, `Before. ${CAT}`);
  same('![other words][r]\n\n[r]: https://pics.test/1.png', CAT);
  assert.equal(picturesAsLinks(`${CAT} ![new](https://pics.test/2.png)`, CAT), `${CAT} [\\[Image\\] new](https://pics.test/2.png)`);
  // A link to it, or its text in code, was no picture.
  for (const before of [LINK, `\`${CAT}\``, '<img src="https://pics.test/1.png">']) assert.equal(picturesAsLinks(CAT, before), LINK);
});

test('in a text that is too long to be read, the pictures of this Deft and of the page before stay, and a new one is a link', () => {
  const words = 'word '.repeat(MAX_READ_LENGTH / 5);
  assert.equal(picturesAsLinks(`${CAT}${words.slice(CAT.length)}`), `${LINK}${words.slice(CAT.length)}`);
  const page = `${words}\n\n![a plan](/api/files/1) ![](${env.NEXT_PUBLIC_API_URL}/api/files/2 "Title")\n\n![a chart](https://pics.test/chart.png?a=1&b=2)`;
  same(page, page);
  same(`${page}\n\nMore.`, page);
  assert.equal(picturesAsLinks(`${page}\n\n${CAT}`, page), `${page}\n\n${LINK}`);
  // The page before was short.
  assert.equal(picturesAsLinks(`${words}${CAT} ![new](https://pics.test/2.png)`, CAT), `${words}${CAT} [\\[Image\\] new](https://pics.test/2.png)`);
  same(`${words}<img src="https://pics.test/1.png"> [a](https://pics.test/)`);
});

test('in a text that is too long to be read, only the signs are left of a picture that is not written the plain way', () => {
  const words = 'word '.repeat(MAX_READ_LENGTH / 5);
  assert.equal(picturesAsLinks(`${words}\\${CAT} !${CAT}\r\n`), `${words}\\${LINK} \\!${LINK}\r\n`);
  for (const [text, stored] of [
    ['![a cat][r]\n\n[r]: https://pics.test/1.png', '!\\[a cat][r]\n\n[r]: https://pics.test/1.png'],
    ['![a [b]](https://pics.test/1.png)', '!\\[a [b]](https://pics.test/1.png)'],
    ['![a](https&#58;//pics.test/1.png)', '!\\[a](https&#58;//pics.test/1.png)'],
    ['![a ![b](/own.png)](https://pics.test/1.png)', '!\\[a ![b](/own.png)](https://pics.test/1.png)'],
  ] as const) assert.equal(picturesAsLinks(`${words}${text}`), `${words}${stored}`);
});

test('a long page is read like a short one', () => {
  const words = 'All **quick** teams met on _Monday_; [the plan](https://pages.test/plan) has `v2`.\n'.repeat(5);
  const parts = ['![a plan][p]\n\n[p]: https://pics.test/p.png', '![a](/api/files/a(1).png)', '![[v2] a](/api/files/1)', '```rust\n#![allow(unused)]\n```', `~~~md\n${CAT}\n~~~`,
    '- one\n  - two\n\n1. three', '| a | b |\n| - | - |\n| c | d |'];
  const page = Array.from({ length: 60 }, () => [words, ...parts].join('\n\n')).join('\n\n');
  assert.ok(page.length > 20_000 && page.length < MAX_READ_LENGTH);
  // Code and tables with thousands of signs are no work for the reader.
  const many = `\`\`\`tsx\n${'<div className="a_b">[x]</div>\n'.repeat(400)}\`\`\`\n\n| a | b |\n| - | - |\n${'| [x](/y) | *c* |\n'.repeat(400)}\n${'- [x](/y)\n'.repeat(400)}`;
  same(`First.\n\n${many}\n${parts.join('\n\n')}`, `${many}\n${parts.join('\n\n')}`);
  same(`First.\n\n${page}`, page);
  assert.equal(picturesAsLinks(`${CAT}\n\n${page}\n\n![a [b]](https://pics.test/2.png)`, page), `${LINK}\n\n${page}\n\n[\\[Image\\] a \\[b\\]](https://pics.test/2.png)`);
});

test('a text that is too long to be read stays as it was up to the first change', () => {
  const words = 'word '.repeat(MAX_READ_LENGTH / 5);
  const parts = ['![a plan][p]\n\n[p]: https://pics.test/p.png', '![a](/api/files/a(1).png)', '![[v2] a](/api/files/1)', '![a](</api/files/a b.png>)', "![a](/api/files/1 't')",
    '```rust\n#![allow(unused)]\n```', `~~~md\n${CAT}\n~~~`];
  for (const line of ['\n\n', '\r\n\r\n', '\n \t\n', '\r\r', '\n\n\n']) {
    const page = [words, ...parts].join(line);
    for (const end of ['', '\n', line]) same(`${page}${line}More.`, page + end);
    same(page, `${page}${line}More.`);
    assert.equal(picturesAsLinks(`${page}${line}![new](https://pics.test/2.png)`, page), `${page}${line}[\\[Image\\] new](https://pics.test/2.png)`);
    assert.equal(picturesAsLinks(`${words}${line}![a](https://pics.test/a(1).png)${line}New.${line}![b](/b(1).png)`, `${words}${line}![a](https://pics.test/a(1).png)${line}![b](/b(1).png)`),
      `${words}${line}![a](https://pics.test/a(1).png)${line}New.${line}!\\[b](/b(1).png)`);
  }
  // One end of a line is no empty line, and neither is one inside a quote.
  for (const line of ['\n', '\r\n', '\r', '\n>\n']) {
    assert.equal(picturesAsLinks(`${words}\n\n![a${line}](https://pics.test/2.png)`, `${words}\n\n![a`), `${words}\n\n!\\[a${line}](https://pics.test/2.png)`);
  }
  // A new address for a name that had none, and a name that had another one.
  assert.equal(picturesAsLinks(`${words}\n\n![a][b]\n\n[b]: https://pics.test/2.png`, `${words}\n\n![a][b]`), `${words}\n\n!\\[a][b]\n\n[b]: https://pics.test/2.png`);
  assert.equal(picturesAsLinks(`${words}\n\n![a][b]\n\n[b]: https://pics.test/2.png`, `${words}\n\n![a][b]\n\n[b]: /own.png\n\n[b]: https://pics.test/2.png`), `${words}\n\n!\\[a][b]\n\n[b]: https://pics.test/2.png`);
  // The page before was too long, and what is left of it is not.
  same('![a](https://pics.test/a(1).png)\n\nMore.', `![a](https://pics.test/a(1).png)\n\n${words}`);
});

test('text on the page before that is no picture does not let one out', () => {
  const words = 'word '.repeat(MAX_READ_LENGTH / 5);
  for (const [start, end] of [['`', '`'], ['```\n\n', '\n\n```'], ['~~~\n', '\n~~~'], ['<!--\n', '\n-->'], ['<a title="', '">'], ['[a](/b "', '")'], ['    ', '']]) {
    for (const page of ['Before.\n\n', `${words}\n\n`]) {
      const before = `${page}${start}${CAT}${end}`;
      same(before, before);
      assert.equal(picturesAsLinks(`${page}${CAT}`, before), `${page}${LINK}`, before.slice(-60));
      assert.equal(picturesAsLinks(CAT, before), LINK, before.slice(-60));
    }
  }
  for (const page of ['', `${words}\n\n`]) for (const end of ['\u00A0', '\f', '\uFEFF']) {
    assert.equal(picturesAsLinks(`${page}~~~\n~~~\n\n${CAT}`, `${page}~~~\n~~~${end}\n\n${CAT}`), `${page}~~~\n~~~\n\n${LINK}`);
  }
  // A line with only a no-break space is no empty line: it ends the list, and the code in it.
  for (const page of ['', `${words}\n\n`]) assert.equal(picturesAsLinks(`${page}- \`\`\`\n\u00A0\n\n  ${CAT}`, `${page}- \`\`\`\n\n  ${CAT}`), `${page}- \`\`\`\n\u00A0\n\n  ${LINK}`);
});

test('no text takes long', () => {
  for (const part of [`${CAT}\n`, '![](/a)', '![](//a)', '![a](b', '![a](&', '![a](b "', '![', '[', '<img ', '*', '`', '> ', '- 1. ', '> - ', '- ', `${'- '.repeat(19)}a\n`, `${'> 1. '.repeat(9)}a\n`, '\n', '\n ', '![a](b\n\n', '[a]:\n\n', ']', '*a_', 'a|b\n-|-\n', `${'|a'.repeat(4_000)}|\n${'|-'.repeat(4_000)}|\n`, '[^a]: b\n', `[${CAT}](/y)`]) {
    for (const length of [4_000, MAX_READ_LENGTH, 500_000]) {
      const text = `${CAT}\n\n${part.repeat(length / part.length)}`.slice(0, length), started = performance.now();
      picturesAsLinks(text, `a${text}`);
      assert.ok(performance.now() - started < 3_000, `${part} ${length}`);
    }
  }
});

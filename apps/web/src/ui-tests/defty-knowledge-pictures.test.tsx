// What Defty stores on a Knowledge page, drawn as the page draws it, asks no other site for a picture.
import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { picturesAsLinks } from '../../../api/src/lib/defty-pictures.js';
import { NativeMentionMarkdown } from '../components/native-mention-markdown';

const markup = (content: string) => renderToStaticMarkup(<NativeMentionMarkdown content={content} />);
const pictures = (content: string) => [...markup(content).matchAll(/<img\b[^>]*?\ssrc="([^"]*)"/g)].map(([, address]) => address!);
const P = '![a cat](https://pics.test/1.png)', R = '\n\n[r]: https://pics.test/1.png';

const outside = (content: string) => pictures(content).filter((address) => /^(https?:)?\/\//i.test(address));

/** Each draws a picture of another site as it is written. */
const WAYS = [
  P, '![](https://pics.test/1.png)', '![a](<https://pics.test/1.png>)', '![a](https://pics.test/1.png "Title")', "![a](https://pics.test/1.png 'Title')", '![a](\n  https://pics.test/1.png\n  (Title))',
  '![a](//pics.test/1.png)', '![a](http://pics.test:8080/1.png)', '![a](https://user:word@pics.test/1.png)', '![a](https&#58;//pics.test/1.png)', '![a](https\\://pics.test/1.png)',
  '![a](https://pics.test/a(1).png)', '![a](https://pics.test/1.png?a=1&amp;b=2)', '![a](https://bücher.test/1.png)', '![a](https://pics.test/a|b.png)', '![a](https://pics.test/`1`.png)',
  `![r]${R}`, `![r][]${R}`, `![a][r]${R}`, `![a][R]${R}`, '![a][<img/]\n\n[<img/]: https://pics.test/1.png', '> ![r]\n\n- [r]: <https://pics.test/1.png>', `![r]${R}\n[r]: /own.png`,
  '![a [b] c](https://pics.test/1.png)', '![a ![b](/own.png)](https://pics.test/1.png)', '![a *b* `c` \\] d](https://pics.test/1.png)', '![a\nb](https://pics.test/1.png)',
  `!${P}`, `\\!${P}`, `\\\\${P}`, `[${P}](https://pages.test/)`, `[${P}][r]${R}`, `**${P}**`, `~~_${P}_~~`, `# ${P}`, `${P}\n===`, `- [ ] ${P}`, `1. a\n   > ${P}`, `> > ${P}`, `| a |\n| - |\n| ${P} |`, `a | b\n-|-\n\\| | ${P}`,
  `See[^1]\n\n[^1]: ${P}`, `See[^1]\n\n   [^1]: ${P}`, `See[^1]\n\n> [^1]: ${P}`, `See[^1]\n\n- [^1]: ${P}`, `See[^1]\n\n[^1]: Note\n\n    ${P}`,
  `<b>${P}</b>`, `<div>\n\n${P}\n\n</div>`, `\`a ${P}`, `\uFEFF${P}`, `a\r\n${P}\r\n`, `${P}${P}`,
];

test('no way to write a picture of another site leaves one, also in a text that is not read', () => {
  assert.ok(WAYS.length >= 30);
  // With 20 quotes in each other a text is not read.
  const deep = `${'> '.repeat(20)}a`;
  for (const text of WAYS) {
    assert.ok(outside(text).length > 0, `drawn as written: ${text}`);
    assert.deepEqual(pictures(picturesAsLinks(text)), [], text);
    assert.deepEqual(outside(picturesAsLinks(`${text}\n\n${deep}`)), [], `not read: ${text}`);
  }
});

test('a picture of this Deft is drawn beside the link', () => {
  const text = picturesAsLinks(`![own](/own.png) ${P}`);
  assert.deepEqual(pictures(text), ['/own.png']);
  assert.match(markup(text), /<a href="https:\/\/pics\.test\/1\.png">\[Image\] a cat<\/a>/);
});

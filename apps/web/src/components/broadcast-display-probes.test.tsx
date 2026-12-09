// What a markdown message shows, through the web's own renderer. The API's broadcast reader
// (apps/api/src/lib/broadcast-text.ts) counts @here, @all and @channel only where the reader sees
// them; these probes, from #776's blind tester, pin the display it follows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { NativeMentionMarkdown } from './native-mention-markdown';

const probes: [string, string][] = [
  ['\\` @here \\`', '` @here `'],
  ['\\![@all](/plain)', '!@all'],
  ['\\[label](/@here)', '[label](/@here)'],
  ['@he**re**', '@here'],
  ['@chan*nel*', '@channel'],
  ['**x**@all', 'x@all'],
  ['@here**x**', '@herex'],
  ['[plain](/a(b(c))/@all)', 'plain'],
  ['![@all][pic]\n\n[pic]: /plain', ''],
  ['![@here][]\n\n[@here]: /plain', ''],
  ['![@all]\n\n[@all]: /plain', ''],
  ['[pic]: /plain\n  "@all"', ''],
  ['&commat;here', '@here'],
  ['&#X40;all', '@all'],
  ['&eacute;@all', '\u00e9@all'],
  ['Paragraph\n    @here', 'Paragraph\n@here'],
];

// This relies on React escaping < > & " ' in text and in attribute values: in its output a raw
// '<' always opens a tag, the first raw '>' after it closes that tag, and every '&' starts one of
// these five escapes.
const reactEscapes = new Map([
  ['&amp;', '&'],
  ['&lt;', '<'],
  ['&gt;', '>'],
  ['&quot;', '"'],
  ['&#x27;', "'"],
]);

/** The text a reader sees in React's static markup, read once from left to right. */
function shownText(html: string): string {
  let text = '';
  let i = 0;
  while (i < html.length) {
    const char = html[i]!;
    if (char === '<') {
      const close = html.indexOf('>', i + 1);
      assert.ok(close >= 0, `a tag never closes at ${i} in ${html}`);
      i = close + 1;
    } else if (char === '&') {
      const end = html.indexOf(';', i + 1);
      const decoded = end < 0 ? undefined : reactEscapes.get(html.slice(i, end + 1));
      assert.ok(decoded !== undefined, `not one of React's escapes at ${i} in ${html}`);
      text += decoded;
      i = end + 1;
    } else {
      text += char;
      i++;
    }
  }
  return text;
}

for (const [input, visible] of probes) {
  test(`a markdown message shows ${JSON.stringify(visible)} for ${JSON.stringify(input)}`, () => {
    const html = renderToStaticMarkup(<NativeMentionMarkdown content={input} />);
    assert.equal(shownText(html).trim(), visible, html);
  });
}

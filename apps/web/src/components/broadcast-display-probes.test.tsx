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

for (const [input, visible] of probes) {
  test(`a markdown message shows ${JSON.stringify(visible)} for ${JSON.stringify(input)}`, () => {
    const html = renderToStaticMarkup(<NativeMentionMarkdown content={input} />);
    const text = html.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#x27;/g, "'").trim();
    assert.equal(text, visible, html);
  });
}

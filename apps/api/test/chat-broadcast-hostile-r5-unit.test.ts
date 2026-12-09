import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { parseBroadcast } from '../src/lib/mentions.js';

type Flags = { here: boolean; all: boolean };
const quiet: Flags = { here: false, all: false };
const here: Flags = { here: true, all: false };
const all: Flags = { here: false, all: true };
const both: Flags = { here: true, all: true };
type Case = [string, string, Flags, string];
// Independent rendering expectations, written without reading other broadcast tests.
const cases: Case[] = [
  ['empty', '', quiet, 'No visible words.'],
  ['plain both', 'Hello @here and @channel.', both, 'Standalone words; channel aliases all.'],
  ['punctuation', '(@all), [@here]!', both, 'Punctuation delimits the words.'],
  ['email', 'ops@here.com ops@all.test', quiet, 'Addresses do not broadcast.'],
  ['unicode prefix letter', '\u03bb@here', quiet, 'Letters glue words.'],
  ['unicode suffix digit', '@all\u0664', quiet, 'Unicode digits glue words.'],
  ['unicode suffix mark', '@here\u0301', quiet, 'Combining marks glue words.'],
  ['unicode prefix mark', '\u0301@all', quiet, 'Combining marks glue words.'],
  ['emoji separator', '\u{1f680}@here\u{1f680}', here, 'Emoji are neither letters, digits nor marks.'],
  ['nbsp boundaries', '\u00a0@all\u00a0', all, 'Nonbreaking spaces separate words.'],
  ['CRLF words', 'Hello\r\n@here\r\n@all', both, 'Line endings separate words.'],
  ['inline code', '`@here @all`', quiet, 'Backtick code is excluded.'],
  ['multitick code', '``one ` @all ` two``', quiet, 'Matching longer backtick runs delimit code.'],
  ['unclosed backtick', 'Say ` @here', here, 'An unmatched backtick stays literal.'],
  ['fence CRLF', '```text\r\n@here\r\n```\r\n@all', all, 'Fenced code is excluded; following text is visible.'],
  ['tilde fence', '~~~~\n@all\n~~~~', quiet, 'Tilde fences are code.'],
  ['indented code', '    @here', quiet, 'Four-space indented code is excluded.'],
  ['tab code', '\t@all', quiet, 'A tab at line start is code indentation.'],
  ['quoted fence', '> ```\n> @here\n> ```', quiet, 'Fenced code inside a quote is excluded.'],
  ['list fence', '- ```\n  @all\n  ```', quiet, 'Fenced code inside a list is excluded.'],
  ['inline code adjacency', 'x`z`@all', quiet, 'The rendered word has a letter prefix.'],
  ['escaped backticks', '\\` @here \\`', here, 'Markdown escapes make the backticks literal, leaving a visible word.'],
  ['escaped image marker', '\\![@all](/plain)', all, 'Escaped ! is text followed by a link with visible @all label.'],
  ['escaped link brackets', '\\[label](/@here)', here, 'Escaped opening bracket prevents a link; /@here is visible.'],
  ['formatting splits handle', '@he**re**', quiet, 'Ruled quiet (single text run): strong splits the handle into two text runs, as the web chip sees it.'],
  ['formatting splits alias', '@chan*nel*', quiet, 'Ruled quiet (single text run): emphasis splits the handle into two text runs, as the web chip sees it.'],
  ['formatting glues prefix', '**x**@all', quiet, 'Rendered strong x is glued to @all.'],
  ['formatting glues suffix', '@here**x**', quiet, 'Rendered strong x is glued to @here.'],
  ['chosen doubtful all', '@**all**', quiet, 'Explicit chosen exception stays quiet.'],
  ['formatted whole word', '**@here**', here, 'The whole standalone word is strong.'],
  ['link text', 'See [@here](/plain)', here, 'Only link label is visible.'],
  ['link destination', '[plain](/@all)', quiet, 'Link destination is hidden.'],
  ['link title', '[plain](/plain "@here")', quiet, 'Link title is hidden.'],
  ['nested link destination', '[plain](/a(b(c))/@all)', quiet, 'CommonMark balanced parentheses belong to the hidden destination.'],
  ['image inline', '![@all](/plain "@here")', quiet, 'Image alt and destination show no text per requirement.'],
  ['image reference', '![@all][pic]\n\n[pic]: /plain', quiet, 'Reference images show no text.'],
  ['image collapsed reference', '![@here][]\n\n[@here]: /plain', quiet, 'Collapsed reference images show no text.'],
  ['image shortcut reference', '![@all]\n\n[@all]: /plain', quiet, 'Shortcut reference images show no text.'],
  ['image nested label', '[![@here](/plain)](/outer)', quiet, 'An image inside a link still shows no text.'],
  ['reference hidden identifier', '[plain][@all]\n\n[@all]: /plain', quiet, 'Resolved reference identifier and definition are hidden.'],
  ['definition', '[@all]: /plain "@here"', quiet, 'A standalone link definition shows no text.'],
  ['multiline definition title', '[pic]: /plain\n  "@all"', quiet, 'A definition may continue its hidden title on the next line.'],
  ['numeric entities markdown', '&#64;here and @a&#108;l', both, 'Entities render as their represented characters.'],
  ['named at markdown', '&commat;here', here, 'The named commat entity renders @.'],
  ['uppercase hex markdown', '&#X40;all', all, 'Uppercase X numeric entities render @.'],
  ['entity letter prefix', '&eacute;@all', quiet, 'The decoded letter glues to the handle.'],
  ['entity mark suffix', '@here&acute;', here, 'Spacing acute is a symbol, so the word remains standalone.'],
  ['entity combining suffix', '@all&#x301;', quiet, 'Decoded combining mark glues to the handle.'],
  ['double entity', '&amp;#64;here', quiet, 'Entities are decoded once, leaving literal &#64;here.'],
  ['rich backticks literal', '<p>` @here `</p>', here, 'Rich HTML does not interpret markdown backtick code.'],
  ['rich fence literal', '<p>\n```\n@all\n```\n</p>', all, 'Rich HTML shows markdown fence characters literally.'],
  ['rich indentation literal', '<p>\n    @here\n</p>', here, 'Rich HTML whitespace does not create markdown code.'],
  ['rich code', '<p><code>@here</code> <pre>@all</pre></p>', quiet, 'HTML code and pre contents never broadcast.'],
  ['rich inline joins', '<p>@he<strong>re</strong></p>', here, 'Inline HTML formatting joins visible letters.'],
  ['rich prefix joins', '<p>x<em></em>@all</p>', quiet, 'Inline tags do not split words.'],
  ['rich block break', '<p>x</p><p>@all</p>', all, 'Paragraph boundaries separate words.'],
  ['rich comment joins', '<p>x<!-- hidden -->@here</p>', quiet, 'Comments add no separator.'],
  ['rich comment hidden', '<p><!-- @all -->plain</p>', quiet, 'Comment content is invisible.'],
  ['rich omitted elements', '<p><script>@here</script><style>@all</style><noscript>@here</noscript><template>@all</template></p>', quiet, 'Sanitized omitted elements show no content.'],
  ['rich nested templates', '<p><template><template>@here</template>@all</template></p>', quiet, 'Nested template contents are omitted.'],
  ['rich unfinished attribute', '<p>plain <span title="@all', quiet, 'Unfinished tag content is excluded.'],
  ['rich attribute only', '<p title="@here"><img alt="@all" src="/plain"></p>', quiet, 'Attributes are not visible words.'],
  ['rich numeric entities', '<p>&#64;here @a&#108;l</p>', both, 'HTML entities decode to visible handles.'],
  ['rich named at', '<p>&commat;all</p>', all, 'HTML commat renders @.'],
  ['rich numeric without semicolon', '<p>&#64here</p>', here, 'HTML numeric references permit a missing semicolon.'],
  ['rich uppercase hex', '<p>&#X40;here</p>', here, 'HTML uppercase X references decode.'],
  ['legacy here', '<@here|Nearby>', here, 'Legacy broadcast token explicitly broadcasts.'],
  ['legacy all', '<@all|Everyone>', all, 'Legacy broadcast token explicitly broadcasts.'],
  ['person legacy label', '<@person-vela|@all @here>', quiet, 'Person token labels do not broadcast.'],
  ['person legacy nested markup', '<@person-vela|<b>@all</b>>', quiet, 'Person token labels remain excluded even with markup.'],
  ['broadcast chip', '<p><span data-mention-uuid="here">Nearby</span></p>', here, 'A broadcast chip explicitly broadcasts.'],
  ['broadcast chip all', '<p><span data-mention-uuid=all>Everyone</span></p>', all, 'Unquoted broadcast chip attributes are valid HTML.'],
  ['person chip', '<p><span data-mention-uuid="person-vela">@here @all</span></p>', quiet, 'Person chips cannot broadcast through labels.'],
  ['person nested chip', '<p><span data-mention-uuid="person-vela"><span>@here</span>@all</span></p>', quiet, 'All nested content belongs to the person chip.'],
  ['quoted fake attribute', '<p><span title="data-mention-uuid=all">plain</span></p>', quiet, 'A quoted attribute value is not a real chip attribute.'],
  ['duplicate chip attribute', '<p><span data-mention-uuid="person-vela" data-mention-uuid="all">@here</span></p>', quiet, 'HTML uses the first duplicate attribute.'],
  ['encoded chip identifier', '<p><span data-mention-uuid="&#104;ere">Nearby</span></p>', here, 'HTML attribute values decode entities; this is a here chip.'],
  ['markdown lazy continuation', 'Paragraph\n    @here', here, 'Indented lines cannot interrupt an existing paragraph with a code block.'],
];
for (const [name, input, expected, rule] of cases) {
  test(`r5 ${name}`, () => {
    const actual = parseBroadcast(input);
    assert.deepEqual(actual, expected, JSON.stringify({ input, actual, expected, rule }));
  });
}

const fit = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
const shapes: [string, (n: number) => string][] = [
  ['plain', n => 'z'.repeat(n)],
  ['short lines', n => fit('z\n', n)],
  ['backtick runs', n => fit('`z``z```z ', n)],
  ['nested spans', n => '<p>' + '<span>'.repeat(Math.floor((n - 7) / 13)) + '</span>'.repeat(Math.floor((n - 7) / 13)) + '</p>'],
  ['unclosed links', n => fit('[z', n - 2) + ']('],
  ['entities', n => fit('&#64;here ', n)],
  ['legacy fragments', n => fit('<@z|<b title="', n)],
  ['links', n => fit('[z](/plain) ', n)],
];
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
test('r5 timing shapes 100k versus 1M', t => {
  const rows: { shape: string; smallMs: number; largeMs: number; growth: number; relativeToPlain: number }[] = [];
  for (const [shape, make] of shapes) {
    const small = make(100_000), large = make(1_000_000);
    parseBroadcast(small);
    const measure = (input: string) => {
      const times: number[] = [];
      for (let k = 0; k < 3; k++) {
        const start = performance.now();
        parseBroadcast(input);
        times.push(performance.now() - start);
      }
      return median(times);
    };
    const smallMs = measure(small), largeMs = measure(large);
    rows.push({ shape, smallMs, largeMs, growth: largeMs / smallMs, relativeToPlain: 0 });
  }
  for (const row of rows) {
    row.relativeToPlain = row.largeMs / rows[0]!.largeMs;
    t.diagnostic(JSON.stringify(row));
  }
  // Loaded host: preserve figures without treating its absolute time as CI time.
  // More than 25x growth for 10x input is a strong superlinear signal.
  assert.ok(rows.every(row => row.growth < 25), 'A shape grew over 25x when length grew 10x; inspect timing diagnostics.');
});


test('r5 markdown rendering oracle', async t => {
  const webRequire = createRequire(new URL('../../web/package.json', import.meta.url));
  const load = async (name: string) => import(pathToFileURL(webRequire.resolve(name)).href);
  const React = await load('react');
  const { renderToStaticMarkup } = await load('react-dom/server');
  const { default: Markdown } = await load('react-markdown');
  const { default: gfm } = await load('remark-gfm');
  const { default: sanitize, defaultSchema } = await load('rehype-sanitize');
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
    const html = renderToStaticMarkup(React.createElement(Markdown, {
      remarkPlugins: [gfm], rehypePlugins: [[sanitize, defaultSchema]], children: input,
    }));
    assert.equal(html.replace(/<[^>]*>/g, '').trim(), visible, JSON.stringify({ input, html, visible }));
  }
  t.diagnostic(`Verified ${probes.length} display expectations against installed react-markdown + remark-gfm + rehype-sanitize.`);
});

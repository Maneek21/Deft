// Review round 6 of #776 (Sol) and the blind tester's round-1 file: a broadcast counts only
// where the reader sees it. Each markdown case below was rendered with the web client's own
// react-markdown + remark-gfm + rehype-sanitize before it was written down.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { parseBroadcast } from '../src/lib/mentions.js';

const N = { here: false, all: false };
const A = { here: false, all: true };
const H = { here: true, all: false };
const B = String.fromCharCode(92); // a backslash
const open = (n: number) => '('.repeat(n);
const close = (n: number) => ')'.repeat(n);

const cases: [string, string, { here: boolean; all: boolean }][] = [
  // Sol r6 finding 2: emphasis marks are not characters. The reader sees the words they join.
  ['bold before glues', '**x**@all', N],
  ['bold after glues', '@all**x**', N],
  ['bold handle glued to a word', '**@all**ison', N],
  ['emphasis inside emphasis glues', '*a **b** c*@all', N],
  ['underscore emphasis glues', '_x_@all', N],
  ['strikethrough glues', '~~x~~@all', N],
  ['single tilde strikethrough glues', '~x~@all', N],
  ['three tildes are plain text', 'a ~~~x~~~@all', A],
  ['an unmatched mark stays a character', '*a**@all', A],
  ['the leftover mark of a longer run stays', '**a*@all', N],
  ['intraword underscores are plain text', 'x_@all_', N],
  ['a bold handle on its own', '**@here**', H],
  ['emphasis around a whole handle', '*@all*', A],
  // The single-text-run rule (orchestrator ruling): a handle split by formatting is quiet.
  ['single run: bold tail', '@**all**', N],
  ['single run: bold half', '@he**re**', N],
  ['single run: emphasis half', '@chan*nel*', N],
  ['single run: a tag inside the handle', '@he<b>re</b>', N],
  // Sol r6 finding 3: an image shows no text, whatever kind of reference it is.
  ['full reference image', '![@all][ref]\n\n[ref]: /image.png', N],
  ['collapsed reference image', '![@all][]\n\n[@all]: /image.png', N],
  ['shortcut reference image', '![@all]\n\n[@all]: /image.png', N],
  ['image around a link', '![[@all](/u)](/v)', N],
  // Sol r6 finding 4: nested parentheses in a destination, to the parser's own depth of 32.
  ['nested destination', '[manual](@all(a(b)))', N],
  ['32 levels is still a link', '[x](@all' + open(32) + close(32) + ')', N],
  ['33 levels is plain text', '[x](@all' + open(33) + close(33) + ')', A],
  ['an escaped parenthesis in a destination', '[x](/u' + B + ')@all)', N],
  // Sol r6 finding 5: a definition may continue on the next line.
  ['destination on the next line', '[x]:\n  @all', N],
  ['title on the next line', '[x]: /url\n  "@all"', N],
  ['a reference title shows nothing', '[foo]\n\n[foo]: /u "@all"', N],
  ['junk after a title makes it text', '[x]: /u "t" junk\n@all', A],
  ['a definition with no destination is text', '[x]:\n\n@all', A],
  // Sol r6 finding 6: a definition inside code defines nothing.
  ['definition inside a fence', '[x][@all]\n\n```\n[@all]: /url\n```', A],
  // Sol r6 finding 7 and tester 22-24: an escaped mark is a plain character.
  ['escaped link opener', B + '[manual](@all)', A],
  ['escaped emphasis marks', B + '*@all' + B + '*', A],
  ['escaped image mark', B + '![@all](/plain)', A],
  ['escaped backtick then code', B + '``@all`', N],
  ['backslash inside code is literal', '`a' + B + '`@all`', A],
  ['escaped entity', B + '&#64;all', N],
  ['escaped bracket inside link text', '[a' + B + ']b](/u) @all', A],
  // Links: the text shows, nothing else does. A link inside a link wins.
  ['link inside link text', '[[@all](/u)](/v)', A],
  ['link inside longer text', '[a [@all](/u) b](/v)', A],
  ['undefined full reference is text', '[@all][missing]', A],
  ['undefined shortcut is text', '[@all]', A],
  ['angle destination', '[x](<@all>)', N],
  ['title', '[x](/u "@all")', N],
  ['title on the next line of a link', '[x](/u\n"@all")', N],
  // Sol r6 finding 8: a fence ends with its quote or list item.
  ['fence in a quote ends with the quote', '> ```\n> hidden\n\n@all', A],
  ['fence in a list ends with the item', '- ```\n  hidden\n\n@all', A],
  ['fence later in a list item', '- a\n\n  ```\n  @all\n  ```', N],
  ['lazy quote line', '> a\n@all', A],
  // Sol r6 finding 9: indented lines cannot interrupt a paragraph.
  ['indented line continues a paragraph', 'hello\n    @all', A],
  // Sol r6 finding 10: code shows its own characters at its edges.
  ['code after the handle', '@all`!`', A],
  ['code before the handle', '`!`@all', A],
  ['code letter glues', 'x`z`@all', N],
  ['rich code after the handle', '<p>@all<code>!</code></p>', A],
  ['rich code letter glues', '<p><code>z</code>@all</p>', N],
  ['rich code cannot complete a handle', '<p><code> @</code>all</p>', N],
  // Sol r6 finding 11 and tester 77: a chip id is read as the browser reads it.
  ['decimal chip id', '<p><span data-mention-uuid="&#97;ll">Everyone</span></p>', A],
  ['hex chip id', '<p><span data-mention-uuid="&#x68;ere">Nearby</span></p>', H],
  ['legacy name before a letter in an id stays text', '<p><span data-mention-uuid="&ampall">@here</span></p>', N],
  // Tester 44-46 and 64-66: markdown and HTML read entities differently.
  ['markdown needs the semicolon', '&#64all', N],
  ['rich does not', '<p>&#64all</p>', A],
  ['markdown named needs the semicolon', '&eacute@all', N],
  ['rich legacy name without a semicolon', '<p>&eacute@all</p>', N],
  ['rich legacy name stops at its own end', '<p>&notit;@all</p>', A],
  ['rich C1 reference is the windows-1252 letter', '<p>&#138;@all</p>', N],
  ['markdown C1 reference is a replacement character', '&#138;@all', A],
  ['rich numeric out of range', '<p>&#x110000;@all</p>', A],
  // Raw HTML inside a markdown message.
  ['an HTML block shows nothing', 'Hi\n\n<div>@all</div>', N],
  ['an HTML block may interrupt a paragraph', 'Hi\n<div>\n@all\n</div>', N],
  ['inline tags drop, their text shows', 'x <b>@all</b> y', A],
  ['an unfinished tag in markdown is text', 'plain <span title="@all', A],
  ['a line break tag separates', 'x<br>@all', A],
  ['other inline tags join', 'x<p>@all', N],
  // Block structure.
  ['setext heading', 'Setext\n---\n@all', A],
  ['ATX heading', '# x #\n@all', A],
  ['thematic break', '* * *\n@all', A],
  ['ordered list', '1. a\n2. @all', A],
  ['an ordered list not at 1 cannot interrupt', 'a\n2. @all', A],
  ['empty list item', '- @all\n-\n  x', A],
];

for (const [name, input, expected] of cases) {
  test(`r7 ${name}`, () => {
    assert.deepEqual(parseBroadcast(input), expected, JSON.stringify(input));
  });
}

// Every shape from rounds 5 and 6, and the new markdown ones: 1,000,000 characters under 100 ms each.
const SHAPES = ['[', '](', '[a](', '[a](b "', '![x](', '[a]: ', '[a][', '<template>', '<template></template>',
  '<code>a b</code>', '&#6<!---->4;', '<script></script>', '`x` ', '[a [b] c](d) ', '@**all** ',
  '*a', '**a', '_a', '~a', '~~a', '*a_', '[a', '![a', '[a][b]', B + '*', '&#64;', '<b>', '- ', '> ', '- a\n',
  '`', '``', B + '`', '\n\n', '[x]: /u\n', 'a\n', '<a ', '<!--', '<script>', ']', '[x](<', 'x\n    y\n', '```\n',
  '<div>\n', '1. ', '# a\n', '&eacute', '[x](/u "', '- - - - - - - - - - a\n\n\n\n\n\n\n\n\n\n', '> > > > a\nb\n',
  '<p>&#64here</p>', '<p><span data-mention-uuid="&#97;ll">x</span></p>', '<code>!</code>', '[x](' + open(32),
  '*a*@', '<@x|', '\\', '&'];

test('every shape costs time in proportion to its length: 1,000,000 characters under 100 ms each', () => {
  const inputs: [string, string][] = SHAPES.map((shape) => [JSON.stringify(shape), shape.repeat(Math.ceil(1_000_000 / shape.length))]);
  inputs.push(['all shapes in turn', SHAPES.join('').repeat(Math.ceil(1_000_000 / SHAPES.join('').length))]);
  inputs.push(['"[x](" + spaces + "!"', '[x](' + ' '.repeat(1_000_000) + '!']);
  inputs.push(['"[x](<" + text', '[x](<' + 'a'.repeat(1_000_000)]);
  inputs.push(['a definition label', '[' + 'a'.repeat(1_000_000)]);
  inputs.push(['nested lists then blank lines', '- '.repeat(250_000) + 'a' + '\n'.repeat(500_000)]);
  for (const [, content] of inputs.slice(0, 5)) parseBroadcast(content); // warm up
  for (const [name, content] of inputs) {
    const started = performance.now();
    parseBroadcast(content);
    const took = performance.now() - started;
    assert.ok(took < 100, `${name} took ${took.toFixed(1)} ms at 1 MB`);
  }
});

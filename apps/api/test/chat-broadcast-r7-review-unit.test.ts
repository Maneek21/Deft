// Review round 6 of #776 (Sol) and the blind tester's round-1 file: a broadcast counts only
// where the reader sees it. Each markdown case below was rendered with the web client's own
// react-markdown + remark-gfm + rehype-sanitize before it was written down.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isRichText } from '../src/lib/broadcast-text.js';
import { measureBroadcastScan } from './fixtures/broadcast-timing.js';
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

// A paragraph that holds no handle, reference or chip is not read word by word, but the blocks around it still are:
// fences, HTML blocks, indented code and containers span blank lines. Each checked with react-markdown + gfm + sanitize.
const blockCases: [string, string, { here: boolean; all: boolean }][] = [
  ['a fence spans blank lines', '```\n\nhello\n\n@all\n```', N],
  ['a tilde fence ends, then a paragraph', '~~~\nhello\n\n@here\n~~~\n\n@all', A],
  ['a comment spans blank lines', '<!--\n\nhello\n\n@all\n-->', N],
  ['pre spans blank lines', '<pre>\n\nx\n\n@all\n</pre>', N],
  ['script spans blank lines', '<script>\n\nhello\n\n@all\n</script>', N],
  ['style ends, then a paragraph', '<style>\n\nhello\n\n@here\n</style>\n\n@all', A],
  ['textarea spans blank lines', '<textarea>\n\nx\n\n@all\n</textarea>', N],
  ['a processing instruction spans blank lines', '<?php\n\nhello\n\n@all\n?>', N],
  ['a declaration spans blank lines', '<!X\n\nhello\n\n@all\n>', N],
  ['CDATA spans blank lines', '<![CDATA[\n\nhello\n\n@all\n]]>', N],
  ['indented code spans blank lines', '    code\n\n    @all', N],
  ['a fence ends with its quote', '> ```\n> x\n\n@all', A],
  ['a fence in a list item spans blank lines', '- ```\n\n  hello\n\n  @all\n  ```', N],
  ['a fence ends with its list item, then a skipped paragraph, then a broadcast', '- ```\n  x\n\nhello\n\n@all', A],
  ['a quote keeps its paragraphs', '> hello\n>\n> @all', A],
];
cases.push(...blockCases);

// Review round 7 (Sol): tags, comments and tables as the web reads them. Each markdown case was checked with
// react-markdown + gfm + sanitize; each rich-text case follows the browser's comment rules.
const r8Cases: [string, string, { here: boolean; all: boolean }][] = [
  // A markdown tag is raw HTML only when it is a whole, valid tag; otherwise the web shows it as text.
  ['a colon is not part of a tag name', 'text <a:@here>', H],
  ['a bang with a space is not a declaration', 'text <! @here>', H],
  ['an unquoted value stops at a slash', 'text <a b=c/d> @here', H],
  ['a quoted value needs a space after it', "text <a b='x'c> @here", H],
  ['an empty value is not a tag', 'text <a b=> @here', H],
  ['a slash inside a tag name is text', 'text <a/b> @here', H],
  ['a space before the closing slash is text', 'text <a / > @here', H],
  ['a whole tag hides only itself', 'text <a b="x" c> @here', H],
  ['a tag may wrap a line', 'text <a\nb> @here', H],
  ['a declaration hides only itself', 'a <!A x> @all', A],
  ['a declaration needs a letter', 'a <!1 x> @all', A],
  ['an unclosed processing instruction is text', 'a <?p @all', A],
  ['a processing instruction hides only itself', 'a <?p x?> @all', A],
  ['CDATA hides only itself', 'a <![CDATA[ x ]]> @all', A],
  ['lower-case cdata is text', 'a <![cdata[ x ]]> @all', A],
  // Markdown inline comments (micromark): only --> ends one; <!--> and <!---> start one; an unclosed one is text.
  ['an empty comment <!--> is still open', 'a <!--> @all', A],
  ['an empty comment <!---> is still open', 'a <!---> @all', A],
  ['--!> does not end an inline comment, so an unclosed one is text', 'a <!-- x --!> @all', A],
  ['--!> does not end an inline comment', 'a <!-- x --!> @all -->', N],
  // CommonMark HTML block type 2 ends only at "-->", so "--!>" leaves the whole line hidden.
  // The web renders this as nothing, checked with react-markdown + gfm + sanitize.
  ['<!-- x --!> @all', '<!-- x --!> @all', N],
  // Rich text: a browser comment ends at --> or --!>, and <!--> and <!---> are empty comments.
  ['a rich comment ends at --!>', '<p><!-- x --!> @all</p>', A],
  ['a rich <!--> is an empty comment', '<p><!--> @all</p>', A],
  ['a rich <!---> is an empty comment', '<p><!---> @all</p>', A],
  ['a rich comment without an end hides the rest', '<p><!-- x @all</p>', N],
  // GFM tables: cells split at every unescaped pipe, and cells past the header's count are dropped.
  ['a cell past the header is dropped', '| x |\n| - |\n| a | @here |', N],
  ['a pipe splits a cell even inside code', '| x | y |\n| - | - |\n| `a| @here` | b |', H],
  ['a header cell is shown', '| @here |\n| - |', H],
  ['a row without pipes is a row', '| x |\n| - |\n@here', H],
  ['a table can interrupt a paragraph', 'a\n| x |\n| - |\n| @here |', H],
  ['a blank line ends the table', '| x |\n| - |\n\n@here', H],
  ['indented code ends the table', '| x |\n| - |\n    @here', N],
  ['a lazy row ends a quoted table', '> | x |\n> | - |\n| @here |', H],
  ['a delimiter row must match the header', '| x | y |\n| - |\n| @here |', H],
  ['a setext underline is not a table', 'x\n-\n@here', H],
  ['a colon makes a delimiter row', 'x\n:-\n@here', H],
  ['a delimiter that starts a list is a list', 'x | y\n- | -\n@here | z', H],
  ['a delimiter cell has no inner space', '| x |\n| -- :|\n@here', H],
  ['an escaped pipe stays in its cell', '| x \\| @here |\n| - |', H],
  ['an escaped pipe in a body cell', '|x|\n|-|\n|a\\|@here|', H],
  ['emphasis does not cross a cell', '| x |\n| - |\n| *a | b* @here |', N],
  ['inline HTML in a row', '| x |\n| - |\n<span> @here', H],
  ['an HTML block ends the table', '| x |\n| - |\n<span>\n@here', N],
  // A legacy token's id is decoded the way the web decodes it.
  ['a rich legacy id holds an entity', '<p><@&#104;ere|Nearby></p>', H],
  ['a markdown legacy id holds an entity', '<@&#104;ere|Nearby>', H],
  // Link titles: an unclosed title is text, and a closed one hides only itself.
  ['an unclosed title is text', '[](/ (xxxx @here', H],
  ['a closed title', '[a](/u (t)) @here', H],
  ['a title without its link end', '[a](/u (t) @here', H],
];
cases.push(...r8Cases);

// Review round 8 (Sol). Each case was checked with react-markdown + gfm + sanitize.
const r9Cases: [string, string, { here: boolean; all: boolean }][] = [
  // micromark takes the first character of an unquoted attribute value as it is, "/" included.
  ['an unquoted value may start with a slash', 'a <a b=/@here>', N],
  ['a value of one slash', 'a <a b=/> @here', H],
  ['a value of two slashes', 'a <a b=//> @here', H],
  ['a value that starts with a slash and ends at one', 'a <a b=/x/> @here', H],
  ['a slash value then a space before the slash is text', 'a <a b=/x / > @here', H],
  ['an unclosed slash value is text', 'a <a b=/@here', H],
  ['a slash value after a space', 'a <a b= /@here>', N],
  // A handle before code is judged on code's first two characters: "-", or "." and a letter.
  ['code starting with a dot and a letter glues', '@all`.x!`', N],
  ['code of a dot and a letter glues', '@all`.x`', N],
  ['a dot and a mark glue', '@here`.́x`', N],
  ['code of one dot does not glue', '@all`.`', A],
  ['a dot then punctuation does not glue', '@all`.!`', A],
  ['a dot then a space does not glue', '@all`. x`', A],
  ['a code line break reads as a space', '@all`\n.x`', A],
  ['double-backtick code glues the same way', '@all``.x``', N],
  ['code is a run of its own', '@`all`', N],
  ['a handle split across code is quiet', '@`al`l', N],
];
cases.push(...r9Cases);

// Round 10: what the web shows next to code, checked with react-markdown, remark-gfm and rehype-sanitize.
const r10Cases: [string, string, { here: boolean; all: boolean }][] = [
  // A letter outside the basic plane after the dot still glues: code is never cut inside a letter.
  ['a dot and an astral letter glue in long code', '@all`.\u{10400}xyz!`', N],
  ['a dot and an astral letter glue in short code', '@all`.\u{10400}`', N],
  ['a dot and a math letter glue', '@all`.\u{1D400}abcdef`', N],
  ['code ending in an astral letter glues after', '`xyzabc.\u{10400}`@all', N],
  ['code ending in an emoji does not glue', '`xyzabc \u{1F332}`@all', A],
  // A tab in content stays a tab: code ending in a tab keeps the space it starts with.
  ['code with a space and a closing tab keeps the space', '@all` .x\t`', A],
  ['code with an opening tab keeps it', '@all`\t.x `', A],
  ['code ending in a tab does not glue after', '` .x\t`@all', A],
  ['a handle then a space then code with tabs', '@all `\t.x\t`', A],
  ['a tab between words', 'x\t@all', A],
  // Tabs that set indentation still widen.
  ['a leading tab is indented code', '\t@all', N],
  ['a tab after a quote mark', '>\t@all', A],
  ['a tab after a bullet', '-\t@all', A],
  ['a tab after a number', '1.\t@here', H],
  ['a heading with a tab before its closing hashes', '# @all\t#', A],
  ['a fence closed with a trailing tab', '```\t\n@all\n```\t\n@here', H],
  ['a table whose rows end in tabs', '| a | b |\t\n| - | - |\t\n| @all | x |', A],
  ['a break followed by a tab', '- - -\t\n@here', H],
];
cases.push(...r10Cases);

// Round 11: block corners, each checked with react-markdown, remark-gfm and rehype-sanitize.
const r11Cases: [string, string, { here: boolean; all: boolean }][] = [
  // Under link definitions alone a setext underline is text: there is no heading text to underline.
  ['a dash under a definition is text, and the tab line continues it', '[x]: /u\n-\n\t@all', A],
  ['an equals line under a definition is text', '[x]: /u\n=\n@all', A],
  ['three dashes under a definition are a break', '[x]: /u\n---\n@all', A],
  ['a definition with its title on the next line, then a dash', '[x]: /u\n"t"\n-\n@here', H],
  // A lazy line opens a list item as a fresh line would.
  ['an empty item after a quote ends it; the definition title is hidden', '> a\n-\t\n[x]:\t/u\t"@all"', N],
  ['an item starting at 2 after a quote', '> a\n2. @here', H],
  ['an item after a quote', '> a\n- @here', H],
  // A lazy line with any other tag opens an HTML block inside the quote or item; the next lazy line ends it.
  ['a lazy tag line, then indented code', '> a\n<a\t>\n\t@all', N],
  ['a lazy tag line, then a paragraph outside the quote', '> a\n<a>\n@all', A],
  ['a lazy tag line, then a quoted line inside the block', '> a\n<a>\n> @all', N],
  ['a lazy tag line in a list item, then a paragraph', '- a\n<a>\n@all', A],
  // An HTML block that may interrupt a paragraph opens outside, and runs to a blank line.
  ['a lazy div line holds the next line', '> a\n<div>\n@all', N],
  ['a lazy div line holds a quoted line too', '> a\n<div>\n> @all', N],
  ['a lazy div line after a list item', '- a\n<div>\n@all', N],
  ['a lazy comment line', '> a\n<!-- x\n@all', N],
  // A table header line that opens an HTML block is that block, through to a blank line.
  ['a tag header line is an HTML block', 'a\n<a\t>\n|-|\n[x]:\t/@all', N],
  ['a tag header line holds the next row', 'a\n<a>\n|-|\n@all', N],
  ['a blank line ends that block', 'a\n<a>\n|-|\n\n@here', H],
];
cases.push(...r11Cases);

// Round 12, each checked with react-markdown, remark-gfm and rehype-sanitize.
const r12Cases: [string, string, { here: boolean; all: boolean }][] = [
  // An item that opens empty may start with one blank line only: a second one ends it.
  ['an empty lazy item ends at a blank line; then indented code', '> a\n-\n\n    @all', N],
  ['an empty item ends at a blank line; then indented code', '-\n\n    @all', N],
  ['an empty item ends at a blank line; then a paragraph', '-\n\n  @here', H],
  ['an empty item holds the next line when it is indented', '-\n  @here', H],
  ['an empty item, a blank line, then a new item', '-\n\n- @here', H],
  ['an empty second item ends at a blank line', '- a\n-\n\n    @all', N],
  ['an empty numbered item ends at a blank line', '1.\n\n     @all', N],
  ['an empty inner item ends; its parent holds indented code', '- -\n\n      @all', N],
  ['a quote in an item is content: the item holds the next line', '- >\n\n    @all', A],
  ['an inner empty item under an item that got content', '-\n  -\n\n      @all', N],
  // A line indented four columns or more continues the paragraph: it cannot head a table.
  ['an indented tag line stays inline in the paragraph', 'a\n    <a>\n|-|\n@all', A],
  ['an indented cell line stays text', 'a\n    b|c\n|-|-|\n@here', H],
  ['a tag line indented three is an HTML block', 'a\n   <a>\n|-|\n@all', N],
  ['a cell line indented three heads a table', 'a\n   b|c\n|-|-|\n@here', H],
];
cases.push(...r12Cases);

// Round 13: a line that meets an open paragraph interrupts it throughout, even inside a quote it opens.
const r13Cases: [string, string, { here: boolean; all: boolean }][] = [
  ['an empty item in a new quote under a paragraph is text', 'a\n> -\n    @all', A],
  ['an item numbered 2 in a new quote is text, then a table header', 'a\n> 2)\n> |-|\n      @all', N],
  ['an item with text in a new quote', 'a\n> - @here', H],
  ['an item numbered 1 in a new quote', 'a\n> 1. @here', H],
  ['an item numbered 2 in a new quote stays text', 'a\n> 2. @here', H],
  ['an empty inner item under a paragraph is text', 'a\n- -\n    @all', A],
  ['an inner item numbered 2 under a paragraph is text', 'a\n- 2. @here', H],
  ['two new quotes, then an empty item, under a paragraph', 'a\n> > -\n      @all', A],
  ['a paragraph in a quote, a nested quote, then an empty item', '> a\n> > -\n>       @all', A],
  ['after a blank line the empty item opens; then indented code', 'a\n\n> -\n    @all', N],
  ['after a heading the empty item opens; then indented code', '# h\n> -\n    @all', N],
  ['a quote in an item under its paragraph, then an empty item', '- a\n  > -\n      @all', A],
];
cases.push(...r13Cases);

for (const [name, input, expected] of cases) {
  test(`r7 ${name}`, () => {
    assert.deepEqual(parseBroadcast(input), expected, JSON.stringify(input));
  });
}

// The server must read a message as rich text exactly when the web does. The web's two renderers each hold the rule
// inline, so the test reads it from their source and runs it beside the server's on the same inputs.
test('the rich-text rule is the web client\'s own', () => {
  const inputs = ['<p>@all</p>', '<b>x</b>', '</p>', '<i class="x">', '<P>x</P>', '<a\thref="x">', '<a\n>', '<pre>x</pre>',
    '<pre><code>@all</code></pre>', '<span>x</span>', '<div>@all</div>', '<!-- x -->', '<@u|x>', 'x <p>y</p>', '<x <b>',
    '<br/>', '<1>', '< p>', '', '<', '<p', '<code>a</code><b>', '@all <p>', '<\u212A>', '<pre>\n<p>\n</pre>'];
  for (const file of ['space-chat.tsx', 'thread-panel.tsx']) {
    const source = readFileSync(new URL(`../../web/src/components/${file}`, import.meta.url), 'utf8');
    const found = /const isHtml = (\w+)\.startsWith\('<'\) && \/(.+?)\/([a-z]*)\.test\(\1\);/.exec(source);
    assert.ok(found, `${file} still decides rich text in one line the test can read`);
    const pattern = new RegExp(found[2]!, found[3]);
    const web = (text: string) => text.startsWith('<') && pattern.test(text);
    for (const input of inputs) assert.equal(isRichText(input), web(input), `${file}: ${JSON.stringify(input)}`);
  }
  for (const file of ['forwarded-answer.ts', 'pinned-content.ts']) {
    const source = readFileSync(new URL(`../../web/src/lib/${file}`, import.meta.url), 'utf8');
    const found = /(\w+)\.startsWith\('<'\) && \/(.+?)\/([a-z]*)\.test\(\1\)/.exec(source);
    assert.ok(found, `${file} still decides rich text in one line the test can read`);
    const pattern = new RegExp(found[2]!, found[3]);
    const web = (text: string) => text.startsWith('<') && pattern.test(text);
    for (const input of inputs) assert.equal(isRichText(input), web(input), `${file}: ${JSON.stringify(input)}`);
  }
});

test('top-level pre code blocks keep @all and @here quiet while paragraph broadcasts still notify', () => {
  assert.deepEqual(parseBroadcast('<pre><code>@all</code></pre>'), { here: false, all: false });
  assert.deepEqual(parseBroadcast('<pre><code>@here</code></pre>'), { here: false, all: false });
  assert.deepEqual(parseBroadcast('<p>@all</p>'), { here: false, all: true });
  assert.deepEqual(parseBroadcast('<p>@here</p>'), { here: true, all: false });
});

// Every shape from rounds 5 and 6, and the new markdown ones: 1,000,000 characters with bounded growth.
const SHAPES = ['[', '](', '[a](', '[a](b "', '![x](', '[a]: ', '[a][', '<template>', '<template></template>',
  '<code>a b</code>', '&#6<!---->4;', '<script></script>', '`x` ', '[a [b] c](d) ', '@**all** ',
  '*a', '**a', '_a', '~a', '~~a', '*a_', '[a', '![a', '[a][b]', B + '*', '&#64;', '<b>', '- ', '> ', '- a\n',
  '`', '``', B + '`', '\n\n', '[x]: /u\n', 'a\n', '<a ', '<!--', '<script>', ']', '[x](<', 'x\n    y\n', '```\n',
  '<div>\n', '1. ', '# a\n', '&eacute', '[x](/u "', '- - - - - - - - - - a\n\n\n\n\n\n\n\n\n\n', '> > > > a\nb\n',
  '<p>&#64here</p>', '<p><span data-mention-uuid="&#97;ll">x</span></p>', '<code>!</code>', '[x](' + open(32),
  '*a*@', '<@x|', '\\', '&',
  // Round 8: titles, half tags, declarations, instructions, CDATA, comments and table rows.
  '[](/ (', 'a <b c="', 'a <!A ', 'a <?x ', 'a <![CDATA[ ', 'a <!-- x --!> ', '<p><!-- x --!>', '| a | b |\n',
  '| x |\n| - |\n',
  // Round 9: slash attribute values and code that starts with a dot.
  'a <a b=/', '`.x` ',
  // The stack's review: web addresses (a handle inside one is part of it).
  'https://a/', 'www.a/', 'a.b:', 'ab://x ', '<https://a/'];

test('every shape costs time in proportion to its length: 1,000,000 characters with bounded growth', () => {
  const inputs: [string, string][] = SHAPES.map((shape) => [JSON.stringify(shape), shape.repeat(Math.ceil(1_000_000 / shape.length))]);
  inputs.push(['all shapes in turn', SHAPES.join('').repeat(Math.ceil(1_000_000 / SHAPES.join('').length))]);
  inputs.push(['"[x](" + spaces + "!"', '[x](' + ' '.repeat(1_000_000) + '!']);
  inputs.push(['"[x](<" + text', '[x](<' + 'a'.repeat(1_000_000)]);
  inputs.push(['a definition label', '[' + 'a'.repeat(1_000_000)]);
  inputs.push(['nested lists then blank lines', '- '.repeat(250_000) + 'a' + '\n'.repeat(500_000)]);
  inputs.push(['unclosed titles then a handle', '[](/ ('.repeat(166_665) + 'xxxx @here']);
  inputs.push(['a table with a wide header', '| a '.repeat(250_000) + '|\n' + '| - '.repeat(250_000) + '|\n' + '| @all |\n']);
  // A paragraph without a handle, a reference or a chip is skipped, so each shape is timed again with one in it.
  const withHandle: [string, string][] = SHAPES.map((shape) => [JSON.stringify(shape + '@all '), (shape + '@all ').repeat(Math.ceil(1_000_000 / (shape.length + 5)))]);
  withHandle.push(...inputs.slice(SHAPES.length).map(([name, content]): [string, string] => [`"@all " + ${name}`, '@all ' + content]));
  inputs.push(...withHandle);
  for (const [, content] of inputs.slice(0, 5)) parseBroadcast(content); // warm up
  const slow: string[] = [];
  const timings: [number, string][] = [];
  for (const [name, content] of inputs) {
    const { took, pass } = measureBroadcastScan(content);
    timings.push([took, name]);
    if (!pass) slow.push(`${name} took ${took.toFixed(1)} ms at 1 MB`);
  }
  // Every time in the log, slowest first, so a run shows how close each shape is to the limit.
  timings.sort((a, b) => b[0] - a[0]);
  console.log(timings.map(([took, name]) => `${took.toFixed(1).padStart(7)} ms  ${name}`).join('\n'));
  assert.deepEqual(slow, []);
});

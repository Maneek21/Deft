// Blind hostile tests, renderer-probed outside the repository with the web dependencies.
// Markdown web fields are renderToStaticMarkup snapshots of ReactMarkdown + remark-gfm
// + rehype-sanitize(defaultSchema); note describes reader-visible content and exceptions.
// No web imports or computed imports belong in this API test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { parseBroadcast } from '../src/lib/mentions.js';

const cases = [
  {
    "name": "lazy quote continuation",
    "input": "> intro\n@all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Quoted intro and @all.",
    "mode": "markdown",
    "web": "<blockquote>\n<p>intro\n@all</p>\n</blockquote>"
  },
  {
    "name": "quote fenced code",
    "input": "> ```\n> @all\n> ```",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Code containing @all.",
    "mode": "markdown",
    "web": "<blockquote>\n<pre><code>@all\n</code></pre>\n</blockquote>"
  },
  {
    "name": "quote heading",
    "input": "> ### @here",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Quoted heading @here.",
    "mode": "markdown",
    "web": "<blockquote>\n<h3>@here</h3>\n</blockquote>"
  },
  {
    "name": "list continuation",
    "input": "- intro\n  @channel",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "One list item with @channel.",
    "mode": "markdown",
    "web": "<ul>\n<li>intro\n@channel</li>\n</ul>"
  },
  {
    "name": "list code indentation",
    "input": "- intro\n\n      @all",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Indented code within list.",
    "mode": "markdown",
    "web": "<ul>\n<li>\n<p>intro</p>\n<pre><code>@all\n</code></pre>\n</li>\n</ul>"
  },
  {
    "name": "ordered list code",
    "input": "1. intro\n\n       @here",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Indented code within ordered item.",
    "mode": "markdown",
    "web": "<ol>\n<li>\n<p>intro</p>\n<pre><code>@here\n</code></pre>\n</li>\n</ol>"
  },
  {
    "name": "nested checkbox",
    "input": "- [x] outer\n  - [ ] @all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Nested unchecked item @all.",
    "mode": "markdown",
    "web": "<ul class=\"contains-task-list\">\n<li class=\"task-list-item\"><input type=\"checkbox\" disabled=\"\" checked=\"\"/> outer\n<ul class=\"contains-task-list\">\n<li class=\"task-list-item\"><input type=\"checkbox\" disabled=\"\"/> @all</li>\n</ul>\n</li>\n</ul>"
  },
  {
    "name": "four leading spaces",
    "input": "    @all",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Code block @all.",
    "mode": "markdown",
    "web": "<pre><code>@all\n</code></pre>"
  },
  {
    "name": "tab indentation",
    "input": "\t@here",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Code block @here.",
    "mode": "markdown",
    "web": "<pre><code>@here\n</code></pre>"
  },
  {
    "name": "three leading spaces",
    "input": "   @all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Paragraph @all.",
    "mode": "markdown",
    "web": "<p>@all</p>"
  },
  {
    "name": "paragraph cannot interrupted by indent",
    "input": "hello\n    @all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "One paragraph ending @all.",
    "mode": "markdown",
    "web": "<p>hello\n@all</p>"
  },
  {
    "name": "fence longer closer",
    "input": "~~~js\n@all\n~~~~\n@here",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Code @all followed by paragraph @here.",
    "mode": "markdown",
    "web": "<pre><code class=\"language-js\">@all\n</code></pre>\n<p>@here</p>"
  },
  {
    "name": "short fence closer",
    "input": "````\n@all\n```\n@here",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Both handles in unclosed code block.",
    "mode": "markdown",
    "web": "<pre><code>@all\n```\n@here\n</code></pre>"
  },
  {
    "name": "invalid backtick info",
    "input": "```bad`info\n@all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Literal invalid opening fence then @all.",
    "mode": "markdown",
    "web": "<p>```bad`info\n@all</p>"
  },
  {
    "name": "tilde info backtick",
    "input": "~~~bad`info\n@all",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Tilde code fence accepts backtick info.",
    "mode": "markdown",
    "web": "<pre><code class=\"language-bad`info\">@all\n</code></pre>"
  },
  {
    "name": "setext header",
    "input": "@here\n===",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Heading @here.",
    "mode": "markdown",
    "web": "<h1>@here</h1>"
  },
  {
    "name": "setext dash",
    "input": "@all\n---",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Heading @all.",
    "mode": "markdown",
    "web": "<h2>@all</h2>"
  },
  {
    "name": "atx closing hashes",
    "input": "## @all ###",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Heading @all.",
    "mode": "markdown",
    "web": "<h2>@all</h2>"
  },
  {
    "name": "table header",
    "input": "| @here | other |\n| --- | --- |\n| x | y |",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Table heading cell @here.",
    "mode": "markdown",
    "web": "<table><thead><tr><th>@here</th><th>other</th></tr></thead><tbody><tr><td>x</td><td>y</td></tr></tbody></table>"
  },
  {
    "name": "table escaped separator",
    "input": "| x | y |\n| --- | --- |\n| a\\|@all | z |",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Cell a|@all with punctuation before handle.",
    "mode": "markdown",
    "web": "<table><thead><tr><th>x</th><th>y</th></tr></thead><tbody><tr><td>a|@all</td><td>z</td></tr></tbody></table>"
  },
  {
    "name": "html block blank terminator",
    "input": "hello\n\n<div>\n@all\n</div>\n\n@here",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Only hello and @here; HTML block absent.",
    "mode": "markdown",
    "web": "<p>hello</p>\n\n<p>@here</p>"
  },
  {
    "name": "html comment block",
    "input": "hello\n\n<!--\n@all\n-->\n@here",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Comment absent; @here paragraph visible.",
    "mode": "markdown",
    "web": "<p>hello</p>\n\n<p>@here</p>"
  },
  {
    "name": "html processing block",
    "input": "hello\n\n<?probe @all ?>\n@here",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Processing block absent; @here visible.",
    "mode": "markdown",
    "web": "<p>hello</p>\n\n<p>@here</p>"
  },
  {
    "name": "html block inside quote",
    "input": "> <div>\n> @all\n> </div>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Empty quote; HTML block absent.",
    "mode": "markdown",
    "web": "<blockquote>\n\n</blockquote>"
  },
  {
    "name": "paired emphasis split",
    "input": "@he**re**",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "@he then bold re; split runs.",
    "mode": "markdown",
    "web": "<p>@he<strong>re</strong></p>"
  },
  {
    "name": "unpaired emphasis suffix",
    "input": "@all**",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "@all** literal stars.",
    "mode": "markdown",
    "web": "<p>@all**</p>"
  },
  {
    "name": "unpaired emphasis prefix",
    "input": "**@here",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Literal stars then @here.",
    "mode": "markdown",
    "web": "<p>**@here</p>"
  },
  {
    "name": "paired outer strong",
    "input": "**@all**",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Bold @all in one text run.",
    "mode": "markdown",
    "web": "<p><strong>@all</strong></p>"
  },
  {
    "name": "paired delete split",
    "input": "@ch~~ann~~el",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Handle split by strikethrough.",
    "mode": "markdown",
    "web": "<p>@ch<del>ann</del>el</p>"
  },
  {
    "name": "single tilde pairing",
    "input": "~@here~",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Struck @here in one run.",
    "mode": "markdown",
    "web": "<p><del>@here</del></p>"
  },
  {
    "name": "emphasis boundary adjacent letter",
    "input": "x*@all*",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Literal x*@all*: unmatched stars remain, punctuation separates @all.",
    "mode": "markdown",
    "web": "<p>x*@all*</p>"
  },
  {
    "name": "strong boundary adjacent suffix",
    "input": "**@all**x",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Quiet by the r6 single-text-run ruling: letters touch @all across the bold, so the reader sees one word, @allx. The web may still highlight @all here; that is a known choice in the PR body.",
    "mode": "markdown",
    "web": "<p><strong>@all</strong>x</p>"
  },
  {
    "name": "escaped stars do not split",
    "input": "@he\\*\\*re",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Literal @he**re, no handle.",
    "mode": "markdown",
    "web": "<p>@he**re</p>"
  },
  {
    "name": "escaped at",
    "input": "\\@all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Literal @all after escape decoding.",
    "mode": "markdown",
    "web": "<p>@all</p>"
  },
  {
    "name": "entity at",
    "input": "&#64;here",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Decoded @here.",
    "mode": "markdown",
    "web": "<p>@here</p>"
  },
  {
    "name": "entity handle",
    "input": "@a&#108;l",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Decoded @all.",
    "mode": "markdown",
    "web": "<p>@all</p>"
  },
  {
    "name": "entity semicolon required",
    "input": "&#64all",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Literal entity without semicolon.",
    "mode": "markdown",
    "web": "<p>&amp;#64all</p>"
  },
  {
    "name": "named entity",
    "input": "&commat;channel",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Decoded @channel.",
    "mode": "markdown",
    "web": "<p>@channel</p>"
  },
  {
    "name": "code double delimiter",
    "input": "`` @all ` @here ``",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Code span containing both handles.",
    "mode": "markdown",
    "web": "<p><code>@all ` @here</code></p>"
  },
  {
    "name": "unclosed code delimiter",
    "input": "` @all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Literal unmatched backtick then @all.",
    "mode": "markdown",
    "web": "<p>` @all</p>"
  },
  {
    "name": "code whitespace normalization",
    "input": "`\n@all\n`",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Code span @all.",
    "mode": "markdown",
    "web": "<p><code>@all</code></p>"
  },
  {
    "name": "link label",
    "input": "[@all](https://example.test)",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Visible link label @all.",
    "mode": "markdown",
    "web": "<p><a href=\"https://example.test\">@all</a></p>"
  },
  {
    "name": "link destination",
    "input": "[hello](https://example.test/@all)",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Visible hello; destination hidden.",
    "mode": "markdown",
    "web": "<p><a href=\"https://example.test/@all\">hello</a></p>"
  },
  {
    "name": "link title",
    "input": "[hello](https://example.test \"@here\")",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Visible hello; title hidden.",
    "mode": "markdown",
    "web": "<p><a href=\"https://example.test\" title=\"@here\">hello</a></p>"
  },
  {
    "name": "image alternative",
    "input": "![@all](https://example.test/a.png)",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Image with alt @all; images excluded.",
    "mode": "markdown",
    "web": "<link rel=\"preload\" as=\"image\" href=\"https://example.test/a.png\"/><p><img src=\"https://example.test/a.png\" alt=\"@all\"/></p>"
  },
  {
    "name": "image reference",
    "input": "![@here][pic]\n\n[pic]: https://example.test/a.png",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Image with alt @here; definition hidden.",
    "mode": "markdown",
    "web": "<link rel=\"preload\" as=\"image\" href=\"https://example.test/a.png\"/><p><img src=\"https://example.test/a.png\" alt=\"@here\"/></p>"
  },
  {
    "name": "reference label",
    "input": "[@all][dest]\n\n[dest]: /target",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Link label @all.",
    "mode": "markdown",
    "web": "<p><a href=\"/target\">@all</a></p>"
  },
  {
    "name": "collapsed reference",
    "input": "[@here][]\n\n[@here]: /target",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Link label @here.",
    "mode": "markdown",
    "web": "<p><a href=\"/target\">@here</a></p>"
  },
  {
    "name": "shortcut reference",
    "input": "[@all]\n\n[@all]: /target",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Shortcut link label @all.",
    "mode": "markdown",
    "web": "<p><a href=\"/target\">@all</a></p>"
  },
  {
    "name": "unresolved image reference",
    "input": "![@all][missing]",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Literal ![@all][missing], no image.",
    "mode": "markdown",
    "web": "<p>![@all][missing]</p>"
  },
  {
    "name": "definition continuation title",
    "input": "[dest]: /target\n  \"@all\"\n\nhello",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Only hello; title is in definition.",
    "mode": "markdown",
    "web": "<p>hello</p>"
  },
  {
    "name": "inline tag run split",
    "input": "hello @he<b>re</b>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Visible @here split across text runs.",
    "mode": "markdown",
    "web": "<p>hello @here</p>"
  },
  {
    "name": "inline code known choice",
    "input": "hello <code>@all</code>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web shows @all, accepted code-tag suppression.",
    "mode": "markdown",
    "web": "<p>hello @all</p>"
  },
  {
    "name": "unfinished inline tag",
    "input": "hello <span title=\"@all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Unfinished tag is literal text including @all.",
    "mode": "markdown",
    "web": "<p>hello &lt;span title=&quot;@all</p>"
  },
  {
    "name": "html tag attribute",
    "input": "hello <span title=\"@here\">ok</span>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Only hello ok; attribute absent.",
    "mode": "markdown",
    "web": "<p>hello ok</p>"
  },
  {
    "name": "inline comment joins?",
    "input": "hello @he<!-- gap -->re",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Visible @here split by comment node.",
    "mode": "markdown",
    "web": "<p>hello @here</p>"
  },
  {
    "name": "C1 markdown reference",
    "input": "&#128;@all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Replacement character then @all.",
    "mode": "markdown",
    "web": "<p>�@all</p>"
  },
  {
    "name": "markdown semicolonless named",
    "input": "&not@all",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Literal &not@all; t glues handle.",
    "mode": "markdown",
    "web": "<p>&amp;not@all</p>"
  },
  {
    "name": "unicode letter before",
    "input": "π@all",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Reader sees π@all; Unicode letter or number glues the word.",
    "mode": "markdown",
    "web": "<p>π@all</p>"
  },
  {
    "name": "unicode letter after",
    "input": "@here界",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Reader sees @here界; Unicode letter or number glues the word.",
    "mode": "markdown",
    "web": "<p>@here界</p>"
  },
  {
    "name": "combining before",
    "input": "́@all",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Combining mark glues the handle.",
    "mode": "markdown",
    "web": "<p>́@all</p>"
  },
  {
    "name": "combining after",
    "input": "@alĺ",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Combining mark glues the handle.",
    "mode": "markdown",
    "web": "<p>@alĺ</p>"
  },
  {
    "name": "astral letter before",
    "input": "𐐀@all",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Reader sees 𐐀@all; Unicode letter or number glues the word.",
    "mode": "markdown",
    "web": "<p>𐐀@all</p>"
  },
  {
    "name": "nonascii number before",
    "input": "١@all",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Reader sees ١@all; Unicode letter or number glues the word.",
    "mode": "markdown",
    "web": "<p>١@all</p>"
  },
  {
    "name": "roman number after",
    "input": "@hereⅣ",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Reader sees @hereⅣ; Unicode letter or number glues the word.",
    "mode": "markdown",
    "web": "<p>@hereⅣ</p>"
  },
  {
    "name": "emoji before",
    "input": "🙂@all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Reader sees 🙂@all; emoji separates the word.",
    "mode": "markdown",
    "web": "<p>🙂@all</p>"
  },
  {
    "name": "zero width joiner",
    "input": "‍@here",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Joiner then @here; joiner is not a letter or mark.",
    "mode": "markdown",
    "web": "<p>‍@here</p>"
  },
  {
    "name": "dot prefix",
    "input": ".@all",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Dot glues prefix.",
    "mode": "markdown",
    "web": "<p>.@all</p>"
  },
  {
    "name": "plus prefix",
    "input": "+@all",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Plus glues prefix.",
    "mode": "markdown",
    "web": "<p>+@all</p>"
  },
  {
    "name": "dash prefix",
    "input": "-@here",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Dash glues prefix.",
    "mode": "markdown",
    "web": "<p>-@here</p>"
  },
  {
    "name": "dot letter suffix",
    "input": "@all.x",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Dot-letter suffix glues handle.",
    "mode": "markdown",
    "web": "<p>@all.x</p>"
  },
  {
    "name": "dot punctuation suffix",
    "input": "@all.!",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "@all followed by punctuation.",
    "mode": "markdown",
    "web": "<p>@all.!</p>"
  },
  {
    "name": "dash suffix",
    "input": "@all-",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Dash suffix glues handle.",
    "mode": "markdown",
    "web": "<p>@all-</p>"
  },
  {
    "name": "underscore prefix",
    "input": "_@here",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Unmatched underscore glues prefix.",
    "mode": "markdown",
    "web": "<p>_@here</p>"
  },
  {
    "name": "at suffix",
    "input": "@all@",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "At suffix glues handle.",
    "mode": "markdown",
    "web": "<p>@all@</p>"
  },
  {
    "name": "slash colon punctuation",
    "input": "/@all: @HERE!",
    "expected": {
      "here": true,
      "all": true
    },
    "note": "Punctuation separates both handles.",
    "mode": "markdown",
    "web": "<p>/@all: @HERE!</p>"
  },
  {
    "name": "rich markdown fences",
    "input": "<p>``` @all ```</p>",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Literal backticks and @all in paragraph.",
    "mode": "rich"
  },
  {
    "name": "rich markdown image",
    "input": "<p>![@all](/image)</p>",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Literal markdown image syntax with @all.",
    "mode": "rich"
  },
  {
    "name": "rich person chip",
    "input": "<p><span data-mention-uuid=\"person-ari\">@all</span></p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Person chip labeled @all.",
    "mode": "rich"
  },
  {
    "name": "rich broadcast chip encoded",
    "input": "<p><span data-mention-uuid=\"&#97;ll\">Ari</span></p>",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Broadcast chip with decoded all id, arbitrary label.",
    "mode": "rich"
  },
  {
    "name": "rich legacy person",
    "input": "<p><@person-ari|@all></p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Person token with misleading label.",
    "mode": "rich"
  },
  {
    "name": "rich legacy broadcast",
    "input": "<p><@channel|Ari></p>",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Broadcast channel token.",
    "mode": "rich"
  },
  {
    "name": "rich code encoded",
    "input": "<p><code>&commat;all</code> @here</p>",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Code @all and plain @here.",
    "mode": "rich"
  },
  {
    "name": "rich pre",
    "input": "<p>before</p><pre>@all</pre>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Preformatted @all excluded.",
    "mode": "rich"
  },
  {
    "name": "rich script style template",
    "input": "<p>hello</p><script>@all</script><style>@here</style><template>@all</template>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Only hello; hidden element bodies excluded.",
    "mode": "rich"
  },
  {
    "name": "rich comment",
    "input": "<p><!-- @all -->@here</p>",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Only @here in paragraph.",
    "mode": "rich"
  },
  {
    "name": "rich unfinished tag",
    "input": "<p>hello <span title=\"@all",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Only hello; unfinished attribute hides handle.",
    "mode": "rich"
  },
  {
    "name": "rich numeric no semicolon",
    "input": "<p>&#64all</p>",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Numeric entity yields @all without semicolon.",
    "mode": "rich"
  },
  {
    "name": "rich named no semicolon",
    "input": "<p>&not@all</p>",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Negation symbol followed by @all.",
    "mode": "rich"
  },
  {
    "name": "rich C1 ellipsis",
    "input": "<p>&#133;@all</p>",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Windows-1252 ellipsis followed by @all.",
    "mode": "rich"
  },
  {
    "name": "rich C1 letter",
    "input": "<p>&#138;@all</p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Windows-1252 S-caron letter glues @all.",
    "mode": "rich"
  },
  {
    "name": "rich invalid numeric",
    "input": "<p>&#0;@all</p>",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Replacement character followed by @all.",
    "mode": "rich"
  },
  {
    "name": "rich entity no recursive decode",
    "input": "<p>&amp;commat;all</p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Literal &commat;all; entities decoded once.",
    "mode": "rich"
  },
  {
    "name": "rich no tag leading html rule",
    "input": "<p>@he<b>re</b></p>",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Rich inline tags join visible @here.",
    "mode": "rich"
  },
  {
    "name": "multiletter tag remains markdown",
    "input": "<div>@all</div>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "HTML block is absent; div alone does not select rich text.",
    "mode": "markdown",
    "web": ""
  },
  {
    "name": "leading space prevents rich text",
    "input": " <p>@all</p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "HTML block is absent; leading space prevents rich text.",
    "mode": "markdown",
    "web": ""
  },
  {
    "name": "newline prevents rich text",
    "input": "\n<p>@here</p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "HTML block is absent; leading newline prevents rich text.",
    "mode": "markdown",
    "web": ""
  },
  {
    "name": "rich single letter detection anywhere",
    "input": "<div>@all</div><p>end</p>",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Rich HTML displays @all then end; p tag selects rich text.",
    "mode": "rich"
  }
];

for (const c of cases) {
  test(c.name + ": " + c.note, () => {
    const actual = parseBroadcast(c.input);
    assert.deepEqual(actual, c.expected, JSON.stringify({input:c.input, expected:c.expected, actual, web:c.web ?? c.note, note:c.note}));
  });
}

// Timing is judged by growth on this loaded laptop, never by absolute local time.
test('hostile growth: 100,000 to 1,000,000 characters', t => {
  const shapes = [
    ['unclosed links', 'prefix ', '[x](< @all '],
    ['unmatched delimiters', 'prefix ', '*_~ @all ~~_* '],
    ['unfinished inline tags', 'prefix ', '<a title="@all '],
    ['invalid entities', 'prefix ', '&notareference; &#999999999999 @all '],
    ['rich quoted attributes', '<p>', '<span title="@all '],
  ];
  const fill = (prefix: string, unit: string, size: number) =>
    prefix + unit.repeat(Math.ceil((size - prefix.length) / unit.length)).slice(0, size - prefix.length);
  const median = (text: string) => {
    const samples: number[] = [];
    for (let i = 0; i < 3; i++) {
      const start = performance.now(); parseBroadcast(text); samples.push(performance.now() - start);
    }
    return samples.sort((a,b) => a-b)[1]!;
  };
  for (const [name, prefix, unit] of shapes) {
    const small = fill(prefix!, unit!, 100_000), large = fill(prefix!, unit!, 1_000_000);
    assert.ok(small.includes('@all') && large.includes('@all'));
    assert.equal(small.length, 100_000); assert.equal(large.length, 1_000_000);
    parseBroadcast(small); parseBroadcast(large); // warm both paths before sampling
    const smallMs = median(small), largeMs = median(large), growth = largeMs / smallMs;
    t.diagnostic(JSON.stringify({name, smallMs, largeMs, growth, localOnly: true}));
    assert.ok(growth <= 25, name + ': growth ' + growth + ' exceeds 25x');
  }
});

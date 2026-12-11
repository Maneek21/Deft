import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { parseBroadcast } from '../src/lib/mentions.js';
// Markdown expectations checked outside the repository with react-markdown,
// remark-gfm and rehype-sanitize default schema from apps/web.
// Named accepted choices deliberately differ from the rendered display.
const cases = [
  {
    "name": "quote",
    "input": "> @all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <blockquote>\n<p>@all</p>\n</blockquote>"
  },
  {
    "name": "nested quote",
    "input": "> > @here",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Web renderer output: <blockquote>\n<blockquote>\n<p>@here</p>\n</blockquote>\n</blockquote>"
  },
  {
    "name": "quote fence",
    "input": "> ~~~\n> @all\n> ~~~",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <blockquote>\n<pre><code>@all\n</code></pre>\n</blockquote>"
  },
  {
    "name": "list",
    "input": "- @all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <ul>\n<li>@all</li>\n</ul>"
  },
  {
    "name": "ordered",
    "input": "12. @here",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Web renderer output: <ol start=\"12\">\n<li>@here</li>\n</ol>"
  },
  {
    "name": "task list",
    "input": "- [x] @channel",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <ul class=\"contains-task-list\">\n<li class=\"task-list-item\"><input type=\"checkbox\" disabled=\"\" checked=\"\"/> @channel</li>\n</ul>"
  },
  {
    "name": "list code",
    "input": "- item\n\n      @all",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <ul>\n<li>\n<p>item</p>\n<pre><code>@all\n</code></pre>\n</li>\n</ul>"
  },
  {
    "name": "list lazy",
    "input": "- text\n@all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <ul>\n<li>text\n@all</li>\n</ul>"
  },
  {
    "name": "fence",
    "input": "```js\n@all\n```",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <pre><code class=\"language-js\">@all\n</code></pre>"
  },
  {
    "name": "tilde fence",
    "input": "~~~~\n@here\n~~~~",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <pre><code>@here\n</code></pre>"
  },
  {
    "name": "unclosed fence",
    "input": "```\n@all",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <pre><code>@all\n</code></pre>"
  },
  {
    "name": "short closer",
    "input": "````\n@all\n```",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <pre><code>@all\n```\n</code></pre>"
  },
  {
    "name": "fence info",
    "input": "```@all\nplain\n```",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <pre><code class=\"language-@all\">plain\n</code></pre>"
  },
  {
    "name": "invalid fence info",
    "input": "```a` @all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <p>```a` @all</p>"
  },
  {
    "name": "indented",
    "input": "    @all",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <pre><code>@all\n</code></pre>"
  },
  {
    "name": "tab code",
    "input": "\t@here",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <pre><code>@here\n</code></pre>"
  },
  {
    "name": "three spaces",
    "input": "   @all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <p>@all</p>"
  },
  {
    "name": "paragraph indent",
    "input": "text\n    @all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <p>text\n@all</p>"
  },
  {
    "name": "blank indent",
    "input": "text\n\n    @all",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p>text</p>\n<pre><code>@all\n</code></pre>"
  },
  {
    "name": "heading",
    "input": "# @all #",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <h1>@all</h1>"
  },
  {
    "name": "heading tab",
    "input": "##\t@here",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Web renderer output: <h2>@here</h2>"
  },
  {
    "name": "setext",
    "input": "@all\n===",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <h1>@all</h1>"
  },
  {
    "name": "setext dash",
    "input": "@here\n---",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Web renderer output: <h2>@here</h2>"
  },
  {
    "name": "table header",
    "input": "@all | value\n--- | ---\nx | y",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <table><thead><tr><th>@all</th><th>value</th></tr></thead><tbody><tr><td>x</td><td>y</td></tr></tbody></table>"
  },
  {
    "name": "table cell",
    "input": "a | b\n--- | ---\nx | @here",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Web renderer output: <table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>x</td><td>@here</td></tr></tbody></table>"
  },
  {
    "name": "table code",
    "input": "a | b\n--- | ---\nx | `@all`",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>x</td><td><code>@all</code></td></tr></tbody></table>"
  },
  {
    "name": "html block",
    "input": "before\n\n<div>\n@all\n</div>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p>before</p>\n"
  },
  {
    "name": "html block trailing",
    "input": "before\n\n<div>\n@all\n</div>\n@here",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p>before</p>\n"
  },
  {
    "name": "html block blank end",
    "input": "before\n\n<div>\n@all\n</div>\n\n@here",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Web renderer output: <p>before</p>\n\n<p>@here</p>"
  },
  {
    "name": "comment block",
    "input": "before\n\n<!-- @all -->",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p>before</p>\n"
  },
  {
    "name": "doctype",
    "input": "before\n\n<!DOCTYPE @all>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p>before</p>\n"
  },
  {
    "name": "instruction",
    "input": "before\n\n<? @all ?>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p>before</p>\n"
  },
  {
    "name": "cdata",
    "input": "before\n\n<![CDATA[@all]]>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p>before</p>\n"
  },
  {
    "name": "inline tag",
    "input": "text <b>@all</b>",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <p>text @all</p>"
  },
  {
    "name": "inline code accepted choice",
    "input": "text <code>@all</code>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p>text @all</p>"
  },
  {
    "name": "inline script accepted choice",
    "input": "text <script>@all</script>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p>text @all</p>"
  },
  {
    "name": "unfinished inline",
    "input": "text <span title=\"@all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <p>text &lt;span title=&quot;@all</p>"
  },
  {
    "name": "unfinished standalone",
    "input": "<span title=\"@all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <p>&lt;span title=&quot;@all</p>"
  },
  {
    "name": "strong",
    "input": "**@all**",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <p><strong>@all</strong></p>"
  },
  {
    "name": "emphasis",
    "input": "*@here*",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Web renderer output: <p><em>@here</em></p>"
  },
  {
    "name": "strike",
    "input": "~~@channel~~",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <p><del>@channel</del></p>"
  },
  {
    "name": "split strong accepted choice",
    "input": "@he**re**",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p>@he<strong>re</strong></p>"
  },
  {
    "name": "split emphasis accepted choice",
    "input": "@chan*nel*",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p>@chan<em>nel</em></p>"
  },
  {
    "name": "split prefix accepted choice",
    "input": "@**all**",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p>@<strong>all</strong></p>"
  },
  {
    "name": "unpaired marker",
    "input": "@all**",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <p>@all**</p>"
  },
  {
    "name": "underscore boundary",
    "input": "@all_",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p>@all_</p>"
  },
  {
    "name": "formatted suffix accepted choice",
    "input": "**@all**x",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p><strong>@all</strong>x</p>"
  },
  {
    "name": "formatted prefix accepted choice",
    "input": "**x**@all",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p><strong>x</strong>@all</p>"
  },
  {
    "name": "escaped at",
    "input": "\\@all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <p>@all</p>"
  },
  {
    "name": "escaped letter",
    "input": "@al\\l",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p>@al\\l</p>"
  },
  {
    "name": "escaped punctuation",
    "input": "@all\\.x",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p>@all.x</p>"
  },
  {
    "name": "entity at",
    "input": "&commat;all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <p>@all</p>"
  },
  {
    "name": "entity inside",
    "input": "@a&#108;l",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <p>@all</p>"
  },
  {
    "name": "entity glue",
    "input": "x&#64;all",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p>x@all</p>"
  },
  {
    "name": "entity space",
    "input": "x&nbsp;@all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <p>x @all</p>"
  },
  {
    "name": "C1 markdown accepted choice",
    "input": "&#128;@all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <p>�@all</p>"
  },
  {
    "name": "code",
    "input": "`@all`",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p><code>@all</code></p>"
  },
  {
    "name": "double code",
    "input": "`` `@here` ``",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p><code>`@here`</code></p>"
  },
  {
    "name": "unmatched code",
    "input": "`@all",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <p>`@all</p>"
  },
  {
    "name": "code then text",
    "input": "`@all` @here",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Web renderer output: <p><code>@all</code> @here</p>"
  },
  {
    "name": "link label",
    "input": "[@all](https://example.test)",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <p><a href=\"https://example.test\">@all</a></p>"
  },
  {
    "name": "link target",
    "input": "[plain](https://example.test/@all)",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p><a href=\"https://example.test/@all\">plain</a></p>"
  },
  {
    "name": "link title",
    "input": "[plain](https://example.test \"@all\")",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p><a href=\"https://example.test\" title=\"@all\">plain</a></p>"
  },
  {
    "name": "image alt",
    "input": "![@all](https://example.test/x)",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <link rel=\"preload\" as=\"image\" href=\"https://example.test/x\"/><p><img src=\"https://example.test/x\" alt=\"@all\"/></p>"
  },
  {
    "name": "image title",
    "input": "![x](https://example.test/x \"@here\")",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <link rel=\"preload\" as=\"image\" href=\"https://example.test/x\"/><p><img src=\"https://example.test/x\" alt=\"x\" title=\"@here\"/></p>"
  },
  {
    "name": "reference label",
    "input": "[@all][ref]\n\n[ref]: https://example.test",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <p><a href=\"https://example.test\">@all</a></p>"
  },
  {
    "name": "reference image",
    "input": "![@all][ref]\n\n[ref]: https://example.test",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <link rel=\"preload\" as=\"image\" href=\"https://example.test\"/><p><img src=\"https://example.test\" alt=\"@all\"/></p>"
  },
  {
    "name": "reference definition",
    "input": "plain\n\n[ref]: https://example.test \"@all\"",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p>plain</p>"
  },
  {
    "name": "collapsed ref",
    "input": "[@all][]\n\n[@all]: https://example.test",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <p><a href=\"https://example.test\">@all</a></p>"
  },
  {
    "name": "shortcut ref",
    "input": "[@here]\n\n[@here]: https://example.test",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Web renderer output: <p><a href=\"https://example.test\">@here</a></p>"
  },
  {
    "name": "undefined image ref",
    "input": "![@all][missing]",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Web renderer output: <p>![@all][missing]</p>"
  },
  {
    "name": "br splits word",
    "input": "@he<br>re",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Web renderer output: <p>@here</p>"
  },
  {
    "name": "rich backticks",
    "input": "<p>`@all`</p>",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Literal backticks around @all"
  },
  {
    "name": "rich fence",
    "input": "<p>~~~\n@here\n~~~</p>",
    "expected": {
      "here": true,
      "all": false
    },
    "note": "Literal tildes and @here"
  },
  {
    "name": "rich entity",
    "input": "<p>&commat;all</p>",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Decoded @all"
  },
  {
    "name": "rich legacy entity",
    "input": "<p>x&nbsp@all</p>",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "x, nonbreaking space, @all"
  },
  {
    "name": "rich numeric letter",
    "input": "<p>@a&#108;l</p>",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Decoded @all"
  },
  {
    "name": "rich C1 euro",
    "input": "<p>&#128;@all</p>",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Euro sign then @all"
  },
  {
    "name": "rich C1 letter",
    "input": "<p>&#138;@all</p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Š@all joined"
  },
  {
    "name": "rich code",
    "input": "<p><code>@all</code></p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Code @all excluded"
  },
  {
    "name": "rich pre",
    "input": "<p><pre>@here</pre></p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Pre @here excluded"
  },
  {
    "name": "rich comment",
    "input": "<p><!-- @all --></p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Comment hidden"
  },
  {
    "name": "rich script",
    "input": "<p><script>@all</script></p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Script hidden"
  },
  {
    "name": "rich style",
    "input": "<p><style>@all</style></p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Style hidden"
  },
  {
    "name": "rich template",
    "input": "<p><template>@all</template></p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Template hidden"
  },
  {
    "name": "rich unfinished",
    "input": "<p>hello <span title=\"@all",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "hello; unfinished tag hides remainder"
  },
  {
    "name": "person chip",
    "input": "<p><span data-mention-uuid=\"fake-person\">@all</span></p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Person chip fake-person labelled @all"
  },
  {
    "name": "broadcast chip encoded",
    "input": "<p><span data-mention-uuid=\"&#97;ll\">everyone</span></p>",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Broadcast all chip labelled everyone"
  },
  {
    "name": "legacy person",
    "input": "<p><@fake-person|@all></p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "Person fake-person token labelled @all"
  },
  {
    "name": "legacy broadcast",
    "input": "<p><@channel|team></p>",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "Channel broadcast token labelled team"
  },
  {
    "name": "unicode prefix",
    "input": "<p>\u754c@all</p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "界@all joined"
  },
  {
    "name": "combining suffix",
    "input": "<p>@alĺ</p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "@all plus combining mark joined"
  },
  {
    "name": "digit prefix",
    "input": "<p>\u0661@here</p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "١@here joined"
  },
  {
    "name": "emoji boundary",
    "input": "<p>\ud83d\ude00@all!</p>",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "😀@all!"
  },
  {
    "name": "plus prefix",
    "input": "<p>+@all</p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "+@all disallowed"
  },
  {
    "name": "hyphen suffix",
    "input": "<p>@all-team</p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "@all-team disallowed"
  },
  {
    "name": "dot digit",
    "input": "<p>@all.2</p>",
    "expected": {
      "here": false,
      "all": false
    },
    "note": "@all.2 disallowed"
  },
  {
    "name": "dot punctuation",
    "input": "<p>@all.!</p>",
    "expected": {
      "here": false,
      "all": true
    },
    "note": "@all.! allowed"
  }
];
for (const fixture of cases) {
  test(fixture.name, () => {
    const actual = parseBroadcast(fixture.input);
    assert.deepEqual(actual, fixture.expected, JSON.stringify({
      input: fixture.input, expected: fixture.expected, actual, web: fixture.note,
    }));
  });
}
test('hostile scan growth from 100,000 to 1,000,000 characters', t => {
  const shapes = [
    ['unmatched brackets', '[x [y [z @all '],
    ['unclosed HTML attributes', '<span title="@all '],
    ['dense emphasis', '*_~~@all~~_* **x** '],
    ['malformed entities', '&notit;&#x;&commat @all '],
    ['quoted fences', '> ~~~\n> @all\n> ~~~\n'],
  ];
  const failures: string[] = [];
  for (const [name, seed] of shapes) {
    const make = (size: number) => seed!.repeat(Math.ceil(size / seed!.length)).slice(0, size);
    const small = make(100_000), large = make(1_000_000);
    assert.equal(small.length, 100_000);
    assert.equal(large.length, 1_000_000);
    assert.ok(small.includes('@all') && large.includes('@all'));
    parseBroadcast(make(10_000));
    const times: number[][] = [[], []];
    for (let round = 0; round < 3; round++) {
      for (const [index, input] of [small, large].entries()) {
        const start = performance.now();
        parseBroadcast(input);
        times[index]!.push(performance.now() - start);
      }
    }
    const median = (values: number[]) => [...values].sort((a, b) => a - b)[1]!;
    const smallMs = median(times[0]!), largeMs = median(times[1]!);
    const ratio = largeMs / smallMs;
    t.diagnostic(JSON.stringify({ name, smallMs, largeMs, ratio, samples: times }));
    if (ratio > 25) failures.push(name + ': growth ' + ratio.toFixed(2) + 'x');
  }
  assert.deepEqual(failures, [], '10x input length must take at most 25x time');
});

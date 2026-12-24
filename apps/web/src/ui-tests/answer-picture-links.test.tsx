// A picture from another site in an answer written in Markdown is a link to it.
// The HTML side is in src/lib/sanitize.test.ts, both in a browser in web-search-answer-mounted.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { onlyKnownAddresses } from '../../../api/src/lib/web-answer-links.js';
import { NativeMentionMarkdown } from '../components/native-mention-markdown';
import { resolveAgentCitationLink } from '../lib/agent-citations';

/** Without the hint for its own pictures that React puts before the markup. */
const markup = (html: string) => html.replace(/<link rel="preload"[^>]*>/g, '');
const chat = (content: string) => markup(renderToStaticMarkup(<NativeMentionMarkdown chat linkifyTasks ownPicturesOnly content={content} />));
const thread = (content: string, searchedWeb = false) => markup(renderToStaticMarkup(<NativeMentionMarkdown chat ownPicturesOnly content={content}
  resolveHref={(href) => resolveAgentCitationLink(href, [], searchedWeb)} />));
const link = (href: string, words: string) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${words}</a>`;

for (const [surface, draw] of [['chat', chat], ['thread', thread]] as const) {
  test(`${surface}: a picture from another site is a link with its description, or with the name of the site`, () => {
    assert.equal(draw('See ![a cat](https://pics.test/1.png?a=1 "Title").'), `<p>See ${link('https://pics.test/1.png?a=1', '[Image] a cat')}.</p>`);
    assert.equal(draw('![](http://www.pics.test:8080/1.png)'), `<p>${link('http://www.pics.test:8080/1.png', '[Image] pics.test')}</p>`);
    assert.equal(draw('![a cat][r] ![r][] ![r]\n\n[r]: https://pics.test/2.png'),
      `<p>${['a cat', 'r', 'r'].map((words) => link('https://pics.test/2.png', `[Image] ${words}`)).join(' ')}</p>`);
  });

  test(`${surface}: the description is text, however it is written and however long it is`, () => {
    const long = 'word '.repeat(400).trim();
    assert.equal(draw(`![${long}](https://pics.test/1.png)`), `<p>${link('https://pics.test/1.png', `[Image] ${long}`)}</p>`);
    assert.equal(draw('![**bold** &lt;b&gt;x&lt;/b&gt; ENG-4 [other](https://other.test/)](https://pics.test/1.png)'),
      `<p>${link('https://pics.test/1.png', '[Image] bold &lt;b&gt;x&lt;/b&gt; ENG-4 other')}</p>`);
  });

  test(`${surface}: a picture inside a link leaves its words in that link`, () => {
    assert.equal(draw('[![a cat](https://pics.test/1.png) and **more ![](https://pics.test/2.png)**](https://pages.test/)'),
      `<p>${link('https://pages.test/', '[Image] a cat and <strong>more [Image]</strong>')}</p>`);
  });

  test(`${surface}: an address that cannot be a link leaves the words`, () => {
    for (const address of ['//pics.test/1.png', 'data:image/png;base64,AAAA', 'javascript:alert(1)', 'ftp://pics.test/1.png', 'https://', 'https://[pics/1.png']) {
      assert.equal(draw(`![a cat](${address}) ![](${address})`), '<p>[Image] a cat [Image]</p>', address);
    }
  });

  test(`${surface}: a picture of this Deft is shown`, () => {
    assert.equal(draw('![ours](/api/files/1.png)'), '<p><img src="/api/files/1.png" alt="ours"/></p>');
  });
}

test('thread: a picture follows the rules for the links of an answer', () => {
  assert.equal(thread('![a task](https://pics.test/tasks/1) ![](https://pics.test/tasks/1)'), '<p>[Image] a task [Image]</p>');
  assert.equal(thread('![a task](https://pics.test/tasks/1)', true), `<p>${link('https://pics.test/tasks/1', '[Image] a task')}</p>`);
});

test('after a web search only a picture at an address that was found is a link', () => {
  const left = onlyKnownAddresses('![found](https://pages.test/1.png) ![not found](https://pics.test/1.png) ![r]\n\n[r]: https://pics.test/2.png',
    { pages: new Set(['https://pages.test/1.png']), ownHosts: [] });
  for (const html of [chat(left), thread(left, true)]) assert.equal(html, `<p>${link('https://pages.test/1.png', 'found')} not found r</p>`);
});

test('without this mode a picture is drawn as before', () => {
  assert.equal(markup(renderToStaticMarkup(<NativeMentionMarkdown chat content="![a cat](https://pics.test/1.png)" />)), '<p><img src="https://pics.test/1.png" alt="a cat"/></p>');
});

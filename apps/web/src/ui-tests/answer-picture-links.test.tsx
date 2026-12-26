// A picture from another site in an answer written in Markdown is a link to it.
// The HTML side is in src/lib/sanitize.test.ts, both in a browser in web-search-answer-mounted.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { onlyKnownAddresses } from '../../../api/src/lib/web-answer-links.js';
import { NativeMentionMarkdown } from '../components/native-mention-markdown';
import { resolveAgentCitationLink } from '../lib/agent-citations';
import { isOwnPicture, pictureLink } from '../lib/own-pictures';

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
    for (const address of ['//pics.test/1.png', 'data:image/png;base64,AAAA', 'blob:https://pics.test/1', 'blob:http://localhost/1', 'javascript:alert(1)', 'ftp://pics.test/1.png', 'https://', 'https://[pics/1.png']) {
      assert.equal(draw(`![a cat](${address}) ![](${address})`), '<p>[Image] a cat [Image]</p>', address);
    }
  });

  test(`${surface}: a name and password, an international name, a port and a bare "www." are named by their site`, () => {
    for (const [address, site] of [['https://user:password@pics.test/1.png', 'pics.test'], ['https://bücher.test/1.png', 'xn--bcher-kva.test'],
      ['https://pics.test:65535/1.png', 'pics.test'], ['https://www./1.png', 'www.'], ['https://www.pics.test/1.png', 'pics.test']] as const) {
      const [, href, words] = /^<p><a href="([^"]*)"[^>]*>([^<]*)<\/a><\/p>$/.exec(draw(`![](${address})`)) ?? [];
      assert.equal(words, `[Image] ${site}`, address);
      assert.equal(new URL(href!).href, new URL(address).href);
    }
  });

  test(`${surface}: a picture in a heading, a table cell and a list is a link, and code stays code`, () => {
    const picture = '![a cat](https://pics.test/1.png)', anchor = link('https://pics.test/1.png', '[Image] a cat');
    assert.equal(draw(`## See ${picture}`), `<h2>See ${anchor}</h2>`);
    assert.ok(draw(`| A |\n| --- |\n| ${picture} |`).includes(`<td>${anchor}</td>`));
    assert.equal(draw(`- one ${picture}`), `<ul>\n<li>one ${anchor}</li>\n</ul>`);
    assert.equal(draw(`\`${picture}\``), `<p><code>${picture}</code></p>`);
    assert.equal(draw(`\`\`\`\n${picture}\n\`\`\``), `<pre><code>${picture}\n</code></pre>`);
  });

  test(`${surface}: a picture of this Deft is shown`, () => {
    assert.equal(draw('![ours](/api/files/1.png)'), '<p><img src="/api/files/1.png" alt="ours"/></p>');
  });
}

test('thread: a picture follows the rules for the links of an answer', () => {
  assert.equal(thread('![a task](https://pics.test/tasks/1) ![](https://pics.test/tasks/1)'), '<p>[Image] a task [Image]</p>');
  assert.equal(thread('![a task](https://pics.test/tasks/1)', true), `<p>${link('https://pics.test/tasks/1', '[Image] a task')}</p>`);
});

test('the words name the site the link leads to', () => {
  const to = (target: string) => markup(renderToStaticMarkup(<NativeMentionMarkdown chat ownPicturesOnly content="![](https://pics.test/1.png) ![a cat](https://pics.test/1.png)" resolveHref={() => target} />));
  assert.equal(to('https://www.other.test/2'), `<p>${link('https://www.other.test/2', '[Image] other.test')} ${link('https://www.other.test/2', '[Image] a cat')}</p>`);
  // A place in Deft has no site to name.
  assert.equal(to('/tasks?task=1'), '<p>[Image] <a href="/tasks?task=1">[Image] a cat</a></p>');
  assert.equal(to('//other.test/2'), '<p>[Image] [Image] a cat</p>');
});

test('a description that names another site is followed by the site of the link', () => {
  for (const [words, site] of [['bank.test', ' (pics.test)'], ['See https://bank.test/a', ' (pics.test)'], ['bank．test', ' (pics.test)'], ['chart.png', ' (pics.test)'],
    ['pics.test', ''], ['www.pics.test', ''], ['A chart. Of sales', '']] as const) {
    for (const draw of [chat, thread]) assert.equal(draw(`![${words}](https://www.pics.test/1.png)`), `<p>${link('https://www.pics.test/1.png', `[Image] ${words}${site}`)}</p>`);
  }
  assert.equal(pictureLink('https://pics.test/1.png', 'pics.test', () => 'https://other.test/2')?.words, '[Image] pics.test (other.test)', 'the site the link leads to');
});

test('addresses made on the page or written out in full are no pictures of this Deft', () => {
  for (const address of ['data:image/png;base64,AAAA', 'blob:https://deft.example/1', 'blob:https://pics.test/1', 'https://pics.test/1.png', '//pics.test/1.png', '', null]) {
    assert.equal(isOwnPicture(address, 'https://deft.example'), false, String(address));
  }
  for (const address of ['data:image/png;base64,AAAA', 'blob:https://pics.test/1']) assert.equal(pictureLink(address, 'a cat'), null, address);
  assert.equal(isOwnPicture('/api/files/1.png', 'https://deft.example'), true);
});

test('in the channel only the link of a picture follows the rule for the links of an answer', () => {
  const channel = (content: string) => markup(renderToStaticMarkup(<NativeMentionMarkdown chat ownPicturesOnly content={content} resolvePicture={(href) => resolveAgentCitationLink(href, [], false)} />));
  assert.equal(channel('![a task](https://pics.test/tasks/1) [a page](https://pics.test/tasks/1)'), `<p>[Image] a task ${link('https://pics.test/tasks/1', 'a page')}</p>`);
  assert.equal(channel('![a cat](https://pics.test/1.png)'), `<p>${link('https://pics.test/1.png', '[Image] a cat')}</p>`);
});

test('outside chat the link of a picture opens in a new tab, and other links stay as they are', () => {
  assert.equal(markup(renderToStaticMarkup(<NativeMentionMarkdown ownPicturesOnly content="![a cat](https://pics.test/1.png) [page](https://pages.test/)" />)),
    `<p>${link('https://pics.test/1.png', '[Image] a cat')} <a href="https://pages.test/">page</a></p>`);
});

test('after a web search only a picture at an address that was found is a link', () => {
  const left = onlyKnownAddresses('![found](https://pages.test/1.png) ![not found](https://pics.test/1.png) ![r]\n\n[r]: https://pics.test/2.png',
    { pages: new Set(['https://pages.test/1.png']), ownHosts: [] });
  for (const html of [chat(left), thread(left, true)]) assert.equal(html, `<p>${link('https://pages.test/1.png', 'found')} not found r</p>`);
});

test('without this mode a picture is drawn as before', () => {
  assert.equal(markup(renderToStaticMarkup(<NativeMentionMarkdown chat content="![a cat](https://pics.test/1.png)" />)), '<p><img src="https://pics.test/1.png" alt="a cat"/></p>');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { NativeMentionMarkdown } from './native-mention-markdown';
import { ThreadMessageContent } from './thread-panel';

test('real shared renderer preserves GFM tables, strong and line breaks outside code', () => {
  const html = renderToStaticMarkup(<NativeMentionMarkdown content={'| Owner | Role |\n| --- | --- |\n| **Noah** | Review<br>Ready |\n\n`<br>`\n\n```html\n<br>\n```'} />);
  assert.match(html, /<table>/); assert.match(html, /<strong>Noah<\/strong>/);
  assert.match(html, /Review<br\s*\/>\s*Ready/);
  assert.match(html, /<code>&lt;br&gt;<\/code>/);
  assert.match(html, /language-html[^>]*>&lt;br&gt;/);
});
test('actual thread consumer renders a table without weakening citation links', () => {
  const html = renderToStaticMarkup(<ThreadMessageContent content={'| Owner |\n| --- |\n| **Noah** |\n\n[Claim](/tasks?task=FAKE-1)'} metadata={{ is_agent_reply: true, citations: [] }} />);
  assert.match(html, /<table>/); assert.doesNotMatch(html, /href="\/tasks/);
});
test('shared renderer does not execute HTML or unsafe links', () => {
  const html = renderToStaticMarkup(<NativeMentionMarkdown content={'<script>alert(1)</script>\n\n[x](javascript:alert)\n\n<img src=x onerror=alert(1)>'} />);
  assert.doesNotMatch(html, /<script|<img|javascript:|onerror=/);
});

test('legacy chat mentions, task links and broadcasts stay readable while code stays literal', () => {
  const html = renderToStaticMarkup(<NativeMentionMarkdown chat linkifyTasks content={'<@person|Noah> @here CRM-7 `CRM-8 @all <br>`'} />);
  assert.match(html, />@Noah<\/span>/); assert.match(html, />@here<\/span>/);
  assert.match(html, /href="\/tasks\?task=CRM-7"/);
  assert.doesNotMatch(html, /href="[^"]*CRM-8/);
  assert.match(html, /<code>CRM-8 @all &lt;br&gt;<\/code>/);
});

test('native reference tokens keep the same atom wrapper as the HTML renderer', () => {
  const id = '3c508e88-4431-4b7c-8e41-22ab1f702275';
  const html = renderToStaticMarkup(<NativeMentionMarkdown chat content={'Ask @[[deft:person:' + id + ']] to review'} />);
  assert.match(html, new RegExp('<span data-deft-ref-kind="person" data-deft-ref-id="' + id + '">'));
});

test('a person\'s empty lines stay as many as typed; an answer\'s paragraphs stay paragraphs', () => {
  const content = 'One\ntwo\n\n\nthree\n\n- a\n- b\n\nfour';
  const render = (asTyped: boolean) => renderToStaticMarkup(<NativeMentionMarkdown chat asTyped={asTyped} content={content} />).replace(/<br\/>/g, '|');
  // No line break is written after a <br>: where line breaks are kept it would be a second one.
  assert.equal(render(false), '<p>One|two</p>\n<p>three</p>\n<ul>\n<li>a</li>\n<li>b</li>\n</ul>\n<p>four</p>');
  assert.equal(render(true), '<p>One|two|||three||</p>\n<ul>\n<li>a</li>\n<li>b</li>\n</ul>\n<p>|four</p>');
});

test('ordinary chat soft newlines remain visible without altering code', () => {
  const html = renderToStaticMarkup(<NativeMentionMarkdown chat content={'First line\nSecond line\n\n```text\nFirst\nSecond\n```'} />);
  assert.match(html, /First line<br\/?>\s*Second line/);
  assert.match(html, /<code class="language-text">First\nSecond\n<\/code>/);
});
test('wiki fragments remain links and external chat links retain safe new-tab behavior', () => {
  const wiki = renderToStaticMarkup(<NativeMentionMarkdown content={'[Section](#section)'} />);
  assert.match(wiki, /href="#section"/);
  const chat = renderToStaticMarkup(<NativeMentionMarkdown chat content={'[Reference](https:\/\/example.test/page) [Bad](//example.test)'} />);
  assert.match(chat, /href="https:\/\/example.test\/page" target="_blank" rel="noopener noreferrer"/);
  assert.doesNotMatch(chat, /href="\/\/example.test"/);
});

test('Knowledge and chat show type arguments alongside Markdown formatting', () => {
  for (const chat of [false, true]) {
    const html = renderToStaticMarkup(<NativeMentionMarkdown chat={chat}
      content={'**Verify** Array<string> when 3 < 5. 键盘优先 🌿 Read Map<number> and `Array<T>`.'} />);
    assert.match(html, /<strong>Verify<\/strong> Array&lt;string&gt; when 3 &lt; 5\. 键盘优先 🌿 Read Map&lt;number&gt; and <code>Array&lt;T&gt;<\/code>/);
  }
});

test('Knowledge and chat hide HTML elements but display literal generic types', () => {
  for (const chat of [false, true]) {
    const content = 'Read<STRONG>this</STRONG> and<section>that</section> then<iframe sandbox>more</iframe> and<button disabled>done</button>. Array<string> Map<K, V> Promise<void>';
    const html = renderToStaticMarkup(<NativeMentionMarkdown chat={chat} content={content} />);
    assert.equal(html, '<p>Readthis andthat thenmore anddone. Array&lt;string&gt; Map&lt;K, V&gt; Promise&lt;void&gt;</p>');
  }
});

test('Knowledge and chat keep nested and PascalCase type arguments as text', () => {
  const content = 'Array<Map<K, V>> Vec<Option<Result<T, E>>> Pair<Array<A>, V> Map<A, B> Array<Object> List<Header> Box<Code> Ref<Button>';
  for (const chat of [false, true]) {
    const html = renderToStaticMarkup(<NativeMentionMarkdown chat={chat} content={content} />);
    assert.equal(html, '<p>' + content.replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</p>');
    assert.equal(renderToStaticMarkup(<NativeMentionMarkdown chat={chat} content="Read<Strong>this</Strong> now." />), '<p>Readthis now.</p>');
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { htmlToText, isRichText, taskDescriptionHtml } from '../src/rich-text.js';
import { repeatedOpenings } from './helpers/chat-text-fixtures.js';

test('plain text keeps its angle brackets and its line breaks', () => {
  assert.equal(taskDescriptionHtml('Return Array<string>'), '<p>Return Array&lt;string&gt;</p>');
  assert.equal(taskDescriptionHtml('one\ntwo\r\n\r\nthree'), '<p>one<br>two</p><p>three</p>');
  assert.equal(taskDescriptionHtml('a < b && c > d "quoted"'), '<p>a &lt; b &amp;&amp; c &gt; d &quot;quoted&quot;</p>');
  assert.equal(taskDescriptionHtml('The <p> tag and List<A> are text'), '<p>The &lt;p&gt; tag and List&lt;A&gt; are text</p>');
  assert.equal(taskDescriptionHtml(''), '');
  assert.equal(taskDescriptionHtml(null), '');
});

test('rich text stays exactly as it was saved', () => {
  for (const html of [
    '<p>Hello <strong>team</strong></p>',
    '<h2>Goal</h2><ul><li><p>One</p></li></ul>',
    'First line<br>second line',
    'See <a href="https://example.com">the page</a>',
    '<p><span data-deft-ref-kind="person" data-deft-ref-id="u1">@Casey</span></p>',
    '<div data-emoji="💡" data-callout="" class="deft-callout"><span class="deft-callout-emoji" contenteditable="false">💡</span><div class="deft-callout-body"><p>Note</p></div></div>',
    '<details class="toggle" open=""><summary>More</summary><div data-type="detailsContent"><p>Text</p></div></details>',
    '<pre class="deft-code-block"><code>const a: Array&lt;string&gt; = [];</code></pre>',
    '<p></p>',
  ]) {
    assert.equal(isRichText(html), true, html);
    assert.equal(taskDescriptionHtml(html), html);
  }
});

test('a type name inside rich text is shown, not swallowed', () => {
  assert.equal(taskDescriptionHtml('<p>Return Array<string> or Map<string, Set<number>></p>'), '<p>Return Array&lt;string> or Map&lt;string, Set&lt;number>></p>');
});

test('plain text can never become markup', () => {
  for (const text of [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '<svg onload=alert(1)>',
    '<iframe src="https://example.com"></iframe>',
  ]) {
    assert.equal(isRichText(text), false, text);
    const html = taskDescriptionHtml(text);
    assert.doesNotMatch(html.replace(/^<p>|<\/p>$/g, ''), /[<>]/);
    assert.equal(htmlToText(html).trim(), text);
  }
});

test('long text full of openings is read within two seconds', () => {
  for (const input of [...repeatedOpenings(40_000), `<p></p>${'<x'.repeat(40_000)}>`]) {
    const start = performance.now();
    taskDescriptionHtml(input);
    assert.ok(performance.now() - start < 2_000, input.slice(0, 30));
  }
});

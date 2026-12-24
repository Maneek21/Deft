import assert from 'node:assert/strict';
import test from 'node:test';
import { descriptionToPlainText, hasTaskDescription, htmlToText, isRichText, plainTextToHtml, taskDescriptionHtml, taskDescriptionText } from '../src/rich-text.js';
import { repeatedOpenings } from './helpers/chat-text-fixtures.js';
import { descriptionImports, literalDescriptions } from './helpers/description-imports.js';

for (const text of literalDescriptions) {
  test(`literal task description stays visible: ${text}`, () => {
    assert.equal(isRichText(text), false);
    assert.equal(hasTaskDescription(text), true);
    assert.equal(taskDescriptionText(text), text);
    assert.equal(taskDescriptionHtml(text), plainTextToHtml(text));
    assert.equal(taskDescriptionText(taskDescriptionHtml(text)), text);
  });
}

test('only a content element at the top level makes a description rich', () => {
  for (const text of [
    '<!-- one --><!-- two -->', '<meta charset=utf-8><area><col><param><track>',
    '<head><title>Example</title></head><style>body {}</style>',
    '<video><source src="demo.mp4"></video>', '<svg><title>Icon</title></svg>',
    '<Section>Overview</Section>', '<custom-widget><p>Sample</p></custom-widget>',
    '<!-- example --><config>text</config>', '3 < 5', 'Array<string>', 'a <b> c', '<Section>',
  ]) {
    assert.equal(taskDescriptionHtml(text), plainTextToHtml(text), text);
  }
  for (const html of [
    '<style>p { color: red; }</style><p>Text</p>', '<div><config><host>db</host></config></div>',
    '<SECTION>Overview</SECTION>', '<section>Overview</section>', '<p><Button>Save</Button></p>',
  ]) assert.equal(taskDescriptionHtml(html), html);
});

test('plain text keeps its angle brackets and its line breaks', () => {
  assert.equal(taskDescriptionHtml('3 < 5'), '<p>3 &lt; 5</p>');
  assert.equal(taskDescriptionHtml('<'), '<p>&lt;</p>');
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
    '<hr>',
    '<table><tbody><tr><td colspan="2"><p>Cell</p></td></tr></tbody></table>',
    '<p><a href="https://example.com">Read</a><br><img src="/api/files/1" alt="Page"></p>',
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
  assert.equal(taskDescriptionHtml('<p>List<Link> or List<Source> or List<Li></p>'), '<p>List&lt;Link> or List&lt;Source> or List&lt;Li></p>');
});

test('imported description blocks keep the markup the editor needs to check for loss', () => {
  for (const html of [
    '<img src="/logo.png" alt="Logo" loading="lazy">',
    '<p id="intro">Logo <img src="/logo.png" style="max-width: 100%"></p>',
    '<figure><img src="/logo.png"><figcaption>Logo</figcaption></figure>',
    '<p>Press <kbd>Ctrl</kbd></p>',
    '<div data-callout data-emoji="💡"><p>Note</p></div>',
  ]) {
    assert.equal(taskDescriptionHtml(html), html);
  }
});

for (const [kind, html] of descriptionImports) {
  test(`imported description keeps the original ${kind}`, () => {
    assert.equal(taskDescriptionHtml(html), html);
    assert.equal(isRichText(html), true);
    assert.doesNotMatch(taskDescriptionText(html), /<\/?[a-z!]/i);
    assert.equal(taskDescriptionHtml('<p>Mine</p>' + html), '<p>Mine</p>' + html);
  });
}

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

test('a description needs a whole editor block, even when the words look like markup', () => {
  for (const text of [
    'First line<br>second line', 'Use <hr> here', 'See <a href="https://example.com">the page</a>',
    '<a href="https://example.com">the page</a>', '<b>Note:</b> check stock', '<strong>First</strong><p>More</p>',
    '<span style="color:red">Text</span>', '<br><img src="https://example.com/a">', '<img src="x"></img>',
    'Wrap it in <code>List<S></code>', 'Here is the template\n~~~html\n<p>Hello</p>\n~~~', '<p>First</p> and more',
    '| Col |\n| --- |\n| Line 1<br>Line 2 |', '<p>One line', '<p>Second <S>',
  ]) {
    assert.equal(isRichText(text), false, text);
    assert.equal(htmlToText(taskDescriptionHtml(text), { blockSeparator: '\n' }).trim(), text);
  }
});

test('only well-formed editor tags are markup inside a rich description', () => {
  for (const text of [
    'Return List<S> and List<B> and List<P> and Map<K, V>', 'fn foo<T: Clone>(x: T) -> Result<T, E>',
    'Check if a<b && c>d', 'List<s> and Set<i>', 'a<b and a<c', '<b made-up="x">literal</b>',
    '<img>', '<input>', '<input type="text">', '<img src="x" onerror="bad()">', '<script>literal</script>', '<a href="javascript:bad()">text</a>',
  ]) {
    const html = taskDescriptionHtml('<p>' + text + '</p>');
    assert.equal(htmlToText(html).trim(), text);
    assert.equal(taskDescriptionHtml(html), html);
  }
});

test('plain task previews preserve typed text and decode one layer of editor markup', () => {
  const plain = 'Use Array<string> &amp; <br> literally\nSecond line';
  assert.equal(taskDescriptionText(plain), plain);
  assert.equal(taskDescriptionText(taskDescriptionHtml(plain)), plain);
  assert.equal(taskDescriptionText('<p>A&lt;B&gt; and C<S></p><p>Other<br>line</p>'), 'A<B> and C<S>\nOther\nline');
});

test('editor attributes may contain quoted comparisons', () => {
  for (const html of [
    '<p><img src="/api/files/1" alt="a < b chart"></p>',
    "<p><a href='/help' title='x < y and y > z'>Read</a></p>",
  ]) {
    assert.equal(taskDescriptionHtml(html), html);
  }
  assert.equal(taskDescriptionText('<p><a href="/help" title="1 < 2">Read</a></p>'), 'Read');
});

test('a description as plain text keeps its paragraphs and lists and reads the same after a round trip', () => {
  const html = '<h2>Plan</h2><p>First <strong>line</strong><br>second</p><p></p><p>See <a href="https://example.com/x">notes</a></p>'
    + '<ul><li><p>One</p></li><li data-checked="true"><label><input type="checkbox" checked></label><div><p>Two</p></div></li></ul><img src="/files/1">';
  const text = 'Plan\nFirst line\nsecond\n\nSee notes\n- One\n- Two';
  assert.equal(descriptionToPlainText(html), text);
  assert.equal(descriptionToPlainText(plainTextToHtml(text)), text);
  assert.equal(descriptionToPlainText('a <b> & c\n\nd'), 'a <b> & c\n\nd');
  assert.equal(descriptionToPlainText(plainTextToHtml('a <b> & c\n\nd')), 'a <b> & c\n\nd');
  assert.equal(descriptionToPlainText(null), '');
});

test('plain text from a long broken list stays fast', () => {
  const started = Date.now();
  descriptionToPlainText(`<p>${'<li "'.repeat(20_000)}</p>`);
  assert.ok(Date.now() - started < 2_000);
});

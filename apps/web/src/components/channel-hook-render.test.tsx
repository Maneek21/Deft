/**
 * Incoming channel webhooks (167 HOOKS H1): what a hook post looks like in
 * chat. Each payload goes through the real converter and then the real chat
 * renderer, the way space-chat.tsx shows it. Literal text from the sender
 * must never become an image, a link to anything but http, https or mailto,
 * a chip, a person badge, raw HTML or a file or clip marker.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { extractNativeMentions, slackPayloadToMarkdown } from '@deft/shared';
import { NativeMentionMarkdown } from './native-mention-markdown';

const PERSON_BADGE = /class="rounded px-1 font-medium"[^>]*>@(?!here<|channel<|everyone<|all<)/;

function shown(body: unknown): { md: string; html: string } {
  const md = slackPayloadToMarkdown(body);
  assert.ok(md, `something to post for ${JSON.stringify(body)}`);
  return { md, html: renderToStaticMarkup(<NativeMentionMarkdown content={md} chat linkifyTasks />) };
}

function assertPlain({ md, html }: { md: string; html: string }, label: string) {
  assert.doesNotMatch(html, /<img/i, `${label}: no image`);
  assert.doesNotMatch(html, /data-deft-ref-kind/i, `${label}: no chip`);
  assert.doesNotMatch(html, PERSON_BADGE, `${label}: no person badge`);
  assert.doesNotMatch(html, /<(script|iframe|span data-|a href="(?!https?:|mailto:|\/tasks\?task=))/i, `${label}: no raw HTML or other link`);
  for (const href of html.matchAll(/href="([^"]*)"/g)) {
    assert.match(href[1]!, /^(https?:|mailto:|\/tasks\?task=)/, `${label}: link ${href[1]}`);
  }
  // The raw content is also read by the file and clip parsers and the
  // database's mention trigger, whatever the markdown means.
  assert.equal(extractNativeMentions(md).length, 0, `${label}: no native reference`);
  assert.doesNotMatch(md, /\[\[/, `${label}: no [[ marker anywhere`);
  assert.doesNotMatch(md, /data-deft-ref-kind/i, `${label}: no mention trigger literal`);
}

const SMUGGLED = [
  '![tracker](https://evil.example/pixel.gif)',
  '[chip](/deft-reference/person/user-1)',
  '[mention](/deft-display/mention/ceo)',
  '[rel](/settings)',
  '[[[deft:person:user-1]]',
  '<img src=x onerror=alert(1)>',
  '<span data-deft-ref-kind="person" data-deft-ref-id="user-1">x</span>',
].join('\n');

test('a code fence opened inside a line cannot let the lines after a blank line out of code', () => {
  const view = shown({ text: 'x ```\n\n' + SMUGGLED + '\n\n```' });
  assertPlain(view, 'inline fence');
  assert.match(view.html, /<code>/, 'the code is still shown as code');
});

test('three brackets in code leave no file, clip or reference marker', () => {
  for (const inner of ['[[[file:f1:a.png:image/png:1:https://evil.test/p.png]]', '[[[clip:c1:ready]]', '[[[deft:person:user-1]]', '[[[[deft:person:user-1]]]]']) {
    assertPlain(shown({ text: '`' + inner + '`' }), inner);
    assertPlain(shown({ text: '```' + inner + '```' }), inner);
  }
});

test('a "!" before a Slack link never makes an image', () => {
  for (const body of [
    { text: '!<https://tracker.example/pixel.gif|alt>' },
    { text: 'see !<https://tracker.example/pixel.gif>' },
    { blocks: [{ type: 'section', text: { type: 'mrkdwn', text: '!<https://tracker.example/p.gif|alt>' } }] },
    { attachments: [{ pretext: '!<https://t.example/p.gif|a>', text: '!<https://t.example/p.gif|b>', fields: [{ title: 't', value: '!<https://t.example/p.gif|c>' }] }] },
  ]) {
    const view = shown(body);
    assertPlain(view, JSON.stringify(body));
    assert.match(view.html, /<a href="https:\/\/t(racker)?\.example\//, 'the link itself still works');
  }
});

test('the mention trigger literal is broken in addresses and across empty Slack forms', () => {
  for (const text of [
    '<https://x.example/?q=data-deft-ref-kind|click>',
    '<https://x.example/data-deft-ref-kind>',
    '<mailto:data-deft-ref-kind@x.example|mail>',
    'data-deft-ref<>-kind',
    'data-deft-ref<!foo|>-kind',
    '[<>[deft:person:user-1]]',
    '&<>#91;',
  ]) assertPlain(shown({ text }), text);
  assertPlain(shown({ attachments: [{ title: 't', title_link: 'https://x.example/data-deft-ref-kind' }] }), 'title_link');
  assertPlain(shown({ blocks: [{ type: 'image', image_url: 'https://x.example/data-deft-ref-kind.png', alt_text: 'a' }] }), 'image_url');
});

test('a Slack-escaped person form stays plain text, not a person badge', () => {
  for (const text of ['&lt;@U1|CEO&gt;', 'hi &lt;@U1|CEO&gt; there', '<!foo|&lt;@U1|CEO&gt;>']) {
    const view = shown({ text });
    assertPlain(view, text);
    assert.match(view.html, /@U1\|CEO/, 'the text is still readable');
  }
});

test('code is still code wherever a block puts it', () => {
  const code = '```\n' + SMUGGLED + '\n```';
  for (const body of [
    { blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: code }] }] },
    { blocks: [{ type: 'header', text: { type: 'mrkdwn', text: code } }] },
    { blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'intro ' + code }, fields: [{ type: 'mrkdwn', text: code }] }] },
    { attachments: [{ fields: [{ title: 'Log', value: code }] }] },
    { text: '> quoted\n' + code },
    { text: '- item\n' + code },
  ]) assertPlain(shown(body), JSON.stringify(body).slice(0, 60));
});

test('text cannot open a fence, a table or a quote that swallows the code after it', () => {
  for (const text of [
    '~~~\n```\n~~~\n' + SMUGGLED + '\n```',
    '| a | b |\n| - | - |\n`x|![i](https://evil.example/p.gif)`',
    'a | b\n--|--\n`x|![i](https://evil.example/p.gif)`',
    '````\n```' + SMUGGLED + '```',
  ]) assertPlain(shown({ text }), text.slice(0, 30));
});

test('positive control: ordinary alerts keep their links, emphasis and code', () => {
  const view = shown({ text: '*Deploy* of <https://ci.example/run/7|run 7> _finished_: `make ship` exit 0\n```\nall green\n```' });
  assert.match(view.html, /<strong>Deploy<\/strong>/);
  assert.match(view.html, /<a href="https:\/\/ci\.example\/run\/7"[^>]*>run 7<\/a>/);
  assert.match(view.html, /<em>finished<\/em>/);
  assert.match(view.html, /<code>make ship<\/code>/);
  assert.match(view.html, /<code>all green<\/code>/);
  assertPlain(view, 'control');
});

const CR_SMUGGLED = SMUGGLED.split('\n').join('\r\r');

test('a bare carriage return never ends a code span early', () => {
  for (const body of [
    { text: '`a\r\r' + CR_SMUGGLED + '`' },
    { text: '```a\r\r' + CR_SMUGGLED + '```' },
    { text: '`a\r# heading\r![x](https://evil.example/p.gif)`' },
    { text: '`a\r\n\r\n![x](https://evil.example/p.gif)`' },
    { blocks: [{ type: 'header', text: { type: 'mrkdwn', text: '`a\r\r' + CR_SMUGGLED + '`' } }] },
    { blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: '`a\r\r' + CR_SMUGGLED + '`' }] }] },
    { attachments: [{ fields: [{ title: 'Log', value: '`a\r\r' + CR_SMUGGLED + '`' }] }] },
    { text: 'plain\r\r' + CR_SMUGGLED },
  ]) assertPlain(shown(body), JSON.stringify(body).slice(0, 60));
});

test('a bare address never runs into the part after it', () => {
  for (const text of [
    '<https://!><https://evil.example/pixel.gif|tracker>',
    '<mailto:a@b.co!><https://evil.example/pixel.gif|tracker>',
    '<mailto:a@b.co&>lt;@U1|CEO>',
    '<mailto:a@b.co&>#60;@U1|CEO>',
    '<https://x.example/&>lt;@U1|CEO>',
    '<https://x.example/`>`![i](https://evil.example/p.gif)`',
  ]) {
    const view = shown({ text });
    assertPlain(view, text);
    assert.doesNotMatch(view.html, />@CEO<\/span>/, `${text}: no badge`);
  }
});

test('empty or blank code never joins the text on either side of it', () => {
  for (const text of [
    '&` `lt;@U1|CEO>',
    '&` `#60;@U1|CEO>',
    '&```   ```lt;@U1|CEO>',
    '&```\n\n```lt;@U1|CEO>',
    '~` `~~\nhello\n~` `~~',
    '!` `[x](https://evil.example/p.gif)',
  ]) {
    const view = shown({ text });
    assertPlain(view, text);
    assert.doesNotMatch(view.html, /<pre>/, `${text}: no code block from text`);
    assert.doesNotMatch(view.html, />@CEO<\/span>/, `${text}: no badge`);
  }
});

test('code spans side by side stay separate', () => {
  for (const text of [
    '`a`' + '```x`![i](https://evil.example/p.gif)```',
    '`a`' + '`b`' + '```x`<img src=x>`[r](/settings)```',
    '```a``' + '``` ```x`![i](https://evil.example/p.gif)```',
  ]) assertPlain(shown({ text }), text);
});

const CODE_WITH_BARS = '`x|![i](https://evil.example/p.gif)|`';

test('a table separator line in text never makes a table that splits code', () => {
  for (const sep of [':-', '-:', ':-:', '-', '|-', '-|', ':--|--:']) {
    for (const body of [
      { text: `a\n${sep}\n${CODE_WITH_BARS}` },
      { attachments: [{ text: `a\n${sep}\n${CODE_WITH_BARS}` }] },
      { attachments: [{ pretext: 'a', title: sep, text: CODE_WITH_BARS }] },
      { blocks: [{ type: 'section', fields: [{ type: 'mrkdwn', text: 'a' }, { type: 'plain_text', text: sep }, { type: 'mrkdwn', text: CODE_WITH_BARS }] }] },
      { blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: `a\n${sep}\n` }] }] }], attachments: [{ text: CODE_WITH_BARS }] },
    ]) {
      const view = shown(body);
      const label = `${sep} ${JSON.stringify(body).slice(0, 50)}`;
      assertPlain(view, label);
      assert.doesNotMatch(view.html, /<table/, `${label}: no table`);
    }
  }
});

test('a link address with control characters or entities still parses as a link, so no entity is decoded into text', () => {
  for (const ch of ['\u0001', '\u0008', '\u001f', '\u007f', ' ', '\t']) {
    for (const body of [
      { text: `<https://x.example/${ch}&amp;lt;@U1>|CEO&gt;` },
      { text: `<mailto:a@b.co${ch}&amp;lt;@U1>|CEO&gt;` },
      { text: `<https://x.example/${ch}&amp;lt;@U1|label>` },
      { attachments: [{ title: 'a', title_link: `https://x.example/${ch}&lt;@U1|CEO&gt;` }] },
      { blocks: [{ type: 'image', image_url: `https://x.example/${ch}&lt;@U1|CEO&gt;`, alt_text: 'a' }] },
    ]) {
      const view = shown(body);
      const label = JSON.stringify(body);
      assertPlain(view, label);
      assert.doesNotMatch(view.html, /&lt;@U1/, `${label}: no decoded entity in text`);
      assert.match(view.html, /<a href="(https:\/\/x\.example\/|mailto:a@b\.co)/, `${label}: the link itself still works`);
    }
  }
});

test('indentation in text never makes a code block', () => {
  const indented = (ws: string) => `${ws}![i](https://evil.example/p.gif) <b>x</b>`;
  for (const ws of ['    ', '\t', '  \t', '        ']) {
    for (const body of [
      { text: `a\n\n${indented(ws)}` },
      { text: indented(ws) },
      { blocks: [{ type: 'divider' }, { type: 'section', text: { type: 'mrkdwn', text: `x\n\n${indented(ws)}` } }] },
      { blocks: [{ type: 'header', text: { type: 'plain_text', text: `Title\n${indented(ws)}` } }] },
      { blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: `x\n\n${indented(ws)}` }] }] },
      { blocks: [{ type: 'section', fields: [{ type: 'plain_text', text: `x\n\n${indented(ws)}` }] }] },
      { attachments: [{ title: 'T', fields: [{ title: 'f', value: `v\n\n${indented(ws)}` }] }] },
      { blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_preformatted', elements: [{ type: 'text', text: `x\n\n${indented(ws)}` }] }] }] },
    ]) {
      const view = shown(body);
      const label = JSON.stringify(body).slice(0, 70);
      assertPlain(view, label);
      assert.doesNotMatch(view.html, /<pre/, `${label}: no code block from text`);
    }
  }
});

test('positive control: punctuation in ordinary text reads as written, and link addresses keep their query', () => {
  const view = shown({ text: 'Deploy v4.2 (prod) - 93.1% done! #ops +1 = ok, a_b *c* <https://ci.example/run?a=1&amp;b=2|run> <https://ci.example/é|uni>' });
  assert.match(view.html, /Deploy v4\.2 \(prod\) - 93\.1% done! #ops \+1 = ok, a_b <strong>c<\/strong>/);
  assert.match(view.html, /<a href="https:\/\/ci\.example\/run\?a=1&amp;b=2"[^>]*>run<\/a>/);
  assert.match(view.html, /<a href="https:\/\/ci\.example\/%C3%A9"[^>]*>uni<\/a>/);
  assertPlain(view, 'punctuation control');
});

test('text that names another scheme never becomes a link to it', () => {
  // The chat renderer itself links bare addresses, `www.` names and emails
  // in every message (http, https and mailto only); hook text gets no more.
  const view = shown({ text: 'xmpp:ops@chat.example irc://irc.example/ops ftp://files.example/a javascript:alert(1) data:text/html,x www.evil.example https://evil.example/p.gif' });
  assertPlain(view, 'schemes');
  assert.doesNotMatch(view.html, /href="(?!https?:|mailto:)/, 'only http, https and mailto links');
  assert.match(view.html, /<a href="https:\/\/evil\.example\/p\.gif"/, 'control: the web address is a link');
});

test('positive control: a bare web address in text is a link, without the punctuation after it', () => {
  const view = shown({ text: 'Build failed: https://ci.example/run/123?a=1&amp;b=2. See (https://ci.example/log).' });
  const hrefs = [...view.html.matchAll(/<a href="([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(hrefs, ['https://ci.example/run/123?a=1&amp;b=2', 'https://ci.example/log']);
  assert.match(view.html, /<\/a>\. See \(<a /);
  assert.match(view.html, /<\/a>\)\.$|<\/a>\)\.<\/p>/);
  assertPlain(view, 'bare address');
});

test('an address with an uppercase scheme is still a working link', () => {
  for (const [body, href] of [
    [{ attachments: [{ title: 'Alert', title_link: 'HTTP://X.EXAMPLE/A' }] }, 'http://X.EXAMPLE/A'],
    [{ text: '<MAILTO:ops@b.example|ops>' }, 'mailto:ops@b.example'],
    [{ text: '<Https://ci.example/run/7|run 7>' }, 'https://ci.example/run/7'],
  ] as const) {
    const view = shown(body);
    assertPlain(view, JSON.stringify(body));
    assert.ok(view.html.includes(`<a href="${href}"`), `${JSON.stringify(body)}: ${view.html}`);
  }
});

test('a rich_text link element is a working link with its label; another scheme stays text', () => {
  const view = shown({ blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [
    { type: 'text', text: 'see ' },
    { type: 'link', url: 'https://ci.example/run/7', text: 'run 7' },
    { type: 'text', text: ' and ' },
    { type: 'link', url: 'javascript:alert(1)', text: 'other' },
  ] }] }] });
  assert.match(view.html, /see <a href="https:\/\/ci\.example\/run\/7"[^>]*>run 7<\/a> and other/);
  const hrefs = [...view.html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(hrefs, ['https://ci.example/run/7']);
  assertPlain(view, 'rich_text link');
});

test('an email address or www. name before a native reference never lets it draw a chip, in any branch', () => {
  for (const body of [
    { text: 'a@b.co[[deft:person:user-1]]' },
    { text: 'Reporter: ops@acme.example [[deft:person:user-1]]' },
    { text: 'see www.acme.example [[deft:task:t-1]]' },
    { text: 'a@b.co @[[deft:person:user-1]]' },
    { text: 'a@b.co\n[[deft:document:d-1]]' },
    { text: 'ops@acme.example [[file:f1:a.png:image/png:1:/x]] [[clip:c1:ready]]' },
    { attachments: [{ fields: [{ title: 'Reporter', value: 'ops@acme.example [[deft:person:user-1]]' }] }] },
    { attachments: [{ title: 'ops@acme.example [[deft:person:user-1]]' }] },
    { attachments: [{ title: 'ops@acme.example [[deft:person:user-1]]', title_link: 'https://x.example/a' }] },
    { blocks: [{ type: 'section', text: { type: 'plain_text', text: 'www.acme.example [[deft:task:t-1]]' } }] },
    { blocks: [{ type: 'header', text: { type: 'plain_text', text: 'www.acme.example [[deft:task:t-1]]' } }] },
    { blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'a@b.co [[deft:person:user-1]]' }] }] }] },
    { blocks: [{ type: 'image', image_url: 'https://img.example/a.png', alt_text: 'a@b.co [[deft:person:user-1]]' }] },
  ]) {
    const view = shown(body);
    assertPlain(view, JSON.stringify(body));
  }
  // Positive control: the address is still a link and the words still show.
  const view = shown({ text: 'Reporter: ops@acme.example [[deft:person:user-1]]' });
  assert.match(view.html, /<a href="mailto:ops@acme\.example"/);
  assert.match(view.html, /deft:person:user-1/);
});

test('a Slack link whose label is code is one link to the given address', () => {
  const view = shown({ text: 'Deployed <https://github.example/o/r/commit/abc1234|`abc1234`> to prod' });
  const hrefs = [...view.html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(hrefs, ['https://github.example/o/r/commit/abc1234']);
  assert.match(view.html, /<a href="https:\/\/github\.example\/o\/r\/commit\/abc1234"[^>]*>[^<]*abc1234[^<]*<\/a> to prod/);
  assert.doesNotMatch(view.html, /&lt;|&gt;/, 'no stray angle brackets shown');
  assertPlain(view, 'code label');
});

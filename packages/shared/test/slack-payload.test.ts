/**
 * Incoming channel webhooks (167 HOOKS H1): a Slack-style payload becomes
 * Deft chat markdown. Literal text can never become a link, an image, raw
 * HTML, a native reference, a file marker or a mention trigger; only links
 * the converter builds itself (http, https, mailto) survive.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractNativeMentions } from '../src/native-mentions.js';
import { SLACK_PAYLOAD_TEXT_MAX, readSlackPayload, slackPayloadToMarkdown } from '../src/slack-payload.js';

const md = (body: unknown) => slackPayloadToMarkdown(body);

/** Every form a hostile payload could use to reach past plain text. */
function assertInert(out: string) {
  assert.equal(extractNativeMentions(out).length, 0, `no native reference in ${out}`);
  assert.doesNotMatch(out, /\[\[/, 'no [[ marker anywhere');
  assert.doesNotMatch(out, /data-deft-ref-kind/, 'no mention trigger literal');
  assert.doesNotMatch(out, /(^|[^\\])!\[/, 'no markdown image');
  // An unescaped `]` (even run of backslashes before it) that opens `(`.
  assert.doesNotMatch(out, /(^|[^\\])(\\\\)*\]\((?!https?:|mailto:)/, 'no link to anything but http, https or mailto');
  assert.doesNotMatch(out, /(^|[^\\])</, 'no raw angle bracket');
  assert.ok(!out.trimStart().startsWith('<'));
}

test('nothing to post gives null', () => {
  for (const body of [null, 'text', 42, {}, { text: '' }, { text: '   ' }, { blocks: [{ type: 'actions' }] }, { attachments: [{ color: '#f00' }] }]) {
    assert.equal(md(body), null, JSON.stringify(body));
  }
});

test('mrkdwn emphasis becomes Deft markdown; code stays as it is', () => {
  assert.equal(md({ text: '*Deploy* _finished_ ~late~' }), '**Deploy** *finished* ~~late~~');
  assert.equal(md({ text: 'run `a < b && *c*` now' }), 'run `a < b && *c*` now');
  // A code block becomes one code span per line, so it stays code wherever a block puts it.
  assert.equal(md({ text: '```\nif (x < 1) { y(); }\nrun `x`\n```' }), '`if (x < 1) { y(); }`\n`` run `x` ``');
});

test('Slack links keep http, https and mailto only', () => {
  assert.equal(md({ text: '<https://ci.example/run/7|Run 7> passed' }), '[Run 7](https://ci.example/run/7) passed');
  assert.equal(md({ text: 'see <https://ci.example/run/7>' }), 'see [https://ci\\.example/run/7](https://ci.example/run/7)');
  assert.equal(md({ text: '<mailto:ops@example.test|mail ops>' }), '[mail ops](mailto:ops@example.test)');
  const js = md({ text: '<javascript:alert(1)|x>' })!;
  assert.equal(js, 'x');
  assert.equal(md({ text: '<ftp://files.example/a|files>' }), 'files');
});

test('broadcasts, people and channels stay plain text', () => {
  assert.equal(md({ text: '<!channel> <!here> <!everyone>' }), '@channel @here @everyone');
  assert.equal(md({ text: 'ping <@U123|rhea> and <@U456>' }), 'ping @rhea and @U456');
  assert.equal(md({ text: 'in <#C123|deploys> or <#C999>' }), 'in \\#deploys or \\#C999');
});

test('Slack escapes are undone after the links are read, and the result is still inert', () => {
  assert.equal(md({ text: 'a &amp; b' }), 'a \\& b');
  const out = md({ text: '&lt;img src=x onerror=alert(1)&gt; and &lt;@U1|ceo&gt;' })!;
  assertInert(out);
  assert.match(out, /^\\<img/);
});

test('a leading tag is escaped, so the renderer never treats the post as HTML', () => {
  const out = md({ text: '<b>hi</b>' })!;
  assertInert(out);
  const html = md({ text: '&lt;b&gt;bold&lt;/b&gt;' })!;
  assertInert(html);
  assert.ok(html.startsWith('\\<'));
});

test('native references, file and clip markers and the mention trigger are broken in every branch', () => {
  const nasty = '[[deft:person:user-1]] [[file:f1:a.png:image/png:1:/x]] [[clip:c1:ready]] <span data-deft-ref-kind="person">x</span>';
  const bodies = [
    { text: nasty },
    { blocks: [{ type: 'section', text: { type: 'mrkdwn', text: nasty }, fields: [{ type: 'plain_text', text: nasty }] }] },
    { blocks: [{ type: 'header', text: { type: 'plain_text', text: nasty } }] },
    { blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: nasty }] }] },
    { blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: nasty }] }] }] },
    { blocks: [{ type: 'image', image_url: 'https://img.example/a.png', alt_text: nasty }] },
    { attachments: [{ pretext: nasty, title: nasty, title_link: 'https://x.example', text: nasty, fields: [{ title: nasty, value: nasty }] }] },
    { text: '`' + nasty + '`' },
  ];
  for (const body of bodies) {
    const out = md(body)!;
    assert.ok(out, JSON.stringify(body));
    assert.equal(extractNativeMentions(out).length, 0, out);
    assert.doesNotMatch(out, /data-deft-ref-kind/, out);
    assert.doesNotMatch(out, /\[\[(file|clip|deft):/, out);
  }
});

test('markdown images and relative or unsafe links in literal text stay text', () => {
  for (const text of [
    '![pixel](https://tracker.example/p.gif)',
    '[open](/deft-reference/task/t-1)',
    '[open](/deft-display/mention/x)',
    '[click](javascript:alert(1))',
    '[rel](../settings)',
  ]) {
    const out = md({ text })!;
    assertInert(out);
  }
});

test('blocks: header, section with fields, context, divider, rich_text, image; actions and unknown dropped', () => {
  const out = md({
    text: 'fallback only',
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: 'Release 4.2' } },
      { type: 'section', text: { type: 'mrkdwn', text: '*Status:* green' }, fields: [{ type: 'mrkdwn', text: '*Env*\nprod' }, { type: 'plain_text', text: 'eu-west' }] },
      { type: 'divider' },
      { type: 'context', elements: [{ type: 'mrkdwn', text: 'by Rhea' }, { type: 'plain_text', text: '2 min ago' }] },
      { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'notes ' }, { type: 'link', url: 'https://notes.example', text: 'here' }] }] },
      { type: 'image', image_url: 'https://img.example/chart.png', alt_text: 'chart' },
      { type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'Approve' } }] },
      { type: 'mystery', text: 'gone' },
    ],
  })!;
  assert.equal(out, [
    '### Release 4\\.2',
    '**Status:** green\n**Env**\nprod\neu\\-west',
    '---',
    '*by Rhea · 2 min ago*',
    'notes [here](https://notes.example)',
    '[chart](https://img.example/chart.png)',
  ].join('\n\n'));
  assert.doesNotMatch(out, /fallback only|Approve|gone/);
});

test('text is used when the blocks give nothing', () => {
  assert.equal(md({ text: 'plain', blocks: [{ type: 'actions' }] }), 'plain');
});

test('an image block never becomes an image, and a non-http image is just its alt text', () => {
  assert.equal(md({ blocks: [{ type: 'image', image_url: 'https://img.example/a.png', alt_text: 'a' }] }), '[a](https://img.example/a.png)');
  assert.equal(md({ blocks: [{ type: 'image', image_url: 'data:image/png;base64,AAAA', alt_text: 'b' }] }), 'b');
});

test('Grafana-style attachments-only payload', () => {
  const out = md({
    attachments: [{
      color: '#D63232',
      fallback: '[Alerting] CPU high',
      title: '[Alerting] CPU high',
      title_link: 'https://grafana.example/d/abc?orgId=1',
      text: 'CPU above 90% for 5m',
      fields: [{ title: 'host', value: 'web-3', short: true }, { title: 'value', value: '93.1', short: true }],
    }],
  })!;
  assert.equal(out, '[\\[Alerting\\] CPU high](https://grafana.example/d/abc?orgId=1)\nCPU above 90% for 5m\n**host**: web\\-3\n**value**: 93\\.1');
  assertInert(out);
});

test('Sentry-style attachments payload with pretext; fallback is used only when nothing else gives text', () => {
  const out = md({
    attachments: [{ pretext: 'New issue in *checkout*', title: 'TypeError: x is undefined', title_link: 'https://sentry.example/issues/42/', text: 'app/cart.js in total' }],
  })!;
  assert.equal(out, 'New issue in **checkout**\n[TypeError: x is undefined](https://sentry.example/issues/42/)\napp/cart\\.js in total');
  assert.equal(md({ attachments: [{ fallback: 'Only fallback' }] }), 'Only fallback');
});

test('text and attachments both post, text first', () => {
  assert.equal(md({ text: 'Deploy done', attachments: [{ text: 'v4.2 to prod' }] }), 'Deploy done\n\nv4\\.2 to prod');
});

test('a link label or address cannot break out of the markdown link', () => {
  const out = md({ text: '<https://x.example/a)b(c|label](https://evil.example)>' })!;
  assertInert(out);
  assert.equal(out, '[label\\]\\(https://evil\\.example\\)](https://x.example/a%29b%28c)');
});

test('an entity cannot spell a marker the renderer would decode', () => {
  const out = md({ text: '&amp;#91;&amp;#91;deft:person:u1]] and &amp;lt;b&amp;gt;' })!;
  assertInert(out);
  assert.match(out, /\\&\\#91;\\&\\#91;deft/);
  assert.match(out, /\\&lt;b\\&gt;/);
});

test('mention trigger literal is broken even in plain prose', () => {
  const out = md({ text: 'attr data-deft-ref-kind here' })!;
  assert.doesNotMatch(out, /data-deft-ref-kind/);
  assert.match(out, /data\\-deft\\-ref/);
});

test('very large payloads under the body limit convert without overflowing the stack', () => {
  assert.doesNotThrow(() => md({ text: '```' + '`a'.repeat(200_000) + '```' }));
  assert.doesNotThrow(() => md({ blocks: [{ type: 'section', fields: Array(200_000).fill({ type: 'mrkdwn', text: 'x' }) }] }));
  assert.doesNotThrow(() => md({ blocks: [{ type: 'context', elements: Array(200_000).fill({ type: 'mrkdwn', text: 'x' }) }] }));
  assert.doesNotThrow(() => md({ attachments: [{ fields: Array(200_000).fill({ title: 't', value: 'v' }) }] }));
  let deep: unknown = { type: 'text', text: 'bottom' };
  for (let i = 0; i < 100_000; i++) deep = { type: 'rich_text_section', elements: [deep] };
  assert.doesNotThrow(() => md({ blocks: [{ type: 'rich_text', elements: [deep] }] }));
  // Positive control: an ordinary large post still converts.
  assert.equal(md({ text: 'ok '.repeat(1000).trim() }), 'ok '.repeat(1000).trim());
});


test('a huge payload stops converting once it is past the message limit, so it is refused fast and never cut', () => {
  const field = { type: 'mrkdwn', text: '*bold* _it_ ~gone~ `code` <https://x.example/a|a>' };
  for (const body of [
    { blocks: [{ type: 'section', fields: Array(250_000).fill(field) }] },
    { blocks: [{ type: 'context', elements: Array(250_000).fill(field) }] },
    { blocks: Array(250_000).fill({ type: 'section', text: field }) },
    { attachments: [{ fields: Array(250_000).fill({ title: 't', value: field.text }) }] },
    { attachments: Array(250_000).fill({ text: field.text }) },
  ]) {
    const started = performance.now();
    const out = md(body)!;
    const took = performance.now() - started;
    assert.ok(out.length > 10_000, 'the result is over the limit, so the route refuses it');
    assert.ok(took < 1500, `converted in ${Math.round(took)} ms`);
  }
});

test('every markdown punctuation mark in literal text is escaped; plain marks stay readable', () => {
  assert.equal(md({ text: 'a-b 1. c) #d +e =f |g| {h} $i ^j' }), 'a\\-b 1\\. c\\) \\#d \\+e \\=f \\|g\\| \\{h\\} \\$i \\^j');
  assert.equal(md({ text: "a/b, c; d? 50% 'q' \"r\" x@y.co: z" }), "a/b, c; d? 50% 'q' \"r\" x@y\\.co: z");
});

test('one large field converts in time that grows with its length, not its square', () => {
  const spaces = ' '.repeat(120_000);
  for (const [label, body] of [
    ['spaces in a link label', { text: `<https://x.example|${spaces}x>` }],
    ['spaces in a linked title', { attachments: [{ title: `${spaces}x`, title_link: 'https://x.example' }] }],
    ['spaces in an image alt text', { blocks: [{ type: 'image', image_url: 'https://x.example/a', alt_text: `${spaces}x` }] }],
    ['bare addresses', { text: 'https://a.co/x '.repeat(30_000) }],
    ['Slack links', { text: '<https://a.co|x>'.repeat(30_000) }],
    ['code spans', { text: '`a`'.repeat(60_000) }],
  ] as const) {
    const started = performance.now();
    md(body);
    const took = performance.now() - started;
    assert.ok(took < 1500, `${label}: converted in ${Math.round(took)} ms`);
  }
});

test('rich_text link elements post as links, label plus address; bare web addresses in its text are links too', () => {
  const rich = (...elements: unknown[]) => md({ blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements }] }] });
  assert.equal(rich({ type: 'text', text: 'see ' }, { type: 'link', url: 'https://ci.example/run/7', text: 'run 7' }), 'see [run 7](https://ci.example/run/7)');
  assert.equal(rich({ type: 'link', url: 'https://ci.example/run/7' }), '[https://ci\\.example/run/7](https://ci.example/run/7)');
  assert.equal(rich({ type: 'link', url: 'MAILTO:ops@b.example', text: 'ops' }), '[ops](mailto:ops@b.example)');
  assert.equal(rich({ type: 'text', text: 'log at https://ci.example/log.' }), 'log at [https://ci\\.example/log](https://ci.example/log)\\.');
  // Lists keep one item per line, links included.
  assert.equal(
    md({ blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_list', elements: [
      { type: 'rich_text_section', elements: [{ type: 'link', url: 'https://a.example/1', text: 'one' }] },
      { type: 'rich_text_section', elements: [{ type: 'text', text: 'two' }] },
    ] }] }] }),
    '[one](https://a.example/1)\ntwo',
  );
});

test('a rich_text link to any other scheme is its label as text, and text in rich_text never becomes markup', () => {
  const rich = (...elements: unknown[]) => md({ blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements }] }] })!;
  for (const url of ['javascript:alert(1)', 'data:text/html,x', '/settings', '//evil.example/a', 'ftp://files.example/a']) {
    const out = rich({ type: 'link', url, text: 'click' });
    assert.equal(out, 'click', url);
  }
  assert.equal(rich({ type: 'link', url: 'javascript:alert(1)' }), 'javascript:alert\\(1\\)');
  const hostile = rich(
    { type: 'link', url: 'https://x.example/a)b](/deft-reference/person/u1)', text: '](/deft-reference/person/u1) ![i](https://e.example/p.gif) [[deft:person:u1]]' },
    { type: 'text', text: ' *not bold* [x](/settings) <@U1> | --- |' },
  );
  assertInert(hostile);
  assert.doesNotMatch(hostile, /\*\*/, 'rich_text text is never emphasis');
  assert.match(hostile, /^\[[^\n]*\]\(https:\/\/x\.example\/a%29b%5D%28\/deft-reference\/person\/u1%29\) /, 'one link, its address kept whole');
});

test('an escaped double bracket is broken as well, so no later reading of the text can join it into a marker', () => {
  for (const body of [
    { text: 'ops@acme.example [[deft:person:user-1]]' },
    { text: '[[[[file:f1:a.png:image/png:1:/x]]' },
    { attachments: [{ title: '[[deft:task:t-1]]', title_link: 'https://x.example/a' }] },
    { blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: '[[clip:c1:ready]]' }] }] }] },
  ]) {
    const out = md(body)!;
    assertInert(out);
    assert.doesNotMatch(out, /\\\[\\\[/, `${JSON.stringify(body)} -> ${out}`);
  }
  // Positive control: one bracket is still just an escaped bracket.
  assert.equal(md({ text: '[a] b' }), '\\[a\\] b');
});

test('a Slack link form is read before code, so a code label stays inside its link', () => {
  assert.equal(
    md({ text: 'Deployed <https://github.example/o/r/commit/abc1234|`abc1234`>' }),
    'Deployed [\\`abc1234\\`](https://github.example/o/r/commit/abc1234)',
  );
  // Positive controls: code holding a Slack form keeps it as code, and a
  // fence that starts first still wins.
  assert.equal(md({ text: '`<https://x.example|x>`' }), '`<https://x.example|x>`');
  assert.equal(md({ text: '```\n<https://x.example|x>\n```' }), '`<https://x.example|x>`');
});

test('text that is only invisible characters has nothing to post', () => {
  for (const body of [
    { text: '\u200b\u200b' },
    { text: '\u00ad \u200d\ufeff\u2060' },
    { text: '\u200b\n\u00a0\u200b' },
    { blocks: [{ type: 'section', text: { type: 'plain_text', text: '\u2060' } }] },
    { blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: '\u200b' }] }] }] },
    { attachments: [{ title: '\u200b', text: '\u200c' }] },
    { text: '\u034f' },
    { text: '\u3164 \ufe0f\u{e0100}' },
    { text: '\u2800' },
    { text: '\u2800\u2800 \u2800' },
    { text: '\u0001' },
    { text: '\u0085\u009b\u007f' },
  ]) {
    assert.equal(md(body), null, JSON.stringify(body));
  }
  // Positive controls: anything visible posts, emoji with joiners included.
  assert.equal(md({ text: '\u200bhi' }), '\u200bhi');
  assert.equal(md({ text: '👩\u200d💻' }), '👩\u200d💻');
  assert.equal(md({ text: '1\ufe0f\u20e3' }), '1\ufe0f\u20e3');
  assert.equal(md({ text: '\u2813\u280a' }), '\u2813\u280a');
  // A link whose label shows nothing is labelled with its address.
  assert.equal(md({ text: '<https://x.example/a|\u200b>' }), '[https://x\\.example/a](https://x.example/a)');
  assert.equal(md({ text: '<https://x.example/a|\u2800 \u0085>' }), '[https://x\\.example/a](https://x.example/a)');
  assert.equal(md({ blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'link', url: 'https://x.example/a', text: '\u3164' }] }] }] }), '[https://x\\.example/a](https://x.example/a)');
  assert.equal(md({ attachments: [{ title: '\u200b', title_link: 'https://x.example/a' }] }), '[https://x\\.example/a](https://x.example/a)');
  assert.ok(md({ blocks: [{ type: 'divider' }] }));
});

test('the text a payload holds is capped at 40,000 characters, all fields together, and refused before it is all converted', () => {
  assert.equal(SLACK_PAYLOAD_TEXT_MAX, 40_000);
  // At the cap: read, then judged by the stored-message limit as before.
  const atCap = readSlackPayload({ text: 'a'.repeat(40_000) });
  assert.equal(atCap.textTooLong, false);
  assert.equal(atCap.content!.length, 40_000);
  const ordinary = readSlackPayload({ text: 'Deploy *4.2* finished' });
  assert.deepEqual(ordinary, { content: 'Deploy **4\\.2** finished', textTooLong: false });
  assert.deepEqual(readSlackPayload({}), { content: null, textTooLong: false });
  for (const [label, body] of [
    ['one field', { text: 'a'.repeat(40_001) }],
    ['whitespace that converts to nothing', { blocks: Array(41).fill({ type: 'section', text: { type: 'plain_text', text: ' '.repeat(1_000) } }) }],
    ['attachment fields that convert to nothing', { attachments: [{ fields: Array(30).fill({ title: ' '.repeat(700), value: ' '.repeat(700) }) }] }],
    // Every field read counts, even one with no text.
    ['empty emoji elements', { blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: Array(70_000).fill({ type: 'emoji' }) }] }] }],
    ['empty attachments', { attachments: Array(10_000).fill({}) }],
    ['rich_text', { blocks: [{ type: 'rich_text', elements: Array(41).fill({ type: 'rich_text_section', elements: [{ type: 'link', url: 'https://a.example/', text: 'l'.repeat(1_000) }] }) }] }],
  ] as const) {
    assert.deepEqual(readSlackPayload(body), { content: null, textTooLong: true }, label);
  }
  // Text that converts to more than the stored-message limit stops there
  // first, as before: the route refuses that with the 10,000 limit.
  const visible = readSlackPayload({ blocks: Array(50).fill({ type: 'section', text: { type: 'mrkdwn', text: 'x'.repeat(1_000) } }) });
  assert.equal(visible.textTooLong, false);
  assert.ok(visible.content!.length > 10_000 && visible.content!.length < 13_000, 'conversion stopped just past the limit');
  // The refusal comes before the work: a 1 MiB field of the costliest shapes
  // is refused in milliseconds.
  for (const [label, body] of [
    ['links', { text: '<https://a.co|x>'.repeat(65_000) }],
    ['code', { text: '`a`'.repeat(350_000) }],
    ['spaces in a label', { text: `<https://x.example|${' '.repeat(1_000_000)}x>` }],
  ] as const) {
    readSlackPayload(body);
    const started = performance.now();
    const read = readSlackPayload(body);
    const took = performance.now() - started;
    assert.equal(read.textTooLong, true, label);
    assert.ok(took < 100, `${label}: refused in ${Math.round(took)} ms`);
  }
  // The cap belongs to readSlackPayload; the converter alone is unchanged.
  assert.equal(md({ text: 'a'.repeat(40_001) })!.length, 40_001);
});

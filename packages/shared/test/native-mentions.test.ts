import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  extractNativeMentions, nativeMentionKey, nativeMentionPlaceholder, nativeMentionRef, nativeMentionTextRefs, nativeMentionToken,
  nativeMentionTokensToHtml, nativeMentionTokensToText,
  NativeMentionRefSchema, NativeMentionSourceSchema, stripNativeMentionAtoms, type NativeMentionRef,
} from '../src/native-mentions.js';

test('source scope is limited to chat, tasks, knowledge and documents while notes and calendar are excluded', () => {
  for (const kind of ['message', 'task', 'task_comment', 'wiki_page', 'document', 'document_comment']) {
    assert(NativeMentionSourceSchema.safeParse({ kind, id: 'source-1' }).success);
  }
  for (const kind of ['note', 'calendar', 'calendar_event', 'canvas']) {
    assert.equal(NativeMentionSourceSchema.safeParse({ kind, id: 'source-1' }).success, false);
  }
});

test('HTML and Markdown share lossless native identities and deduplicate occurrences', () => {
  const task = nativeMentionRef('task', 'task-42');
  const wiki = nativeMentionRef('wiki_page', 'wiki-1');
  const person = nativeMentionRef('person', 'user-1');
  const body = `<p><span data-deft-ref-id="user-1" data-deft-ref-kind="person">@Stale name</span> ${nativeMentionToken(task)} ${nativeMentionToken(wiki)} ${nativeMentionToken(task)}</p>`;
  assert.deepEqual(extractNativeMentions(body), [task, wiki, person]);
  assert.deepEqual(extractNativeMentions(nativeMentionTokensToHtml(nativeMentionToken(wiki))), [wiki]);
  assert.equal(task.schema_version, 'deft.resource_ref.v1');
  assert.equal(person.schema_version, 'deft.resource_ref.v2');
});

test('quoted/code content and forged attributes do not become mention authority', () => {
  assert.deepEqual(extractNativeMentions([
    '<code>[[deft:person:quoted]]</code>',
    '<blockquote>[[deft:person:quoted2]]</blockquote>',
    '```\n[[deft:person:fenced]]\n```',
    '> [[deft:person:quote]]',
    '<span data-deft-ref-kind="person" data-deft-ref-id="a" data-deft-ref-id="b">',
    '[[deft:task:bad/id]]',
  ].join('\n')), []);
  assert.equal(NativeMentionRefSchema.safeParse({
    ...nativeMentionRef('task', 'one'), org_id: 'other',
  }).success, false);
});

test('bounded reference extraction rejects oversized recipient sets', () => {
  assert.throws(() => extractNativeMentions(
    Array.from({ length: 101 }, (_, i) => nativeMentionToken(nativeMentionRef('person', `p${i}`))).join(' '),
  ), /Too many native references/);
});
test('incomplete and nested literals, comments and attribute values cannot notify', () => {
  for (const body of [
    'Inline `[[deft:person:a]]`',
    'Inline `[[deft:person:a]]',
    '~~~js\n[[deft:person:a]]',
    '<blockquote><blockquote>[[deft:person:a]]</blockquote>[[deft:person:b]]</blockquote>',
    '<pre>[[deft:person:a]]',
    '<!-- [[deft:person:a]] -->',
    '<a title="[[deft:person:a]]">Hello</a>',
    '    [[deft:person:a]]',
    '\\[[deft:person:a]]',
    '[label [[deft:person:a]]](https://example.test)',
    '`across\n[[deft:person:a]]`',
  ]) assert.deepEqual(extractNativeMentions(body), []);
});

test('HTML rendering preserves literal reference examples and attribute values', () => {
  for (const body of [
    '<code>[[deft:person:a]]</code>', '<blockquote>[[deft:person:a]]</blockquote>',
    '```\n[[deft:person:a]]\n```', '> [[deft:person:a]]',
    '<a title="[[deft:person:a]]">Example</a>',
  ]) assert.equal(nativeMentionTokensToHtml(body), body);
});

test('model-prefixed native tokens render one mention while retaining identity and literal examples', () => {
  for (const kind of ['person', 'task', 'wiki_page'] as const) {
    const ref = nativeMentionRef(kind, 'live-target');
    const token = nativeMentionToken(ref);
    assert.equal(nativeMentionTokensToHtml('@' + token), nativeMentionTokensToHtml(token), 'the chip supplies its own @ label');
    assert.equal(nativeMentionTokensToHtml('\\@' + token), '\\@' + nativeMentionTokensToHtml(token), 'an escaped literal prefix retains its existing meaning');
    assert.deepEqual(extractNativeMentions('@' + token), [ref]);
    for (const literal of ['`@' + token + '`', '<code>@' + token + '</code>', '> @' + token]) {
      assert.equal(nativeMentionTokensToHtml(literal), literal);
      assert.deepEqual(extractNativeMentions(literal), []);
    }
  }
});

test('quoted HTML delimiters and incomplete links stay literal while canonical atoms survive', () => {
  const body = '<a title="> [[deft:person:hidden]]">Example</a> [[deft:task:visible]]';
  assert.deepEqual(extractNativeMentions(body), [nativeMentionRef('task', 'visible')]);
  assert(nativeMentionTokensToHtml(body).includes('title="> [[deft:person:hidden]]"'));
  assert.deepEqual(extractNativeMentions('[label [[deft:person:hidden]]](unfinished'), []);
  assert.equal(stripNativeMentionAtoms('<span data-deft-ref-kind="person"><strong>@Stale</strong></span> keep'), ' keep');
  assert.equal(stripNativeMentionAtoms('[[deft:person:bad @Stale]] keep'), ' keep');
});

test('large adversarial delimiter and malformed-atom inputs do not cause parser backtracking', () => {
  const inputs = [
    'Inline ' + String.fromCharCode(96).repeat(200_000),
    '<span ' + 'data-deft-ref-kind '.repeat(30_000) + '>unterminated',
    '[[deft:task:' + '[[deft:task:!'.repeat(30_000),
  ];
  const start = performance.now();
  for (const input of inputs) {
    assert.deepEqual(extractNativeMentions(input), []);
    assert.equal(nativeMentionTokensToHtml(input), input);
    stripNativeMentionAtoms(input);
  }
  assert(performance.now() - start < 10_000, 'Adversarial inputs must finish within the conservative CI budget');
});

test('documents are a native mention kind with a v2 core identity, a token and a placeholder (drives S3)', () => {
  const doc = nativeMentionRef('document', 'doc-1');
  assert.deepEqual(doc, {
    schema_version: 'deft.resource_ref.v2', provider: { kind: 'core', provider_instance_id: 'documents' },
    resource_type: 'document', resource_id: 'doc-1',
  });
  assert.equal(nativeMentionToken(doc), '[[deft:document:doc-1]]');
  assert.equal(nativeMentionPlaceholder('document'), '@Document');
  const person = nativeMentionRef('person', 'user-1');
  assert.deepEqual(extractNativeMentions(`See ${nativeMentionToken(doc)} and <span data-deft-ref-kind="document" data-deft-ref-id="doc-2">@Document</span> ${nativeMentionToken(person)}`),
    [doc, person, nativeMentionRef('document', 'doc-2')]);
  assert.deepEqual(extractNativeMentions(nativeMentionTokensToHtml(nativeMentionToken(doc))), [doc]);
  assert.deepEqual(extractNativeMentions('`[[deft:document:doc-1]]`'), [], 'a literal document token is not a mention');
  assert.equal(stripNativeMentionAtoms('[[deft:document:doc-1]] keep'), ' keep');
  // A document identity never borrows another provider.
  assert.equal(NativeMentionRefSchema.safeParse({ ...doc, provider: { kind: 'core', provider_instance_id: 'wiki_pages' } }).success, false);
});

// Lane SECFIX (ASTRA-02): a preview (an Inbox row) is plain text, so its tokens become names.
const previewPerson = nativeMentionRef('person', 'user-1');
const previewTask = nativeMentionRef('task', 'task-42');
const previewLabels = new Map([[nativeMentionKey(previewPerson), 'Ada Lovelace'], [nativeMentionKey(previewTask), 'ENG-12 · Fix login']]);
const previewLabel = (ref: NativeMentionRef) => previewLabels.get(nativeMentionKey(ref));

test('preview text: each token becomes the label its reader is given, or its kind when there is none', () => {
  assert.equal(
    nativeMentionTokensToText('Hi [[deft:person:user-1]], see [[deft:task:task-42]], [[deft:wiki_page:wiki-1]] and [[deft:document:doc-9]].', previewLabel),
    'Hi @Ada Lovelace, see @ENG-12 · Fix login, @Wiki and @Document.');
  // An "@" typed before the token is the label's own.
  assert.equal(nativeMentionTokensToText('cc @[[deft:person:user-1]] and @[[deft:person:user-2]]', previewLabel), 'cc @Ada Lovelace and @Person');
  // A label is one line of text; an empty one is no label.
  assert.equal(nativeMentionTokensToText('[[deft:person:a]] [[deft:person:b]]', (ref) => ref.resource_id === 'a' ? '  Grace\n Hopper ' : '  '), '@Grace Hopper @Person');
  // The result is not read again here, and a label that looks like a token cannot be read as one later either.
  assert.equal(nativeMentionTokensToText('[[deft:person:a]]', () => '[[deft:person:b]]'), '@[deft:person:b]');
  // Text with no token is returned as it is.
  for (const plain of ['', 'No mentions here', 'see [1] and [[wiki link]]', 'array[', 'a [[deft:calendar:x]] b']) {
    assert.equal(nativeMentionTokensToText(plain, previewLabel), plain);
  }
  // A token escaped with a backslash is literal text.
  assert.equal(nativeMentionTokensToText('type \\[[deft:person:user-1]] to mention', previewLabel), 'type \\[[deft:person:user-1]] to mention');
  assert.equal(nativeMentionTokensToText('ends with \\[[deft:pers', previewLabel), 'ends with \\[[deft:pers');
});

test('preview text: a token cut off at the end of a stored preview is dropped, with the space before it', () => {
  for (const cut of ['[[', '[[d', '[[deft', '[[deft:', '[[deft:pers', '[[deft:person:', '[[deft:person:user-1', '[[deft:person:user-1]', '@[[deft:person:us', '@[[']) {
    assert.equal(nativeMentionTokensToText(`Thanks [[deft:person:user-1]] and ${cut}`, previewLabel), 'Thanks @Ada Lovelace and', cut);
  }
  // Only at the very end, and only what can still become a token.
  assert.equal(nativeMentionTokensToText('[[deft:person:us then more', previewLabel), '[[deft:person:us then more');
  assert.equal(nativeMentionTokensToText('ends with [', previewLabel), 'ends with [');
  assert.equal(nativeMentionTokensToText('ends with [[other', previewLabel), 'ends with [[other');
  assert.equal(nativeMentionTokensToText('ends with [[deft:person:user-1]]', previewLabel), 'ends with @Ada Lovelace');
});

// Lane SECFIX: the dashboard's Unread card shows the first 80 characters of a chat's last message. The limit
// counts what is shown, so no stored token is ever cut in half, and a name is shown whole or not at all.
test('preview text: with a length limit, a name is shown whole or not at all', () => {
  const ada = '[[deft:person:user-1]]';
  assert.equal('@Ada Lovelace'.length, 13);
  // The name ends exactly at the limit: it stays.
  assert.equal(nativeMentionTokensToText(`Ask ${ada} now`, previewLabel, 17), 'Ask @Ada Lovelace');
  // One character short: the name goes whole, with the space before it.
  assert.equal(nativeMentionTokensToText(`Ask ${ada} now`, previewLabel, 16), 'Ask');
  // Text is cut where the limit falls, and a space left at the end goes.
  assert.equal(nativeMentionTokensToText(`Ask ${ada} now`, previewLabel, 19), 'Ask @Ada Lovelace n');
  assert.equal(nativeMentionTokensToText(`Ask ${ada} now`, previewLabel, 18), 'Ask @Ada Lovelace');
  // A kind, shown for a reference with no name, is whole or absent in the same way.
  assert.equal(nativeMentionTokensToText('To [[deft:person:nobody]] today', previewLabel, 10), 'To @Person');
  assert.equal(nativeMentionTokensToText('To [[deft:person:nobody]] today', previewLabel, 9), 'To');

  // A stored token that crosses character 80 is named whole when its name fits within 80 shown characters...
  const fits = `${'x'.repeat(60)} ${ada} and more`;
  assert.ok(fits.indexOf(ada) < 80 && fits.indexOf(ada) + ada.length > 80, 'the stored token crosses character 80');
  assert.equal(nativeMentionTokensToText(fits, previewLabel, 80), `${'x'.repeat(60)} @Ada Lovelace and m`);
  // ...and left out when it does not. Either way nothing of the stored token is shown.
  const tooLong = `${'x'.repeat(70)} ${ada} and more`;
  assert.ok(tooLong.indexOf(ada) < 80 && tooLong.indexOf(ada) + ada.length > 80, 'the stored token crosses character 80');
  assert.equal(nativeMentionTokensToText(tooLong, previewLabel, 80), 'x'.repeat(70));
  for (const lead of [0, 20, 50, 56, 57, 58, 66, 67, 68, 78, 79, 80, 90]) {
    const shown = nativeMentionTokensToText(`${'x'.repeat(lead)}${ada}${'y'.repeat(40)}`, previewLabel, 80);
    assert.ok(shown.length <= 80, `lead ${lead}: at most 80 characters`);
    assert.equal(shown.includes('[['), false, `lead ${lead}: nothing of the stored token`);
    assert.equal(shown.includes('@'), shown.includes('@Ada Lovelace'), `lead ${lead}: the name is whole or absent`);
  }

  // Text with no token is cut at the limit, and text within it is returned as it is.
  assert.equal(nativeMentionTokensToText('No mentions here', previewLabel, 5), 'No me');
  assert.equal(nativeMentionTokensToText('No mentions here', previewLabel, 16), 'No mentions here');
  assert.equal(nativeMentionTokensToText('No mentions here', previewLabel, 400), 'No mentions here');
  // A token cut off by the stored preview's own end is still dropped.
  assert.equal(nativeMentionTokensToText(`Thanks ${ada} and [[deft:pers`, previewLabel, 80), 'Thanks @Ada Lovelace and');
  // A name past the limit is never asked for.
  const asked: string[] = [];
  const counting = (ref: NativeMentionRef) => { asked.push(ref.resource_id); return previewLabel(ref); };
  assert.equal(nativeMentionTokensToText(`${ada} ${'z'.repeat(30)} [[deft:task:task-42]]`, counting, 20), '@Ada Lovelace zzzzzz');
  assert.deepEqual(asked, ['user-1']);
  // Without a limit nothing changes.
  assert.equal(nativeMentionTokensToText(tooLong, previewLabel), `${'x'.repeat(70)} @Ada Lovelace and more`);
});

test('preview text: with a length limit, an emoji at the cut is whole or left out', () => {
  const party = '🎉';
  assert.equal(party.length, 2, 'the emoji takes two characters of the count');
  // The limit falls between its two halves: it goes whole, with the space before it.
  assert.equal(nativeMentionTokensToText(`Done ${party} today`, previewLabel, 6), 'Done');
  // It fits: it stays.
  assert.equal(nativeMentionTokensToText(`Done ${party} today`, previewLabel, 7), `Done ${party}`);
  // Never half an emoji at the end, wherever the limit falls.
  const half = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const text = `ab${party}cd${party}${party}ef [[deft:person:user-1]] ${party}${party} end`;
  for (let limit = 0; limit <= 40; limit += 1) {
    const shown = nativeMentionTokensToText(text, previewLabel, limit);
    assert.ok(shown.length <= limit, `limit ${limit}: at most ${limit} characters`);
    assert.equal(half.test(shown), false, `limit ${limit}: no half emoji in ${JSON.stringify(shown)}`);
  }
});

test('preview text: the references to resolve are the tokens it replaces, once each, in order', () => {
  assert.deepEqual(nativeMentionTextRefs(
    '[[deft:person:user-1]] [[deft:task:task-42]] @[[deft:person:user-1]] \\[[deft:person:literal]] [[deft:calendar:x]] [[deft:person:cut'),
  [previewPerson, previewTask]);
  assert.deepEqual(nativeMentionTextRefs('No mentions'), []);
  // Unlike a mention's authority, a preview names tokens wherever they sit, quoted lines included.
  assert.deepEqual(nativeMentionTextRefs('> [[deft:person:user-1]] said so'), [previewPerson]);
  assert.equal(nativeMentionTokensToText('> [[deft:person:user-1]] said so', previewLabel), '> @Ada Lovelace said so');
});

test('preview text: adversarial inputs finish quickly and leave no token behind', () => {
  const inputs = [
    '[[deft:task:' + '[[deft:task:!'.repeat(30_000),
    '[['.repeat(100_000),
    '[[deft:person:' + 'a'.repeat(200_000),
    '@'.repeat(100_000) + '[[deft:person:user-1]]',
    '[[deft:person:user-1]]'.repeat(20_000),
  ];
  const start = performance.now();
  for (const input of inputs) {
    const shown = nativeMentionTokensToText(input, previewLabel);
    assert.equal(/\[\[deft:(person|task|wiki_page|document):[A-Za-z0-9][A-Za-z0-9._:-]{0,255}\]\]/.test(shown), false);
    nativeMentionTextRefs(input);
  }
  assert(performance.now() - start < 10_000, 'Adversarial inputs must finish within the conservative CI budget');
});

test('preview text: a name never reads as a mention token, alone or joined to the text after it', () => {
  const token = /\[\[deft:(person|task|wiki_page|document):[A-Za-z0-9][A-Za-z0-9._:-]{0,255}\]\]/;
  const named = (content: string, name: string) => nativeMentionTokensToText(content, () => name);
  // A name that is a whole token, or carries one: its doubled brackets are shown single.
  assert.equal(named('hi [[deft:person:user-1]]', '[[deft:person:user-2]]'), 'hi @[deft:person:user-2]');
  assert.equal(named('hi [[deft:person:user-1]]', 'Ada [[deft:task:task-9]] L'), 'hi @Ada [deft:task:task-9] L');
  assert.equal(named('[[deft:person:user-1]]', '[[[[deft:person:user-2]]]]'), '@[deft:person:user-2]');
  // A name that ends where a token could start, finished by the message's own text.
  assert.equal(named('[[deft:person:user-1]][deft:person:user-2]] x', 'Ada ['), '@Ada[deft:person:user-2]] x');
  assert.equal(named('[[deft:person:user-1]][deft:person:user-2]] x', 'Ada [ ['), '@Ada[deft:person:user-2]] x');
  assert.equal(named('[[deft:person:user-1]]user-2]] x', '[[deft:person:'), '@[deft:person:user-2]] x');
  // Nothing left of the name: its kind, as for a name the reader is not given.
  assert.equal(named('[[deft:person:user-1]][deft:person:user-2]]', '[['), '@Person[deft:person:user-2]]');
  assert.equal(named('[[deft:task:task-42]] is late', ' [ [[ '), '@Task is late');
  // An ordinary name keeps its brackets.
  assert.equal(named('see [[deft:document:doc-1]]', '[Draft] Plan [v2]'), 'see @[Draft] Plan [v2]');
  assert.equal(named('see [[deft:document:doc-1]]', '[[WIP]] Plan'), 'see @[WIP] Plan');
  assert.equal(named('see [[deft:document:doc-1]] now', 'Array[0]'), 'see @Array[0] now');

  const names = [
    '[[deft:person:user-2]]', '@[[deft:person:user-2]]', '\\[[deft:person:user-2]]', '[ [deft:person:user-2]]',
    '[', '[[', '[[[', 'x[', 'x [[', 'x[ [ [', '[[d', '[[deft', '[[deft:', '[[deft:person', '[[deft:person:',
    '[[deft:person:user-2', '[[deft:person:user-2]', ']]', '[\t[deft:person:user-2]]', '[\n',
  ];
  const tails = [
    '', '[deft:person:user-2]]', '[[deft:person:user-2]]', 'deft:person:user-2]]', 'eft:person:user-2]]', ':person:user-2]]',
    'person:user-2]]', 'user-2]]', ']]', ']', ' [deft:person:user-2]]', '[[deft:person:', ' [[deft:person:user-2',
  ];
  for (const name of names) for (const tail of tails) {
    const shown = named(`[[deft:person:user-1]]${tail}`, name);
    assert.equal(token.test(shown), false, JSON.stringify([name, tail, shown]));
    // The only whole token a tail brings is the message's own, and it is named too.
    assert.equal(shown.includes('[[deft:'), false, JSON.stringify([name, tail, shown]));
  }

  const start = performance.now();
  for (const name of ['[ '.repeat(100_000) + 'x', '['.repeat(200_000), '[[deft:person:user-2]]'.repeat(20_000), ' '.repeat(200_000) + '[']) {
    assert.equal(token.test(named('[[deft:person:user-1]][deft:person:user-2]]', name)), false);
  }
  assert(performance.now() - start < 10_000, 'Adversarial names must finish within the conservative CI budget');
});

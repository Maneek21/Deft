/**
 * The one plain-text preview of a chat message (lib/message-preview-text.ts),
 * shared by push alerts and Home → Unread.
 *
 * Home's Unread card used to cut the stored message at 80 characters and then
 * read what was left, so a cut could land inside a tag, a mention or a
 * Markdown link and leave its markup on the card. Now the whole message is
 * read first and only the text is cut. The cases below are messages whose
 * first 80 stored characters end inside such markup.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { messagePreviewText, messagePreviewTexts } from '../src/lib/message-preview-text.js';
import { alertMessageText, PUSH_PREVIEW_MAX_CHARS } from '../src/lib/web-push.js';
import { PREVIEW_CASES } from './fixtures/message-preview-cases.js';

const reader = { orgId: 'org-test', userId: 'user-test' };
const named = (label: string | null) => (async (_reader: unknown, refs: Array<{ resource_type: string; resource_id: string }>) =>
  label === null ? [] : refs.map(ref => ({ ref, state: 'available' as const, label }))) as never;
const nobody = named(null);
const UNREAD = 80;
const unread = (content: string, resolve: never = nobody) => messagePreviewText(reader, content, UNREAD, resolve);
const id = '3f2a9c1e-0000-4000-8000-000000000001';
const token = `[[deft:person:${id}]]`;
const w = (n: number) => 'w'.repeat(n);

test('push alerts: byte for byte what they were before the helper was shared', async () => {
  // Recorded from alertMessageText at the commit before this change (c3ed5cdb3).
  const recorded = JSON.parse(fs.readFileSync(new URL('./fixtures/message-preview-push-recorded.json', import.meta.url), 'utf8')) as Record<string, string>;
  assert.equal(Object.keys(recorded).length, PREVIEW_CASES.length);
  for (const { name, content, label } of PREVIEW_CASES) {
    assert.equal(await alertMessageText(reader, content, named(label)), recorded[name], `push: ${name}`);
    assert.equal(await messagePreviewText(reader, content, PUSH_PREVIEW_MAX_CHARS, named(label)), recorded[name], `helper: ${name}`);
  }
});

test('a voice message is named as one, never by its marker, in an alert and on Home', async () => {
  for (const state of ['uploading', 'ready', 'failed']) {
    assert.equal(await alertMessageText(reader, `[[clip:clip-1:${state}]]`), 'Voice message');
    assert.equal(await unread(`[[clip:clip-1:${state}]]`), 'Voice message');
  }
  assert.equal(await unread('See [[clip:clip-1:ready]]'), 'See [[clip:clip-1:ready]]');
});

test('a cut the stored text would have made inside markup shows none of it', async () => {
  const cases: Array<{ what: string; content: string; rawCut: RegExp; shown: string }> = [
    {
      what: 'inside a closing tag',
      content: `<p>${w(75)}</p><p>Second paragraph</p>`,
      rawCut: /<\/$/,
      shown: `${w(75)} Sec…`,
    },
    {
      what: 'inside an opening tag, after a quoted ">"',
      content: `<p>Ready <a title="2 > 1 and more" href="https://example.test/${'x'.repeat(60)}">Doc</a> now ${'and then more words '.repeat(4)}</p>`,
      rawCut: /<a title="2 > 1 and more" href="https:\/\/example\.test\/x+$/,
      shown: 'Ready Doc now and then more words and then more words and then more words and t…',
    },
    {
      what: 'inside an older mention <@id|Name>',
      content: `${w(60)} <@${id}|Kai Lund> please check`,
      rawCut: /<@3f2a9c1e-[0-9a-f-]+$/,
      shown: `${w(60)} @Kai Lund please c…`,
    },
    {
      what: 'inside a [[deft:…]] token',
      content: `${w(70)} ${token} thanks`,
      rawCut: /\[\[deft:p[a-z]*$/,
      shown: `${w(70)} @Sam tha…`,
    },
    {
      what: 'inside a Markdown link destination',
      content: `Here is the [proposal](https://example.test/docs/${'p'.repeat(60)}) for review today`,
      rawCut: /\]\(https:\/\/example\.test\/docs\/p+$/,
      shown: 'Here is the proposal for review today',
    },
    {
      what: 'inside **bold**',
      content: `${w(70)} **important** and more`,
      rawCut: /\*\*importa$/,
      shown: `${w(70)} importan…`,
    },
    {
      what: 'inside an entity',
      content: `${w(76)} &amp; more`,
      rawCut: /&am$/,
      shown: `${w(76)} &…`,
    },
  ];
  for (const { what, content, rawCut, shown } of cases) {
    assert.match(content.slice(0, UNREAD), rawCut, `${what}: the old cut ended there`);
    const preview = await unread(content, named('Sam'));
    assert.equal(preview, shown, what);
    assert.doesNotMatch(preview, /<\/?[a-z@]|\[\[|\]\(|\*\*|&[a-z#]+;?$/i, `${what}: no markup`);
    assert.ok(Array.from(preview).length <= UNREAD, `${what}: at most ${UNREAD}`);
  }
});

test('entities decode once, and what a person typed is never taken for markup', async () => {
  assert.equal(await unread('<p>Fish &amp; chips &quot;today&quot; &#8212; &lt;soon&gt;</p>'), 'Fish & chips "today" — <soon>');
  assert.equal(await unread('<p>use &amp;lt;br&amp;gt;</p>'), 'use &lt;br&gt;', 'read once, not twice');
  for (const typed of ['See you soon <3', 'Notes from the Q&A', 'Budget for R&D', 'ping AT&T', 'The P&L', 'true when a<b']) {
    assert.equal(await unread(typed), typed, `${typed}: whole when not cut`);
    assert.equal(await unread(`<p>${typed.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p>`), typed, `${typed}: whole from HTML`);
  }
  // Cut: each word left is whole, and the cut is on the space before the next one.
  assert.equal(await unread(`${'Q&A '.repeat(40)}end`), `${'Q&A '.repeat(20).trimEnd()}…`);
  assert.equal(await unread(`${'AT&T '.repeat(30)}end`), `${'AT&T '.repeat(16).trimEnd()}…`);
  assert.equal(await unread(`${'P&L '.repeat(40)}end`), `${'P&L '.repeat(20).trimEnd()}…`);
  assert.equal(await unread(`${'R&D '.repeat(40)}end`), `${'R&D '.repeat(20).trimEnd()}…`);
  assert.equal(await unread(`${'a<b '.repeat(40)}end`), `${'a<b '.repeat(20).trimEnd()}…`);
  assert.equal(await unread(`${'<3 '.repeat(40)}end`), `${'<3 '.repeat(26)}<…`, 'a heart cut at the limit shows only its first half, as text');
});

test('a character as a person sees it is never split: CJK, a joined emoji, a skin tone', async () => {
  const sentence = '今日の会議では来月の発売計画について話し合いました。担当者は金曜日までに資料をまとめてください。';
  const cjk = await unread(`<p>${sentence.repeat(3)}</p>`);
  assert.equal(cjk, `${sentence.repeat(3).slice(0, 79)}…`);
  for (const [mark, what] of [['👨‍👩‍👧', 'a joined emoji'], ['👍🏽', 'a skin-tone emoji'], ['🇫🇷', 'a flag']] as const) {
    for (const lead of [70, 74, 76, 77, 78]) {
      const shown = await unread(`${w(lead)}${mark}${mark} and more words after it`);
      const kept = shown.replace(/…$/, '').slice(lead);
      assert.match(kept, new RegExp(`^(?:${mark})*$`, 'u'), `${what}, ${lead} before it: ${JSON.stringify(shown)}`);
      assert.equal(shown.endsWith('…'), true);
    }
  }
});

test('"…" only when the preview was cut', async () => {
  assert.equal(await unread('g'.repeat(80)), 'g'.repeat(80));
  assert.equal(await unread('g'.repeat(81)), `${'g'.repeat(79)}…`);
  assert.equal(await unread('Lunch at one?'), 'Lunch at one?');
  assert.equal(await unread(`<p>${w(40)}</p><p>${w(39)}</p>`), `${w(40)} ${w(39)}`, 'a block break reads as a space and fits');
  assert.equal(await unread(`${w(79)} `), w(79), 'trailing space is not a cut');
  assert.equal(await unread(`Ping ${token} now`, named('Sam')), 'Ping @Sam now');
});

test('many previews in one call: null stays null, and each is its own', async () => {
  const shown = await messagePreviewTexts(reader, [null, 'Hi', 'g'.repeat(100), `${token} there`], UNREAD, named('Ann'));
  assert.deepEqual(shown, [null, 'Hi', `${'g'.repeat(79)}…`, '@Ann there']);
});

test('push and unread previews strip HTML tags and keep type arguments', async () => {
  const content = 'Read<STRONG>this</STRONG><BR>next<button disabled>item</button> Array<string> Map<K, V> Promise<void>';
  const expected = 'Readthis nextitem Array<string> Map<K, V> Promise<void>';
  assert.equal(await unread(content), expected);
  assert.equal(await alertMessageText(reader, content, nobody), expected);
});

test('push and unread previews preserve nested and PascalCase type arguments', async () => {
  const content = 'Check Array<Map<K, V>>, Map<A, B>, Array<Object> and List<Header>.';
  assert.equal(await unread(content), content);
  assert.equal(await alertMessageText(reader, content, nobody), content);
});

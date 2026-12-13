import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeAgentCitations, resolveAgentCitationLink } from './agent-citations';
import { deftyMessageCitation } from '../../../api/src/lib/defty-message-source.js';

// Blind tests for PR #893: source chips read as words. Made-up people only.
const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u;
const TIME_FRAGMENT = /T\d{2}:\d{2}/u;
const NOW = new Date('2026-12-11T18:00:00.000Z');
const GB_UTC = { locale: 'en-GB', timeZone: 'UTC', now: NOW };
const GB_KOLKATA = { locale: 'en-GB', timeZone: 'Asia/Kolkata', now: NOW };
const US_UTC = { locale: 'en-US', timeZone: 'UTC', now: NOW };

function titles(input: Parameters<typeof normalizeAgentCitations>[0], options = GB_UTC) {
  return normalizeAgentCitations(input, options).map(source => source.title);
}

function assertWords(list: string[]) {
  for (const title of list) {
    assert.doesNotMatch(title, ISO_TIME, `raw ISO stamp in chip: ${title}`);
    assert.doesNotMatch(title, TIME_FRAGMENT, `raw time fragment in chip: ${title}`);
    assert.ok(title.trim().length > 0, 'empty chip');
  }
}

const msg = (id: string, title: string, extra: Record<string, unknown> = {}) =>
  ({ type: 'message', id, title, url: `/chat?space=eng&message=${id}`, ...extra }) as any;

// ---------- legacy stored titles (raw stamp in title) ----------

test('legacy title with Z stamp becomes a short date', () => {
  assert.deepEqual(titles([msg('a', 'Kai Moreno · 2026-11-11T10:00:00.000Z')]), ['Kai Moreno · 11 Nov']);
});

test('stamp with +05:30 offset is converted to the instant, then shown in the reader zone', () => {
  // 01:00+05:30 = 2026-11-10T19:30Z -> 10 Nov in UTC, 11 Nov in Kolkata
  assert.deepEqual(titles([msg('a', 'Kai Moreno · 2026-11-11T01:00:00+05:30')]), ['Kai Moreno · 10 Nov']);
  assert.deepEqual(titles([msg('a', 'Kai Moreno · 2026-11-11T01:00:00+05:30')], GB_KOLKATA), ['Kai Moreno · 11 Nov']);
});

test('stamp with negative offset', () => {
  // 20:00-05:00 = 2026-11-12T01:00Z
  assert.deepEqual(titles([msg('a', 'Kai Moreno · 2026-11-11T20:00:00-05:00')]), ['Kai Moreno · 12 Nov']);
});

test('stamp with offset written without a colon reads as words', () => {
  const out = titles([msg('a', 'Kai Moreno · 2026-11-11T10:00:00+0530')]);
  assertWords(out);
  assert.match(out[0], /^Kai Moreno/u);
});

test('stamp without seconds', () => {
  assert.deepEqual(titles([msg('a', 'Kai Moreno · 2026-11-11T10:00Z')]), ['Kai Moreno · 11 Nov']);
});

test('stamp without seconds but with offset', () => {
  assert.deepEqual(titles([msg('a', 'Kai Moreno · 2026-11-11T10:00+05:30')]), ['Kai Moreno · 11 Nov']);
});

test('fractional seconds of 1, 6 and 9 digits', () => {
  const input = [
    msg('a', 'Kai Moreno · 2026-11-11T10:00:00.1Z'),
    msg('b', 'Kai Moreno · 2026-11-11T10:00:00.123456Z'),
    msg('c', 'Kai Moreno · 2026-11-11T10:00:00.123456789Z'),
  ];
  for (const citation of input) {
    const out = titles([citation]);
    assertWords(out);
    assert.deepEqual(out, ['Kai Moreno · 11 Nov']);
  }

  // The three distinct messages share the same displayed second.
  const together = titles(input);
  assertWords(together);
  assert.deepEqual(together, [
    'Kai Moreno · 11 Nov 2026, 10:00:00 (1)',
    'Kai Moreno · 11 Nov 2026, 10:00:00 (2)',
    'Kai Moreno · 11 Nov 2026, 10:00:00 (3)',
  ]);
});

test('fractional seconds longer than 9 digits leave no stamp debris', () => {
  const out = titles([msg('a', 'Kai Moreno · 2026-11-11T10:00:00.1234567890Z')]);
  assertWords(out);
  assert.doesNotMatch(out[0], /\d[A-Z]$|0Z/u, `debris left: ${out[0]}`);
});

test('stamp without zone designator reads as words', () => {
  assertWords(titles([msg('a', 'Kai Moreno · 2026-11-11T10:00:00')]));
});

test('lowercase z designator leaves no debris', () => {
  const out = titles([msg('a', 'Kai Moreno · 2026-11-11T10:00:00.000z')]);
  assertWords(out);
  assert.doesNotMatch(out[0], /z$/u, `debris left: ${out[0]}`);
});

test('several stamps in one title are each converted', () => {
  assert.deepEqual(titles([
    { type: 'event', id: 'e', title: 'Offsite 2026-11-11T10:00:00Z to 2026-11-12T10:00:00Z', url: '/calendar?date=2026-11-11' },
  ]), ['Offsite 11 Nov to 12 Nov']);
});

test('a range written with Z stamps joined by a hyphen', () => {
  assert.deepEqual(titles([
    { type: 'event', id: 'e', title: 'Sprint 2026-11-11T10:00:00Z-2026-11-18T10:00:00Z', url: '/calendar?date=2026-11-11' },
  ]), ['Sprint 11 Nov-18 Nov']);
});

test('a range of zone-less stamps leaves no raw time fragment', () => {
  assertWords(titles([
    { type: 'event', id: 'e', title: 'Sprint 2026-11-11T10:00:00-2026-11-18T10:00:00', url: '/calendar?date=2026-11-11' },
  ]));
});

test('a title that is only a stamp becomes the date', () => {
  assert.deepEqual(titles([msg('a', '2026-11-11T10:00:00.000Z')]), ['11 Nov']);
});

test('a title that is only a stamp plus separators becomes the date', () => {
  assert.deepEqual(titles([msg('a', ' · 2026-11-11T10:00:00.000Z · ')]), ['11 Nov']);
});

test('an invalid stamp is dropped, not shown raw', () => {
  const out = titles([msg('a', 'Kai Moreno · 2026-13-45T99:99:00Z')]);
  assert.deepEqual(out, ['Kai Moreno']);
});

test('an invalid stamp alone falls back to created_at, else "Source"', () => {
  assert.deepEqual(titles([
    msg('a', '2026-13-45T99:99:00Z', { created_at: '2026-11-11T10:00:00.000Z' }),
    msg('b', '2026-13-45T99:99:00Z'),
  ]), ['11 Nov', 'Source']);
});

test('an invalid stamp in the middle does not leave a doubled separator', () => {
  const out = titles([msg('a', 'Kai Moreno · 2026-13-45T10:00:00Z · #eng')]);
  assert.deepEqual(out, ['Kai Moreno · #eng']);
});

test('a valid stamp in the middle keeps the separators', () => {
  assert.deepEqual(titles([msg('a', 'Kai Moreno · 2026-11-11T10:00:00Z · #eng')]), ['Kai Moreno · 11 Nov · #eng']);
});

test('legacy stamp plus created_at shows one date, not two', () => {
  assert.deepEqual(titles([msg('a', 'Kai Moreno · 2026-11-11T10:00:00.000Z', { created_at: '2026-11-11T10:00:00.000Z' })]),
    ['Kai Moreno · 11 Nov']);
});

// ---------- created_at on new citations ----------

test('time-zone date change: 23:30Z shown in Asia/Kolkata is the next day', () => {
  const input = [msg('a', 'Kai Moreno', { created_at: '2026-11-11T23:30:00.000Z' })];
  assert.deepEqual(titles(input, GB_UTC), ['Kai Moreno · 11 Nov']);
  assert.deepEqual(titles(input, GB_KOLKATA), ['Kai Moreno · 12 Nov']);
});

test('legacy stamp also changes day in Asia/Kolkata', () => {
  assert.deepEqual(titles([msg('a', 'Kai Moreno · 2026-11-11T23:30:00.000Z')], GB_KOLKATA), ['Kai Moreno · 12 Nov']);
});

test('year boundary: year is judged in the reader zone, for both the source and now', () => {
  // now = 2026-12-31T20:00Z = 2027-01-01 01:30 in Kolkata
  const now = new Date('2026-12-31T20:00:00.000Z');
  const kolkata = { locale: 'en-GB', timeZone: 'Asia/Kolkata', now };
  const utc = { locale: 'en-GB', timeZone: 'UTC', now };
  const late = [msg('a', 'Kai Moreno', { created_at: '2026-12-31T19:00:00.000Z' })]; // Kolkata 1 Jan 2027
  const earlier = [msg('b', 'Kai Moreno', { created_at: '2026-12-31T10:00:00.000Z' })]; // Kolkata 31 Dec 2026
  assert.deepEqual(titles(late, kolkata), ['Kai Moreno · 1 Jan']);
  assert.deepEqual(titles(late, utc), ['Kai Moreno · 31 Dec']);
  assert.deepEqual(titles(earlier, kolkata), ['Kai Moreno · 31 Dec 2026']);
  assert.deepEqual(titles(earlier, utc), ['Kai Moreno · 31 Dec']);
});

test('a source from last year carries the year, this year does not', () => {
  assert.deepEqual(titles([
    msg('a', 'Kai Moreno', { created_at: '2026-01-01T00:00:00.000Z' }),
    msg('b', 'Kai Moreno', { created_at: '2025-12-31T23:59:59.000Z' }),
  ]), ['Kai Moreno · 1 Jan', 'Kai Moreno · 31 Dec 2025']);
});

test('a future source in another year carries the year', () => {
  assert.deepEqual(titles([msg('a', 'Kai Moreno', { created_at: '2027-02-01T00:00:00.000Z' })]), ['Kai Moreno · 1 Feb 2027']);
});

test('locale changes the date format (en-US, de-DE)', () => {
  const input = [msg('a', 'Kai Moreno', { created_at: '2026-11-11T10:00:00.000Z' })];
  assert.deepEqual(titles(input, US_UTC), ['Kai Moreno · Nov 11']);
  assert.deepEqual(titles(input, { locale: 'de-DE', timeZone: 'UTC', now: NOW }), ['Kai Moreno · 11. Nov.']);
});

test('invalid created_at strings add no date and no raw text', () => {
  const out = titles([
    msg('a', 'Kai Moreno', { created_at: 'soon' }),
    msg('b', 'Mei Lin Zhang', { created_at: '' }),
    msg('c', 'Jonah Becker', { created_at: '2026-13-45T99:99:00Z' }),
  ]);
  assert.deepEqual(out, ['Kai Moreno', 'Mei Lin Zhang', 'Jonah Becker']);
});

test('non-string created_at is ignored', () => {
  const out = titles([
    msg('a', 'Kai Moreno', { created_at: 1_762_855_200_000 }),
    msg('b', 'Mei Lin Zhang', { created_at: new Date('2026-11-11T10:00:00Z') }),
    msg('c', 'Jonah Becker', { created_at: null }),
    msg('d', 'Ama Owusu', { created_at: { at: '2026-11-11T10:00:00Z' } }),
  ]);
  assert.deepEqual(out, ['Kai Moreno', 'Mei Lin Zhang', 'Jonah Becker', 'Ama Owusu']);
});

test('non-message types carrying created_at gain no date, but their stamps still read as words', () => {
  const out = titles([
    { type: 'task', id: 't1', title: 'CFRV-7: Follow up', created_at: '2026-11-11T10:00:00.000Z' },
    { type: 'wiki', id: 'w1', title: 'Account policy', url: '/knowledge?slug=account-policy', created_at: '2026-11-11T10:00:00.000Z' },
    { type: 'event', id: 'e1', title: 'Standup 2026-11-11T10:00:00Z', url: '/calendar?date=2026-11-11', created_at: '2025-01-01T00:00:00Z' },
  ]);
  assert.deepEqual(out, ['CFRV-7: Follow up', 'Account policy', 'Standup 11 Nov']);
});

test('output source objects carry only id, title, href', () => {
  const [source] = normalizeAgentCitations([msg('a', 'Kai Moreno', { created_at: '2026-11-11T10:00:00.000Z' })], GB_UTC);
  assert.deepEqual(Object.keys(source).sort(), ['href', 'id', 'title']);
});

// ---------- comma rule, dedup, links ----------

test('message whose stored title has a comma is still dropped (legacy and new shapes)', () => {
  const out = normalizeAgentCitations([
    msg('a', 'Okafor, Nadia · 2026-11-05T10:00:00.000Z'),
    msg('b', 'Okafor, Nadia', { created_at: '2026-11-05T10:00:00.000Z' }),
    msg('c', 'Kai Moreno', { created_at: '2025-11-05T10:00:00.000Z' }),
  ], US_UTC);
  assert.deepEqual(out.map(s => s.id), ['c']);
  assert.equal(out[0].title, 'Kai Moreno · Nov 5, 2025');
});

test('a legacy message title whose date needs a comma in the reader locale is kept', () => {
  const out = normalizeAgentCitations([msg('a', 'Kai Moreno · 2025-11-05T10:00:00.000Z')], US_UTC);
  assert.deepEqual(out.map(s => s.title), ['Kai Moreno · Nov 5, 2025']);
});

test('non-message titles with commas are kept and their stamps converted', () => {
  const out = titles([
    { type: 'module_record', id: 'r1', title: 'Acme, Inc. 2026-11-11T10:00:00Z', url: '/modules/contacts/companies/1' },
  ]);
  assert.deepEqual(out, ['Acme, Inc. 11 Nov']);
});

test('which sources are shown and their links do not change; dedup keeps the first', () => {
  const input = [
    msg('a', 'Kai Moreno · 2026-11-11T10:00:00.000Z'),
    { ...msg('a', 'Kai Moreno', { created_at: '2026-11-11T10:00:00.000Z' }) },
    msg('b', 'Mei Lin Zhang', { created_at: '2026-11-12T10:00:00.000Z' }),
    { type: 'message', id: 'b', title: 'Mei Lin Zhang duplicate', url: '/chat?space=eng&message=b' },
    { type: 'task', id: 'task-1', title: 'Task 2026-11-11T10:00:00Z' },
    { type: 'task', id: 'task-1', title: 'Task again' },
    { type: 'mcp', id: 'p1', title: 'Private 2026-11-11T10:00:00Z', url: '/chat?space=x' },
    { type: 'message', id: 'bad', title: 'Kai · 2026-11-11T10:00:00Z', url: '//evil.test/x' },
    { type: 'message', id: 'long', title: `${'x'.repeat(480)} · 2026-11-11T10:00:00.000Z` },
  ];
  const out = normalizeAgentCitations(input as any, GB_UTC);
  assert.deepEqual(out.map(s => ({ id: s.id, href: s.href })), [
    { id: 'a', href: '/chat?space=eng&message=a' },
    { id: 'b', href: '/chat?space=eng&message=b' },
    { id: 'task-1', href: '/tasks?task=task-1' },
    { id: 'bad', href: null },
  ]);
  assert.deepEqual(out.map(s => s.title), ['Kai Moreno · 11 Nov', 'Mei Lin Zhang · 12 Nov', 'Task 11 Nov', 'Kai · 11 Nov']);
  // Same list with no date options gives the same ids and hrefs.
  const plain = normalizeAgentCitations(input as any);
  assert.deepEqual(plain.map(s => ({ id: s.id, href: s.href })), out.map(s => ({ id: s.id, href: s.href })));
});

test('resolveAgentCitationLink still resolves message sources that carry created_at', () => {
  const citations = [msg('m1', 'Kai Moreno', { created_at: '2026-11-11T10:00:00.000Z' })];
  assert.equal(resolveAgentCitationLink('https://deft.invalid/chat?space=eng&message=m1', citations), '/chat?space=eng&message=m1');
  assert.equal(resolveAgentCitationLink('/chat?space=eng&message=other', citations), null);
});

test('titles without stamps are left as they were', () => {
  assert.deepEqual(titles([
    { type: 'wiki', id: 'w', title: 'Account policy', url: '/knowledge?slug=a' },
    msg('m', '#crm - Diego'),
    { type: 'task', id: 't', title: 'CFRV-7: Follow up' },
  ]), ['Account policy', '#crm - Diego', 'CFRV-7: Follow up']);
});

test('a bad time zone or locale does not take down the whole Sources footer', () => {
  const input = [msg('a', 'Kai Moreno', { created_at: '2026-11-11T10:00:00.000Z' }), { type: 'wiki', id: 'w', title: 'Account policy' }];
  assert.doesNotThrow(() => normalizeAgentCitations(input, { locale: 'en-GB', timeZone: 'Mars/Phobos', now: NOW }));
  assert.doesNotThrow(() => normalizeAgentCitations(input, { locale: 'not a locale!!', timeZone: 'UTC', now: NOW }));
});

test('an invalid "now" does not break the chips', () => {
  const out = titles([msg('a', 'Kai Moreno', { created_at: '2026-11-11T10:00:00.000Z' })], { locale: 'en-GB', timeZone: 'UTC', now: new Date('nope') });
  assertWords(out);
  assert.match(out[0], /^Kai Moreno · 11 Nov/u);
});

// ---------- API side ----------

const at = new Date('2026-11-11T10:00:00.000Z');

test('API title is the author only, with no ISO time and no comma, and the same link', () => {
  const c = deftyMessageCitation({ id: 'msg 1/2', spaceId: 'space&x', author: 'Kai Moreno', createdAt: at });
  assert.equal(c.title, 'Kai Moreno');
  assert.equal(c.url, `/chat?space=${encodeURIComponent('space&x')}&message=${encodeURIComponent('msg 1/2')}`);
  assert.equal(c.created_at, '2026-11-11T10:00:00.000Z');
  assert.equal(c.type, 'message');
  assert.equal(c.id, 'msg 1/2');
});

test('API titles: commas, whitespace and empty names', () => {
  const t = (author: string) => deftyMessageCitation({ id: 'm', spaceId: 's', author, createdAt: at }).title;
  assert.equal(t('Okafor, Nadia'), 'Okafor Nadia');
  assert.equal(t('Okafor,Nadia'), 'Okafor Nadia');
  assert.equal(t('  Okafor ,  Nadia  '), 'Okafor Nadia');
  assert.equal(t('Kai\tMoreno\n'), 'Kai Moreno');
  assert.equal(t(''), 'Message');
  assert.equal(t('   '), 'Message');
  assert.equal(t(',,,'), 'Message');
  assert.equal(t(' , , '), 'Message');
  for (const name of ['Okafor, Nadia', '', ',,,', 'Kai Moreno']) {
    const title = t(name);
    assert.ok(!title.includes(','));
    assert.doesNotMatch(title, ISO_TIME);
  }
});

test('API title for a very long name stays under the web title cap and has no trailing space', () => {
  const title = deftyMessageCitation({ id: 'm', spaceId: 's', author: `${'a'.repeat(449)} bbbbbb`, createdAt: at }).title;
  assert.ok(title.length <= 450);
  assert.equal(title, title.trim());
});

test('a display name that looks like a timestamp still reaches the chip as words', () => {
  const citation = deftyMessageCitation({ id: 'm', spaceId: 's', author: '2026-11-11T10:00:00.000Z', createdAt: at });
  assertWords(titles([citation]));
});

test('round trip: API citation -> web chip reads as words, link unchanged, not dropped', () => {
  const citations = [
    deftyMessageCitation({ id: 'm1', spaceId: 'eng', author: 'Okafor, Nadia', createdAt: new Date('2026-11-11T23:30:00.000Z') }),
    deftyMessageCitation({ id: 'm2', spaceId: 'eng', author: 'Kai Moreno', createdAt: new Date('2025-06-01T10:00:00.000Z') }),
  ];
  const out = normalizeAgentCitations(citations, GB_KOLKATA);
  assert.deepEqual(out, [
    { id: 'm1', title: 'Okafor Nadia · 12 Nov', href: '/chat?space=eng&message=m1' },
    { id: 'm2', title: 'Kai Moreno · 1 Jun 2025', href: '/chat?space=eng&message=m2' },
  ]);
  const us = normalizeAgentCitations(citations, US_UTC);
  assert.deepEqual(us.map(s => s.title), ['Okafor Nadia · Nov 11', 'Kai Moreno · Jun 1, 2025']);
});

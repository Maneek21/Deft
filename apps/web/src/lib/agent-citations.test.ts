import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeAgentCitations, resolveAgentCitationLink } from './agent-citations';
import { formatChatInline } from './chat-links';

test('agent record links resolve only to an exact canonical source, without trusting an invented host', () => {
  const citations = [{ type: 'module_record', id: 'one', title: 'Company', url: '/modules/contacts/companies/one' }];
  assert.equal(resolveAgentCitationLink('https://deft.com/modules/contacts/companies/one', citations), citations[0].url);
  assert.equal(resolveAgentCitationLink('./modules/contacts/companies/one', citations), citations[0].url);
  assert.equal(resolveAgentCitationLink('/modules/contacts/companies/denied', citations), null);
  assert.equal(resolveAgentCitationLink('https://deft.com/modules/contacts/companies/denied', citations), null);
  assert.equal(resolveAgentCitationLink('https://example.com/docs', citations), 'https://example.com/docs');
  assert.equal(resolveAgentCitationLink('https://evil.test/modules/contacts/companies/one?redirect=evil', citations), null);
  assert.equal(resolveAgentCitationLink('javascript:alert', citations), null);
  const html = formatChatInline('[Company](https://deft.com/modules/contacts/companies/one) [Unreturned](https://deft.com/modules/contacts/companies/denied)', href => resolveAgentCitationLink(href, citations));
  assert.match(html, /href="\/modules\/contacts\/companies\/one"/);
  assert.doesNotMatch(html, /deft.com|companies\/denied/);
});

test('normalizes authority-filtered citations into a deduplicated Sources footer', () => {
  const sources = normalizeAgentCitations([
    { type: 'module_record', id: 'module_record:company-1', title: 'Maple Haven QA', url: '/modules/contacts/companies/company-1' },
    { type: 'module_record', id: 'module_record:company-1', title: 'Maple Haven QA duplicate', url: '/modules/contacts/companies/company-1' },
    { type: 'task', id: '11111111-1111-4111-8111-111111111111', title: 'CFRV-7: Follow up' },
    { type: 'wiki', id: 'wiki-1', title: 'Visible but not linkable' },
    { type: 'mcp', id: 'provider-1', title: 'Private provider metadata', url: '/modules/contacts' },
  ]);

  assert.deepEqual(sources, [
    { id: 'module_record:company-1', title: 'Maple Haven QA', href: '/modules/contacts/companies/company-1' },
    { id: '11111111-1111-4111-8111-111111111111', title: 'CFRV-7: Follow up', href: '/tasks?task=11111111-1111-4111-8111-111111111111' },
    { id: 'wiki-1', title: 'Visible but not linkable', href: null },
  ]);
});

test('preserves safe root-relative citations while rejecting model-relative and unsafe destinations', () => {
  const sources = normalizeAgentCitations([
    { type: 'module_record', id: 'relative', title: 'Relative model link', url: './modules/contacts/companies/1' },
    { type: 'module_record', id: 'protocol', title: 'Protocol relative', url: '//evil.test/modules/contacts' },
    { type: 'module_record', id: 'settings', title: 'Unrelated local route', url: '/settings/ai' },
    { type: 'module', id: 'queue', title: 'Follow-up queue', url: '/modules/contacts?workspace=follow-ups' },
    { type: 'module', id: 'bad-query', title: 'Bad query', url: '/modules/contacts?workspace=follow-ups&redirect=evil' },
    { type: 'task', id: 'task-1', title: 'Task', url: '/tasks?task=CRM-7' },
  ]);

  assert.deepEqual(sources.map(({ id, href }) => ({ id, href })), [
    { id: 'relative', href: null },
    { id: 'protocol', href: null },
    { id: 'settings', href: '/settings/ai' },
    { id: 'queue', href: '/modules/contacts?workspace=follow-ups' },
    { id: 'bad-query', href: '/modules/contacts?workspace=follow-ups&redirect=evil' },
    { id: 'task-1', href: '/tasks?task=CRM-7' },
  ]);
});

test('preserves generic canonical local citations and only applies the legacy comma filter to messages', () => {
  const sources = normalizeAgentCitations([
    { type: 'wiki', id: 'wiki-1', title: 'Account policy', url: '/knowledge?slug=account-policy' },
    { type: 'message', id: 'message-1', title: '#crm - Diego', url: '/chat?space=space-1&message=message-1' },
    { type: 'event', id: 'event-1', title: 'Account review', url: '/calendar?date=2026-09-17' },
    { type: 'module_record', id: 'module_record:1', title: 'Acme, Inc.', url: '/modules/contacts/companies/1' },
    { type: 'message', id: 'dm-1', title: 'Maneek, Rahul', url: '/chat?space=dm-1&message=dm-message' },
  ]);

  assert.deepEqual(sources.map(({ title, href }) => ({ title, href })), [
    { title: 'Account policy', href: '/knowledge?slug=account-policy' },
    { title: '#crm - Diego', href: '/chat?space=space-1&message=message-1' },
    { title: 'Account review', href: '/calendar?date=2026-09-17' },
    { title: 'Acme, Inc.', href: '/modules/contacts/companies/1' },
  ]);
});

test('source chips read as words: stored timestamps become a short date in the viewer locale', () => {
  const at = { locale: 'en-GB', timeZone: 'UTC', now: new Date('2026-12-11T18:00:00.000Z') };
  const sources = normalizeAgentCitations([
    { type: 'message', id: 'legacy', title: 'Kai Moreno · 2026-10-30T16:00:00.000Z', url: '/chat?space=eng&message=legacy' },
    { type: 'message', id: 'labelled', title: 'Kai Moreno · #eng', url: '/chat?space=eng&message=labelled', created_at: '2026-11-11T10:00:00.000Z' },
    { type: 'message', id: 'last-year', title: 'Mei Lin Zhang', url: '/chat?space=dm&message=last-year', created_at: '2025-11-11T10:00:00.000Z' },
    { type: 'message', id: 'unreadable', title: 'Jonah Becker · #eng', url: '/chat?space=eng&message=unreadable', created_at: 'soon' },
    { type: 'event', id: 'event-1', title: 'Standup 2026-11-11T10:00:00Z', url: '/calendar?date=2026-11-11' },
  ], at);
  assert.deepEqual(sources.map(source => source.title), [
    'Kai Moreno · 30 Oct',
    'Kai Moreno · #eng · 11 Nov',
    'Mei Lin Zhang · 11 Nov 2025',
    'Jonah Becker · #eng',
    'Standup 11 Nov',
  ]);
  for (const source of sources) assert.doesNotMatch(source.title, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u);
});

test('a date that needs a comma in the viewer locale does not hide the chip', () => {
  const sources = normalizeAgentCitations([
    { type: 'message', id: 'm', title: 'Kai Moreno · #eng', url: '/chat?space=eng&message=m', created_at: '2025-11-11T10:00:00.000Z' },
  ], { locale: 'en-US', timeZone: 'UTC', now: new Date('2026-12-11T18:00:00.000Z') });
  assert.deepEqual(sources.map(source => source.title), ['Kai Moreno · #eng · Nov 11, 2025']);
});

test('a range of times with colon offsets reads as two dates', () => {
  const sources = normalizeAgentCitations([
    { type: 'event', id: 'sprint', title: 'Sprint 2026-11-11T10:00:00+05:30-2026-11-18T10:00:00+05:30', url: '/calendar?date=2026-11-11' },
  ], { locale: 'en-GB', timeZone: 'UTC', now: new Date('2026-12-11T18:00:00.000Z') });
  assert.deepEqual(sources.map(source => source.title), ['Sprint 11 Nov-18 Nov']);
});

test('same-author messages on the same local day show their local times after deduplication', () => {
  const first = { type: 'message', id: 'one', title: 'Kai Moreno', created_at: '2026-11-10T21:00:00Z' };
  const sources = normalizeAgentCitations([
    first, first,
    { type: 'message', id: 'two', title: 'Kai Moreno · 2026-11-11T04:15:00Z' },
    { type: 'message', id: 'three', title: 'Mei Lin', created_at: first.created_at },
  ], { locale: 'en-GB', timeZone: 'Asia/Kolkata', now: new Date('2026-12-11T18:00:00Z') });
  assert.deepEqual(sources.map(s => s.id), ['one', 'two', 'three']);
  assert.match(sources[0]!.title, /Kai Moreno .*11 Nov.*02:30/);
  assert.match(sources[1]!.title, /Kai Moreno .*11 Nov.*09:45/);
  assert.equal(sources[2]!.title, 'Mei Lin · 11 Nov');
  const tied = normalizeAgentCitations([first, { ...first, id: 'four' }]);
  assert.notEqual(tied[0]!.title, tied[1]!.title);
});

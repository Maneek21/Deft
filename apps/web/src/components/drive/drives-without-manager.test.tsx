import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DrivesWithoutManager, membersText } from './drives-without-manager';

// Settings → Drives, "Drives without a manager" (plan U11, design 3.10): a
// pure list of the private drives no member holds full access on. Each row
// opens the drive's Members tab, where an admin chooses who manages it.

const DRIVES = [
  { id: 'u1', name: 'Archive', icon: null, member_count: 1 },
  { id: 'u2', name: 'Legal', icon: '⚖️', member_count: 3 },
];

const render = (props: Parameters<typeof DrivesWithoutManager>[0]) => renderToStaticMarkup(createElement(DrivesWithoutManager, props));

test('the section names itself and says what the list is', () => {
  const html = render({ drives: DRIVES });
  assert.match(html, /<h2[^>]*>Drives without a manager<\/h2>/);
  assert.match(html, /Nobody in these private drives has full access\. Open one to choose who manages it\./);
});

test('each row links to the drive\'s Members tab, with its name, then the member count', () => {
  const html = render({ drives: DRIVES });
  const links = html.match(/<a [^>]*>[\s\S]*?<\/a>/g) ?? [];
  assert.equal(links.length, 2);
  assert.match(links[0], /href="\/drive\/u1\?tab=members"/);
  assert.match(links[0], /Archive[\s\S]*1 member</);
  assert.match(links[1], /href="\/drive\/u2\?tab=members"/);
  assert.match(links[1], /Legal[\s\S]*3 members</);
  assert.ok(html.indexOf('Archive') < html.indexOf('Legal'), 'in the order given');
  assert.doesNotMatch(html, /Every private drive has a manager\./);
});

test('one member is singular, any other count plural', () => {
  assert.equal(membersText(1), '1 member');
  assert.equal(membersText(0), '0 members');
  assert.equal(membersText(2), '2 members');
});

test('empty: "Every private drive has a manager." and no rows', () => {
  const html = render({ drives: [] });
  assert.match(html, /Every private drive has a manager\./);
  assert.doesNotMatch(html, /<a /);
});

test('loading shows skeletons; an error shows its message with Try again, and no rows', () => {
  const loading = render({ drives: undefined });
  assert.ok((loading.match(/\bskeleton\b/g) ?? []).length >= 2, 'skeletons');
  assert.doesNotMatch(loading, /<a |Every private drive/);
  const failed = render({ drives: undefined, error: true, onRetry: () => {} });
  assert.match(failed, /role="alert"/);
  assert.match(failed, /Couldn&#x27;t load the drives without a manager\./);
  assert.match(failed, /<button[^>]*>Try again<\/button>/);
  assert.doesNotMatch(failed, /\bskeleton\b|<a /);
});

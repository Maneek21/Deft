import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LINK_BATCH, LinkedDocumentsView, linkInTurn, linkedDocumentsPageKey, linkedDocumentsPages, shownTaskTab, type LinkedDocumentRow } from './linked-docs';
import { linkableDrives } from './project-docs-tab';

// A project's Docs tab and a task's linked docs: the list shows only what
// the server sent (the documents this viewer can open), and says nothing
// about any other link: no count, no locked row.

const decode = (text: string) => text.replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const readable = (html: string) => decode(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const buttonNames = (html: string) => [...html.matchAll(/<button[^>]*aria-label="([^"]*)"/g)].map((m) => decode(m[1]!));

const DOCS: LinkedDocumentRow[] = [
  { id: 'doc-1', title: 'Launch plan', home: { drive_name: 'Workspace', folder_name: 'Plans' }, role: 'edit', last_edited_at: null, last_edited_by: null },
  { id: 'doc-2', title: '  ', home: { drive_name: null, folder_name: null }, role: 'view', last_edited_at: null, last_edited_by: null },
];
const render = (props: Partial<Parameters<typeof LinkedDocumentsView>[0]> = {}) => renderToStaticMarkup(createElement(LinkedDocumentsView, {
  kind: 'task', docs: DOCS, names: new Map(), loaded: true, loadError: false, hasMore: false, loadingMore: false, busyId: null, actionError: null,
  onRemove: () => {}, onLoadMore: () => {}, onLink: () => {}, onRetry: () => {}, ...props,
}));

test('each linked document is a link to the document, with its role and a named Remove button', () => {
  const html = render();
  assert.deepEqual([...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]), ['/d/doc-1', '/d/doc-2']);
  assert.deepEqual(buttonNames(html), ['Remove the link to Launch plan', 'Remove the link to Untitled']);
  const text = readable(html);
  assert.match(text, /Launch plan/);
  assert.match(text, /Untitled/);
  assert.match(text, /Link a document/);
  assert.equal((html.match(/data-testid="linked-docs-item"/g) ?? []).length, 2);
  assert.ok(!html.includes('linked-docs-empty'));
});

test('somebody who may not link here reads the list, without the buttons', () => {
  const html = render({ onRemove: undefined, onLink: undefined });
  assert.match(readable(html), /Launch plan/);
  assert.equal((html.match(/<button/g) ?? []).length, 0);
  assert.doesNotMatch(readable(render({ docs: [], onRemove: undefined, onLink: undefined })), /Link a document/);
});

test('the list says nothing about links it was not sent: no count and no locked row', () => {
  const text = readable(render());
  assert.doesNotMatch(text, /\d+ (doc|document|link)s?\b/i);
  assert.doesNotMatch(text, /can't open|hidden|locked|no access|request access/i);
});

test('with nothing to show, the empty state names the project or the task and says a link shares nothing', () => {
  for (const [kind, where] of [['task', 'this task'], ['project', 'this project']] as const) {
    const html = render({ kind, docs: [] });
    assert.ok(html.includes('linked-docs-empty'));
    const text = readable(html);
    assert.match(text, new RegExp(`No documents linked to ${where} yet`));
    assert.match(text, /Linking doesn't share it: people see it here only if they can already open it\./);
    assert.match(text, /Link a document/);
    assert.deepEqual(buttonNames(html), []);
  }
});

test('before the first page: rows of skeleton, or the error with Try again', () => {
  const loading = render({ loaded: false, docs: [] });
  assert.ok(!loading.includes('data-testid="linked-docs"'));
  assert.doesNotMatch(readable(loading), /Link a document|No documents/);
  const failed = readable(render({ loaded: false, loadError: true, docs: [] }));
  assert.match(failed, /Couldn't load the linked documents\. Try again/);
});

test('Load more shows only when there is another page; errors are announced', () => {
  assert.doesNotMatch(readable(render()), /Load more/);
  assert.match(readable(render({ hasMore: true })), /Load more/);
  assert.match(readable(render({ hasMore: true, loadingMore: true })), /Loading…/);
  const failed = render({ loadError: true, actionError: 'Could not link the document' });
  assert.equal((failed.match(/role="alert"/g) ?? []).length, 2);
  assert.match(readable(failed), /Couldn't load more documents\./);
  assert.match(readable(failed), /Could not link the document/);
});

test('while one link is being removed, every Remove button is disabled', () => {
  assert.equal((render().match(/<button[^>]*disabled=""[^>]*aria-label="Remove/g) ?? []).length, 0);
  assert.equal((render({ busyId: 'doc-1' }).match(/<button[^>]*disabled=""[^>]*aria-label="Remove/g) ?? []).length, 2);
});

test('pages are cached under the signed-in session, and nothing is read without one', () => {
  const first = linkedDocumentsPageKey('session-a', 'task', 'task 1', null);
  assert.ok(first?.endsWith(':/api/tasks/task%201/documents'), String(first));
  assert.notEqual(first, linkedDocumentsPageKey('session-b', 'task', 'task 1', null));
  assert.ok(linkedDocumentsPageKey('session-a', 'project', 'p1', '2026-12-07T10:00:00.000000|x')
    ?.endsWith(':/api/projects/p1/documents?cursor=2026-12-07T10%3A00%3A00.000000%7Cx'));
  assert.equal(linkedDocumentsPageKey(null, 'task', 'task-1', null), null);
  const key = linkedDocumentsPages('session-a', 'project', 'p1');
  assert.equal(key(0, null), linkedDocumentsPageKey('session-a', 'project', 'p1', null));
  assert.equal(key(1, { next_cursor: null }), null, 'no page after the last');
  assert.equal(key(1, { next_cursor: 'c' }), linkedDocumentsPageKey('session-a', 'project', 'p1', 'c'));
  assert.equal(linkedDocumentsPages(null, 'project', 'p1')(0, null), null);
  assert.equal(LINK_BATCH, 5);
});

test('a task opened at #docs shows Description while the switch is off or not yet known', () => {
  assert.equal(shownTaskTab('docs', false), 'description');
  assert.equal(shownTaskTab('docs', true), 'docs');
  for (const tab of ['description', 'comments', 'attachments', 'references']) {
    assert.equal(shownTaskTab(tab, false), tab);
    assert.equal(shownTaskTab(tab, true), tab);
  }
});

test('"Link a drive" offers the drives this viewer can open, bar frozen ones and those they see linked', () => {
  const drives = [
    { id: 'd1', name: 'Workspace', role: 'edit', frozen: false },
    { id: 'd2', name: 'Leadership', role: 'view', frozen: false },
    { id: 'd3', name: 'Left the company', role: 'full', frozen: true },
    { id: 'd4', name: 'No role', role: null, frozen: false },
  ];
  assert.deepEqual(linkableDrives(drives, []).map((drive) => drive.id), ['d1', 'd2']);
  assert.deepEqual(linkableDrives(drives, [{ id: 'd1', name: 'Workspace', role: 'edit' }]).map((drive) => drive.id), ['d2']);
  assert.deepEqual(linkableDrives([], []), []);
});

test('documents picked together are linked one after the other, and only while the session goes on', async (t) => {
  const stored = new Map([['deft-access-token', 'priya'], ['deft-refresh-token', 'priya']]);
  const had = ['window', 'localStorage'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { pathname: '/tasks', href: '/tasks' } } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key),
  } });
  t.after(() => { for (const [name, own] of had) if (own) Object.defineProperty(globalThis, name, own); else Reflect.deleteProperty(globalThis, name); });
  const linked: string[] = [];
  let next = () => {};
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const id = JSON.parse(String(init.body)).document_id as string;
    linked.push(id);
    next();
    return id === 'refused' ? new Response(JSON.stringify({ error: 'You cannot open it.' }), { status: 403 }) : new Response('{}');
  });
  const pick = (...ids: string[]) => linkInTurn('/api/tasks/t1/documents', ids.map((id) => ({ id })));
  assert.equal(await pick('a', 'b'), null);
  assert.equal(await pick('refused', 'c'), 'You cannot open it.');
  const signIn = (who: string) => { for (const key of stored.keys()) stored.set(key, who); };
  next = () => signIn('leo');
  assert.equal(await pick('d', 'e'), undefined);
  signIn('priya');
  assert.equal(await pick('last'), undefined, 'the list is not read again either');
  assert.deepEqual(linked, ['a', 'b', 'refused', 'c', 'd', 'last']);
});

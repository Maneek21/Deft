import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AttentionItem } from '@/hooks/use-attention';
import { accessRequestRow } from '@/lib/access-requests';
import { AccessRequestActions } from './access-request-actions';
import { AttentionRow } from './attention-row';

// Grant and Decline in the Inbox (Connected Docs B3): an access request's row
// reads "<name> asked to open <title>", with Grant preset to the role asked
// for (Can view or Can edit only) and Decline.

function requestItem(metadata: Record<string, unknown> = {}): AttentionItem {
  return {
    id: 'item-1', org_id: 'org-1', user_id: 'user-a', kind: 'document_access_request', lane: 'needs_you', priority: 'normal',
    state: 'open_unseen', source_type: 'document_access_request', source_id: 'req-1',
    title: 'Sam Lee asked to open Board deck', body: 'Wants to edit', link: '/d/doc-1',
    metadata: {
      subtype: 'access_request', document_id: 'doc-1', document_title: 'Board deck', access_request_id: 'req-1',
      requester_user_id: 'user-sam', role_requested: 'edit', requester_is_guest: false, ...metadata,
    },
    last_event_at: new Date().toISOString(), event_count: 1, snoozed_until: null, created_at: new Date().toISOString(), approval: null,
  };
}

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ').trim();

const actions = (item: AttentionItem) => renderToStaticMarkup(createElement(AccessRequestActions, { item, onDone: () => {} }));

test('Grant is preset to the role asked for, and Decline sits beside it', () => {
  const html = actions(requestItem());
  assert.match(html, /<button[^>]*aria-label="Role to grant: Can edit"[^>]*aria-haspopup="menu"|<button[^>]*aria-haspopup="menu"[^>]*aria-label="Role to grant: Can edit"/);
  assert.match(html, /<button[^>]*>Grant<\/button>/);
  assert.match(html, /<button[^>]*>Decline<\/button>/);
  assert.ok(html.indexOf('>Grant<') < html.indexOf('>Decline<'));
  assert.match(actions(requestItem({ role_requested: 'view' })), /aria-label="Role to grant: Can view"/);
  // Anything else asked for starts at Can view; never Full access or Can comment.
  for (const role of ['full', 'comment', null]) {
    const other = actions(requestItem({ role_requested: role }));
    assert.match(other, /aria-label="Role to grant: Can view"/);
    assert.doesNotMatch(other, /Full access|Can comment/);
  }
});

test('the Inbox row reads "<name> asked to open <title>", "Wants to edit", and offers Grant preset to Can edit, and Decline; a hidden requester reads "A collaborator"', () => {
  const item = requestItem();
  const names = new Map([['user-sam', 'Sam Lee']]);
  const html = renderToStaticMarkup(createElement(AttentionRow, {
    item, display: accessRequestRow(item, names), actions: createElement(AccessRequestActions, { item, onDone: () => {} }),
    onSeen: () => {}, onAcknowledge: () => {}, onResolve: () => {}, onSnooze: () => {},
  }));
  const words = text(html);
  assert.match(words, /Sam Lee asked to open Board deck/);
  assert.match(words, /Wants to edit/);
  assert.match(html, /aria-label="Role to grant: Can edit"/);
  assert.match(words, /Grant.*Decline/);
  assert.ok(words.indexOf('Wants to edit') < words.indexOf('Grant'), 'the actions sit under the body');

  // The stored title names the requester; the row names only whom the reader's members list holds.
  const hidden = renderToStaticMarkup(createElement(AttentionRow, {
    item, display: accessRequestRow(item, new Map()), onSeen: () => {}, onAcknowledge: () => {}, onResolve: () => {}, onSnooze: () => {},
  }));
  assert.match(text(hidden), /A collaborator asked to open Board deck/);
  assert.doesNotMatch(hidden, /Sam Lee/);
});

test('without a display the row keeps the stored title and body, and an access request shows the lock icon', () => {
  const item = requestItem();
  const html = renderToStaticMarkup(createElement(AttentionRow, {
    item, onSeen: () => {}, onAcknowledge: () => {}, onResolve: () => {}, onSnooze: () => {},
  }));
  assert.match(text(html), /Sam Lee asked to open Board deck/);
  assert.match(html, /lucide-lock/);
  assert.doesNotMatch(html, /lucide-bell/);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AttentionItem } from '@/hooks/use-attention';
import { AttentionRow } from '@/components/attention-row';
import { sharedWithYouRow } from './shared-with-you';

// "Shared with you" as a proper Inbox row (Connected Docs B4). The API stores
// ids, never names: the row names the sharer through the reader's members
// list, and anyone it doesn't hold is "A collaborator" (rule C4). A chat is
// named only from the reader's own chat list (fix round 1, ruling 11): one it
// doesn't hold is "a chat". A row written before B4 has no sharer and keeps
// the stored, generic look.

const names = new Map([['user-sam', 'Sam Lee']]);
const chats = new Map([['space-design', 'design']]);
const noChats: ReadonlyMap<string, string> = new Map();

const documentShare = (metadata: Record<string, unknown> = {}) => ({
  title: 'Document shared with you: Board deck',
  link: '/d/doc-1',
  metadata: {
    subtype: 'document_share', document_id: 'doc-1', document_title: 'Board deck', shared_by: 'user-sam', role: 'comment', shared_via: 'user',
    ...metadata,
  } as Record<string, unknown>,
});

const driveShare = (metadata: Record<string, unknown> = {}) => ({
  title: 'Drive shared with you: Launch',
  link: '/drive/drive-1',
  metadata: { subtype: 'drive_member', drive_id: 'drive-1', drive_name: 'Launch', added_by: 'user-sam', role: 'edit', added_via: 'user', ...metadata } as Record<string, unknown>,
});

function attentionItem(row: { title: string; link: string; metadata: Record<string, unknown> }): AttentionItem {
  return {
    id: 'item-1', org_id: 'org-1', user_id: 'user-a', kind: 'document_shared', lane: 'updates', priority: 'normal',
    state: 'open_unseen', source_type: 'document', source_id: 'doc-1', title: row.title, body: 'You can now open this document.', link: row.link,
    metadata: row.metadata, last_event_at: new Date().toISOString(), event_count: 1, snoozed_until: null, created_at: new Date().toISOString(),
    approval: null,
  };
}

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

const render = (item: AttentionItem, display?: { title: string; body?: string | null; cta?: string }) => renderToStaticMarkup(createElement(AttentionRow, {
  item, display, onSeen: () => {}, onAcknowledge: () => {}, onResolve: () => {}, onSnooze: () => {},
}));

test('a person share reads "<name> shared <title> with you", "Can comment", Open', () => {
  assert.deepEqual(sharedWithYouRow(documentShare(), names, chats), { title: 'Sam Lee shared Board deck with you', body: 'Can comment', cta: 'Open' });
  assert.equal(sharedWithYouRow(documentShare({ document_title: '  ' }), names, chats)?.title, 'Sam Lee shared Untitled with you');
  assert.equal(sharedWithYouRow(documentShare({ role: 'edit' }), names, chats)?.body, 'Can edit');
  assert.equal(sharedWithYouRow(documentShare({ role: 'view' }), names, chats)?.body, 'Can view');

  // The row: the composed title and role, a document icon, and Open in its footer; the whole row is the link.
  const item = attentionItem(documentShare());
  const html = render(item, sharedWithYouRow(item, names, chats) ?? undefined);
  const words = text(html);
  assert.match(words, /Sam Lee shared Board deck with you/);
  assert.match(words, /Can comment/);
  assert.match(words, /Open/);
  assert.match(html, /lucide-file-text/);
  assert.doesNotMatch(html, /lucide-bell/);
  assert.match(html, /<a [^>]*href="\/d\/doc-1"[^>]*>(?:(?!<\/a>).)*>Open</, 'Open is part of the row link');
  assert.ok(words.indexOf('Can comment') < words.indexOf('Open'), 'Open comes after the body');
  assert.doesNotMatch(words, /Document shared with you/);
});

test('a chat share reads "… with #design"; a drive grant reads "<name> added you to <drive>"', () => {
  assert.deepEqual(sharedWithYouRow(documentShare({ shared_via: 'space', shared_via_space_id: 'space-design', role: 'view' }), names, chats), {
    title: 'Sam Lee shared Board deck with #design', body: 'Can view', cta: 'Open',
  });
  assert.deepEqual(sharedWithYouRow(driveShare(), names, chats), { title: 'Sam Lee added you to Launch', body: 'Can edit', cta: 'Open' });
  assert.deepEqual(sharedWithYouRow(driveShare({ added_via: 'space', added_via_space_id: 'space-design', role: 'full' }), names, chats), {
    title: 'Sam Lee added #design to Launch', body: 'Full access', cta: 'Open',
  });
});

test("a chat that isn't in the reader's chat list reads 'a chat', whatever the metadata says; one with no name reads 'a chat you’re in'", () => {
  // A reader who left the chat: their list no longer holds it.
  assert.equal(sharedWithYouRow(documentShare({ shared_via: 'space', shared_via_space_id: 'space-design' }), names, noChats)?.title,
    'Sam Lee shared Board deck with a chat');
  assert.equal(sharedWithYouRow(driveShare({ added_via: 'space', added_via_space_id: 'space-design' }), names, noChats)?.title,
    'Sam Lee added a chat to Launch');
  // A stored name is never trusted: only the reader's list names a chat.
  const stale = sharedWithYouRow(documentShare({ shared_via: 'space', shared_via_space_id: 'space-design', space_name: 'design' }), names, noChats);
  assert.equal(stale?.title, 'Sam Lee shared Board deck with a chat');
  assert.equal(sharedWithYouRow(driveShare({ added_via: 'space', space_name: 'design' }), names, chats)?.title, 'Sam Lee added a chat to Launch');
  // A chat the reader is in that has no name.
  const unnamed = new Map([['space-x', '']]);
  assert.equal(sharedWithYouRow(documentShare({ shared_via: 'space', shared_via_space_id: 'space-x' }), names, unnamed)?.title,
    'Sam Lee shared Board deck with a chat you’re in');

  // The rendered row of a reader who left: "a chat", and the name nowhere in the markup.
  const item = attentionItem(documentShare({ shared_via: 'space', shared_via_space_id: 'space-design' }));
  const html = render(item, sharedWithYouRow(item, names, noChats) ?? undefined);
  assert.match(text(html), /Sam Lee shared Board deck with a chat/);
  assert.doesNotMatch(html, /#design|>design</);
});

test('a sharer the reader can\'t see reads "A collaborator"', () => {
  assert.equal(sharedWithYouRow(documentShare(), new Map(), chats)?.title, 'A collaborator shared Board deck with you');
  assert.equal(sharedWithYouRow(driveShare({ added_by: 'user-unknown' }), names, chats)?.title, 'A collaborator added you to Launch');
  const item = attentionItem(documentShare());
  const html = render(item, sharedWithYouRow(item, new Map(), chats) ?? undefined);
  assert.match(text(html), /A collaborator shared Board deck with you/);
  assert.doesNotMatch(html, /Sam Lee|user-sam/);
});

test('a row written before B4 (no shared_by) gives null and keeps the generic look', () => {
  const before = documentShare({ shared_by: undefined, role: undefined, shared_via: undefined, document_title: undefined });
  assert.equal(sharedWithYouRow(before, names, chats), null);
  assert.equal(sharedWithYouRow(driveShare({ added_by: undefined }), names, chats), null);
  // An admin's change to a drive's members is a document_shared notice too, and names no sharer.
  assert.equal(sharedWithYouRow({ title: 'Drive members changed: Launch', link: '/drive/drive-1', metadata: { subtype: 'admin_change', drive_id: 'drive-1', actor_id: 'user-sam' } }, names, chats), null);
  const item = attentionItem(before);
  const html = render(item, sharedWithYouRow(item, names, chats) ?? undefined);
  const words = text(html);
  assert.match(words, /Document shared with you: Board deck/);
  assert.match(words, /You can now open this document\./);
  assert.doesNotMatch(words, /\bOpen\b(?! this)/, 'no Open in the footer without a composed row');
});

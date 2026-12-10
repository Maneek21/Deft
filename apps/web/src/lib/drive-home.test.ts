import assert from 'node:assert/strict';
import test from 'node:test';
import type { DriveListItem } from './drive-tree';
import {
  documentItem, fileItem, filterItems, itemLocation, mergeFavorites, mergeRecent, starKey, type HomeDocumentDto, type HomeFileDto,
} from './drive-home';

// Drive Home's lists: documents and drive files merged into one kind of item.
const doc = (over: Partial<HomeDocumentDto>): HomeDocumentDto => ({
  id: 'd1', title: 'Plan', icon: null, drive_id: 'drive1', folder_id: null, parent_document_id: null,
  last_edited_at: null, updated_at: '2026-12-07T10:00:00.000Z', ...over,
});
const file = (over: Partial<HomeFileDto>): HomeFileDto => ({
  id: 'f1', drive_id: 'drive1', folder_id: null, name: 'brief.pdf', size_bytes: 10, mime_type: 'application/pdf', kind: 'pdf',
  version_count: 1, preview: 'none', download_only: false, created_by: null, created_at: '2026-12-07T00:00:00.000Z',
  updated_by: null, updated_at: '2026-12-07T09:00:00.000Z', ...over,
});

test('a document and a file become items with their own page, type and edit time', () => {
  assert.deepEqual(documentItem(doc({ title: '', last_edited_at: '2026-12-07T11:00:00.000Z' })), {
    kind: 'document', id: 'd1', title: 'Untitled', icon: null, driveId: 'drive1', href: '/d/d1', typeLabel: 'Doc', documentKind: 'document',
    editedAt: '2026-12-07T11:00:00.000Z', favoritedAt: null,
  });
  const item = fileItem(file({ id: 'f 1', favorited_at: '2026-12-07T12:00:00.000Z' }));
  assert.equal(item.href, '/f/f%201');
  assert.equal(item.typeLabel, 'PDF');
  assert.equal(item.editedAt, '2026-12-07T09:00:00.000Z');
  assert.equal(item.favoritedAt, '2026-12-07T12:00:00.000Z');
  assert.deepEqual(item.file, { mimeType: 'application/pdf', sizeBytes: 10 });
  // Without a last edit, a document's time is its updated_at.
  assert.equal(documentItem(doc({})).editedAt, '2026-12-07T10:00:00.000Z');
});

test('favourites: documents and files in one list, newest star first, ties by kind and id', () => {
  const merged = mergeFavorites(
    [doc({ id: 'old', favorited_at: '2026-12-01T00:00:00.000Z' }), doc({ id: 'tie', favorited_at: '2026-12-05T00:00:00.000Z' })],
    [file({ id: 'new', favorited_at: '2026-12-06T00:00:00.000Z' }), file({ id: 'tie', favorited_at: '2026-12-05T00:00:00.000Z' })],
  );
  assert.deepEqual(merged.map((item) => starKey(item.kind, item.id)), ['file:new', 'document:tie', 'file:tie', 'document:old']);
  // Several of each kind at one time: documents before files, each by id.
  const at = '2026-12-05T00:00:00.000Z';
  assert.deepEqual(
    mergeFavorites([doc({ id: 'z', favorited_at: at }), doc({ id: 'a', favorited_at: at })], [file({ id: 'z', favorited_at: at }), file({ id: 'a', favorited_at: at })])
      .map((item) => starKey(item.kind, item.id)),
    ['document:a', 'document:z', 'file:a', 'file:z'],
  );
});

test('recent: newest edit first across both, at most the limit', () => {
  const docs = [doc({ id: 'a', last_edited_at: '2026-12-07T08:00:00.000Z' }), doc({ id: 'b', last_edited_at: '2026-12-07T10:30:00.000Z' })];
  const files = [file({ id: 'c', updated_at: '2026-12-07T09:00:00.000Z' })];
  assert.deepEqual(mergeRecent(docs, files).map((item) => item.id), ['b', 'c', 'a']);
  assert.deepEqual(mergeRecent(docs, files, 2).map((item) => item.id), ['b', 'c']);
  // A time that doesn't parse sorts last rather than breaking the order.
  assert.deepEqual(mergeRecent([doc({ id: 'bad', last_edited_at: 'not a time' }), ...docs], []).map((item) => item.id), ['b', 'a', 'bad']);
});

test('a spreadsheet is a "Sheet", not a "Doc", and opens on its own page like any document', () => {
  const sheet = documentItem(doc({ id: 's1', title: 'Budget', kind: 'spreadsheet' }));
  assert.equal(sheet.typeLabel, 'Sheet');
  assert.equal(sheet.documentKind, 'spreadsheet');
  assert.equal(sheet.kind, 'document');
  assert.equal(sheet.href, '/d/s1');
  assert.equal(documentItem(doc({ kind: 'document' })).typeLabel, 'Doc');
  assert.equal(documentItem(doc({ kind: 'document' })).documentKind, 'document');
  // An answer without a kind (an older API) reads as a document, as before.
  assert.equal(documentItem(doc({})).typeLabel, 'Doc');
  assert.equal(documentItem(doc({})).documentKind, 'document');
  // Favourites label it the same way.
  assert.equal(mergeFavorites([doc({ id: 's1', kind: 'spreadsheet', favorited_at: '2026-12-05T00:00:00.000Z' })], [])[0].typeLabel, 'Sheet');
});

test('a spreadsheet stays in "All types" and "Documents", and never in "Files"', () => {
  const items = mergeRecent([doc({ id: 'd' }), doc({ id: 's', kind: 'spreadsheet' })], [file({})]);
  assert.deepEqual(filterItems(items, 'all').map((item) => `${item.id}:${item.typeLabel}`).sort(), ['d:Doc', 'f1:PDF', 's:Sheet']);
  assert.deepEqual(filterItems(items, 'documents').map((item) => item.id).sort(), ['d', 's']);
  assert.deepEqual(filterItems(items, 'files').map((item) => item.id), ['f1']);
});

test('the type filter keeps documents or files', () => {
  const items = mergeRecent([doc({})], [file({})]);
  assert.deepEqual(filterItems(items, 'documents').map((item) => item.kind), ['document']);
  assert.deepEqual(filterItems(items, 'files').map((item) => item.kind), ['file']);
  assert.equal(filterItems(items, 'all').length, 2);
});

test('the location is the drive, or "Shared with you" for a drive the caller can\'t open', () => {
  const drive = (over: Partial<DriveListItem>): DriveListItem => ({
    id: 'drive1', name: 'Design', icon: null, kind: 'private', system_key: null, role: 'view', default_role: null, frozen: false,
    pinned: false, admin_listed: false, is_member: true, is_mine: false, owner_name: null, ...over,
  });
  const drives = new Map([['drive1', drive({})], ['mine', drive({ id: 'mine', kind: 'personal', is_mine: true, name: 'My drive' })],
    ['listed', drive({ id: 'listed', role: null, admin_listed: true })]]);
  assert.equal(itemLocation({ driveId: 'drive1' }, drives), 'Design');
  assert.equal(itemLocation({ driveId: 'mine' }, drives), 'My drive');
  assert.equal(itemLocation({ driveId: 'elsewhere' }, drives), 'Shared with you');
  // An owner or admin sees some private drives listed without being able to open them.
  assert.equal(itemLocation({ driveId: 'listed' }, drives), 'Shared with you');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDriveTree, driveLabel, isDriveNavActive, sidebarDrives, type DocumentDto, type DriveListItem, type FolderDto } from './drive-tree';

const folder = (id: string, name: string, position: number, parent: string | null = null): FolderDto => ({
  id, name, position, parent_folder_id: parent,
});
const doc = (
  id: string, title: string, position: number, where: { folder?: string | null; parent?: string | null } = {},
): DocumentDto => ({
  id, title, icon: null, position, folder_id: where.folder ?? null, parent_document_id: where.parent ?? null, updated_at: '2026-11-26T00:00:00Z',
});

test('buildDriveTree nests folders and sub-pages and orders by position, then title', () => {
  const tree = buildDriveTree({
    folders: [folder('f2', 'Zeta', 1), folder('f1', 'Alpha', 1), folder('f3', 'Inner', 0, 'f1')],
    documents: [
      doc('d3', 'Beta', 2), doc('d1', 'Apple', 2), doc('d0', 'First', 1),
      doc('d4', 'In folder', 0, { folder: 'f1' }), doc('d5', 'Sub-page b', 5, { parent: 'd1' }), doc('d6', 'Sub-page a', 5, { parent: 'd1' }),
      doc('d7', 'Deep', 0, { folder: 'f3' }),
    ],
  });
  // Folders first (position, then title), then documents (position, then title).
  assert.deepEqual(tree.map((n) => [n.type, n.id]), [['folder', 'f1'], ['folder', 'f2'], ['document', 'd0'], ['document', 'd1'], ['document', 'd3']]);
  const f1 = tree[0]!;
  assert.deepEqual(f1.children.map((n) => n.id), ['f3', 'd4']);
  assert.deepEqual(f1.children[0]!.children.map((n) => n.id), ['d7']);
  const d1 = tree[3]!;
  assert.deepEqual(d1.children.map((n) => n.id), ['d6', 'd5']);
  assert.equal(d1.title, 'Apple');
});

const item = (over: Partial<DriveListItem>): DriveListItem => ({
  id: 'd', name: 'D', icon: null, kind: 'private', system_key: null, role: 'full', default_role: null, frozen: false, pinned: false,
  admin_listed: false, is_member: false, is_mine: false, owner_name: null, ...over,
});

test('driveLabel never shows the stored name "My drive" for a drive that is not the caller’s own', () => {
  assert.equal(driveLabel(item({ kind: 'personal', name: 'My drive', is_mine: true })), 'My drive');
  assert.equal(driveLabel(item({ kind: 'personal', name: 'My drive', owner_name: 'Sam' })), 'Sam\'s drive');
  assert.equal(driveLabel(item({ kind: 'personal', name: 'My drive', owner_name: null })), 'A shared personal drive');
  assert.equal(driveLabel(item({ kind: 'private', name: 'Design team' })), 'Design team');
});

test('sidebarDrives picks My drive by is_mine and lists member or pinned drives, not implicit access', () => {
  const { mine, others } = sidebarDrives([
    item({ id: 'sam', name: 'Sam', kind: 'personal', is_member: true }),
    item({ id: 'me', name: 'My drive', kind: 'personal', is_mine: true, is_member: true }),
    item({ id: 'eq', name: 'Equal', kind: 'open', role: 'edit', default_role: 'edit', is_member: true }),
    item({ id: 'adm', name: 'Admin implicit', kind: 'open', role: 'full', default_role: 'edit' }),
    item({ id: 'pin', name: 'Pinned', kind: 'open', role: 'edit', default_role: 'edit', pinned: true }),
    item({ id: 'ws', name: 'Workspace', kind: 'open', system_key: 'workspace', role: 'edit', default_role: 'edit' }),
    item({ id: 'frz', name: 'Frozen', is_member: true, frozen: true }),
    item({ id: 'lst', name: 'Listed only', role: null, admin_listed: true, is_member: false }),
  ]);
  assert.equal(mine?.id, 'me');
  assert.deepEqual(others.map((d) => d.id), ['sam', 'eq', 'pin']);
});

test('the Drive nav item is active on document routes too', () => {
  assert.equal(isDriveNavActive('/d/abc', '/drive'), true);
  assert.equal(isDriveNavActive('/drive/x', '/drive'), false, 'the generic check already covers /drive/…');
  assert.equal(isDriveNavActive('/d/abc', '/tasks'), false);
});

test('buildDriveTree puts an orphan at the root instead of dropping it', () => {
  const tree = buildDriveTree({ folders: [], documents: [doc('d1', 'Lost', 0, { parent: 'hidden' }), doc('d2', 'Lost too', 1, { folder: 'gone' })] });
  assert.deepEqual(tree.map((n) => n.id), ['d1', 'd2']);
});

const edited = (d: DocumentDto, at: string | null, by: string | null): DocumentDto => ({ ...d, last_edited_at: at, last_edited_by: by });

test('buildDriveTree: each document node carries its own last edit', () => {
  const tree = buildDriveTree({
    folders: [],
    documents: [
      edited(doc('d1', 'Edited', 0), '2026-11-30T09:15:00.123Z', 'u-sam'),
      edited(doc('d2', 'Sub-page', 0, { parent: 'd1' }), '2026-11-30T10:00:00.000Z', 'u-ana'),
    ],
  });
  assert.equal(tree[0]!.lastEditedAt, '2026-11-30T09:15:00.123Z');
  assert.equal(tree[0]!.lastEditedBy, 'u-sam', 'a document keeps its own edit, not its sub-page’s');
  assert.equal(tree[0]!.children[0]!.lastEditedAt, '2026-11-30T10:00:00.000Z');
  assert.equal(tree[0]!.children[0]!.lastEditedBy, 'u-ana');
});

test('buildDriveTree: a folder takes the newest last edit among its descendants, with that editor', () => {
  const tree = buildDriveTree({
    folders: [folder('f1', 'Outer', 0), folder('f2', 'Inner', 0, 'f1'), folder('f3', 'Empty', 1)],
    documents: [
      edited(doc('d1', 'Direct', 0, { folder: 'f1' }), '2026-11-28T08:00:00.000Z', 'u-old'),
      edited(doc('d2', 'Deep', 0, { folder: 'f2' }), '2026-11-29T08:00:00.000Z', 'u-deep'),
      edited(doc('d3', 'Sub-page', 0, { parent: 'd1' }), '2026-11-30T08:00:00.000Z', 'u-newest'),
      edited(doc('d4', 'Never edited', 1, { folder: 'f1' }), null, null),
      edited(doc('d5', 'Outside', 0), '2026-12-01T08:00:00.000Z', 'u-outside'),
    ],
  });
  const outer = tree.find((n) => n.id === 'f1')!;
  assert.equal(outer.lastEditedAt, '2026-11-30T08:00:00.000Z', 'a sub-page of a document in the folder counts');
  assert.equal(outer.lastEditedBy, 'u-newest');
  const inner = outer.children.find((n) => n.id === 'f2')!;
  assert.equal(inner.lastEditedAt, '2026-11-29T08:00:00.000Z');
  assert.equal(inner.lastEditedBy, 'u-deep');
  const empty = tree.find((n) => n.id === 'f3')!;
  assert.equal(empty.lastEditedAt, null, 'a folder with nothing edited in it has no last edit');
  assert.equal(empty.lastEditedBy, null);
});

test('buildDriveTree: a document without the last-edit fields gets nulls, and so does its folder', () => {
  const tree = buildDriveTree({ folders: [folder('f1', 'Folder', 0)], documents: [doc('d1', 'Old answer', 0, { folder: 'f1' })] });
  assert.equal(tree[0]!.lastEditedAt, null);
  assert.equal(tree[0]!.lastEditedBy, null);
  assert.equal(tree[0]!.children[0]!.lastEditedAt, null);
  assert.equal(tree[0]!.children[0]!.lastEditedBy, null);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  contentsLine,
  allowedDriveTab, buildDriveTree, driveAccessLine, driveLabel, drivesIndexSections, isDriveNavActive, searchDriveTree, sidebarDrives,
  SIDEBAR_BRANCH_LIMIT, sortDriveTree,
  type DocumentDto, type DriveListItem, type DriveTab, type FolderDto,
} from './drive-tree';
import type { DriveFileDto } from './drive-files';

const folder = (id: string, name: string, position: number, parent: string | null = null): FolderDto => ({
  id, name, position, parent_folder_id: parent,
});
const doc = (
  id: string, title: string, position: number, where: { folder?: string | null; parent?: string | null } = {},
): DocumentDto => ({
  id, title, icon: null, position, folder_id: where.folder ?? null, parent_document_id: where.parent ?? null, updated_at: '2026-11-26T00:00:00Z',
});

test('what is in a folder is said in one line, without what there is none of', () => {
  assert.equal(contentsLine({ documents: 3, files: 2, folders: 1 }), '3 documents, 2 files and 1 folder');
  assert.equal(contentsLine({ documents: 1, files: 0, folders: 2 }), '1 document and 2 folders');
  assert.equal(contentsLine({ documents: 0, files: 1, folders: 0 }), '1 file');
  assert.equal(contentsLine({ documents: 0, files: 0, folders: 0 }), '');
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

// --- U9a: sort, search, the access line and the tab a viewer may see ---

const titles = (nodes: Array<{ title: string }>) => nodes.map((n) => n.title);

const sortable = () => buildDriveTree({
  folders: [folder('fz', 'Zulu', 0), folder('fa', 'Alpha', 1), folder('fi', 'Inner', 0, 'fz')],
  documents: [
    edited(doc('d1', 'banana', 0), '2026-11-20T08:00:00.000Z', 'u1'),
    edited(doc('d2', 'Apple', 1), '2026-11-29T08:00:00.000Z', 'u2'),
    edited(doc('d3', 'cherry', 2), null, null),
    edited(doc('d4', 'Yak', 0, { folder: 'fz' }), '2026-11-01T08:00:00.000Z', 'u3'),
    edited(doc('d5', 'Moose', 1, { folder: 'fz' }), '2026-11-25T08:00:00.000Z', 'u4'),
    edited(doc('d6', 'Deep', 0, { folder: 'fa' }), '2026-11-30T08:00:00.000Z', 'u5'),
  ],
});

test('sortDriveTree keeps folders first at every level and orders by name, both ways', () => {
  const tree = sortable();
  assert.deepEqual(titles(sortDriveTree(tree, 'drive')), ['Zulu', 'Alpha', 'banana', 'Apple', 'cherry'], 'drive order is position, then title');
  const asc = sortDriveTree(tree, 'name-asc');
  assert.deepEqual(titles(asc), ['Alpha', 'Zulu', 'Apple', 'banana', 'cherry'], 'A–Z ignores case, folders first');
  assert.deepEqual(titles(asc.find((n) => n.id === 'fz')!.children), ['Inner', 'Moose', 'Yak'], 'and at every level');
  const desc = sortDriveTree(tree, 'name-desc');
  assert.deepEqual(titles(desc), ['Zulu', 'Alpha', 'cherry', 'banana', 'Apple']);
  assert.deepEqual(titles(desc.find((n) => n.id === 'fz')!.children), ['Inner', 'Yak', 'Moose'], 'a folder stays before documents');
  assert.deepEqual(titles(tree), ['Zulu', 'Alpha', 'banana', 'Apple', 'cherry'], 'the input is not changed');
  assert.deepEqual(titles(tree.find((n) => n.id === 'fz')!.children), ['Inner', 'Yak', 'Moose'], 'nor its children');
});

test('sortDriveTree by last edited puts the newest first, never-edited last, folders still first', () => {
  const sorted = sortDriveTree(sortable(), 'edited-desc');
  assert.deepEqual(titles(sorted), ['Alpha', 'Zulu', 'Apple', 'banana', 'cherry'], 'Alpha holds the newest edit (Deep)');
  assert.deepEqual(titles(sorted.find((n) => n.id === 'fz')!.children), ['Inner', 'Moose', 'Yak']);
});

test('searchDriveTree finds nested titles with their paths, ignoring case, depth-first', () => {
  const tree = buildDriveTree({
    folders: [folder('f1', 'Specs', 0), folder('f2', 'Retries', 0, 'f1')],
    documents: [
      doc('a', 'Retry policy', 0, { folder: 'f2' }),
      doc('b', 'Launch spec', 0),
      doc('c', 'Why we RETRY', 0, { parent: 'b' }),
      doc('d', 'Budget', 1, { folder: 'f1' }),
    ],
  });
  const hits = searchDriveTree(tree, '  retr ');
  assert.deepEqual(hits.map((h) => [h.node.title, h.path]), [
    ['Retry policy', ['Specs', 'Retries']],
    ['Why we RETRY', ['Launch spec']],
  ], 'documents only, with the titles of everything above them');
  assert.deepEqual(searchDriveTree(tree, ''), [], 'an empty query finds nothing');
  assert.deepEqual(searchDriveTree(tree, '   '), []);
  assert.deepEqual(searchDriveTree(tree, 'nothing like it'), []);
});

test('driveAccessLine returns the four strings', () => {
  assert.equal(driveAccessLine(item({ kind: 'open', default_role: 'edit' }), 'Acme'), 'Everyone in Acme · Can edit');
  assert.equal(driveAccessLine(item({ kind: 'open', default_role: 'view' }), 'Acme'), 'Everyone in Acme · Can view');
  assert.equal(driveAccessLine(item({ kind: 'private' }), 'Acme'), 'Private drive');
  assert.equal(driveAccessLine(item({ kind: 'personal', is_mine: true }), 'Acme'), 'Only you, and people you share with');
  assert.equal(driveAccessLine(item({ kind: 'personal', owner_name: 'Sam' }), 'Acme'), 'Sam\'s drive');
  assert.equal(driveAccessLine(item({ kind: 'personal', owner_name: null }), 'Acme'), 'A shared personal drive', 'a hidden owner is never named');
  assert.equal(driveAccessLine(undefined, 'Acme'), '', 'nothing until the list has loaded');
});

test('allowedDriveTab for every role and request', () => {
  const roles: Array<[string, { canEdit: boolean; canManage: boolean; adminPath: boolean }]> = [
    ['full', { canEdit: true, canManage: true, adminPath: false }],
    ['edit', { canEdit: true, canManage: false, adminPath: false }],
    ['comment', { canEdit: false, canManage: false, adminPath: false }],
    ['view', { canEdit: false, canManage: false, adminPath: false }],
  ];
  const expected: Record<string, Record<string, DriveTab>> = {
    full: { null: 'documents', documents: 'documents', trash: 'trash', members: 'members', bogus: 'documents' },
    edit: { null: 'documents', documents: 'documents', trash: 'trash', members: 'documents', bogus: 'documents' },
    comment: { null: 'documents', documents: 'documents', trash: 'documents', members: 'documents', bogus: 'documents' },
    view: { null: 'documents', documents: 'documents', trash: 'documents', members: 'documents', bogus: 'documents' },
  };
  for (const [role, access] of roles) {
    for (const requested of [null, 'documents', 'trash', 'members', 'bogus']) {
      assert.equal(allowedDriveTab(requested, access), expected[role]![String(requested)], `${role} asking for ${requested}`);
    }
  }
  // The admin path (no access, an admin) shows only Members, whatever was asked.
  for (const requested of [null, 'documents', 'trash', 'members']) {
    assert.equal(allowedDriveTab(requested, { canEdit: false, canManage: false, adminPath: true }), 'members');
  }
});

test('drivesIndexSections: My drive first, then joined or pinned drives by label; other is open drives not joined', () => {
  const { yours, other } = drivesIndexSections([
    item({ id: 'zed', name: 'Zed team', kind: 'private', is_member: true }),
    item({ id: 'sam', name: 'My drive', kind: 'personal', is_member: true, owner_name: 'Sam' }),
    item({ id: 'pin', name: 'Pinned open', kind: 'open', role: 'edit', default_role: 'edit', pinned: true }),
    item({ id: 'me', name: 'My drive', kind: 'personal', is_mine: true, is_member: true }),
    item({ id: 'ws', name: 'Workspace', kind: 'open', system_key: 'workspace', role: 'edit', default_role: 'edit' }),
    item({ id: 'adm', name: 'Archive', kind: 'open', role: 'full', default_role: 'edit' }),
    item({ id: 'alpha', name: 'alpha', kind: 'private', is_member: true }),
  ]);
  // My drive leads even though "Pinned open" and "alpha" sort before it; the rest go by label, ignoring case.
  assert.deepEqual(yours.map((d) => d.id), ['me', 'alpha', 'pin', 'sam', 'zed']);
  // Open but not joined: an admin's implicit full access included.
  assert.deepEqual(other.map((d) => d.id), ['adm', 'ws']);
});

test('drivesIndexSections leaves out frozen drives, admin-only listings and private drives the caller has not joined', () => {
  const { yours, other } = drivesIndexSections([
    item({ id: 'frz', name: 'Frozen member', is_member: true, frozen: true }),
    item({ id: 'frzo', name: 'Frozen open', kind: 'open', role: 'edit', default_role: 'edit', frozen: true }),
    item({ id: 'lst', name: 'Listed only', role: null, admin_listed: true }),
    item({ id: 'nul', name: 'No role open', kind: 'open', role: null }),
    item({ id: 'prv', name: 'Private implicit', kind: 'private', role: 'full' }),
  ]);
  assert.deepEqual(yours, []);
  assert.deepEqual(other, []);
});

test('the sidebar caps a drive branch at 12 top-level rows', () => {
  assert.equal(SIDEBAR_BRANCH_LIMIT, 12);
});

// Files in drives (lib/drive-files.ts) in the listing.
const driveFile = (id: string, name: string, folder: string | null, over: Partial<DriveFileDto> = {}): DriveFileDto => ({
  id, drive_id: 'd1', folder_id: folder, name, size_bytes: 2048, mime_type: 'application/pdf', kind: 'document', version_count: 1,
  preview: 'none', download_only: false, created_by: 'u1', created_at: '2026-12-01T00:00:00.000Z', updated_by: 'u2',
  updated_at: '2026-12-02T00:00:00.000Z', ...over,
});

test('buildDriveTree lists files in their folder after its documents, by name, with their size and type', () => {
  const tree = buildDriveTree({
    folders: [folder('f1', 'Specs', 0)],
    documents: [doc('d1', 'Plan', 0, { folder: 'f1' }), doc('d2', 'Root doc', 0)],
    files: [driveFile('x2', 'zeta.pdf', 'f1'), driveFile('x1', 'Alpha.png', 'f1', { mime_type: 'image/png' }), driveFile('x3', 'root.csv', null)],
  });
  assert.deepEqual(tree.map((n) => `${n.type}:${n.id}`), ['folder:f1', 'document:d2', 'file:x3']);
  assert.deepEqual(tree[0]!.children.map((n) => `${n.type}:${n.title}`), ['document:Plan', 'file:Alpha.png', 'file:zeta.pdf']);
  const alpha = tree[0]!.children[1]!;
  assert.deepEqual(alpha.file, { sizeBytes: 2048, mimeType: 'image/png', versionCount: 1 });
  assert.equal(alpha.lastEditedAt, '2026-12-02T00:00:00.000Z');
  assert.equal(alpha.lastEditedBy, 'u2');
  // A folder's newest edit counts its files.
  assert.equal(tree[0]!.lastEditedAt, '2026-12-02T00:00:00.000Z');
});

test('buildDriveTree puts a file whose folder is not listed at the root', () => {
  const tree = buildDriveTree({ folders: [], documents: [], files: [driveFile('x1', 'a.txt', 'gone')] });
  assert.deepEqual(tree.map((n) => n.id), ['x1']);
});

test('sortDriveTree: by name, documents and files sort together after folders; drive order keeps files after documents', () => {
  const tree = buildDriveTree({
    folders: [folder('f1', 'Specs', 0)],
    documents: [doc('d1', 'Mango', 0), doc('d2', 'apple', 1)],
    files: [driveFile('x1', 'Banana.pdf', null)],
  });
  assert.deepEqual(sortDriveTree(tree, 'name-asc').map((n) => n.title), ['Specs', 'apple', 'Banana.pdf', 'Mango']);
  assert.deepEqual(sortDriveTree(tree, 'drive').map((n) => n.title), ['Specs', 'Mango', 'apple', 'Banana.pdf']);
});

test('searchDriveTree finds files by name too, with their folder path', () => {
  const tree = buildDriveTree({
    folders: [folder('f1', 'Specs', 0)], documents: [doc('d1', 'Budget notes', 0)],
    files: [driveFile('x1', 'Budget 2027.xlsx', 'f1')],
  });
  assert.deepEqual(searchDriveTree(tree, 'budget').map((hit) => [hit.node.type, hit.node.title, hit.path.join('/')]),
    [['file', 'Budget 2027.xlsx', 'Specs'], ['document', 'Budget notes', '']]);
});

test('the Drive nav item is active on file pages too', () => {
  assert.equal(isDriveNavActive('/f/abc', '/drive'), true);
  assert.equal(isDriveNavActive('/f/abc', '/tasks'), false);
});

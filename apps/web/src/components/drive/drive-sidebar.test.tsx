import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { DRIVE_FILES_CAPABILITIES_KEY, driveFilesKey } from '@/lib/drive-files';
import { HttpError } from '@/lib/drive-actions';
import { buildDriveTree } from '@/lib/drive-tree';
import { branchFiles, branchFilesKey, DriveSidebarContent, DRIVES_KEY, driveTreeKey, TreeNodes } from './drive-sidebar';
import { useDriveFilesCapabilities } from './drive-upload';

const drive = (over: Record<string, unknown>) => ({
  id: 'x', name: 'X', icon: null, kind: 'private', system_key: null, role: 'full', default_role: null,
  frozen: false, pinned: false, admin_listed: false, is_member: false, is_mine: false, owner_name: null, ...over,
});
const drives = [
  drive({ id: 'w', name: 'Workspace', kind: 'open', system_key: 'workspace', role: 'edit', default_role: 'edit' }),
  drive({ id: 'p', name: 'My drive', kind: 'personal', is_mine: true, is_member: true }),
  drive({ id: 'm', name: 'Design team', kind: 'private', is_member: true }),
  drive({ id: 'e', name: 'Equal default', kind: 'open', role: 'edit', default_role: 'edit', is_member: true }),
  drive({ id: 'o', name: 'Pinned open', kind: 'open', role: 'edit', default_role: 'edit', pinned: true }),
  drive({ id: 'u', name: 'Unrelated open', kind: 'open', role: 'full', default_role: 'edit' }),
  drive({ id: 'a', name: 'Admin only listing', kind: 'private', role: null, admin_listed: true }),
];

const render = (role: string, list: unknown[] = drives) => renderToStaticMarkup(createElement(
  SWRConfig, { value: { fallback: { [DRIVES_KEY]: { drives: list } } } },
  createElement(DriveSidebarContent, { role, pathname: '/drive' }),
));

test('an unrenamed personal drive shared with the caller is named for its owner, or neutrally when the owner is hidden', () => {
  const named = render('member', [drive({ id: 'sam', name: 'My drive', kind: 'personal', is_member: true, owner_name: 'Sam' })]);
  assert.match(named, /Sam&#x27;s drive/);
  assert.doesNotMatch(named, /My drive/);
  const hidden = render('guest', [drive({ id: 'sam', name: 'My drive', kind: 'personal', is_member: true, owner_name: null })]);
  assert.match(hidden, /A shared personal drive/);
  assert.doesNotMatch(hidden, /My drive/);
});

test('the drive sidebar says it is loading before the list arrives', () => {
  const markup = renderToStaticMarkup(createElement(SWRConfig, { value: { fallback: {} } }, createElement(DriveSidebarContent, { role: 'member', pathname: '/drive' })));
  assert.match(markup, /Loading drives/);
});

test('without a My drive the sidebar says that it waits only while the workspace is paused', () => {
  const show = (paused: boolean) => renderToStaticMarkup(createElement(
    SWRConfig,
    { value: { fallback: { [DRIVES_KEY]: { drives: [] } } } },
    createElement(DriveSidebarContent, { role: 'member', pathname: '/drive', paused }),
  ));
  assert.match(show(true), /My drive will be here when Deft is open again\./);
  assert.doesNotMatch(show(false), /My drive/);
});

test('the drive sidebar shows My drive, member and pinned drives, and hides + New drive for a guest', () => {
  const member = render('member');
  assert.match(member, /My drive/);
  assert.match(member, /Design team/);
  assert.match(member, /Pinned open/);
  assert.match(member, /Equal default/, 'a grant at the default role is still membership');
  assert.match(member, /Drive home/);
  assert.match(member, /New drive/);
  // Not a member, not pinned: left to Drive home's list of drives (an admin's implicit full included). Admin-only listings can't be opened.
  assert.doesNotMatch(member, /Unrelated open/);
  assert.doesNotMatch(member, /Admin only listing/);
  const guest = render('guest');
  assert.match(guest, /My drive/);
  assert.match(guest, /Drive home/);
  assert.doesNotMatch(guest, /New drive/);
});

test('the section is labelled "Drives"; Quick access links Drive home, Favourites and Shared with me; the old wording is gone', () => {
  const markup = render('member');
  assert.match(markup, />Drives</);
  assert.match(markup, />Quick access</);
  assert.match(markup, /<a [^>]*href="\/drive"[^>]*>(?:(?!<\/a>).)*Drive home/);
  assert.match(markup, /<a [^>]*href="\/drive\/favorites"[^>]*>(?:(?!<\/a>).)*Favourites/);
  assert.match(markup, /<a [^>]*href="\/drive\/shared"[^>]*>(?:(?!<\/a>).)*Shared with me/);
  assert.doesNotMatch(markup, /All drives/);
  assert.doesNotMatch(markup, /Browse/);
  assert.doesNotMatch(markup, />Drive</);
});

test('a branch with 15 top-level rows shows 12, then "Show all 15" linking to the drive page', () => {
  const documents = Array.from({ length: 15 }, (_, i) => ({
    id: `doc${i}`, title: `Doc ${String(i).padStart(2, '0')}`, icon: null, folder_id: null, parent_document_id: null, position: i,
    updated_at: '2026-11-26T00:00:00Z',
  }));
  const markup = renderToStaticMarkup(createElement(
    SWRConfig,
    { value: { fallback: { [DRIVES_KEY]: { drives }, [driveTreeKey('m')]: { folders: [], documents } } } },
    // On /drive/m the Design team branch starts open.
    createElement(DriveSidebarContent, { role: 'member', pathname: '/drive/m' }),
  ));
  for (let i = 0; i < 12; i += 1) assert.match(markup, new RegExp(`Doc ${String(i).padStart(2, '0')}<`));
  for (let i = 12; i < 15; i += 1) assert.doesNotMatch(markup, new RegExp(`Doc ${i}<`));
  assert.match(markup, /<a [^>]*href="\/drive\/m"[^>]*>(?:(?!<\/a>).)*Show all 15/);
});

test('a branch at or under the cap has no "Show all" link', () => {
  const documents = Array.from({ length: 12 }, (_, i) => ({
    id: `doc${i}`, title: `Doc ${i}`, icon: null, folder_id: null, parent_document_id: null, position: i, updated_at: '2026-11-26T00:00:00Z',
  }));
  const markup = renderToStaticMarkup(createElement(
    SWRConfig,
    { value: { fallback: { [DRIVES_KEY]: { drives }, [driveTreeKey('m')]: { folders: [], documents } } } },
    createElement(DriveSidebarContent, { role: 'member', pathname: '/drive/m' }),
  ));
  assert.match(markup, /Doc 11</);
  assert.doesNotMatch(markup, /Show all/);
});

// Files in drives (lib/drive-files.ts): a drive holding only files is not "Nothing here yet".
const fileRow = (id: string, name: string, mime: string) => ({
  id, drive_id: 'm', folder_id: null, name, mime_type: mime, size_bytes: 120, version_count: 1,
  created_at: '2026-12-07T00:00:00Z', created_by: 'u1', updated_at: '2026-12-07T00:00:00Z', updated_by: 'u1',
});
const filesBranch = (fallback: Record<string, unknown>, tree: unknown = { folders: [], documents: [] }) => renderToStaticMarkup(createElement(
  SWRConfig,
  { value: { fallback: { [DRIVES_KEY]: { drives }, [driveTreeKey('m')]: tree, ...fallback } } },
  createElement(DriveSidebarContent, { role: 'member', pathname: '/drive/m' }),
));

test('files on: an open branch lists the drive\'s files, each linking to its file page, and never says "Nothing here yet"', () => {
  const markup = filesBranch({
    [DRIVE_FILES_CAPABILITIES_KEY]: { files_enabled: true, max_file_bytes: 50 },
    [driveFilesKey('m')]: { files: [fileRow('f2', 'launch-budget.csv', 'text/csv'), fileRow('f1', 'kickoff-notes.txt', 'text/plain')] },
  });
  assert.match(markup, /<a [^>]*href="\/f\/f1"[^>]*>(?:(?!<\/a>).)*kickoff-notes\.txt/);
  assert.match(markup, /<a [^>]*href="\/f\/f2"[^>]*>(?:(?!<\/a>).)*launch-budget\.csv/);
  assert.doesNotMatch(markup, /Nothing here yet/);
});

test('files on: documents first, then files, and the files count toward "Show all"', () => {
  const documents = Array.from({ length: 11 }, (_, i) => ({
    id: `doc${i}`, title: `Doc ${String(i).padStart(2, '0')}`, icon: null, folder_id: null, parent_document_id: null, position: i, updated_at: '2026-11-26T00:00:00Z',
  }));
  const markup = filesBranch({
    [DRIVE_FILES_CAPABILITIES_KEY]: { files_enabled: true },
    [driveFilesKey('m')]: { files: [fileRow('f1', 'a-first.txt', 'text/plain'), fileRow('f2', 'b-second.txt', 'text/plain')] },
  }, { folders: [], documents });
  const doc = markup.indexOf('Doc 10<');
  const file = markup.indexOf('a-first.txt');
  assert.ok(doc >= 0 && file >= 0, 'both rows are shown');
  assert.ok(doc < file, 'the file comes after the documents');
  assert.match(markup, /a-first\.txt/);
  assert.doesNotMatch(markup, /b-second\.txt/, 'the 13th row is left to the drive page');
  assert.match(markup, /Show all 13/);
});

test('files on but the list not here yet: an empty branch says Loading, not "Nothing here yet"', () => {
  const markup = filesBranch({ [DRIVE_FILES_CAPABILITIES_KEY]: { files_enabled: true } });
  assert.match(markup, /Loading\.\.\./);
  assert.doesNotMatch(markup, /Nothing here yet/);
});

test('the switch not known yet: an empty branch says Loading, not "Nothing here yet"', () => {
  const markup = filesBranch({});
  assert.match(markup, /Loading\.\.\./);
  assert.doesNotMatch(markup, /Nothing here yet/);
});

test('files off: no file rows even if a list is cached, and an empty drive says "Nothing here yet"', () => {
  const markup = filesBranch({
    [DRIVE_FILES_CAPABILITIES_KEY]: { files_enabled: false },
    [driveFilesKey('m')]: { files: [fileRow('f1', 'kickoff-notes.txt', 'text/plain')] },
  });
  assert.doesNotMatch(markup, /kickoff-notes/);
  assert.match(markup, /Nothing here yet\./);
});

test('branchFiles: a failed refresh after a success lists no cached files and says so, as the drive page does', () => {
  const on = { enabled: true, loading: false, failed: false };
  const cached = { files: [fileRow('f1', 'kickoff-notes.txt', 'text/plain')] } as never;
  assert.deepEqual(branchFiles(on, { data: cached }), { list: (cached as { files: unknown[] }).files, pending: false, failed: false });
  const refused = branchFiles(on, { data: cached, error: new Error('403') });
  assert.deepEqual(refused.list, [], 'no cached file rows once the list fails');
  assert.equal(refused.failed, true);
  assert.equal(refused.pending, false);
  assert.deepEqual(branchFiles(on, { error: new Error('500') }), { list: [], pending: false, failed: true });
  assert.deepEqual(branchFiles(on, {}), { list: [], pending: true, failed: false });
});

test('branchFiles: the switch unknown is pending, failed is failed, off lists nothing even with a cached list', () => {
  const cached = { files: [fileRow('f1', 'kickoff-notes.txt', 'text/plain')] } as never;
  assert.deepEqual(branchFiles({ enabled: false, loading: true, failed: false }, {}), { list: [], pending: true, failed: false });
  assert.deepEqual(branchFiles({ enabled: false, loading: false, failed: true }, {}), { list: [], pending: false, failed: true });
  assert.deepEqual(branchFiles({ enabled: false, loading: false, failed: false }, { data: cached }), { list: [], pending: false, failed: false });
});

// Seeded SWR cache states (data, error or both) for the static render.
const cached = (entries: Record<string, { data?: unknown; error?: unknown }>, pathname = '/drive/m') => renderToStaticMarkup(createElement(
  SWRConfig,
  { value: { provider: () => new Map<string, unknown>(Object.entries({ [DRIVES_KEY]: { data: { drives } }, ...entries })) as never } },
  createElement(DriveSidebarContent, { role: 'member', pathname }),
));
/** The whole opening tag of the link to `href` (its style comes before its href). */
const tagOf = (markup: string, href: string) => [...markup.matchAll(/<a [^>]*>/g)].map((m) => m[0]).find((tag) => tag.includes(`href="${href}"`)) ?? '';
const FAILED = /Could not load this drive&#x27;s files\./;
const oneDoc = { folders: [], documents: [{ id: 'd1', title: 'Venue brief', icon: null, folder_id: null, parent_document_id: null, position: 0, updated_at: '2026-12-07T00:00:00Z' }] };
const emptyTree = { folders: [], documents: [] };

test('file rows render their type icon', () => {
  const markup = filesBranch({
    [DRIVE_FILES_CAPABILITIES_KEY]: { files_enabled: true },
    [driveFilesKey('m')]: { files: [fileRow('c1', 'launch-budget.csv', 'text/csv'), fileRow('p1', 'studio-mark.png', 'image/png')] },
  });
  assert.match(markup, /<a [^>]*href="\/f\/c1"[^>]*>(?:(?!<\/a>).)*lucide-file-spreadsheet/);
  assert.match(markup, /<a [^>]*href="\/f\/p1"[^>]*>(?:(?!<\/a>).)*lucide-file-image/);
});

test('files in a folder render under it, after its documents, in name order', () => {
  const tree = {
    folders: [{ id: 'fo', parent_folder_id: null, name: 'Contracts', position: 0 }],
    documents: [{ id: 'd1', title: 'Signed terms', icon: null, folder_id: 'fo', parent_document_id: null, position: 0, updated_at: '2026-12-07T00:00:00Z' }],
  };
  const markup = filesBranch({
    [DRIVE_FILES_CAPABILITIES_KEY]: { files_enabled: true },
    [driveFilesKey('m')]: { files: [{ ...fileRow('z', 'Zeta.pdf', 'application/pdf'), folder_id: 'fo' }, { ...fileRow('a', 'Alpha.pdf', 'application/pdf'), folder_id: 'fo' }] },
  }, tree);
  const at = ['Contracts<', 'Signed terms<', 'Alpha.pdf<', 'Zeta.pdf<'].map((t) => markup.indexOf(t));
  assert.ok(at.every((i) => i >= 0), `all rows shown: ${at}`);
  assert.deepEqual([...at].sort((x, y) => x - y), at, 'folder, then its document, then Alpha, then Zeta');
  // One level deeper than the folder row: 0.5 + 0.75 rem.
  assert.match(tagOf(markup, '/f/a'), /padding-left:1\.25rem/);
  assert.match(tagOf(markup, '/f/z'), /padding-left:1\.25rem/);
});

test('files on with an empty list: an empty drive says "Nothing here yet"', () => {
  const markup = filesBranch({ [DRIVE_FILES_CAPABILITIES_KEY]: { files_enabled: true }, [driveFilesKey('m')]: { files: [] } });
  assert.match(markup, /Nothing here yet\./);
  assert.doesNotMatch(markup, /Loading\.\.\./);
});

test('a failed files list: the failure message, no cached file rows, documents kept, never Loading or "Nothing here yet"', () => {
  const caps = { [DRIVE_FILES_CAPABILITIES_KEY]: { data: { files_enabled: true } } };
  const cases = [
    { name: 'first load failed, empty drive', files: { error: new HttpError(500, 'boom') }, tree: emptyTree, doc: false },
    { name: 'refresh failed after a success, empty drive', files: { data: { files: [fileRow('f1', 'kickoff-notes.txt', 'text/plain')] }, error: new HttpError(403, 'gone') }, tree: emptyTree, doc: false },
    { name: 'refresh failed after a success, with a document', files: { data: { files: [fileRow('f1', 'kickoff-notes.txt', 'text/plain')] }, error: new HttpError(403, 'gone') }, tree: oneDoc, doc: true },
  ];
  for (const c of cases) {
    const markup = cached({ ...caps, [driveTreeKey('m')]: { data: c.tree }, [driveFilesKey('m')]: c.files });
    assert.match(markup, FAILED, c.name);
    assert.doesNotMatch(markup, /href="\/f\//, `${c.name}: no file rows`);
    assert.doesNotMatch(markup, /kickoff-notes/, c.name);
    assert.doesNotMatch(markup, /Nothing here yet/, c.name);
    assert.doesNotMatch(markup, /Loading\.\.\./, c.name);
    if (c.doc) assert.match(markup, /<a [^>]*href="\/d\/d1"[^>]*>(?:(?!<\/a>).)*Venue brief/, c.name);
  }
});

test('the switch failed to load: an empty branch says the files could not load; a 404 means off', () => {
  const failed = cached({ [DRIVE_FILES_CAPABILITIES_KEY]: { error: new HttpError(500, 'boom') }, [driveTreeKey('m')]: { data: emptyTree } });
  assert.match(failed, FAILED);
  assert.doesNotMatch(failed, /Nothing here yet|Loading\.\.\./);
  const off = cached({ [DRIVE_FILES_CAPABILITIES_KEY]: { error: new HttpError(404, 'no route') }, [driveTreeKey('m')]: { data: emptyTree } });
  assert.match(off, /Nothing here yet\./);
  assert.doesNotMatch(off, FAILED);
});

test('branchFilesKey: a branch asks for its files only while open with files on', () => {
  assert.equal(branchFilesKey(true, true, 'm'), driveFilesKey('m'));
  assert.equal(branchFilesKey(false, true, 'm'), null, 'closed');
  assert.equal(branchFilesKey(true, false, 'm'), null, 'off, unknown or failed');
});

test('the file row for the open file page is highlighted', () => {
  const nodes = buildDriveTree({ folders: [], documents: [], files: [fileRow('f1', 'one.txt', 'text/plain'), fileRow('f2', 'two.txt', 'text/plain')] as never });
  const markup = renderToStaticMarkup(createElement(TreeNodes, { nodes, depth: 0, pathname: '/f/f1' }));
  // 170: the open row is the side menu's raised row, which also says so to assistive technology.
  assert.match(tagOf(markup, '/f/f1'), /aria-current="page"/);
  assert.doesNotMatch(tagOf(markup, '/f/f2'), /aria-current/);
});

function CapsProbe() {
  const caps = useDriveFilesCapabilities();
  return createElement('p', null, JSON.stringify({ enabled: caps.enabled, loading: caps.loading, failed: caps.failed }));
}
const capsState = (entry?: { data?: unknown; error?: unknown }) => JSON.parse(renderToStaticMarkup(createElement(
  SWRConfig,
  { value: { provider: () => new Map<string, unknown>(entry ? [[DRIVE_FILES_CAPABILITIES_KEY, entry]] : []) as never } },
  createElement(CapsProbe),
)).replace(/^<p>|<\/p>$/g, '').replace(/&quot;/g, '"'));

test('useDriveFilesCapabilities: loading until any answer or error arrives', () => {
  assert.deepEqual(capsState(), { enabled: false, loading: true, failed: false });
  assert.deepEqual(capsState({ data: { files_enabled: true } }), { enabled: true, loading: false, failed: false });
  assert.deepEqual(capsState({ data: { files_enabled: false } }), { enabled: false, loading: false, failed: false });
  assert.deepEqual(capsState({ error: new HttpError(404, 'no route') }), { enabled: false, loading: false, failed: false });
  assert.deepEqual(capsState({ error: new HttpError(500, 'boom') }), { enabled: false, loading: false, failed: true });
  // A refresh that fails keeps the last answer (the API refuses file routes when off)...
  assert.deepEqual(capsState({ data: { files_enabled: true }, error: new HttpError(500, 'boom') }), { enabled: true, loading: false, failed: false });
  // ...but a 404 after "on" is off: the server has no file routes any more.
  assert.deepEqual(capsState({ data: { files_enabled: true }, error: new HttpError(404, 'no route') }), { enabled: false, loading: false, failed: false });
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { DRIVE_FILES_CAPABILITIES_KEY, driveFilesKey } from '@/lib/drive-files';
import { branchFiles, DriveSidebarContent, DRIVES_KEY, driveTreeKey } from './drive-sidebar';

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

test('the drive sidebar shows My drive, member and pinned drives, and hides + New drive for a guest', () => {
  const member = render('member');
  assert.match(member, /My drive/);
  assert.match(member, /Design team/);
  assert.match(member, /Pinned open/);
  assert.match(member, /Equal default/, 'a grant at the default role is still membership');
  assert.match(member, /All drives/);
  assert.match(member, /New drive/);
  // Not a member, not pinned: left to All drives (an admin's implicit full included). Admin-only listings can't be opened.
  assert.doesNotMatch(member, /Unrelated open/);
  assert.doesNotMatch(member, /Admin only listing/);
  const guest = render('guest');
  assert.match(guest, /My drive/);
  assert.match(guest, /All drives/);
  assert.doesNotMatch(guest, /New drive/);
});

test('the section is labelled "Drives" and links "All drives" to /drive; the old wording is gone', () => {
  const markup = render('member');
  assert.match(markup, />Drives</);
  assert.match(markup, /<a [^>]*href="\/drive"[^>]*>(?:(?!<\/a>).)*All drives/);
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
  assert.ok(markup.indexOf('Doc 10<') < markup.indexOf('a-first.txt'), 'the file comes after the documents');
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

import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { DriveSidebarContent, DRIVES_KEY, driveTreeKey } from './drive-sidebar';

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

import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { shortcutGroupsForPlatform } from '../components/keyboard-shortcuts';
import { searchLabelFor } from '../components/search-button';

// The frame (170): the side menu on the ground, the page in a panel, and search, the bell and the Do Not Disturb sign in
// the side menu from 768 px. frame-layout-mounted.test.ts measures the real layout in a browser; these read the source.
const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
const layout = read('../app/(app)/layout.tsx');
const sidebar = read('../components/sidebar.tsx');
const header = read('../components/app-header.tsx');
const bell = read('../components/notification-bell.tsx');
const search = read('../components/search-button.tsx');
const css = read('../app/globals.css');
/** The status window is a dialog, not the side menu. */
const menu = sidebar.slice(0, sidebar.indexOf('function StatusModal'));

test('the main menu keeps every entry, in order', () => {
  const list = menu.slice(menu.indexOf('const navItems'), menu.indexOf('];', menu.indexOf('const navItems')));
  assert.deepEqual([...list.matchAll(/name: '([^']+)', href: '([^']+)'/g)].map((m) => [m[1], m[2]]), [
    ['Chat', '/chat'], ['Tasks', '/tasks'], ['Knowledge', '/knowledge'], ['Calendar', '/calendar'], ['Drive', '/drive'], ['Notifications', '/inbox'],
  ]);
  for (const label of ['Set status', 'Saved messages', 'Do Not Disturb', 'Disable Do Not Disturb', 'Light mode', 'Dark mode', 'Report a problem', 'Get help', 'Settings', 'Log out', 'Back to workspace', 'My Tasks', 'Linked tasks', 'Browse spaces', 'Create space', 'New direct message', 'Create project']) {
    assert.ok(menu.includes(label), label);
  }
});

test('the panel is inset with the panel corner from 1024 px, fills the screen below, and prints as plain paper', () => {
  const main = /<main data-print-shell-main="" className="([^"]+)"/.exec(layout)?.[1] ?? '';
  for (const name of ['lg:my-2.5', 'lg:mr-2.5', 'deft-page-panel', 'overflow-hidden']) assert.ok(main.split(' ').includes(name), `${name} in "${main}"`);
  assert.doesNotMatch(main, /(?:^| )(?:m[trblxy]?-|rounded|shadow)/, 'nothing is inset below 1024 px');
  assert.match(css, /@media \(min-width: 1024px\) \{\s*\.deft-page-panel \{ border-radius: var\(--radius-2xl\) \/ calc\(var\(--radius-2xl\) \+ 0\.2px\); \}/);
  assert.match(css, /\[data-print-shell-main\] \{[^}]*margin: 0 !important;[^}]*border-radius: 0 !important;[^}]*box-shadow: none !important;/);
});

test('an open place is the raised row, and says so without colour', () => {
  assert.doesNotMatch(menu, /--bg-active|--sidebar-active/, 'no violet fill');
  assert.ok((menu.match(/deft-nav-row/g) ?? []).length >= 10, 'the rows use the shared row');
  const rows = [...menu.matchAll(/aria-current=\{/g)];
  assert.ok(rows.length >= 9, `each list marks its open place (${rows.length})`);
});

test('group names are sentence case, and nothing in the frame is smaller than 11 px', () => {
  for (const [name, source] of Object.entries({ menu, header, bell, search })) {
    assert.doesNotMatch(source, /\buppercase\b/, `${name}: sentence case`);
    const small = [...source.matchAll(/text-\[(\d+(?:\.\d+)?)(px|rem)\]/g)].filter((m) => Number(m[1]) * (m[2] === 'rem' ? 16 : 1) < 11).map((m) => m[0]);
    assert.deepEqual(small, [], name);
  }
  for (const label of ['Spaces', 'Direct messages', 'Agent employees', 'Projects']) assert.ok(menu.includes(`>${label}</GroupLabel>`), label);
});

test('search has no text under 11 px, and its rows take the touch size', () => {
  const palette = read('../components/command-palette.tsx');
  assert.deepEqual([...palette.matchAll(/text-\[(\d+)px\]/g)].filter((m) => Number(m[1]) < 11).map((m) => m[0]), []);
  // A height set on the row itself would win over the touch size.
  assert.doesNotMatch(palette, /height: '(?:36|44)px'/);
  for (const [, names] of palette.matchAll(/<button\b[\s\S]*?className="([^"]*)"/g)) assert.ok(names!.split(' ').includes('deft-control'), names);
});

test('the frame names no colour of its own', () => {
  for (const [name, source] of Object.entries({ menu, header, bell, search })) {
    assert.deepEqual(source.match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g) ?? [], [], name);
  }
});

test('search keeps its name for the page', () => {
  assert.equal(searchLabelFor('/chat'), 'Search messages');
  assert.equal(searchLabelFor('/tasks'), 'Search tasks');
  for (const path of ['/settings', '/inbox', '/d/abc', '/dashboard']) assert.equal(searchLabelFor(path), 'Search workspace');
});

test('the shortcut list says Notifications, as the menu does', () => {
  for (const mac of [true, false]) {
    const rows = shortcutGroupsForPlatform(mac).flatMap((group) => group.shortcuts.map((shortcut) => shortcut.description));
    assert.ok(rows.includes('Go to Notifications → Needs you'));
    assert.deepEqual(rows.filter((row) => /Inbox/.test(row)), []);
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CalendarHeader } from '@/components/calendar/calendar-header';

// DOCS-UI verify V20: the chat and calendar chrome take the app's 44 px touch
// floor (globals.css, under `(pointer: coarse), (max-width: 720px)`) through
// the shared classes, so a desktop pointer keeps today's sizes. Static checks
// of the classes; the floor itself is measured in the mounted tests.
const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

/** The class attribute of every element of `tag` in `html`. */
const classesOf = (html: string, tag: string) => [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>`, 'g'))]
  .map((match) => /class="([^"]*)"/.exec(match[0])?.[1] ?? '');

test('V20: every calendar header button (Previous, Next, Today, New event, Month, Week, Day) takes the touch floor', () => {
  const html = renderToStaticMarkup(createElement(CalendarHeader, {
    view: 'day', anchor: new Date('2026-12-01T12:00:00Z'),
    onPrev() {}, onNext() {}, onToday() {}, onViewChange() {}, onNewEvent() {},
  }));
  const buttons = classesOf(html, 'button');
  assert.equal(buttons.length, 7);
  // The shared tabs (170) take the floor through .deft-tab, which the floor rule lists.
  for (const classes of buttons) assert.ok(classes.split(/\s+/).some((name) => name === 'deft-control' || name === 'deft-tab'), `button class "${classes}"`);
});

test('V20: the composer\'s phone buttons ("Open composer actions", attach, emoji, voice and Send) take the touch floor', () => {
  const source = read('../components/rich-composer.tsx');
  for (const label of ['aria-label="Open composer actions"', 'title="Attach file"', 'title="Emoji"', 'title="Record audio clip"', 'aria-label={label}']) {
    const at = source.indexOf(label);
    assert.ok(at > 0, label);
    const element = source.slice(source.lastIndexOf('<button', at), source.indexOf('</button>', at));
    assert.match(element, /className=(?:"|\{`)[^"`]*\bdeft-(?:icon-button|btn)\b/, `${label} takes the floor`);
  }
});

test('V20: the chat header\'s pills (the notification level, Catch up, the knowledge panel) take a 44×44 tap: .deft-pill has the slim pill rule and its ::after', () => {
  const css = read('../app/globals.css');
  const floor = /@media \(pointer: coarse\), \(max-width: 720px\) \{\s*([^{}]*)\{\s*min-height: 44px !important;\s*min-width: 44px !important;\s*\}/.exec(css);
  assert.ok(floor, 'the floor rule');
  const selectors = floor[1]!.split(',').map((s) => s.trim());
  for (const selector of ['.deft-control', '.deft-icon-button', '.deft-nav-row']) assert.ok(selectors.includes(selector), `${selector} in the floor`);
  // 170: a pill shows 32 px and takes the tap over 44 from an unseen ::after (measured in slim-pills-mounted.test.ts).
  assert.match(css, /\s\.deft-pill, \.deft-tab, button\.deft-chip, a\.deft-chip, \.deft-slim, \.deft-btn:not\([^)]*\) \{[^}]*min-height: 32px !important;/);
  assert.match(css, /:is\(\.deft-pill, \.deft-tab, button\.deft-chip, a\.deft-chip, \.deft-slim, \.deft-btn:not\([^)]*\)\)::after \{[^}]*inset: min\(0px, calc\(50% - 22px\)\);/);
  // Polish2 D1: the header is its own component.
  const chat = read('../components/space-chat-header.tsx');
  // #769: the notification level's picker is a deft-pill icon pill around its select (it replaced the mute toggle).
  const picker = chat.indexOf('<select');
  assert.ok(picker > 0, 'the notification picker');
  assert.match(chat.slice(chat.lastIndexOf('<label', picker), picker), /className="[^"]*\bdeft-pill deft-pill-icon\b/, 'the picker is a deft-pill icon pill');
  for (const label of ['aria-label="Catch up on this space"', "aria-label={showKnowledge ? 'Close knowledge panel' : 'Open knowledge panel'}"]) {
    const at = chat.indexOf(label);
    assert.ok(at > 0, label);
    const element = chat.slice(chat.lastIndexOf('<button', at), chat.indexOf('</button>', at));
    assert.match(element, /className="[^"]*\bdeft-pill\b/, `${label} is a deft-pill`);
  }
});

// DOCS-UI polish2 P10 (visual review, ui-V16-1280-dark.png): the settings sidebar stacked two eyebrows, "SETTINGS" over
// "YOUR ACCOUNT". "Settings" is now the sidebar's title (a heading in sentence case), so each group shows one eyebrow.
test('polish2 P10: the settings sidebar has one eyebrow per group; "Settings" is its title, not a second eyebrow', () => {
  const source = read('../components/sidebar.tsx');
  const start = source.indexOf('function SettingsSidebarContent(');
  const settings = source.slice(start, source.indexOf('{primaryGroups.map(', start));
  assert.ok(start > 0 && settings.length > 0, 'the settings sidebar');
  assert.doesNotMatch(settings, /uppercase/, 'nothing above the groups is an uppercase eyebrow');
  assert.match(settings, /<h2 className="[^"]*font-semibold[^"]*" style=\{\{ color: 'var\(--on-surface\)' \}\}>\s*Settings\s*<\/h2>/);
  const groupStart = source.indexOf('{primaryGroups.map(', start);
  // The label's text, after the group's `key={group.label}`.
  const group = source.slice(groupStart, source.indexOf('{group.label}', source.indexOf('key={group.label}', groupStart) + 'key='.length + 1));
  // 170: group names are sentence case, in the shared quiet label.
  assert.match(group, /<GroupLabel>\{?$/, 'the group label is the one eyebrow');
  assert.match(source.slice(source.indexOf('function GroupLabel('), source.indexOf('function RowCount(')), /className="deft-label /);
});

/** The JSX opening tag (`<button …>` or `<Link …>`) around the first `anchor` in `source`, brace-aware. */
function openingTag(source: string, anchor: string): string {
  const at = source.indexOf(anchor);
  assert.ok(at > 0, `found: ${anchor}`);
  const start = source.lastIndexOf('<', at);
  let depth = 0;
  let end = start + 1;
  for (; end < source.length; end += 1) {
    const ch = source[end];
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    else if (ch === '>' && depth === 0 && source[end - 1] !== '=') break;
  }
  return source.slice(start, end + 1);
}

// 170: the side menu's rows and icon buttons have their own class; both are in the floor rule (checked below).
const takesFloor = (tag: string) => /className=(?:"[^"]*|\{`[^`]*)\bdeft-(?:control|nav-row|icon-button)\b/.test(tag);

test('DOCS-UI verify2 V20: the open phone sidebar\'s targets take the touch floor (Dashboard, Close, the nav rows, Settings, the user button, More options)', () => {
  const sidebar = read('../components/sidebar.tsx');
  const anchors = {
    'Dashboard (the logo link)': '<Link href="/dashboard" title="Dashboard"',
    'Close navigation': 'aria-label="Close navigation"',
    'a nav row (Chat, Tasks, Knowledge, Calendar, Drive, Notifications)': '              href={item.href}',
    'Settings': '<Link href="/settings" onClick={handleNav}',
    'Back to workspace (on settings pages)': '<Link href="/dashboard" onClick={handleNav}',
    'the user button (name and status)': '<button onClick={() => setStatusModalOpen(true)}',
    'More options': 'title="More options"',
  };
  for (const [name, anchor] of Object.entries(anchors)) assert.ok(takesFloor(openingTag(sidebar, anchor)), `${name}: ${openingTag(sidebar, anchor)}`);
});

test('DOCS-UI verify2 V20: the drive tree\'s Expand / Collapse buttons take the touch floor around their 12 px chevron', () => {
  const tag = openingTag(read('../components/drive/drive-sidebar.tsx'), "aria-label={`${open ? 'Collapse' : 'Expand'} ${label}`}");
  assert.ok(takesFloor(tag), tag);
});

// --- Verify2 fix round 1 (I1, M1): every target the sidebar renders, in every context, not a hand-picked list ---

/** The shared floor classes, and the stretched row link (its ::after covers the row on touch). */
const FLOOR_CLASS = /\bdeft-(?:control|btn|icon-button|nav-row|pill|row-link)\b/;

type Target = { line: number; region: string; tag: string; classes: string };

/**
 * Every interactive JSX opening tag in `source` (a button, Link, a, input, select or textarea, or any element with an
 * onClick or role="button"), with its class string: a literal, a template, or a `const` string in the same file.
 * `regions` names each function the line falls in, so a test can see each sidebar context was scanned.
 */
function interactiveTargets(source: string): Target[] {
  const constants = new Map([...source.matchAll(/const (\w+) = '([^']*)';/g)].map((m) => [m[1]!, m[2]!]));
  const regions = [...source.matchAll(/^(?:export )?function (\w+)/gm)].map((m) => ({ at: m.index!, name: m[1]! }));
  const targets: Target[] = [];
  for (const match of source.matchAll(/<(button|Link|a|input|select|textarea|div|span|li)\b/g)) {
    const start = match.index!;
    let depth = 0;
    let end = start + 1;
    for (; end < source.length; end += 1) {
      const ch = source[end];
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      else if (ch === '>' && depth === 0 && source[end - 1] !== '=') break;
    }
    const tag = source.slice(start, end + 1);
    const interactive = ['button', 'Link', 'a', 'input', 'select', 'textarea'].includes(match[1]!) || /\bonClick=|role="button"/.test(tag);
    if (!interactive) continue;
    const literal = /className=(?:"([^"]*)"|\{`([^`]*)`\}|\{(\w+)\})/.exec(tag);
    const classes = literal ? (literal[1] ?? literal[2] ?? constants.get(literal[3]!) ?? '') : '';
    const region = regions.filter((r) => r.at < start).pop()?.name ?? '(module)';
    targets.push({ line: source.slice(0, start).split('\n').length, region, tag, classes });
  }
  return targets;
}

/** The sidebar's own targets: everything the Sidebar renders, up to the status modal (a dialog, not the aside). */
const sidebarSource = () => { const s = read('../components/sidebar.tsx'); return s.slice(0, s.indexOf('function StatusModal')); };
/** A full-screen backdrop (fixed inset-0) is the whole screen, not a small target. */
const isBackdrop = (target: Target) => /\bfixed\b/.test(target.classes) && /\binset-0\b/.test(target.classes);

test('DOCS-UI verify2 r1 (I1): every interactive element the sidebar renders takes the touch floor, in every context (Chat, Tasks, apps, Settings, the main nav, the rail)', () => {
  const targets = interactiveTargets(sidebarSource()).filter((t) => !isBackdrop(t));
  // The scan reaches each sidebar context, so a context can't slip by unscanned.
  for (const region of ['ChatSidebarContent', 'TasksSidebarContent', 'AppSidebarContent', 'SettingsSidebarContent', 'Sidebar']) {
    assert.ok(targets.some((t) => t.region === region), `targets found in ${region}`);
  }
  const bare = targets.filter((t) => !FLOOR_CLASS.test(t.classes)).map((t) => `${t.region}:${t.line}: ${t.tag.replace(/\s+/g, ' ').slice(0, 160)}`);
  assert.deepEqual(bare, []);
});

test('DOCS-UI verify2 r1 (I1): every interactive element of the drive tree (Quick access, branch links, expand buttons, + New drive) takes the touch floor', () => {
  const targets = interactiveTargets(read('../components/drive/drive-sidebar.tsx'));
  assert.ok(targets.length >= 6, `drive tree targets (${targets.length})`);
  const bare = targets.filter((t) => !FLOOR_CLASS.test(t.classes)).map((t) => `${t.region}:${t.line}: ${t.tag.replace(/\s+/g, ' ').slice(0, 160)}`);
  assert.deepEqual(bare, []);
});

test('Drive Home: every star, table link and Retry takes the touch floor (the star button, Recent, Favourites and Shared with me)', () => {
  for (const file of ['../components/drive/drive-favorites.tsx', '../components/drive/drive-home-list.tsx']) {
    const targets = interactiveTargets(read(file));
    assert.ok(targets.length >= 1, `${file} targets`);
    const bare = targets.filter((t) => !FLOOR_CLASS.test(t.classes)).map((t) => `${file}:${t.line}: ${t.tag.replace(/\s+/g, ' ').slice(0, 160)}`);
    assert.deepEqual(bare, []);
  }
  assert.ok(interactiveTargets(read('../components/drive/drive-favorites.tsx')).some((t) => t.tag.includes('data-star')), 'the star button is scanned');
});

test('DOCS-UI verify2 r1 (M1): no min-h-* utility on a floor-class element in the sidebar or the drive tree (desktop sizes come from deft-control-sm / -md / -lg)', () => {
  const offenders = [...interactiveTargets(sidebarSource()), ...interactiveTargets(read('../components/drive/drive-sidebar.tsx'))]
    .filter((t) => FLOOR_CLASS.test(t.classes) && /(?:^|\s)(?:[\w-]+:)?min-h-/.test(t.classes))
    .map((t) => `${t.region}:${t.line}: ${t.classes}`);
  assert.deepEqual(offenders, []);
  const css = read('../app/globals.css');
  assert.match(css, /\.deft-control-lg \{ min-height: 40px; min-width: 40px; \}/, 'the 40 px desktop size');
  // 170: Settings is the gear beside the person's name and Back to workspace a row like the others, 32 px each.
  const sidebar = read('../components/sidebar.tsx');
  assert.match(openingTag(sidebar, '<Link href="/settings" onClick={handleNav}'), /className="deft-icon-button /);
  assert.match(openingTag(sidebar, '<Link href="/dashboard" onClick={handleNav}'), /className="deft-nav-row"/);
});

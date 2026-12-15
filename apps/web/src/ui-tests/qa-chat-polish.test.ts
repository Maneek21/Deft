/**
 * QA fix-up, chat, editor and names (170, piece 22b). Pure helpers, and source pins for the words and rules that
 * the browser tests do not reach. Each test names the QA item it holds.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PANEL_AS_SHEET_BELOW } from '../hooks/use-is-phone';
import { isComposerLinkShortcut, shortcutHint } from '../lib/editor/shortcut-hint';
import { REMINDER_CHOICES, reminderTime } from '../lib/message-reminders';
import { savedFilesLabel } from '../lib/saved-message-files';
import { isListedUnderAgentEmployees } from '../lib/sidebar-agents';
import { settingsNavGroups } from '../lib/settings-navigation';

const read = (relative: string) => readFileSync(fileURLToPath(new URL(`../${relative}`, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
const key = (over: Partial<Parameters<typeof isComposerLinkShortcut>[0]>) => ({ key: 'k', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...over });

test('Q02: a shortcut names Ctrl on Windows and Linux and Cmd on a Mac, from one helper', () => {
  assert.equal(shortcutHint('Bold', 'Mod+B', false), 'Bold (Ctrl+B)');
  assert.equal(shortcutHint('Bold', 'Mod+B', true), 'Bold (Cmd+B)');
  assert.equal(shortcutHint('Strikethrough', 'Mod+Shift+X', false), 'Strikethrough (Ctrl+Shift+X)');
  const composer = read('components/rich-composer.tsx');
  assert.doesNotMatch(composer, /\(Cmd\+/, 'no button names Cmd on every computer');
  assert.equal(composer.match(/shortcutHint\('Link', 'Mod\+K', isMac\)/g)?.length, 2, 'both Link buttons use the helper');
});

test('Q02: Ctrl or Cmd with K is Link when text is selected in the composer, and stays Search otherwise', () => {
  assert.equal(isComposerLinkShortcut(key({ ctrlKey: true }), false), true);
  assert.equal(isComposerLinkShortcut(key({ metaKey: true }), false), true);
  assert.equal(isComposerLinkShortcut(key({ ctrlKey: true }), true), false, 'nothing selected: Search');
  assert.equal(isComposerLinkShortcut(key({ ctrlKey: true, shiftKey: true }), false), false);
  assert.equal(isComposerLinkShortcut(key({}), false), false, 'K alone');
  // Search listens on the same document and is set up first: the composer has to hear the key before it.
  assert.match(read('components/rich-composer.tsx'), /addEventListener\('keydown', handleKey, true\)/);
});

test('Q12: the document side panel is a sheet on a tablet, a column only from 1024 px', () => {
  assert.equal(PANEL_AS_SHEET_BELOW, 1024, 'the spec\'s width: a tablet held either way is a sheet');
  const panel = read('components/documents/document-right-panel.tsx');
  assert.match(panel, /usePanelAsSheet\(\)/);
  assert.doesNotMatch(panel, /useIsPhone/);
});

test('Q07: the emoji picker draws on the page, opens on a category with emoji and shows each symbol once', () => {
  const picker = read('components/emoji-picker.tsx');
  assert.match(picker, /createPortal\(picker, document\.body\)/, 'not inside a toolbar that clips or moves it');
  assert.match(picker, /firstFilledCategory\(categories\)/);
  assert.match(picker, /searchEmoji\(search, categories\)/);
  assert.doesNotMatch(picker, /EMOJI_DATA\['Frequent'\]!\.emoji =/, 'the shared list is not rewritten on each render');
  assert.doesNotMatch(picker, /rect\.top - PICKER_HEIGHT/, 'its own height, not the largest it could be');
});

test('Q26: Remind me offers the same times on the laptop and the phone, and each is in the future', () => {
  assert.deepEqual(REMINDER_CHOICES.map((choice) => choice.label), ['In 20 minutes', 'In 1 hour', 'In 3 hours', 'Tomorrow 9 AM']);
  const now = new Date(2026, 11, 15, 14, 30, 0);
  assert.equal(reminderTime(REMINDER_CHOICES[0]!, now).getTime() - now.getTime(), 20 * 60000);
  const tomorrow = reminderTime(REMINDER_CHOICES[3]!, now);
  assert.deepEqual([tomorrow.getDate(), tomorrow.getHours(), tomorrow.getMinutes()], [16, 9, 0]);
  const chat = read('components/space-chat.tsx');
  // The times open inside the menu: a flyout beside it was cut off.
  assert.doesNotMatch(chat, /absolute right-full top-0 mr-1 w-44/);
  assert.equal(chat.match(/REMINDER_CHOICES\.map/g)?.length, 2, 'laptop menu and phone sheet');
});

test('Q24: the phone sheet has the laptop menu\'s actions under the same names', () => {
  const chat = read('components/space-chat.tsx');
  const sheet = chat.slice(chat.indexOf('<MobileActionSheet'), chat.indexOf('</MobileActionSheet>'));
  for (const label of ['Quote', 'Forward', 'Remind me', 'Copy link', 'Mark unread']) {
    assert.ok(sheet.includes(`label="${label}"`), `phone sheet: ${label}`);
  }
  for (const label of ['Save for later', 'Pin message']) assert.ok(sheet.includes(`'${label}'`), `phone sheet: ${label}`);
  // The two words for saving a message, on the laptop menu and on the phone sheet (the lines are the base's own).
  assert.equal(chat.match(/'Save message text to Knowledge'/g)?.length, 2, 'laptop menu and phone sheet say it the same');
  assert.equal(chat.match(/'Save to Knowledge'/g)?.length, 2);
  // Quote has its own icon, not Reply's.
  assert.match(chat, /<Quote size=\{16\}[^>]*\/> Quote/);
  assert.match(sheet, /icon=\{<Quote size=\{18\}[^>]*\/>\}\s+label="Quote"/);
});

test('Q25: a saved message says which file it carries', () => {
  assert.equal(savedFilesLabel(undefined), '');
  assert.equal(savedFilesLabel([]), '');
  assert.equal(savedFilesLabel([{ id: 'f1', name: 'QA_Notes.txt', size: 26 }]), 'QA_Notes.txt · 26 B');
  assert.equal(savedFilesLabel([{ id: 'f1', name: 'a.txt', size: 1 }, { id: 'f2', name: 'b.txt', size: 2 }]), '2 files');
  assert.match(read('components/saved-messages.tsx'), /savedFilesLabel\(item\.files\)/);
  assert.match(readFileSync(fileURLToPath(new URL('../../../api/src/routes/bookmarks.ts', import.meta.url)), 'utf8'), /getMessageAttachments\(/);
});

test('Q04, Q13, Q20: Knowledge has one name, one name for each scope, and bands that do not overlap', () => {
  const page = read('app/(app)/knowledge/page.tsx');
  assert.match(page, /title="Knowledge"/);
  assert.doesNotMatch(page, /Knowledge Wiki|Create Wiki Page|No wiki pages/);
  assert.match(page, /title="Create page"/);
  const filters = read('components/wiki-filters.tsx');
  assert.match(filters, /WIKI_SCOPE_NAMES = \{ org: 'Company memory', space: 'Channel context', user: 'Personal' \} as const/);
  assert.deepEqual([...filters.matchAll(/label: WIKI_SCOPE_NAMES\.(\w+)/g)].map((m) => m[1]), ['org', 'space', 'user'], 'the filter uses the same names');
  assert.match(page, /\{WIKI_SCOPE_NAMES\[s\]\}/, 'the create form uses the same names');
  assert.match(read('components/wiki-filters.tsx'), /aria-label="Search Knowledge"/);
  // The server puts 80% and up in High, 50% up to 80% in Medium and the rest in Low.
  const labels = [...page.matchAll(/label: '((?:High|Medium|Low) \([^)]*\))'/g)].map((m) => m[1]);
  assert.deepEqual(labels, ['High (80% and up)', 'Medium (50–79%)', 'Low (under 50%)']);
  const api = readFileSync(fileURLToPath(new URL('../../../api/src/routes/wiki.ts', import.meta.url)), 'utf8');
  assert.match(api, /WHEN confidence >= 0\.8 THEN 'high'\s+WHEN confidence >= 0\.5 THEN 'medium'/);
});

test('Q05: each Settings page is headed by its name in the navigation, in sentence case', () => {
  const names = new Map(settingsNavGroups.flatMap((group) => group.items).map((item) => [item.href, item.name]));
  const headings: Array<[string, string]> = [
    ['/settings/agent', 'app/(app)/settings/agent/page.tsx'],
    ['/settings/projects', 'app/(app)/settings/projects/page.tsx'],
    ['/settings/agent-employees', 'app/(app)/settings/agent-employees/page.tsx'],
  ];
  for (const [href, file] of headings) {
    const h1 = [...read(file).matchAll(/<h1[^>]*>([^<]+)</g)].map((m) => m[1]!.trim());
    assert.ok(h1.includes(names.get(href)!), `${file}: ${h1.join(' | ')} is not ${names.get(href)}`);
  }
  const employees = read('app/(app)/settings/agent-employees/page.tsx');
  assert.match(employees, /Create agent\s*<\/Link>/);
  assert.doesNotMatch(employees, /Create Agent|Connect External Agent/);
});

test('Q08: an agent employee is listed once, under Agent employees; Defty stays under Direct messages', () => {
  const scout = { id: 'u-scout', kind: 'agent' };
  const employees = new Set(['u-scout']);
  assert.equal(isListedUnderAgentEmployees(scout, 'u-defty', employees, 'ready'), true);
  assert.equal(isListedUnderAgentEmployees(scout, 'u-defty', employees, 'loading'), true, 'held back while the list loads');
  assert.equal(isListedUnderAgentEmployees(scout, 'u-defty', new Set(), 'failed'), false, 'never left without a row');
  assert.equal(isListedUnderAgentEmployees({ id: 'u-defty', kind: 'agent' }, 'u-defty', employees, 'ready'), false);
  assert.equal(isListedUnderAgentEmployees({ id: 'u-other', kind: 'agent' }, 'u-defty', employees, 'ready'), false, 'an agent with no employee row');
  assert.equal(isListedUnderAgentEmployees({ id: 'u-ines', kind: 'human' }, 'u-defty', employees, 'ready'), false);
  const sidebar = read('components/sidebar.tsx');
  assert.match(sidebar, /isListedUnderAgentEmployees\(primary, deftyUserId, employeeUserIds, employeeListState\)\) return null/);
});

test('Q19: one word for a shared chat space', () => {
  assert.match(read('components/space-chat-header.tsx'), /ariaLabel="Space actions"/);
  assert.doesNotMatch(read('components/space-chat-header.tsx'), /Channel actions/);
  const tasks = read('app/(app)/tasks/page.tsx');
  assert.match(tasks, /add you to a project's space/);
  assert.doesNotMatch(tasks, /project's room/);
});

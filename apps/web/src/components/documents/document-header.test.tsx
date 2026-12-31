import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DocumentHeader, documentMenuItems, EditedLine, templateSavedMessage, templatesListedIn, type DocRole } from './document-header';

const noop = () => {};
const render = (role: DocRole, over: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(DocumentHeader, {
  title: 'Checkout redesign',
  breadcrumb: [
    { type: 'drive', id: 'd-eng', title: 'Engineering' },
    { type: 'folder', id: 'f-specs', title: 'Specs' },
    { type: 'document', id: 'doc-1', title: 'Checkout redesign' },
  ],
  role,
  guest: false,
  driveKind: 'open',
  presence: [{ key: '7', name: 'Sam Lee', color: '#2563eb' }, { key: '9', name: 'Ana', color: '#db2777' }],
  status: null,
  isTemplate: false,
  onHistory: noop,
  onShare: noop,
  onCopyLink: noop,
  onMove: noop,
  onToggleTemplate: noop,
  onDelete: noop,
  ...over,
}));

const menu = (canEdit: boolean, isTemplate: boolean, templateListed = true) => documentMenuItems({
  canEdit, isTemplate, templateListed, onCopyLink: noop, onMove: noop, onToggleTemplate: noop, onDelete: noop,
});

test('the ⋯ menu: Copy link for a viewer; Move…, Save as template and a separate, danger Delete for an editor', () => {
  assert.deepEqual(menu(false, false).map((item) => item.label), ['Copy link']);
  assert.deepEqual(menu(false, true).map((item) => item.label), ['Copy link'], 'a viewer never toggles templates');
  const editor = menu(true, false);
  assert.deepEqual(editor.map((item) => item.label), ['Copy link', 'Move…', 'Save as template', 'Delete']);
  const remove = editor.find((item) => item.label === 'Delete')!;
  assert.equal(remove.separatorBefore, true);
  assert.equal(remove.danger, true);
  for (const item of editor.filter((entry) => entry.label !== 'Delete')) {
    assert.ok(!item.separatorBefore && !item.danger, `${item.label} is a plain item`);
  }
  assert.deepEqual(menu(true, true).map((item) => item.label), ['Copy link', 'Move…', 'Remove from templates', 'Delete']);
});

test('Save as template shows only where the New document gallery lists it; Remove from templates stays everywhere (VID-Q4)', () => {
  assert.equal(templatesListedIn('open'), true);
  assert.equal(templatesListedIn('personal'), true);
  assert.equal(templatesListedIn('private'), false, 'a private drive: the gallery lists nobody its templates yet');
  assert.equal(templatesListedIn(null), false, 'a drive the viewer can’t see');
  assert.deepEqual(menu(true, false, false).map((item) => item.label), ['Copy link', 'Move…', 'Delete'], 'no Save as template in a private drive');
  assert.deepEqual(menu(true, true, false).map((item) => item.label), ['Copy link', 'Move…', 'Remove from templates', 'Delete'],
    'a template already in a private drive can still be removed');
  assert.equal(templateSavedMessage('open'), "Saved as a template. It's in the New document gallery.");
  assert.equal(templateSavedMessage('personal'), "Saved as a template. It's in your New document gallery.");
  assert.equal(templateSavedMessage('private'), 'Saved as a template.', 'never promises the gallery where it doesn’t list it');
  assert.equal(templateSavedMessage(null), 'Saved as a template.');
});

test('each ⋯ menu item calls its own handler', () => {
  const called: string[] = [];
  const items = documentMenuItems({
    canEdit: true, isTemplate: false, templateListed: true,
    onCopyLink: () => called.push('copy'), onMove: () => called.push('move'),
    onToggleTemplate: () => called.push('template'), onDelete: () => called.push('delete'),
  });
  for (const item of items) void item.onSelect();
  assert.deepEqual(called, ['copy', 'move', 'template', 'delete']);
});

const has = (markup: string, label: string) => new RegExp(`>\\s*(?:<[^>]+>\\s*)*${label}\\s*<`).test(markup);

test('the header hides History and Share for a viewer and hides Share for a commenter', () => {
  const viewer = render('view');
  assert.equal(has(viewer, 'History'), false, 'a viewer has no History');
  assert.equal(has(viewer, 'Share'), false, 'a viewer has no Share');
  const commenter = render('comment');
  assert.equal(has(commenter, 'Share'), false, 'a commenter has no Share');
  assert.equal(has(commenter, 'History'), false, 'history needs edit (spec 5.6)');
  for (const role of ['edit', 'full'] as const) {
    const markup = render(role);
    assert.equal(has(markup, 'History'), true, `${role} has History`);
    assert.equal(has(markup, 'Share'), true, `${role} has Share`);
  }
  // Everyone keeps the ⋯ menu (copy link at least) and sees who is here.
  for (const role of ['view', 'comment', 'edit'] as const) {
    const markup = render(role);
    assert.match(markup, /aria-label="More actions"/);
    assert.match(markup, /title="Sam Lee"/);
    assert.match(markup, /title="Ana"/);
  }
});

test('a guest sees no History, even with edit or full; a member with edit sees it as today (G2)', () => {
  for (const role of ['view', 'comment', 'edit', 'full'] as const) {
    const markup = render(role, { guest: true });
    assert.equal(has(markup, 'History'), false, `a guest with ${role} has no History`);
    assert.doesNotMatch(markup, /aria-label="History"/, `a guest with ${role} has no History control`);
  }
  // Share stays with the guest's role: G2 hides only history.
  assert.equal(has(render('edit', { guest: true }), 'Share'), true, 'a guest with edit keeps Share');
  for (const role of ['edit', 'full'] as const) {
    assert.equal(has(render(role, { guest: false }), 'History'), true, `a member with ${role} has History`);
  }
});

test('the breadcrumb links the drive and parent pages, and shows hidden ancestors as plain "Shared with you"', () => {
  const markup = render('view', {
    breadcrumb: [
      { type: 'shared', title: 'Shared with you' },
      { type: 'document', id: 'doc-parent', title: 'Payments' },
      { type: 'document', id: 'doc-1', title: 'Checkout redesign' },
    ],
  });
  assert.match(markup, /Shared with you/);
  assert.doesNotMatch(markup, /href="[^"]*shared/i, 'no link for a hidden ancestor');
  assert.match(markup, /href="\/d\/doc-parent"/);
  assert.doesNotMatch(markup, /href="\/d\/doc-1"/, 'the page itself is not a link');
  const drive = render('edit');
  assert.match(drive, /href="\/drive\/d-eng"/);
});

test('"Edited {time} by {name}" names the editor only when the viewer may see them', () => {
  const recent = new Date(Date.now() - 2 * 60_000).toISOString();
  assert.match(renderToStaticMarkup(createElement(EditedLine, { at: recent, by: 'Ana' })), /Edited 2m ago by Ana/);
  const hidden = renderToStaticMarkup(createElement(EditedLine, { at: recent, by: null }));
  assert.match(hidden, /Edited 2m ago/);
  assert.doesNotMatch(hidden, / by /);
  assert.equal(renderToStaticMarkup(createElement(EditedLine, { at: null, by: 'Ana' })), '');
  // Offline nobody knows what was edited just now; what was known before stays.
  const now = new Date().toISOString();
  assert.match(renderToStaticMarkup(createElement(EditedLine, { at: now, by: 'Ana' })), /Edited just now by Ana/);
  assert.equal(renderToStaticMarkup(createElement(EditedLine, { at: now, by: 'Ana', offline: true })), '');
  assert.match(renderToStaticMarkup(createElement(EditedLine, { at: recent, by: 'Ana', offline: true })), /Edited 2m ago by Ana/);
});

test('presence (DOCS-UI U13): two-letter initials, each avatar named, the ring in the caret colour, at most 4 and then "+n"', () => {
  const people = [
    { key: '1', name: 'Mira Mehta', color: '#2563eb' }, { key: '2', name: 'Ana', color: '#db2777' },
    { key: '3', name: 'Sam Lee', color: '#059669' }, { key: '4', name: 'Omar Haddad', color: '#d97706' },
    { key: '5', name: 'Priya Kaur', color: '#7c3aed' }, { key: '6', name: 'Lee Wong', color: '#0891b2' },
  ];
  const markup = render('edit', { presence: people });
  assert.match(markup, />MM</, 'two-letter initials, unclipped');
  assert.match(markup, />A</, 'a one-word name: one letter');
  for (const person of people.slice(0, 4)) {
    assert.match(markup, new RegExp(`aria-label="${person.name}"`), `${person.name}: aria-label`);
    assert.match(markup, new RegExp(`title="${person.name}"`), `${person.name}: title`);
    assert.match(markup, new RegExp(`box-shadow:0 0 0 2px var\\(--surface\\), 0 0 0 4px ${person.color}`), `${person.name}: the ring colour`);
  }
  for (const person of people.slice(4)) assert.doesNotMatch(markup, new RegExp(`aria-label="${person.name}"`), `${person.name} is in "+n"`);
  assert.match(markup, />\+2</, '6 people: 4 and "+2"');
});

test('the ⋯ menu exposes Export items for any reader when exportEnabled is true and hides them when disabled', () => {
  const called: string[] = [];
  const viewerEnabled = documentMenuItems({
    canEdit: false, isTemplate: false, templateListed: false, exportEnabled: true,
    onCopyLink: () => called.push('copy'), onMove: noop, onToggleTemplate: noop, onDelete: noop,
    onExportMarkdown: () => called.push('md'),
    onExportDocx: () => called.push('docx'),
    onPrintPdf: () => called.push('pdf'),
  });
  assert.deepEqual(
    viewerEnabled.map((item) => item.label),
    ['Copy link', 'Export as Markdown', 'Export as Word (.docx)', 'Print / Save as PDF'],
  );
  assert.equal(viewerEnabled[1]?.separatorBefore, true, 'separator before Export group');
  for (const item of viewerEnabled) void item.onSelect();
  assert.deepEqual(called, ['copy', 'md', 'docx', 'pdf']);

  const disabled = documentMenuItems({
    canEdit: true, isTemplate: false, templateListed: true, exportEnabled: false,
    onCopyLink: noop, onMove: noop, onToggleTemplate: noop, onDelete: noop,
    onExportMarkdown: noop, onExportDocx: noop, onPrintPdf: noop,
  });
  assert.deepEqual(disabled.map((item) => item.label), ['Copy link', 'Move…', 'Save as template', 'Delete']);

  const spreadsheet = documentMenuItems({
    canEdit: true, isTemplate: false, templateListed: true, isSpreadsheet: true, exportEnabled: true,
    onCopyLink: noop, onMove: noop, onToggleTemplate: noop, onDelete: noop,
    onExportMarkdown: noop, onExportDocx: noop, onPrintPdf: noop,
  });
  assert.deepEqual(spreadsheet.map((item) => item.label), ['Copy link', 'Move…', 'Delete'], 'a spreadsheet is no template either');
});

test('the ⋯ menu places Present second after Copy link, independent of exports, and omits it when not provided or on a spreadsheet', () => {
  const called: string[] = [];
  const editorExportsOff = documentMenuItems({
    canEdit: true, isTemplate: false, templateListed: true, exportEnabled: false,
    onCopyLink: () => called.push('copy'), onPresent: () => called.push('present'),
    onMove: () => called.push('move'), onToggleTemplate: noop, onDelete: noop,
  });
  assert.deepEqual(editorExportsOff.map((item) => item.label), ['Copy link', 'Present', 'Move…', 'Save as template', 'Delete']);
  assert.equal(editorExportsOff[1]?.separatorBefore, undefined);
  assert.equal(editorExportsOff[1]?.danger, undefined);
  void editorExportsOff[1]?.onSelect();
  assert.deepEqual(called, ['present']);

  const viewerExportsOff = documentMenuItems({
    canEdit: false, isTemplate: false, templateListed: false, exportEnabled: false,
    onCopyLink: noop, onPresent: noop, onMove: noop, onToggleTemplate: noop, onDelete: noop,
  });
  assert.deepEqual(viewerExportsOff.map((item) => item.label), ['Copy link', 'Present']);

  const exportsOn = documentMenuItems({
    canEdit: true, isTemplate: false, templateListed: true, exportEnabled: true,
    onCopyLink: noop, onPresent: noop, onMove: noop, onToggleTemplate: noop, onDelete: noop,
    onExportMarkdown: noop, onExportDocx: noop, onPrintPdf: noop,
  });
  assert.deepEqual(
    exportsOn.map((item) => item.label),
    ['Copy link', 'Present', 'Export as Markdown', 'Export as Word (.docx)', 'Print / Save as PDF', 'Move…', 'Save as template', 'Delete'],
  );
  assert.equal(exportsOn[2]?.separatorBefore, true, 'separator sits before the export group, after Present');

  const phoneScrolled = documentMenuItems({
    canEdit: true, isTemplate: false, templateListed: true, exportEnabled: false,
    onHistory: noop, onCopyLink: noop, onPresent: noop, onMove: noop, onToggleTemplate: noop, onDelete: noop,
  });
  assert.deepEqual(phoneScrolled.map((item) => item.label), ['History', 'Copy link', 'Present', 'Move…', 'Save as template', 'Delete']);

  const omitted = documentMenuItems({
    canEdit: true, isTemplate: false, templateListed: true, exportEnabled: false,
    onCopyLink: noop, onMove: noop, onToggleTemplate: noop, onDelete: noop,
  });
  assert.equal(omitted.some((item) => item.label === 'Present'), false);

  const spreadsheet = documentMenuItems({
    canEdit: true, isTemplate: false, templateListed: true, isSpreadsheet: true, exportEnabled: false,
    onCopyLink: noop, onPresent: noop, onMove: noop, onToggleTemplate: noop, onDelete: noop,
  });
  assert.equal(spreadsheet.some((item) => item.label === 'Present'), false, 'spreadsheets never offer Present');
});

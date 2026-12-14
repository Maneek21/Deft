/**
 * Drive and Sheets in the new look (170): people are circles and agents are
 * squares, a sheet's cell actions are all reachable by touch, and the screens
 * use the shared controls instead of their own.
 */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { act, createElement, type ComponentProps, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { cellKey, createEmptySnapshot, evaluateSheet, snapshotToYDoc, yDocToSnapshot } from '@deft/sheet-schema';
import { DriveMembersPanel } from '@/components/drive/drive-members-panel';
import { DriveTable } from '@/components/drive/drive-table';
import { TreeNodes } from '@/components/drive/drive-sidebar';
import { trashTabCount } from '@/components/drive/trash-count';
import { SheetEditor, SheetReadOnly } from '@/components/sheets/sheet-editor';
import { membersKey } from '@/components/documents/document-keys';
import { AuthContext } from '@/lib/auth-context';
import { driveMembersKey } from '@/lib/drive-actions';
import { buildDriveTree, type DocumentDto } from '@/lib/drive-tree';

/* ── Who is acting ─────────────────────────────────────────────── */

const DEFTY = 'u-defty';
const signedIn = (element: ReactElement) => createElement(
  AuthContext.Provider,
  { value: { user: { id: 'viewer', role: 'member' }, org: { id: 'o', name: 'Org', defty_user_id: DEFTY }, sessionCacheScope: 's' } as never },
  element,
);

const doc = (id: string, position: number, editor: string): DocumentDto => ({
  id, title: id, icon: null, folder_id: null, parent_document_id: null, position,
  updated_at: '2026-11-26T00:00:00Z', last_edited_at: '2026-11-30T08:00:00.000Z', last_edited_by: editor,
});

/** The avatar's opening tag inside the markup that follows `from`. */
function avatarAfter(markup: string, from: string): string {
  const at = markup.indexOf(from);
  assert.ok(at >= 0, `found ${from}`);
  const tag = /<div[^>]*class="rounded-(?:full|\[\d+px\]) [^>]*>/.exec(markup.slice(at));
  assert.ok(tag, `an avatar after ${from}`);
  return tag[0];
}

test('the Drive table draws a person round, an agent square and Defty as the reversed square', () => {
  const nodes = buildDriveTree({ folders: [], documents: [doc('by-person', 0, 'u-ana'), doc('by-agent', 1, 'u-forge'), doc('by-defty', 2, DEFTY)] });
  const markup = renderToStaticMarkup(signedIn(createElement(DriveTable, {
    title: 'Engineering', nodes, canEdit: false, sort: 'drive', onSort: () => {}, query: '',
    names: new Map([['u-ana', 'Ana Rao'], ['u-forge', 'Forge'], [DEFTY, 'Defty']]),
    kinds: new Map([['u-ana', 'human'], ['u-forge', 'agent'], [DEFTY, 'agent']]),
  })));
  assert.match(avatarAfter(markup, 'data-open="by-person"'), /rounded-full/);
  const agent = avatarAfter(markup, 'data-open="by-agent"');
  assert.match(agent, /rounded-\[6px\]/);
  assert.match(agent, /--agent-square-bg/);
  assert.match(avatarAfter(markup, 'data-open="by-defty"'), /--defty-square-bg/);
});

test('the Drive members list draws an agent and Defty as squares, a person round', () => {
  const member = (id: string, userId: string, name: string) => ({ id, principal_type: 'user', principal_id: userId, role: 'edit', is_link: false, name });
  const cache = new Map<string, unknown>([
    [driveMembersKey('d1'), { data: { members: [member('m1', 'u-ana', 'Ana Rao'), member('m2', 'u-forge', 'Forge'), member('m3', DEFTY, 'Defty')], admin_changes: [], admin_path: false } }],
    [membersKey('s')!, { data: [{ id: 'u-ana', name: 'Ana Rao', kind: 'human' }, { id: 'u-forge', name: 'Forge', kind: 'agent' }, { id: DEFTY, name: 'Defty', kind: 'agent' }] }],
  ]);
  const markup = renderToStaticMarkup(createElement(
    SWRConfig,
    { value: { provider: () => cache as never } },
    signedIn(createElement(DriveMembersPanel, { driveId: 'd1', selfId: 'viewer', ownDrive: false, scope: 's' })),
  ));
  const list = markup.slice(markup.indexOf('<ul'));
  const rows = list.split('<li').slice(1);
  assert.equal(rows.length, 3);
  assert.match(rows[0]!, /rounded-full/);
  assert.match(rows[1]!, /--agent-square-bg/);
  assert.match(rows[2]!, /--defty-square-bg/);
});

/* ── A sheet by touch ──────────────────────────────────────────── */

type Clipboard = { text: string; fail?: boolean };

/** Runs `body` with a browser (happy-dom) holding one mounted element. */
async function mounted(t: TestContext, element: ReactElement, clipboard: Clipboard, body: (page: {
  doc: Document;
  action: (label: string) => HTMLButtonElement | null;
  press: (label: string) => Promise<void>;
  pick: (cell: string) => Promise<void>;
  selection: () => string;
}) => Promise<void>) {
  const docSchema = createRequire(new URL('../../../../packages/doc-schema/package.json', import.meta.url));
  const { Window } = docSchema('happy-dom') as { Window: new () => Window & typeof globalThis };
  const win = new Window();
  // A headless DOM has no layout; without a size the grid would mount no scrolling rows.
  Object.defineProperty(win.HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 600 });
  Object.defineProperty(win.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1024 });
  // Its ResizeObserver would report the missing layout as a size of nothing.
  Object.assign(win, { ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
  const navigator = {
    clipboard: {
      async writeText(text: string) { if (clipboard.fail) throw new Error('refused'); clipboard.text = text; },
      async readText() { if (clipboard.fail) throw new Error('refused'); return clipboard.text; },
    },
  };
  const globals: Record<string, unknown> = {
    window: win, document: win.document, HTMLElement: win.HTMLElement, navigator,
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis) as unknown as Record<string, PropertyDescriptor | undefined>;
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const root = createRoot(win.document.body.appendChild(win.document.createElement('div')));
  const dom = win.document as unknown as Document;
  const bar = () => dom.querySelector('[role="toolbar"][aria-label="Cell actions"]');
  const action = (label: string) => bar()?.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`) ?? null;
  try {
    await act(async () => root.render(element));
    await body({
      doc: dom,
      action,
      press: (label) => act(async () => { const button = action(label); assert.ok(button, `the "${label}" action`); button.click(); }),
      pick: (cell) => act(async () => {
        const target = dom.querySelector(`[data-cell="${cell}"]`);
        assert.ok(target, `cell ${cell}`);
        target.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true }) as unknown as Event);
        win.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true }) as never);
      }),
      selection: () => dom.querySelector('[data-sheet-selection-label]')!.textContent ?? '',
    });
  } finally {
    await act(async () => root.unmount());
    win.close();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

function sheet() {
  const snapshot = createEmptySnapshot(4, 3);
  snapshot.cells[cellKey(snapshot.rows[0]!, snapshot.cols[0]!)] = 'Tea';
  snapshot.cells[cellKey(snapshot.rows[0]!, snapshot.cols[1]!)] = 4;
  const ydoc = snapshotToYDoc(snapshot);
  const at = (row: number, col: number) => yDocToSnapshot(ydoc).cells[cellKey(snapshot.rows[row]!, snapshot.cols[col]!)] ?? null;
  return { snapshot, ydoc, at };
}

const editor = (ydoc: ReturnType<typeof sheet>['ydoc'], over: Partial<ComponentProps<typeof SheetEditor>> = {}) => createElement(SheetEditor, {
  documentId: 'example', ydoc, canEdit: true, names: new Map(), provider: {} as ComponentProps<typeof SheetEditor>['provider'], ...over,
});

test('an editor can copy, cut, paste and clear the selected cell from the cell actions', async (t) => {
  const { ydoc, at } = sheet();
  const clipboard: Clipboard = { text: '' };
  await mounted(t, editor(ydoc), clipboard, async (page) => {
    await page.press('Copy');
    assert.equal(clipboard.text, 'Tea');

    await page.pick('1:0');
    await page.press('Paste');
    assert.equal(at(1, 0), 'Tea');

    await page.press('Clear');
    assert.equal(at(1, 0), null);

    await page.pick('0:1');
    await page.press('Cut');
    assert.equal(clipboard.text, '4');
    assert.equal(at(0, 1), null);
  });
  ydoc.destroy();
});

test('a clipboard that refuses keeps the cell and says so', async (t) => {
  const { ydoc, at } = sheet();
  await mounted(t, editor(ydoc), { text: '', fail: true }, async (page) => {
    await page.press('Cut');
    assert.equal(at(0, 0), 'Tea', 'nothing is removed that was not copied');
    assert.match(page.doc.body.textContent ?? '', /Could not copy/);
    await page.press('Paste');
    assert.match(page.doc.body.textContent ?? '', /Could not read the clipboard/);
  });
  ydoc.destroy();
});

test('"Select range" makes the next tap extend the selection, and turns off again', async (t) => {
  const { ydoc } = sheet();
  await mounted(t, editor(ydoc), { text: '' }, async (page) => {
    await page.press('Select range');
    assert.equal(page.action('Select range')!.getAttribute('aria-pressed'), 'true');
    await page.pick('1:1');
    assert.equal(page.selection(), 'A1:B2');
    await page.press('Select range');
    await page.pick('2:2');
    assert.equal(page.selection(), 'C3');
  });
  ydoc.destroy();
});

test('"Edit cell" puts the cursor in the formula bar, "Column" and "Row" open their menus', async (t) => {
  const { ydoc } = sheet();
  await mounted(t, editor(ydoc), { text: '' }, async (page) => {
    await page.press('Edit cell');
    assert.equal(page.doc.activeElement, page.doc.querySelector('[data-sheet-formula-input]'));
    await page.press('Column options');
    assert.ok(page.doc.querySelector('[role="dialog"][aria-label$="options"]'), 'the column menu');
    await page.press('Row options');
    assert.match(page.doc.querySelector('[role="menu"]')?.textContent ?? '', /Insert row above.*Delete row 1/);
  });
  ydoc.destroy();
});

test("a commented cell's comment opens from the cell actions, not only from its small corner mark", async (t) => {
  const { snapshot, ydoc } = sheet();
  const opened: string[] = [];
  const rows = [snapshot.rows[0]!];
  const cols = [snapshot.cols[0]!];
  const comments = [{
    id: 'thread-1', block_id: cellKey(rows[0]!, cols[0]!), resolved_at: null,
    anchor: { kind: 'sheet_range', startRowId: rows[0], endRowId: rows[0], startColId: cols[0], endColId: cols[0], rowIds: rows, colIds: cols, label: 'A1' },
  }] as never;
  await mounted(t, editor(ydoc, { comments, onOpenComment: (id) => opened.push(id) }), { text: '' }, async (page) => {
    await page.press('Open comment');
    assert.deepEqual(opened, ['thread-1']);
    await page.pick('1:1');
    assert.equal(page.action('Open comment'), null, 'no comment on this cell');
  });
  ydoc.destroy();
});

test('someone who can only view gets Copy and Select range, nothing that changes the sheet', () => {
  const { snapshot } = sheet();
  const html = renderToStaticMarkup(createElement(SheetReadOnly, { snapshot, computed: evaluateSheet(snapshot), names: new Map() }));
  const start = html.indexOf('aria-label="Cell actions"');
  assert.ok(start > 0, 'the cell actions');
  // The bar holds only buttons, so its first closing </div> is its own.
  const bar = html.slice(start, html.indexOf('</div>', start));
  const labels = [...bar.matchAll(/<button[^>]*aria-label="([^"]+)"/g)].map((m) => m[1]!);
  for (const label of ['Copy', 'Select range', 'Column options']) assert.ok(labels.includes(label), `${label} in ${labels.join(', ')}`);
  for (const label of ['Edit cell', 'Cut', 'Paste', 'Clear', 'Row options']) assert.ok(!labels.includes(label), `${label} is not offered to a viewer`);
});

test('the cell actions show on touch and narrow screens', () => {
  const source = read('components/sheets/sheet-cell-actions.tsx');
  assert.match(source, /role="toolbar"/);
  assert.match(source, /className="[^"]*\bhidden\b[^"]*\bpointer-coarse:flex\b/);
  assert.match(source, /\bmax-\[721px\]:flex\b/);
});

test("a column's menu arrow keeps its own box inside the header, however narrow the column", () => {
  const { snapshot } = sheet();
  const html = renderToStaticMarkup(createElement(SheetReadOnly, { snapshot, computed: evaluateSheet(snapshot), names: new Map() }));
  const header = html.slice(html.indexOf('role="columnheader"'));
  const cell = header.slice(0, header.indexOf('</button>'));
  assert.match(cell, /<span class="min-w-0 [^"]*truncate/, 'the name gives way');
  assert.match(cell, /<button[^>]*class="[^"]*\bh-6 w-5 shrink-0\b/, 'the arrow does not');
});

/* ── Shared controls, not local ones ───────────────────────────── */

const src = new URL('../', import.meta.url);
function read(relative: string): string {
  return readFileSync(new URL(relative, src), 'utf8');
}
const tsx = (dir: string) => readdirSync(new URL(dir, src), { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.tsx') && !name.endsWith('.test.tsx'))
  .map((name) => `${dir}${name.replace(/\\/g, '/')}`);
const SCREENS = ['components/drive/', 'components/sheets/', 'app/(app)/drive/', 'app/(app)/f/'].flatMap(tsx);

test('Drive and Sheets keep to the look: no capitals eyebrows, tiny text, own shadows, raw colours or browser confirms', () => {
  assert.ok(SCREENS.length > 20, `files scanned (${SCREENS.length})`);
  const banned: Array<[string, RegExp]> = [
    ['capitals', /\buppercase\b/],
    ['text under 11px', /text-\[(?:[0-9]|10)(?:\.\d+)?px\]|text-\[0\.6(?:25)?rem\]/],
    ['a shadow of its own', /\bshadow-(?:sm|md|lg|xl|2xl)\b/],
    ['a raw colour', /['"[(]#[0-9a-fA-F]{3,8}\b/],
    ['a browser confirm or alert', /window\.(?:confirm|alert)\(/],
    ['--primary as a fill', /(?:background(?:Color)?:\s*'|\bbg-\[)var\(--(?:primary|accent)\)/],
    ['a red fill set by hand (use .deft-btn-danger)', /--danger-fill|--error\b/],
  ];
  const found = SCREENS.flatMap((file) => {
    const source = read(file);
    return banned.filter(([, pattern]) => pattern.test(source)).map(([what]) => `${file}: ${what}`);
  });
  assert.deepEqual(found, []);
});

test('every page heading on these screens is the shared page title', () => {
  const headings = SCREENS.flatMap((file) => [...read(file).matchAll(/<h1[^>]*?className="([^"]*)"/g)].map((m) => ({ file, classes: m[1]! })));
  assert.ok(headings.length >= 2, `headings found (${headings.length})`);
  for (const { file, classes } of headings) assert.match(classes, /\bdeft-page-title\b/, file);
});

test('the drive page switches views with the shared tabs, and Drive cards float', () => {
  const page = read('app/(app)/drive/[driveId]/page.tsx');
  assert.match(page, /<SegmentedTabs\b/);
  assert.doesNotMatch(page, /TabStrip/);
  const home = read('app/(app)/drive/page.tsx');
  assert.ok((home.match(/deft-soft-card/g) ?? []).length >= 2, 'the drive cards and the favourite cards');
});

test('the open file in the side menu is a raised row, marked for assistive technology too', () => {
  const file = (id: string) => ({ id, drive_id: 'd', folder_id: null, name: `${id}.txt`, size_bytes: 1, mime_type: 'text/plain', updated_at: '2026-12-01T00:00:00Z' });
  const nodes = buildDriveTree({ folders: [], documents: [], files: [file('f1'), file('f2')] as never });
  const markup = renderToStaticMarkup(createElement(TreeNodes, { nodes, depth: 0, pathname: '/f/f1' }));
  const link = (id: string) => new RegExp(`<a [^>]*href="/f/${id}"[^>]*>`).exec(markup)![0];
  for (const id of ['f1', 'f2']) assert.match(link(id), /class="deft-nav-row\b/);
  assert.match(link('f1'), /aria-current="page"/);
  assert.doesNotMatch(link('f2'), /aria-current/);
});

test('the Trash tab says 0 once both lists are in, and nothing while one loads or when a failed one would read as 0', () => {
  const files = (over: Partial<Parameters<typeof trashTabCount>[1]> = {}) => ({ count: 0, pending: false, failed: false, ...over });
  assert.equal(trashTabCount(0, files()), 0);
  assert.equal(trashTabCount(2, files({ count: 1 })), 3);
  assert.equal(trashTabCount(0, files({ count: undefined })), 0, 'files are switched off');
  assert.equal(trashTabCount(undefined, files()), undefined, 'documents still loading, or failed');
  assert.equal(trashTabCount(2, files({ count: undefined, pending: true })), undefined);
  assert.equal(trashTabCount(0, files({ count: undefined, failed: true })), undefined, 'a failed list is never counted as 0');
  assert.equal(trashTabCount(2, files({ count: undefined, failed: true })), 2);
  assert.match(read('app/(app)/drive/[driveId]/page.tsx'), /<SegmentedTabs\b[\s\S]{0,120}\bshowZero\b/);
});

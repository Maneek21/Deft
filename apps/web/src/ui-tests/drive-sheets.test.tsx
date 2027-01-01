/**
 * Drive and Sheets in the new look (170): people are circles and agents are
 * squares, a sheet's cell actions are all reachable by touch, and the screens
 * use the shared controls instead of their own.
 */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { act, createElement, useState, type ComponentProps, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import * as Y from 'yjs';
import {
  SHEET_LIMITS, SHEET_YDOC_KEYS, cellKey, createEmptySnapshot, defaultColumnMeta, evaluateSheet,
  generateColId, generateRowId, planRowSort, SheetEvaluator, snapshotToYDoc, yDocToSnapshot,
} from '@deft/sheet-schema';
import { DriveMembersPanel } from '@/components/drive/drive-members-panel';
import { DriveTable } from '@/components/drive/drive-table';
import { TreeNodes } from '@/components/drive/drive-sidebar';
import { trashTabCount } from '@/components/drive/trash-count';
import { DriveFileDeleteDialog } from '@/components/drive/drive-file-dialogs';
import { DriveFileTrashList } from '@/components/drive/drive-file-trash-list';
import { DriveTrashList } from '@/components/drive/drive-trash-list';
import { DriveUploadButton } from '@/components/drive/drive-upload';
import { SheetEditor, SheetReadOnly } from '@/components/sheets/sheet-editor';
import {
  applyCellBatchToYDoc, applyCellBatchToYDocIfUnchanged, cutCellsInYDoc, deleteColsInYDoc, deleteRowsInYDoc, LOCAL_UNDO_ORIGIN, takeCutBackInYDoc, type CutStep,
} from '@/components/sheets/use-sheet-model';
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

type Clipboard = { text: string; fail?: boolean; /** A write waits for this. */ hold?: Promise<void> };

/** React was loaded before there was a window, so its input events are not wired here: call the handlers. */
const reactProps = (element: Element) => Object.entries(element).find(([key]) => key.startsWith('__reactProps'))![1] as {
  onFocus?: () => void; onChange?: (event: unknown) => void;
};

/** Runs `body` with a browser (happy-dom) holding one mounted element. */
async function mounted(t: TestContext, element: ReactElement, clipboard: Clipboard, body: (page: {
  doc: Document;
  action: (label: string) => HTMLButtonElement | null;
  press: (label: string) => Promise<void>;
  pick: (cell: string) => Promise<void>;
  selection: () => string;
  type: (value: string) => Promise<void>;
  click: (selector: string, text?: string) => Promise<void>;
  win: Window & typeof globalThis;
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
      async writeText(text: string) { if (clipboard.fail) throw new Error('refused'); await clipboard.hold; clipboard.text = text; },
      async readText() { if (clipboard.fail) throw new Error('refused'); await clipboard.hold; return clipboard.text; },
    },
  };
  const globals: Record<string, unknown> = {
    window: win, document: win.document, HTMLElement: win.HTMLElement, navigator,
    Node: win.Node, ResizeObserver: (win as unknown as { ResizeObserver: unknown }).ResizeObserver,
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis) as unknown as Record<string, PropertyDescriptor | undefined>;
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const root = createRoot(win.document.body.appendChild(win.document.createElement('div')));
  const dom = win.document as unknown as Document;
  const bar = () => dom.querySelector('[role="group"][aria-label="Cell actions"]');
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
      type: async (value) => {
        const input = dom.querySelector<HTMLInputElement>('[data-sheet-formula-input]')!;
        await act(async () => { input.focus(); reactProps(input).onFocus!(); });
        await act(async () => reactProps(input).onChange!({ target: { value } }));
      },
      click: (selector, text) => act(async () => {
        const target = [...dom.querySelectorAll<HTMLElement>(selector)].find((el) => !text || (el.textContent ?? '').includes(text));
        assert.ok(target, `${selector} ${text ?? ''}`);
        target.click();
      }),
      win,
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

test('a saved cell does not calculate the whole sheet again', async (t) => {
  const { ydoc, at } = sheet();
  await mounted(t, editor(ydoc), { text: '9' }, async (page) => {
    const whole = t.mock.method(SheetEvaluator.prototype, 'evaluateAll');
    await page.pick('1:0');
    await page.press('Paste');
    assert.equal(at(1, 0), 9);
    assert.equal(page.doc.querySelector('[data-cell="1:0"]')?.textContent, '9');
    await page.press('Clear');
    assert.equal(at(1, 0), null);
    assert.equal(page.doc.querySelector('[data-cell="1:0"]')?.textContent, '');
    assert.equal(whole.mock.callCount(), 0);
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

test('"Edit cell" puts the cursor in the formula bar, "Column menu" and "Row menu" open their menus', async (t) => {
  const { ydoc } = sheet();
  await mounted(t, editor(ydoc), { text: '' }, async (page) => {
    await page.press('Edit cell');
    assert.equal(page.doc.activeElement, page.doc.querySelector('[data-sheet-formula-input]'));
    await page.press('Column menu');
    assert.ok(page.doc.querySelector('[role="dialog"][aria-label$="options"]'), 'the column menu');
    await page.press('Row menu');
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
  for (const label of ['Copy', 'Select range', 'Select all', 'Column menu']) assert.ok(labels.includes(label), `${label} in ${labels.join(', ')}`);
  for (const label of ['Edit cell', 'Cut', 'Paste', 'Clear', 'Row menu']) assert.ok(!labels.includes(label), `${label} is not offered to a viewer`);
});

test('the cell actions show on touch and narrow screens', () => {
  const source = read('components/sheets/sheet-cell-actions.tsx');
  assert.match(source, /role="group"/);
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

test('the Trash tab says 0 once both lists are in, and nothing while one loads or after one failed', () => {
  const files = (over: Partial<Parameters<typeof trashTabCount>[1]> = {}) => ({ count: 0, pending: false, failed: false, ...over });
  assert.equal(trashTabCount(0, files()), 0);
  assert.equal(trashTabCount(2, files({ count: 1 })), 3);
  assert.equal(trashTabCount(0, files({ count: undefined })), 0, 'files are switched off');
  assert.equal(trashTabCount(undefined, files()), undefined, 'documents still loading, or failed');
  assert.equal(trashTabCount(2, files({ count: undefined, pending: true })), undefined);
  assert.equal(trashTabCount(0, files({ count: undefined, failed: true })), undefined, 'a failed list is never counted as 0');
  assert.equal(trashTabCount(2, files({ count: undefined, failed: true })), undefined, 'no total without the files');
  assert.match(read('app/(app)/drive/[driveId]/page.tsx'), /<SegmentedTabs\b[\s\S]{0,120}\bshowZero\b/);
});

/* ── Fix round 1 ───────────────────────────────────────────────── */

test('a row or column menu opened while a cell is being edited keeps the edit first, in its own cell', async (t) => {
  for (const opener of ['Row menu', 'Column menu', 'gutter']) {
    const { ydoc, at } = sheet();
    await mounted(t, editor(ydoc), { text: '' }, async (page) => {
      await page.type('Coffee');
      if (opener === 'gutter') await page.click('[aria-label="Row 1 actions"]');
      else await page.press(opener);
      assert.equal(at(0, 0), 'Coffee', `${opener} commits the edit`);
      if (opener !== 'Column menu') {
        await page.click('[role="menuitem"]', 'Insert row above');
        assert.equal(at(0, 0), 'Coffee', 'the text stays in the row it was typed in');
      }
    });
    ydoc.destroy();
  }
});

test('"Select range" ends with Copy, Cut, Paste, Clear and Select all, so the next tap moves and Paste lands there', async (t) => {
  for (const ending of ['Copy', 'Cut', 'Paste', 'Clear', 'Select all']) {
    const { ydoc, at } = sheet();
    const clipboard: Clipboard = { text: 'x' };
    await mounted(t, editor(ydoc), clipboard, async (page) => {
      await page.press('Select range');
      await page.pick('0:1');
      await page.press(ending);
      assert.equal(page.action('Select range')!.getAttribute('aria-pressed'), 'false', `after ${ending}`);
      await page.pick('2:0');
      assert.equal(page.selection(), 'A3', `after ${ending}`);
      if (ending === 'Copy') {
        await page.press('Paste');
        assert.deepEqual([at(2, 0), at(2, 1), at(0, 0)], ['Tea', 4, 'Tea']);
      }
    });
    ydoc.destroy();
  }
});

test('"Select range" does not count while its bar is hidden', async (t) => {
  const { ydoc } = sheet();
  await mounted(t, editor(ydoc), { text: '' }, async (page) => {
    await page.press('Select range');
    page.doc.querySelector<HTMLElement>('[role="group"][aria-label="Cell actions"]')!.style.display = 'none';
    await page.pick('1:1');
    assert.equal(page.selection(), 'B2');
  });
  ydoc.destroy();
});

test('Cut removes only what it copied: a cell that changed meanwhile stays, and it says so', async (t) => {
  const { snapshot, ydoc, at } = sheet();
  let release = () => {};
  const clipboard: Clipboard = { text: '', hold: new Promise<void>((done) => { release = done; }) };
  await mounted(t, editor(ydoc), clipboard, async (page) => {
    await page.press('Cut');
    await act(async () => { applyCellBatchToYDoc(ydoc, { [cellKey(snapshot.rows[0]!, snapshot.cols[0]!)]: 'Theirs' }, 'remote'); });
    await act(async () => { release(); });
    assert.equal(at(0, 0), 'Theirs');
    assert.match(page.doc.body.textContent ?? '', /changed while/);
  });
  ydoc.destroy();
});

test('Cut clears the cells it copied, also when another cell is chosen before the clipboard answers', async (t) => {
  const { ydoc, at } = sheet();
  let release = () => {};
  const clipboard: Clipboard = { text: '', hold: new Promise<void>((done) => { release = done; }) };
  await mounted(t, editor(ydoc), clipboard, async (page) => {
    await page.press('Cut');
    await page.pick('0:1');
    await act(async () => { release(); });
    assert.deepEqual([at(0, 0), at(0, 1)], [null, 4]);
  });
  ydoc.destroy();
});

test('a formula that shows nothing can be cut and pasted back; an empty clipboard says so and changes nothing', async (t) => {
  const { snapshot, ydoc, at } = sheet();
  applyCellBatchToYDoc(ydoc, { [cellKey(snapshot.rows[2]!, snapshot.cols[0]!)]: '=""' }, 'seed');
  const clipboard: Clipboard = { text: '' };
  await mounted(t, editor(ydoc), clipboard, async (page) => {
    await page.press('Paste');
    assert.equal(at(0, 0), 'Tea', 'nothing was copied, nothing changes');
    assert.match(page.doc.querySelector('[data-sheet-flash]')?.textContent ?? '', /clipboard is empty/);
    await page.pick('2:0');
    await page.press('Cut');
    assert.equal(at(2, 0), null);
    await page.pick('3:0');
    await page.press('Paste');
    assert.equal(at(3, 0), '=""');
  });
  ydoc.destroy();
});

test('Copy says it copied', async (t) => {
  const { ydoc } = sheet();
  await mounted(t, editor(ydoc), { text: '' }, async (page) => {
    await page.press('Copy');
    const flash = page.doc.querySelector('[data-sheet-flash]');
    assert.equal(flash?.getAttribute('role'), 'status');
    assert.match(flash?.textContent ?? '', /^Copied/);
  });
  ydoc.destroy();
});

test('"Select all" takes every visible cell; a checkbox cell is ticked and unticked from the bar', async (t) => {
  const { snapshot, ydoc } = sheet();
  ydoc.destroy();
  snapshot.colMeta[snapshot.cols[2]!] = { ...snapshot.colMeta[snapshot.cols[2]!]!, name: 'Done', type: 'checkbox', width: 120 };
  const doc = snapshotToYDoc(snapshot);
  const value = () => yDocToSnapshot(doc).cells[cellKey(snapshot.rows[0]!, snapshot.cols[2]!)];
  await mounted(t, editor(doc), { text: '' }, async (page) => {
    await page.press('Select all');
    assert.equal(page.selection(), 'A1:C4');
    await page.pick('0:2');
    assert.equal(page.action('Edit cell'), null, 'a checkbox has nothing to type');
    await page.press('Tick cell');
    assert.equal(value(), true);
    await page.press('Untick cell');
    assert.equal(value(), false);
  });
  doc.destroy();
});

test('with no cell there is nothing to act on', async (t) => {
  // As a sheet is before its rows arrive: there is a sheet, and no cell in it.
  const { ydoc } = sheet();
  ydoc.getArray(SHEET_YDOC_KEYS.rows).delete(0, 4);
  await mounted(t, editor(ydoc), { text: '' }, async (page) => {
    for (const label of ['Edit cell', 'Copy', 'Cut', 'Paste', 'Clear', 'Select range', 'Select all', 'Column menu', 'Row menu']) {
      assert.equal(page.action(label)?.disabled, true, label);
    }
  });
  ydoc.destroy();
});

test('the row menu is the shared menu: Escape closes it, and the row is deleted from it', async (t) => {
  const { ydoc, at } = sheet();
  await mounted(t, editor(ydoc), { text: '' }, async (page) => {
    await page.press('Row menu');
    assert.equal(page.action('Row menu')!.getAttribute('aria-haspopup'), 'menu');
    const item = () => [...page.doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent === 'Delete row 1');
    assert.ok(item()?.classList.contains('deft-menu-item'));
    await act(async () => { page.doc.dispatchEvent(new page.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as unknown as Event); });
    assert.equal(item(), undefined, 'Escape closes it');
    await page.press('Row menu');
    await page.click('[role="menuitem"]', 'Delete row 1');
    assert.equal(at(0, 0), null);
  });
  ydoc.destroy();
  assert.match(read('components/sheets/sheet-grid.tsx'), /<AppMenu\b/);
});

test('the cell actions fade at the right while there is more that way, and not at the end', async (t) => {
  const { ydoc } = sheet();
  await mounted(t, editor(ydoc), { text: '' }, async (page) => {
    const bar = page.doc.querySelector<HTMLElement>('[role="group"][aria-label="Cell actions"]')!;
    const scrolledTo = async (left: number) => {
      Object.defineProperty(bar, 'scrollWidth', { configurable: true, value: 1500 });
      Object.defineProperty(bar, 'scrollLeft', { configurable: true, value: left });
      await act(async () => { bar.dispatchEvent(new page.win.Event('scroll') as unknown as Event); });
      return bar.style.maskImage || bar.style.getPropertyValue('mask-image');
    };
    assert.match(await scrolledTo(0), /linear-gradient/);
    assert.equal(await scrolledTo(1500 - 1024), '');
  });
  ydoc.destroy();
});

test("the sheet's bar: one height, and every button keeps its name on a phone", async (t) => {
  const { ydoc } = sheet();
  await mounted(t, editor(ydoc, { canComment: true, onComment: () => {} }), { text: '' }, async (page) => {
    assert.ok(page.doc.querySelector('button[aria-label="Freeze row 1"], button[aria-label="Row 1 frozen"]'), 'the freeze button');
    assert.ok(page.doc.querySelector('button[aria-label="Comment"]'), 'the comment button');
    await page.press('Column menu');
    assert.ok(page.doc.querySelector('select[aria-label="Filter condition"]'), 'the filter choice');
    assert.equal(page.doc.querySelector<HTMLElement>('select[aria-label="Column type"]')!.style.minHeight, '32px');
  });
  ydoc.destroy();
  assert.doesNotMatch(read('components/sheets/sheet-toolbar.tsx'), /deft-btn-sm/);
});

test('"Trash is empty" only when the documents and the files are both known to be empty', () => {
  const list = (files?: 'empty' | 'pending' | 'other') => renderToStaticMarkup(createElement(DriveTrashList, {
    items: [], files, error: false, busy: false, onRetry: () => {}, onRestore: () => {},
  }));
  assert.match(list(), /Trash is empty/);
  assert.match(list('empty'), /Trash is empty/);
  assert.doesNotMatch(list('other'), /Trash is empty/);
  assert.doesNotMatch(list('pending'), /Trash is empty/);
  assert.match(list('pending'), /aria-busy="true"/);
});

test('on the drive page the arrows only move the focus: a tab opens when it is pressed', () => {
  // Opening is a navigation, and leaving Members drops a person picked but not yet added.
  assert.match(read('app/(app)/drive/[driveId]/page.tsx'), /<SegmentedTabs\b[\s\S]{0,200}\bactivation="manual"/);
});

test('both page titles leave room below the letters that hang', () => {
  for (const file of ['app/(app)/drive/[driveId]/page.tsx', 'components/drive/drive-file-page.tsx']) {
    const heading = /<h1[^>]*?className="([^"]*)"/.exec(read(file))![1]!;
    for (const name of ['pb-1', '-mb-1', 'pr-0.5']) assert.ok(heading.split(' ').includes(name), `${file}: ${name} in ${heading}`);
  }
});

test("the drive's row of actions wraps on a narrow phone, and Upload has its own icon", () => {
  const page = read('app/(app)/drive/[driveId]/page.tsx');
  const row = /\{canEdit && \(\s*<div className="([^"]*)"/.exec(page)![1]!.split(' ');
  for (const name of ['flex-wrap', 'gap-1', 'md:gap-2']) assert.ok(row.includes(name), `${name} in ${row.join(' ')}`);
  assert.ok(!row.includes('shrink-0'));
  assert.match(renderToStaticMarkup(createElement(DriveUploadButton, { onFiles: () => {} })), /lucide-file-up/);
});

test('the small parts: touch targets, busy buttons, progress marks, plain lines, air and loading rows', () => {
  assert.equal(read('components/drive/new-drive-dialog.tsx').match(/name="drive-access"/g)?.length, 2, 'one radio group');
  assert.equal(read('components/drive/new-drive-dialog.tsx').match(/<label className="[^"]*pointer-coarse:min-h-11/g)?.length, 2);
  assert.match(read('components/drive/new-drive-dialog.tsx'), /aria-busy=\{busy\}/);
  assert.match(read('components/sheets/sheet-editor.tsx'), /<label className="[^"]*pointer-coarse:min-h-11/);
  for (const file of ['components/drive/drive-upload.tsx', 'components/drive/drive-file-page.tsx']) {
    assert.match(read(file), /%`, background: 'var\(--primary-container\)'/, file);
  }
  assert.doesNotMatch(read('components/drive/drives-without-manager.tsx'), /deft-soft-card/);
  assert.match(read('components/drive/drive-table.tsx'), /grid h-10 [^`]*pointer-coarse:h-\[44px\]/);
  assert.match(read('app/(app)/drive/page.tsx'), /flex flex-col gap-6 px-4 pb-8 pt-2/);
  assert.match(read('components/drive/drive-sidebar.tsx'), /pathname === '\/drive\/favorites' \? undefined : \{ color: 'var\(--warning\)' \}/);
});

test("the delete question's Cancel has an edge, and New folder and Upload take the row's one button form", () => {
  assert.match(read('components/drive/drive-table.tsx'), /onClick=\{onClose\} disabled=\{busy\} className="deft-btn deft-btn-secondary">Cancel</);
  const page = read('app/(app)/drive/[driveId]/page.tsx');
  assert.match(page, /<button\b[^<]*\baria-label="New folder"[^<]*\bclassName="deft-btn deft-btn-secondary deft-control-md px-3"/);
  assert.match(renderToStaticMarkup(createElement(DriveUploadButton, { onFiles: () => {} })), /class="deft-btn deft-btn-secondary deft-control-md px-3"/);
});

test("Drive home's row lines are inside their rows, so a tap on the last pixel still opens the row", () => {
  const source = read('components/drive/drive-home-list.tsx');
  const row = /<tr key=\{[^>]*?className="([^"]*)"/.exec(source)![1]!;
  assert.doesNotMatch(row, /(^| )(last:)?border-b/, row);
  assert.match(source, /before:pointer-events-none before:absolute before:inset-x-0 before:bottom-0 before:h-px before:bg-\[var\(--ghost-border\)\]/);
});

test('every choice dot and tick in Drive and Sheets is the highlight colour', () => {
  for (const file of ['components/drive/new-drive-dialog.tsx', 'components/sheets/sheet-editor.tsx', 'components/sheets/sheet-grid.tsx']) {
    const inputs = [...read(file).matchAll(/<input\b(?:[^>]|=>)*?type="(?:radio|checkbox)"(?:[^>]|=>)*?\/>/g)];
    assert.ok(inputs.length > 0, file);
    for (const [input] of inputs) assert.match(input, /accent-\[var\(--accent-fill\)\]/, `${file}: ${input}`);
  }
});

test("a long drive name takes two lines at every width", () => {
  const heading = /<h1[^>]*?className="([^"]*)"/.exec(read('app/(app)/drive/[driveId]/page.tsx'))![1]!.split(' ');
  assert.ok(heading.includes('line-clamp-2'), heading.join(' '));
  assert.ok(!heading.includes('md:truncate') && !heading.includes('md:block'), heading.join(' '));
});

test("on a phone a trashed file's two buttons go on their own line under its name", () => {
  const list = (canDeleteForever: boolean) => renderToStaticMarkup(createElement(DriveFileTrashList, {
    items: [{ id: 'f1', name: 'scan-of-the-signed-agreement.pdf', size_bytes: 10, mime_type: 'application/pdf', deleted_at: null } as never],
    error: false, busy: false, canDeleteForever, onRetry: () => {}, onRestore: () => {}, onDeleteForever: () => {},
  }));
  assert.match(list(true), /class="flex shrink-0 gap-2 max-md:basis-full max-md:pb-1 max-md:pl-8"/);
  assert.doesNotMatch(list(false), /max-md:basis-full/, 'one button stays beside the name');
});

test("on a phone the drive's actions are one flowing row of equal buttons", () => {
  const row = /\{canEdit && \(\s*<div className="([^"]*)"/.exec(read('app/(app)/drive/[driveId]/page.tsx'))![1]!.split(' ');
  for (const name of [
    // The create menu's two wrappers step aside, so its buttons flow with New folder and Upload.
    'max-xl:[&>div]:contents', 'max-xl:[&>div>div]:contents', 'max-xl:[&>div>p]:basis-full',
    "max-md:[&_[aria-label='New_spreadsheet']>span]:hidden",
  ]) assert.ok(row.includes(name), `${name} in ${row.join(' ')}`);
});

test('on a tablet, beside the menu, a drive keeps its name on its own row and its list in two lines', () => {
  const page = read('app/(app)/drive/[driveId]/page.tsx');
  const header = /<header className="([^"]*)"/.exec(page)![1]!.split(' ');
  // Five buttons beside the name need a desktop's width.
  assert.ok(header.includes('xl:grid-cols-[auto_minmax(0,1fr)_auto]'), header.join(' '));
  assert.ok(!header.some((name) => /^(md|lg):grid-cols/.test(name)), header.join(' '));
  // The list's two fixed columns and the menu that stands in for their headings change at one width.
  const table = read('components/drive/drive-table.tsx');
  assert.match(table, /lg:grid-cols-\[minmax\(0,1fr\)_150px_190px_40px\]/);
  for (const file of [table, read('components/drive/drive-home-list.tsx')]) assert.doesNotMatch(file, /(?<![\w-])(?:max-)?md:/);
  assert.match(page, /<div className="lg:hidden">\s*<MenuSelect ariaLabel="Sort" value=\{sort\}/);
  assert.match(page, /value: 'name-desc', label: 'Name, Z to A'/, 'the menu offers every order the headings offer');
  // A file's name shares its row with the buttons from the same width.
  assert.match(read('components/drive/drive-file-page.tsx'), /<header className="[^"]*\bflex-col\b[^"]* lg:flex-row /);
});

/* ── Two people in one sheet ───────────────────────────────────── */

/** Opens the chosen cell's editor in the formula bar, typing nothing. */
async function openUntouched(doc: Document) {
  const input = doc.querySelector<HTMLInputElement>('[data-sheet-formula-input]')!;
  await act(async () => { input.focus(); reactProps(input).onFocus!(); });
}

/** Another person, in the same sheet. */
function theirs(ydoc: ReturnType<typeof sheet>['ydoc']) {
  return {
    write: (row: string, col: string, value: string) => act(async () => { applyCellBatchToYDoc(ydoc, { [cellKey(row, col)]: value }, 'remote'); }),
    insertRowAt: (index: number) => act(async () => { ydoc.transact(() => ydoc.getArray<string>(SHEET_YDOC_KEYS.rows).insert(index, [generateRowId(new Set())]), 'remote'); }),
    deleteRow: (index: number) => act(async () => { ydoc.transact(() => ydoc.getArray<string>(SHEET_YDOC_KEYS.rows).delete(index, 1), 'remote'); }),
  };
}

test("an open edit nobody touched never writes its old text over another person's change", async (t) => {
  for (const opener of ['Row menu', 'Column menu']) {
    const { snapshot, ydoc, at } = sheet();
    await mounted(t, editor(ydoc), { text: '' }, async (page) => {
      await openUntouched(page.doc);
      await theirs(ydoc).write(snapshot.rows[0]!, snapshot.cols[0]!, 'Coffee');
      await page.press(opener);
      assert.equal(at(0, 0), 'Coffee', opener);
      assert.doesNotMatch(page.doc.body.textContent ?? '', /was not saved/, 'nothing was typed, so there is nothing to say');
    });
    ydoc.destroy();
  }
});

test('typed text goes to the cell it was typed in, and is not saved over a change or into another row', async (t) => {
  for (const change of ['changed', 'inserted above', 'deleted']) {
    const { snapshot, ydoc } = sheet();
    const value = (row: number) => yDocToSnapshot(ydoc).cells[cellKey(snapshot.rows[row]!, snapshot.cols[0]!)] ?? null;
    await mounted(t, editor(ydoc), { text: '' }, async (page) => {
      await page.type('Mine');
      if (change === 'changed') await theirs(ydoc).write(snapshot.rows[0]!, snapshot.cols[0]!, 'Theirs');
      else if (change === 'inserted above') await theirs(ydoc).insertRowAt(0);
      else await theirs(ydoc).deleteRow(0);
      await page.press('Column menu');
      const said = page.doc.body.textContent ?? '';
      if (change === 'inserted above') {
        assert.equal(value(0), 'Mine');
        assert.equal(Object.values(yDocToSnapshot(ydoc).cells).filter((v) => v === 'Mine').length, 1);
      } else {
        assert.ok(!Object.values(yDocToSnapshot(ydoc).cells).includes('Mine'), `${change}: nothing is written`);
        if (change === 'changed') assert.equal(value(0), 'Theirs');
        assert.match(said, /was not saved.*Mine/, `${change}: it says so, with the text`);
      }
    });
    ydoc.destroy();
  }
});

test('Cut compares and clears against the sheet as it is, not as it was last drawn', async (t) => {
  const { snapshot, ydoc, at } = sheet();
  let release = () => {};
  const clipboard: Clipboard = { text: '', hold: new Promise<void>((done) => { release = done; }) };
  await mounted(t, editor(ydoc), clipboard, async (page) => {
    await page.press('Cut');
    // The change arrives and the clipboard answers before anything is drawn again.
    await act(async () => {
      applyCellBatchToYDoc(ydoc, { [cellKey(snapshot.rows[0]!, snapshot.cols[0]!)]: 'Theirs' }, 'remote');
      release();
      for (let i = 0; i < 20; i += 1) await null;
    });
    assert.equal(at(0, 0), 'Theirs');
    assert.match(page.doc.body.textContent ?? '', /changed while/);
  });
  ydoc.destroy();
});

test("the keyboard's Cut does as the button does: a cell that changed meanwhile stays, and it says so", async (t) => {
  const { snapshot, ydoc, at } = sheet();
  await mounted(t, editor(ydoc), { text: '' }, async (page) => {
    const grid = () => reactProps(page.doc.querySelector('[role="grid"]')!) as unknown as { onCut: (e: unknown) => void };
    const copied: Record<string, string> = {};
    const event = { preventDefault() {}, clipboardData: { setData: (type: string, value: string) => { copied[type] = value; } } };
    // The change arrives and Ctrl+X is pressed before anything is drawn again.
    await act(async () => {
      applyCellBatchToYDoc(ydoc, { [cellKey(snapshot.rows[0]!, snapshot.cols[0]!)]: 'Theirs' }, 'remote');
      grid().onCut(event);
    });
    assert.equal(copied['text/plain'], 'Tea');
    assert.equal(at(0, 0), 'Theirs');
    assert.match(page.doc.body.textContent ?? '', /changed while/);
    // With nothing changed it takes what it copied.
    await act(async () => grid().onCut(event));
    assert.equal(copied['text/plain'], 'Theirs');
    assert.equal(at(0, 0), null);
  });
  ydoc.destroy();
});

test('the row menu stays with its row when another row is inserted above, and closes when its row goes', async (t) => {
  const { snapshot, ydoc } = sheet();
  const teaRow = () => yDocToSnapshot(ydoc).rows.includes(snapshot.rows[0]!);
  await mounted(t, editor(ydoc), { text: '' }, async (page) => {
    await page.press('Row menu');
    await theirs(ydoc).insertRowAt(0);
    await page.click('[role="menuitem"]', 'Delete row 2');
    assert.equal(teaRow(), false, 'the row the menu was opened on');
    assert.equal(yDocToSnapshot(ydoc).rows.length, 4);
    // Select the first row explicitly. The earlier insertion moved the selection down with Tea.
    await page.pick('0:0');
    await page.press('Row menu');
    assert.ok(page.doc.querySelector('[role="menu"]'));
    const first = yDocToSnapshot(ydoc).rows[0]!;
    await theirs(ydoc).deleteRow(0);
    assert.ok(!yDocToSnapshot(ydoc).rows.includes(first));
    assert.equal(page.doc.querySelectorAll('[role="menu"]').length, 0, 'no menu for a row that is gone');
  });
  ydoc.destroy();
});

test('Paste after the clipboard was emptied or given a picture never writes the old formula that showed nothing', async (t) => {
  const { snapshot, ydoc, at } = sheet();
  applyCellBatchToYDoc(ydoc, { [cellKey(snapshot.rows[2]!, snapshot.cols[0]!)]: '=""' }, 'seed');
  const clipboard: Clipboard = { text: '' };
  await mounted(t, editor(ydoc), clipboard, async (page) => {
    await page.pick('2:0');
    await page.press('Copy');
    // A picture, or nothing at all, reads as no text.
    clipboard.text = '';
    await page.pick('0:0');
    await page.press('Paste');
    assert.equal(at(0, 0), 'Tea');
    assert.match(page.doc.querySelector('[data-sheet-flash]')?.textContent ?? '', /clipboard is empty/);
    await page.pick('2:0');
    await page.press('Copy');
    await page.pick('3:0');
    await page.press('Paste');
    assert.equal(at(3, 0), '=""', 'its own copy still pastes');
  });
  ydoc.destroy();
});

test('Delete and Backspace end "Select range" like Clear does', async (t) => {
  for (const key of ['Delete', 'Backspace']) {
    const { ydoc, at } = sheet();
    await mounted(t, editor(ydoc), { text: '' }, async (page) => {
      await page.press('Select range');
      await page.pick('1:1');
      const grid = page.doc.querySelector('[role="grid"]')!;
      await act(async () => (reactProps(grid) as unknown as { onKeyDown: (e: unknown) => void })
        .onKeyDown({ key, preventDefault() {}, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }));
      assert.equal(at(0, 0), null, `${key} clears`);
      assert.equal(page.action('Select range')!.getAttribute('aria-pressed'), 'false', key);
      await page.pick('2:2');
      assert.equal(page.selection(), 'C3', key);
    });
    ydoc.destroy();
  }
});

test('the "Delete forever" question names the file, and a trashed name wraps on a phone', async (t) => {
  const { ydoc } = sheet();
  const dialog = createElement(DriveFileDeleteDialog, { forever: true, name: 'invoice-2026-097.txt', busy: false, onConfirm: () => {}, onClose: () => {} });
  await mounted(t, dialog, { text: '' }, async (page) => {
    assert.match(page.doc.body.textContent ?? '', /invoice-2026-097\.txt/);
  });
  ydoc.destroy();
  assert.match(read('app/(app)/drive/[driveId]/page.tsx'), /<DriveFileDeleteDialog forever name=\{/);
  const html = renderToStaticMarkup(createElement(DriveFileTrashList, {
    items: [{ id: 'f1', name: 'invoice-2026-097.txt', size_bytes: 10, mime_type: 'text/plain', deleted_at: null } as never],
    error: false, busy: false, canDeleteForever: true, onRetry: () => {}, onRestore: () => {}, onDeleteForever: () => {},
  }));
  assert.equal(html.match(/truncate [^"]*max-md:whitespace-normal/g)?.length, 2, 'the name and the line under it');
  for (const [file, start] of [['components/drive/drive-file-dialogs.tsx', 'function DriveFileDeleteDialog'], ['components/drive/drive-table.tsx', 'function DeleteDocumentDialog']] as const) {
    const source = read(file);
    assert.match(source.slice(source.indexOf(start)), /className="deft-btn deft-btn-secondary">Cancel</, `${file}: a confirm's Cancel has an edge`);
  }
});

test('in "Select range" a press on a tick box ends the range there and leaves the value', async (t) => {
  const { snapshot, ydoc } = sheet();
  ydoc.destroy();
  snapshot.colMeta[snapshot.cols[2]!] = { ...snapshot.colMeta[snapshot.cols[2]!]!, name: 'Done', type: 'checkbox', width: 120 };
  const doc = snapshotToYDoc(snapshot);
  await mounted(t, editor(doc), { text: '' }, async (page) => {
    const box = () => page.doc.querySelector<HTMLInputElement>('[data-cell="1:2"] input[type="checkbox"]')!;
    assert.ok(!box().classList.contains('pointer-events-none'), 'the box is pressable as ever');
    await page.press('Select range');
    // The press goes through the box to its cell.
    assert.ok(box().classList.contains('pointer-events-none'), 'the box lets the press through');
    await page.pick('1:2');
    assert.equal(page.selection(), 'A1:C2');
    assert.equal(yDocToSnapshot(doc).cells[cellKey(snapshot.rows[1]!, snapshot.cols[2]!)], undefined, 'the value stays');
  });
  doc.destroy();
});

test('the "was not saved" line holds a long text without running off the screen', async (t) => {
  const { snapshot, ydoc } = sheet();
  await mounted(t, editor(ydoc), { text: '' }, async (page) => {
    await page.type('x'.repeat(600));
    await theirs(ydoc).write(snapshot.rows[0]!, snapshot.cols[0]!, 'Theirs');
    await page.press('Column menu');
    const line = [...page.doc.querySelectorAll<HTMLElement>('[role="alert"] span')].find((el) => /was not saved/.test(el.textContent ?? ''))!;
    for (const name of ['min-w-0', '[overflow-wrap:anywhere]', 'max-h-24', 'overflow-y-auto']) {
      assert.ok(line.classList.contains(name), `${name} in ${line.className}`);
    }
  });
  ydoc.destroy();
});

test('a sheet over the filled-cell limit still takes a change to a cell it has, and still sees a change made meanwhile', () => {
  const snapshot = createEmptySnapshot(2001, 20);
  const ydoc = snapshotToYDoc(snapshot);
  // Two people adding at once can pass the limit; nothing but the named cells is read.
  const cells = ydoc.getMap<string>(SHEET_YDOC_KEYS.cells);
  ydoc.transact(() => { for (const row of snapshot.rows) for (const col of snapshot.cols) cells.set(cellKey(row, col), 'x'); });
  const key = cellKey(snapshot.rows[0]!, snapshot.cols[0]!);
  assert.deepEqual(applyCellBatchToYDocIfUnchanged(ydoc, { [key]: 'Mine' }, { [key]: 'x' }), { ok: true });
  assert.equal(cells.get(key), 'Mine');
  assert.deepEqual(applyCellBatchToYDocIfUnchanged(ydoc, { [key]: 'Late' }, { [key]: 'x' }), { ok: false, changed: true });
  assert.equal(cells.get(key), 'Mine');
  ydoc.destroy();
});

test('"Edit cell" is off while a cell is being edited', async (t) => {
  const { ydoc } = sheet();
  await mounted(t, editor(ydoc), { text: '' }, async (page) => {
    assert.equal(page.action('Edit cell')!.disabled, false);
    await openUntouched(page.doc);
    assert.equal(page.action('Edit cell')!.disabled, true);
  });
  ydoc.destroy();
});

// The other tab has its own Y.Doc. Only changes arriving over the wire reach the mounted grid.
function sharedSheet(t: TestContext) {
  const snap = createEmptySnapshot(5, 4);
  const id = (r: number, c: number) => cellKey(snap.rows[r]!, snap.cols[c]!);
  snap.rows.forEach((_, r) => snap.cols.forEach((_, c) => { snap.cells[id(r, c)] = `R${r}C${c}`; }));
  const doc = snapshotToYDoc(snap);
  const peer = new Y.Doc();
  t.after(() => { peer.destroy(); doc.destroy(); });
  const rows = peer.getArray<string>(SHEET_YDOC_KEYS.rows);
  const cols = peer.getArray<string>(SHEET_YDOC_KEYS.cols);
  const insert = (axis: Y.Array<string>, index: number) => {
    const next = axis === rows ? generateRowId() : generateColId();
    axis.insert(index, [next]);
    if (axis === cols) peer.getMap(SHEET_YDOC_KEYS.colMeta).set(next, defaultColumnMeta(index));
    for (const other of (axis === rows ? cols : rows).toArray()) {
      peer.getMap(SHEET_YDOC_KEYS.cells).set(axis === rows ? cellKey(next, other) : cellKey(other, next), 'New');
    }
  };
  const remove = (axis: Y.Array<string>, index: number) => {
    const del = axis === rows ? deleteRowsInYDoc : deleteColsInYDoc;
    assert.ok(del(peer, [axis.get(index)]).ok);
  };
  const move = (axis: Y.Array<string>, from: number, to: number) => {
    const value = axis.get(from);
    axis.delete(from, 1);
    axis.insert(to, [value]);
  };
  const change = (edit: () => void, beforeDraw?: () => void) => act(async () => {
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(peer)));
    peer.transact(edit);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)));
    beforeDraw?.();
  });
  const cells = () => yDocToSnapshot(doc).cells;
  return { doc, peer, rows, cols, id, cells, change, insert, remove, move };
}

type SheetPage = Parameters<Parameters<typeof mounted>[3]>[0];

function keys(page: SheetPage) {
  const grid = page.doc.querySelector<HTMLElement>('[role="grid"]')!;
  const active = () => grid.querySelector<HTMLElement>('[role="gridcell"][tabindex="0"]')!;
  const key = (value: string, options: KeyboardEventInit = {}) => act(async () => {
    const target = grid.querySelector('input[type="text"]') ?? active() ?? grid;
    target.dispatchEvent(new page.win.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: value, ...options }));
  });
  const dispatchClipboard = (type: 'paste' | 'cut' | 'copy', text = '') => {
    const data = new page.win.DataTransfer();
    data.setData('text/plain', text);
    const event = new page.win.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: data });
    active().dispatchEvent(event);
    return data.getData('text/plain');
  };
  const clipboard = async (...args: Parameters<typeof dispatchClipboard>) => {
    let result = '';
    await act(async () => { result = dispatchClipboard(...args); });
    return result;
  };
  return { key, clipboard, active, dispatchClipboard };
}

test('shared sheet: Delete and Backspace follow a row through inserts, undo and redo', async (t) => {
  const { doc, rows, id, cells, change, insert, remove } = sharedSheet(t);
  await mounted(t, editor(doc), { text: '' }, async (page) => {
    const { key } = keys(page);
    await page.pick('2:1');
    await change(() => insert(rows, 1));
    const before = cells();
    await key('Delete');
    assert.equal(cells()[id(2, 1)], undefined);
    await change(() => insert(rows, 1));
    await key('z', { ctrlKey: true });
    assert.equal(cells()[id(2, 1)], before[id(2, 1)]);
    await change(() => remove(rows, 1));
    await key('y', { ctrlKey: true });
    const expected = { ...before };
    delete expected[id(2, 1)];
    assert.deepEqual(cells(), expected);
    await key('z', { ctrlKey: true });
    await change(() => remove(rows, 1));
    await key('Backspace');
    assert.equal(cells()[id(2, 1)], undefined);
    assert.equal(cells()[id(3, 1)], 'R3C1');

    // Crossing the frozen header remounts the cell. The next key must still reach the grid.
    await page.pick('0:1');
    await change(() => insert(rows, 0));
    assert.equal(page.doc.activeElement?.getAttribute('data-cell'), '1:1');
    await act(async () => {
      page.doc.activeElement!.dispatchEvent(new page.win.KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    });
    assert.equal(cells()[id(0, 1)], undefined);
  });
});

test('shared sheet: typing and an open editor follow a moved column and a permanent sort', async (t) => {
  const { doc, peer, rows, cols, id, cells, change, move } = sharedSheet(t);
  await mounted(t, editor(doc), { text: '' }, async (page) => {
    const { key, active } = keys(page);
    await page.pick('1:2');
    await change(() => move(cols, 2, 1));
    await key('x');
    await change(() => {
      const snapshot = yDocToSnapshot(peer);
      const plan = planRowSort({ snapshot, values: evaluateSheet(snapshot).values, colId: cols.get(0), direction: 'desc', pinnedCount: 1 });
      rows.delete(0, rows.length);
      rows.push(plan.rows);
    });
    assert.equal(active().dataset.cell, '4:1');
    assert.equal(active().querySelector('input')?.value, 'x');
    const before = cells();
    await key('Enter');
    assert.deepEqual(cells(), { ...before, [id(1, 2)]: 'x' });
  });
});

test('shared sheet: copy, cut and paste use the original cells after a column insertion and deletion', async (t) => {
  const { doc, cols, id, cells, change, insert, remove } = sharedSheet(t);
  await mounted(t, editor(doc), { text: '' }, async (page) => {
    const { clipboard } = keys(page);
    await page.pick('2:2');
    await change(() => insert(cols, 1));
    assert.equal(await clipboard('copy'), 'R2C2');
    assert.equal(await clipboard('cut'), 'R2C2');
    assert.equal(cells()[id(2, 2)], undefined);
    await page.pick('3:2');
    await change(() => remove(cols, 1));
    const before = cells();
    await clipboard('paste', 'pasted');
    assert.deepEqual(cells(), { ...before, [id(3, 1)]: 'pasted' });
    await change(() => insert(cols, 1), () => keys(page).dispatchClipboard('paste', 'before draw'));
    assert.equal(page.selection(), 'C4');
    assert.equal(cells()[id(3, 1)], 'before draw');
  });
});

test('shared sheet: a backwards range keeps its anchor and skips new rows and columns inside it', async (t) => {
  const { doc, rows, cols, id, cells, change, insert } = sharedSheet(t);
  await mounted(t, editor(doc), { text: '' }, async (page) => {
    const { key, active, clipboard } = keys(page);
    await page.pick('3:2');
    await key('ArrowUp', { shiftKey: true });
    await key('ArrowLeft', { shiftKey: true });
    await change(() => { insert(rows, 3); insert(cols, 2); });
    assert.equal(active().dataset.cell, '4:3');
    assert.equal(page.doc.querySelector('[data-cell="3:2"]')?.getAttribute('aria-selected'), 'false');
    assert.equal(await clipboard('copy'), 'R2C1\tR2C2\nR3C1\tR3C2');
    const before = cells();
    await clipboard('paste', 'aa\tab\nba\tbb');
    assert.deepEqual(cells(), { ...before, [id(2, 1)]: 'aa', [id(2, 2)]: 'ab', [id(3, 1)]: 'ba', [id(3, 2)]: 'bb' });
    const expected = { ...before };
    for (const r of [2, 3]) for (const c of [1, 2]) delete expected[id(r, c)];
    await key('Delete');
    assert.deepEqual(cells(), expected);
  });
});

test('shared sheet: whole rows, columns and Select all exclude cells moved or inserted into them', async (t) => {
  const { doc, rows, cols, cells, change, insert, move } = sharedSheet(t);
  await mounted(t, editor(doc), { text: '' }, async (page) => {
    const { key, clipboard } = keys(page);
    await page.pick('2:0');
    await key('End', { shiftKey: true });
    await change(() => move(rows, 2, 3));
    assert.equal(await clipboard('copy'), 'R2C0\tR2C1\tR2C2\tR2C3');
    await page.pick('0:2');
    await key('PageDown', { shiftKey: true });
    await change(() => move(cols, 2, 3));
    assert.equal(await clipboard('copy'), 'R0C2\nR1C2\nR3C2\nR2C2\nR4C2');
    await key('a', { ctrlKey: true });
    await change(() => { insert(rows, 2); insert(cols, 1); });
    await key('Backspace');
    assert.deepEqual(Object.values(cells()), Array(10).fill('New'));
  });
});

test('shared sheet: a locally filtered and sorted view follows a peer changing the sort values', async (t) => {
  const { doc, peer, id, cells, change } = sharedSheet(t);
  await mounted(t, editor(doc), { text: '' }, async (page) => {
    await page.press('Column menu');
    const value = page.doc.querySelector<HTMLInputElement>('[role="dialog"] input[placeholder="Value…"]')!;
    await act(async () => reactProps(value).onChange!({ target: { value: 'R' } }));
    await page.click('[role="dialog"] button', 'Apply filter');
    await page.press('Column menu');
    await page.click('[role="dialog"] button', 'Z → A');
    await page.pick('3:1'); // R2
    await change(() => { applyCellBatchToYDoc(peer, { [id(4, 0)]: null, [id(2, 0)]: 'ZR' }); });
    assert.equal(page.doc.querySelector('[role="grid"]')?.getAttribute('aria-rowcount'), '5');
    const before = cells();
    await keys(page).key('Delete');
    delete before[id(2, 1)];
    assert.deepEqual(cells(), before);
  });
});

test('shared sheet: a range keeps only its surviving members when a peer moves the middle and deletes an endpoint', async (t) => {
  const { doc, rows, id, cells, change, move, remove } = sharedSheet(t);
  await mounted(t, editor(doc), { text: '' }, async (page) => {
    const { key, clipboard } = keys(page);
    await page.pick('1:1');
    await key('ArrowDown', { shiftKey: true });
    await key('ArrowDown', { shiftKey: true });
    await change(() => { move(rows, 2, 4); remove(rows, 2); });
    const expected = cells();
    assert.equal(await clipboard('cut'), 'R1C1\nR2C1');
    delete expected[id(1, 1)];
    delete expected[id(2, 1)];
    assert.deepEqual(cells(), expected);

    await page.pick('1:0');
    await key('ArrowDown', { shiftKey: true });
    await change(() => remove(rows, 2));
    const remaining = cells();
    await clipboard('paste', 'one\ntwo');
    assert.deepEqual(cells(), remaining, 'a two-row paste no longer fits the surviving selection');
  });
});

test('shared sheet: deleting the active row or column selects its replacement without writing into it', async (t) => {
  for (const action of ['Delete', 'Backspace', 'x', 'paste', 'cut']) {
    const { doc, rows, cols, cells, change, remove } = sharedSheet(t);
    await mounted(t, editor(doc), { text: '' }, async (page) => {
      const { key, clipboard } = keys(page);
      await page.pick('2:1');
      const rowGone = action === 'Delete' || action === 'cut';
      await change(() => remove(rowGone ? rows : cols, rowGone ? 2 : 1));
      assert.equal(page.selection(), 'B3');
      const before = cells();
      if (action === 'paste' || action === 'cut') await clipboard(action, 'new');
      else await key(action);
      if (action === 'x') await key('Enter');
      assert.deepEqual(cells(), before, action);
      await page.pick('2:1');
      await key('Delete');
      assert.equal(Object.keys(cells()).length, Object.keys(before).length - 1, `an explicit choice after ${action} works`);
    });
  }

  const { doc, peer, cols, change, remove, id } = sharedSheet(t);
  await mounted(t, editor(doc), { text: '' }, async (page) => {
    await change(() => {
      peer.getMap(SHEET_YDOC_KEYS.colMeta).set(cols.get(1), { ...defaultColumnMeta(1), type: 'checkbox' });
    });
    await page.pick('2:1');
    await change(() => remove(cols, 1), () => {
      keys(page).active().dispatchEvent(new page.win.KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    });
    assert.equal(doc.getMap(SHEET_YDOC_KEYS.cells).has(id(2, 1)), false, 'Space cannot restore a deleted checkbox');
  });
});

test('shared sheet: a delayed toolbar paste cannot revive a deleted cell or select the wrong row', async (t) => {
  const { doc, rows, id, cells, change, insert, remove } = sharedSheet(t);
  let release = () => {};
  const clipboard = { text: 'test', hold: new Promise<void>((resolve) => { release = resolve; }) };
  await mounted(t, editor(doc), clipboard, async (page) => {
    await page.pick('2:1');
    await page.press('Paste');
    await change(() => insert(rows, 1));
    await act(async () => release());
    assert.equal(cells()[id(2, 1)], 'test');
    assert.equal(page.selection(), 'B4');
    clipboard.hold = new Promise<void>((resolve) => { release = resolve; });
    await page.press('Paste');
    await change(() => remove(rows, 3));
    await act(async () => release());
    assert.equal(doc.getMap(SHEET_YDOC_KEYS.cells).has(id(2, 1)), false);
  });
});

test('shared sheet: a draft is never shown or committed on a deleted cell’s successor', async (t) => {
  const { doc, rows, cells, change, remove } = sharedSheet(t);
  await mounted(t, editor(doc), { text: '' }, async (page) => {
    await page.pick('2:1');
    await keys(page).key('x');
    await change(() => remove(rows, 2));
    assert.equal(page.selection(), 'B3');
    assert.equal(page.doc.querySelectorAll('[role="gridcell"] input').length, 0);
    assert.match(page.doc.querySelector('[role="alert"]')?.textContent ?? '', /was not saved.*x/);
    assert.ok(!Object.values(cells()).includes('x'));
  });
});

test('shared sheet: dragging a formula reference follows the first cell across a row insertion', async (t) => {
  const { doc, rows, change, insert } = sharedSheet(t);
  await mounted(t, editor(doc), { text: '' }, async (page) => {
    await page.pick('3:3');
    await page.type('=');
    const point = (cell: string, event: string) => act(async () => {
      page.doc.querySelector(`[data-cell="${cell}"]`)!.dispatchEvent(new page.win.MouseEvent(event, { bubbles: true }));
    });
    await point('1:1', 'mousedown');
    await change(() => insert(rows, 1));
    await point('4:2', 'mouseover');
    assert.equal(page.doc.querySelector<HTMLInputElement>('[data-sheet-formula-input]')?.value, '=B3:C5');
  });
});

test('shared sheet: seeded row and column changes leave one key aimed only at the cell shown', async (t) => {
  let seed = 0x5eed;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
  };
  const { doc, rows, cols, cells, change, insert, remove, move } = sharedSheet(t);
  await mounted(t, editor(doc), { text: '' }, async (page) => {
    for (let i = 0; i < 32; i++) {
      const { rows: rs, cols: cs } = yDocToSnapshot(doc);
      const r = random(rs.length);
      const c = random(cs.length);
      const seen = cellKey(rs[r]!, cs[c]!);
      await page.pick(`${r}:${c}`);
      await change(() => {
        const axis = random(2) ? rows : cols;
        const at = random(axis.length);
        const op = random(3);
        if (op === 0 && axis.length < 7) insert(axis, at);
        else if (op === 1 && axis.length > 2) remove(axis, at);
        else move(axis, at, random(axis.length));
      });
      const expected = cells();
      delete expected[seen];
      await keys(page).key(random(2) ? 'Delete' : 'Backspace');
      assert.deepEqual(cells(), expected, `trial ${i}, picked ${r}:${c}`);
    }
  });
});

/** The sheet as rows of values, blank as null. */
const grid = (ydoc: Y.Doc) => {
  const now = yDocToSnapshot(ydoc);
  return now.rows.map((row) => now.cols.map((col) => now.cells[cellKey(row, col)] ?? null));
};
const said = (page: { doc: Document }) => page.doc.querySelector('[role="alert"]')?.textContent ?? '';

test('a paste past the last row and column adds what is missing, and one undo takes it all back', async (t) => {
  const { ydoc } = sheet();
  await mounted(t, editor(ydoc), { text: 'a\tb\tc\nd\te\tf' }, async (page) => {
    await page.pick('3:1');
    await page.press('Paste');
    assert.deepEqual(grid(ydoc).slice(3), [[null, 'a', 'b', 'c'], [null, 'd', 'e', 'f']]);
    assert.equal(page.selection(), 'B4:D5');
    assert.match(page.doc.querySelector('[data-sheet-flash]')?.textContent ?? '', /Added 1 row and 1 column/);
    await page.click('button[aria-label^="Undo"]');
    assert.deepEqual(grid(ydoc), [['Tea', 4, null], [null, null, null], [null, null, null], [null, null, null]]);
    await page.click('button[aria-label^="Redo"]');
    assert.deepEqual(grid(ydoc).slice(3), [[null, 'a', 'b', 'c'], [null, 'd', 'e', 'f']]);
  });
  ydoc.destroy();
});

test('cut cells go back when their paste cannot fit, and undo leaves them there', async (t) => {
  const { snapshot, ydoc, at } = sheet();
  applyCellBatchToYDoc(ydoc, { [cellKey(snapshot.rows[1]!, snapshot.cols[0]!)]: 'Milk' }, 'seed');
  const before = grid(ydoc);
  await mounted(t, editor(ydoc), { text: '' }, async (page) => {
    await page.press('Select range');
    await page.pick('1:0');
    await page.press('Cut');
    assert.deepEqual([at(0, 0), at(1, 0)], [null, null]);
    await page.click('button[aria-label^="Column A"]');
    await page.click('[role="dialog"] button', 'A → Z');
    await page.pick('3:0');
    await page.press('Paste');
    assert.deepEqual(grid(ydoc), before);
    assert.match(said(page), /Nothing was pasted: 1 row does not fit.*The cut cells are back in their place\./);
    await page.click('button[aria-label="Undo"]');
    assert.deepEqual(grid(ydoc), before, 'undo does not remove them again');
    await page.press('Paste');
    assert.deepEqual(grid(ydoc), before, 'a second try changes nothing either');
    assert.doesNotMatch(said(page), /cut cells/);
  });
  ydoc.destroy();
});

test('cut cells that were pasted once are not put back by a later paste that cannot fit', async (t) => {
  const { snapshot, ydoc, at } = sheet();
  applyCellBatchToYDoc(ydoc, { [cellKey(snapshot.rows[1]!, snapshot.cols[0]!)]: 'Milk' }, 'seed');
  await mounted(t, editor(ydoc), { text: '' }, async (page) => {
    await page.press('Select range');
    await page.pick('1:0');
    await page.press('Cut');
    await page.pick('0:2');
    await page.press('Paste');
    assert.deepEqual([at(0, 2), at(1, 2)], ['Tea', 'Milk']);
    await page.click('button[aria-label^="Column A"]');
    await page.click('[role="dialog"] button', 'A → Z');
    await page.pick('3:0');
    await page.press('Paste');
    assert.match(said(page), /does not fit/);
    assert.deepEqual([at(0, 0), at(1, 0)], [null, null]);
  });
  ydoc.destroy();
});

test('a paste that needs more rows writes nothing when someone else added a row at the end meanwhile', async (t) => {
  const { ydoc } = sheet();
  let release = () => {};
  const clipboard: Clipboard = { text: 'a\nb\nc', hold: new Promise<void>((done) => { release = done; }) };
  await mounted(t, editor(ydoc), clipboard, async (page) => {
    await page.pick('3:0');
    await page.press('Paste');
    await act(async () => {
      ydoc.transact(() => { ydoc.getArray<string>(SHEET_YDOC_KEYS.rows).push([generateRowId()]); }, 'remote');
      release();
      for (let i = 0; i < 20; i += 1) await null;
    });
    assert.equal(grid(ydoc).length, 5);
    assert.ok(!grid(ydoc).flat().includes('a'));
    assert.match(said(page), /Nothing was pasted/);
  });
  ydoc.destroy();
});

test('a deleted row still listed at the end does not stop a paste from adding rows', async (t) => {
  const { ydoc } = sheet();
  const gone = generateRowId();
  ydoc.transact(() => {
    ydoc.getArray<string>(SHEET_YDOC_KEYS.rows).push([gone]);
    ydoc.getMap<boolean>(SHEET_YDOC_KEYS.deletedRows).set(gone, true);
  }, 'remote');
  await mounted(t, editor(ydoc), { text: 'a\nb' }, async (page) => {
    await page.pick('3:0');
    await page.press('Paste');
    assert.deepEqual(grid(ydoc).slice(3), [['a', null, null], ['b', null, null]]);
  });
  ydoc.destroy();
});

test('two people pasting past the end at once keep every cell of both', () => {
  const { snapshot, ydoc } = sheet();
  const theirs = new Y.Doc();
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(ydoc));
  const paste = (into: Y.Doc, mark: string) => {
    const rows = [generateRowId(), generateRowId()];
    const col = generateColId();
    const updates = Object.fromEntries(rows.map((row, i) => [cellKey(row, col), `${mark}${i}`]));
    assert.deepEqual(applyCellBatchToYDocIfUnchanged(into, updates, {}, undefined, {
      rows, cols: [col], afterRow: snapshot.rows.at(-1)!, afterCol: snapshot.cols.at(-1)!,
    }), { ok: true });
  };
  paste(ydoc, 'mine');
  paste(theirs, 'theirs');
  Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(theirs));
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(ydoc));
  assert.deepEqual(grid(ydoc), grid(theirs));
  assert.equal(grid(ydoc).length, 8);
  assert.deepEqual(grid(ydoc).flat().filter((v) => typeof v === 'string' && v !== 'Tea').sort(), ['mine0', 'mine1', 'theirs0', 'theirs1']);
  ydoc.destroy();
  theirs.destroy();
});

test('someone who may not edit the sheet is told that nothing was pasted', async (t) => {
  const { ydoc } = sheet();
  const before = grid(ydoc);
  await mounted(t, editor(ydoc, { canEdit: false, canComment: true }), { text: '' }, async (page) => {
    const { onPaste } = reactProps(page.doc.querySelector('[role="grid"]')!) as unknown as { onPaste: (e: unknown) => void };
    await act(async () => onPaste({ preventDefault() {}, clipboardData: { getData: (type: string) => (type === 'text/plain' ? 'a\tb' : '') } }));
    assert.match(page.doc.querySelector('[data-sheet-flash]')?.textContent ?? '', /Nothing was pasted/);
    assert.deepEqual(grid(ydoc), before);
  });
  ydoc.destroy();
});

/** Runs `change` as somebody else while the clipboard is still answering this person's Paste. */
async function pasteWhile(page: { press: (label: string) => Promise<void> }, clipboard: Clipboard, change: () => void) {
  let release = () => {};
  clipboard.hold = new Promise<void>((done) => { release = done; });
  await page.press('Paste');
  await act(async () => {
    change();
    release();
    for (let i = 0; i < 20; i += 1) await null;
  });
  clipboard.hold = undefined;
}

test('a paste the full sheet refuses at the last moment writes nothing, gives cut cells back and keeps the selection', async (t) => {
  const max = SHEET_LIMITS.maxPopulatedCells;
  const snapshot = createEmptySnapshot(max / 40 + 1, 41);
  const keys = snapshot.rows.slice(1).flatMap((row) => snapshot.cols.slice(1).map((col) => cellKey(row, col)));
  const theirs = keys.splice(-5);
  for (const key of keys) snapshot.cells[key] = 1;
  const cut = cellKey(snapshot.rows[0]!, snapshot.cols[0]!);
  snapshot.cells[cut] = 'Tea';
  const ydoc = snapshotToYDoc(snapshot);
  const cells = ydoc.getMap(SHEET_YDOC_KEYS.cells);
  const free = () => act(async () => { ydoc.transact(() => { cells.delete(theirs[1]!); cells.delete(theirs[2]!); }, 'remote'); });
  const clipboard: Clipboard = { text: '' };
  await mounted(t, editor(ydoc), clipboard, async (page) => {
    await page.press('Cut');
    assert.equal(cells.get(cut), undefined);
    await page.pick('0:2');
    // Four more cells leave room for the cut one, and one more takes it.
    await pasteWhile(page, clipboard, () => ydoc.transact(() => theirs.slice(1).forEach((key) => cells.set(key, 2)), 'remote'));
    assert.equal(cells.get(cellKey(snapshot.rows[0]!, snapshot.cols[2]!)), 'Tea', 'the last free cell can be filled');

    await page.pick('0:3');
    clipboard.text = 'a\tb';
    await free();
    await pasteWhile(page, clipboard, () => ydoc.transact(() => theirs.slice(1).forEach((key) => cells.set(key, 2)), 'remote'));
    assert.match(said(page), /Nothing was pasted.*40,000/);
    assert.equal(page.selection(), 'D1');
    assert.equal(page.doc.querySelector('[data-sheet-flash]'), null);

    // The same with cut cells and new columns.
    await page.pick('0:2');
    await page.press('Cut');
    await page.pick('0:3');
    clipboard.text = 'Tea';
    await free();
    await pasteWhile(page, clipboard, () => ydoc.transact(() => theirs.forEach((key) => cells.set(key, 2)), 'remote'));
    assert.match(said(page), /Nothing was pasted.*still on the clipboard/, 'there is no room to put it back either');
    assert.equal(page.selection(), 'D1');
  });
  ydoc.destroy();
});

test('cut cells go back when only the paste is too much for the sheet', async (t) => {
  const { snapshot, ydoc, at } = sheet();
  const clipboard: Clipboard = { text: '' };
  await mounted(t, editor(ydoc), clipboard, async (page) => {
    await page.press('Cut');
    await page.pick('3:0');
    await pasteWhile(page, clipboard, () => applyCellBatchToYDoc(ydoc, { [cellKey(snapshot.rows[3]!, snapshot.cols[0]!)]: 'Theirs' }, 'remote'));
    assert.deepEqual([at(0, 0), at(3, 0)], ['Tea', 'Theirs']);
    assert.match(said(page), /Those cells changed\. Nothing was pasted\. The cut cells are back in their place\./);
    assert.equal(page.selection(), 'A4');
  });
  ydoc.destroy();
});

test('someone who may no longer edit when the clipboard answers is told that nothing was pasted', async (t) => {
  const { ydoc } = sheet();
  const before = grid(ydoc);
  const clipboard: Clipboard = { text: 'a\nb' };
  let setCanEdit = (_: boolean) => {};
  function Changing() {
    const [canEdit, set] = useState(true);
    setCanEdit = set;
    return editor(ydoc, { canEdit });
  }
  await mounted(t, createElement(Changing), clipboard, async (page) => {
    await page.pick('3:0');
    let release = () => {};
    clipboard.hold = new Promise<void>((done) => { release = done; });
    await page.press('Paste');
    await act(async () => setCanEdit(false));
    await act(async () => { release(); for (let i = 0; i < 20; i += 1) await null; });
    assert.deepEqual(grid(ydoc), before);
    assert.match(said(page), /Nothing was pasted/);
    assert.equal(page.selection(), 'A4');
    assert.equal(page.doc.querySelector('[data-sheet-flash]'), null);
  });
  ydoc.destroy();
});

test('cells of deleted rows do not count towards the limit of filled cells', () => {
  const snapshot = createEmptySnapshot(1000, 41);
  for (const row of snapshot.rows) for (const col of snapshot.cols.slice(1)) snapshot.cells[cellKey(row, col)] = 1;
  const ydoc = snapshotToYDoc(snapshot);
  const key = cellKey(snapshot.rows[0]!, snapshot.cols[0]!);
  assert.equal(applyCellBatchToYDoc(ydoc, { [key]: 'a' }).ok, false);
  ydoc.getMap(SHEET_YDOC_KEYS.deletedRows).set(snapshot.rows[999]!, true);
  assert.equal(applyCellBatchToYDoc(ydoc, { [key]: 'a' }).ok, true);
  ydoc.destroy();
});

test('a cut is taken back while it is the last change and its cells are untouched, and otherwise nothing changes', async (t) => {
  const { snapshot, ydoc, at } = sheet();
  const water = cellKey(snapshot.rows[1]!, snapshot.cols[0]!);
  applyCellBatchToYDoc(ydoc, { [water]: 'Water' }, 'seed');
  const button = (page: { doc: Document }, name: string) => page.doc.querySelector<HTMLButtonElement>(`button[aria-label^="${name}"]`)!;
  await mounted(t, editor(ydoc), { text: '' }, async (page) => {
    const refusedPaste = async (end: RegExp) => {
      const before = grid(ydoc);
      await page.pick('3:2');
      await page.press('Paste');
      assert.match(said(page), end);
      if (end === kept) assert.deepEqual(grid(ydoc), before);
    };
    const back = /The cut cells are back in their place\./;
    const kept = /The cut cells are still on the clipboard\./;
    const write = async (cell: string, value: string) => {
      await page.pick(cell);
      await page.type(value);
      await page.click('button[aria-label="Commit edit"]');
    };
    const undo = () => page.click('button[aria-label^="Undo"]');
    const redo = () => page.click('button[aria-label^="Redo"]');
    // Sorted, so that a paste of two rows on the last one is refused.
    await page.click('button[aria-label^="Column B"]');
    await page.click('[role="dialog"] button', 'A → Z');
    const cutTwo = async () => { await page.pick('0:0'); await page.press('Select range'); await page.pick('1:0'); await page.press('Cut'); };

    await cutTwo();
    await refusedPaste(back);
    assert.deepEqual([at(0, 0), at(1, 0)], ['Tea', 'Water']);
    assert.equal(button(page, 'Undo').disabled, true, 'an untouched sheet has nothing to undo');
    // What can be redone is the cut.
    await redo();
    assert.deepEqual([at(0, 0), at(1, 0)], [null, null]);
    await undo();

    // The last change is the one that filled a cut cell.
    await write('1:0', 'Milk');
    await cutTwo();
    await refusedPaste(back);
    assert.deepEqual([at(0, 0), at(1, 0)], ['Tea', 'Milk']);
    await undo();
    assert.deepEqual([at(0, 0), at(1, 0)], ['Tea', 'Water']);
    assert.equal(button(page, 'Undo').disabled, true);

    // Another change came after the cut: every step stays, and undo goes through them one by one.
    await cutTwo();
    await write('2:2', 'Honey');
    await refusedPaste(kept);
    await undo();
    assert.deepEqual([at(0, 0), at(1, 0), at(2, 2)], [null, null, null]);
    await undo();
    assert.deepEqual([at(0, 0), at(1, 0)], ['Tea', 'Water']);
    assert.equal(button(page, 'Undo').disabled, true);

    // The cut was undone and redone meanwhile: undo and redo still work after the refused paste.
    await write('1:0', 'Milk');
    await cutTwo();
    await undo();
    await redo();
    await refusedPaste(kept);
    await undo();
    assert.deepEqual([at(0, 0), at(1, 0)], ['Tea', 'Milk']);
    await undo();
    assert.deepEqual([at(0, 0), at(1, 0)], ['Tea', 'Water']);

    // Somebody else filled a cut cell and emptied it again: it stays empty.
    await cutTwo();
    await act(async () => {
      applyCellBatchToYDoc(ydoc, { [water]: 'Theirs' }, 'remote');
      applyCellBatchToYDoc(ydoc, { [water]: null }, 'remote');
    });
    await refusedPaste(kept);
    assert.deepEqual([at(0, 0), at(1, 0)], [null, null]);
  });
  ydoc.destroy();
});

/** The cell observers a sheet has now, beyond those it had at the start. */
const watchers = (ydoc: Y.Doc) => {
  const cells = ydoc.getMap(SHEET_YDOC_KEYS.cells);
  const on = new Set<unknown>();
  const { observe, unobserve } = cells;
  cells.observe = (f) => { on.add(f); observe.call(cells, f); };
  cells.unobserve = (f) => { on.delete(f); unobserve.call(cells, f); };
  return () => on.size;
};

test('a cut is watched only while a refused paste can still take it back', async (t) => {
  const { snapshot, ydoc, at } = sheet();
  const count = watchers(ydoc);
  const clipboard: Clipboard = { text: '' };
  const key = (row: number, col: number) => cellKey(snapshot.rows[row]!, snapshot.cols[col]!);
  const theirs = (values: Record<string, string | null>) => act(async () => { applyCellBatchToYDoc(ydoc, values, 'remote'); });
  let show = (_: { canEdit?: boolean; sheet?: Y.Doc }) => {};
  const other = sheet().ydoc;
  const otherCount = watchers(other);
  function Changing() {
    const [now, set] = useState<{ canEdit?: boolean; sheet?: Y.Doc }>({});
    show = set;
    return editor(now.sheet ?? ydoc, { canEdit: now.canEdit ?? true });
  }
  const still: string[] = [];
  const unwatched = (when: string) => { if (count() !== 0) still.push(when); };
  await mounted(t, createElement(Changing), clipboard, async (page) => {
    const undo = () => page.click('button[aria-label^="Undo"]');
    const cut = async (value = 'Tea') => {
      await theirs({ [key(0, 0)]: value });
      await page.pick('0:0');
      await page.press('Cut');
      assert.equal(at(0, 0), null);
      assert.equal(count(), 1, 'the new cut is watched');
    };
    const paste = async (cell: string) => { await page.pick(cell); await page.press('Paste'); };
    const refused = () => pasteWhile(page, clipboard, () => applyCellBatchToYDoc(ydoc, { [key(3, 2)]: `Theirs ${Math.random()}` }, 'remote'));

    await cut();
    await paste('1:0');
    assert.equal(at(1, 0), 'Tea');
    unwatched('after a paste that worked');

    await cut();
    await page.pick('2:2');
    await page.type('Honey');
    await page.click('button[aria-label="Commit edit"]');
    unwatched('after another edit');

    await cut();
    await undo();
    assert.equal(at(0, 0), 'Tea');
    unwatched('after undo');
    await page.click('button[aria-label^="Redo"]');
    assert.equal(at(0, 0), null);
    unwatched('after redo');

    await cut();
    await cut('Milk');

    await theirs({ [key(1, 1)]: 'Elsewhere' });
    assert.equal(count(), 1, 'a change to another cell by somebody else');
    await page.pick('3:2');
    await refused();
    assert.equal(at(0, 0), 'Milk', 'a refused paste still takes the cut back');
    assert.match(said(page), /back in their place/);
    unwatched('after a refused paste');

    await cut();
    await theirs({ [key(0, 0)]: 'Theirs' });
    unwatched('after somebody else wrote to the cut cell');

    await cut();
    await page.pick('3:2');
    let release = () => {};
    clipboard.hold = new Promise<void>((done) => { release = done; });
    await page.press('Paste');
    await act(async () => show({ canEdit: false }));
    await act(async () => { release(); for (let i = 0; i < 20; i += 1) await null; });
    clipboard.hold = undefined;
    assert.match(said(page), /still on the clipboard/);
    unwatched('after a refusal to someone who may no longer edit');

    await act(async () => show({}));
    await cut();
    await act(async () => show({ sheet: other }));
    unwatched('after another sheet was opened');
    await page.pick('0:0');
    await page.press('Cut');
    assert.equal(otherCount(), 1);
  });
  if (otherCount() !== 0) still.push('after the sheet was closed');
  assert.deepEqual(still, [], 'a cut that is over is still watched');
  ydoc.destroy();
  other.destroy();
});

/** A sheet with its first cell cut, and the undo manager that holds the cut. */
function cutSheet() {
  const { snapshot, ydoc, at } = sheet();
  const key = (row: number, col: number) => cellKey(snapshot.rows[row]!, snapshot.cols[col]!);
  const count = watchers(ydoc);
  const um = new Y.UndoManager(ydoc.getMap(SHEET_YDOC_KEYS.cells), { trackedOrigins: new Set([LOCAL_UNDO_ORIGIN]) });
  const { cut } = cutCellsInYDoc(ydoc, um, { [key(0, 0)]: 'Tea' });
  assert.ok(cut);
  assert.equal(at(0, 0), null);
  return { ydoc, at, key, count, um, cut };
}

test('a cut stays final once another edit came after it, also when that edit is undone', () => {
  const { ydoc, at, key, um, cut } = cutSheet();
  applyCellBatchToYDoc(ydoc, { [key(2, 2)]: 'Honey' });
  applyCellBatchToYDoc(ydoc, { [key(0, 0)]: 'Theirs' }, 'remote');
  applyCellBatchToYDoc(ydoc, { [key(0, 0)]: null }, 'remote');
  um.undo();
  assert.equal(at(2, 2), null);
  assert.equal(takeCutBackInYDoc(ydoc, um, cut), false);
  assert.equal(at(0, 0), null, 'the cell stays as the other person left it');
  um.destroy();
  ydoc.destroy();
});

test('a cut is no longer watched once the undo steps are cleared', () => {
  const { ydoc, at, key, count, um, cut } = cutSheet();
  applyCellBatchToYDoc(ydoc, { [key(2, 2)]: 'Theirs' }, 'remote');
  assert.equal(count(), 1, 'a change to another cell by somebody else');
  um.clear();
  assert.equal(count(), 0);
  assert.equal(takeCutBackInYDoc(ydoc, um, cut), false);
  assert.equal(at(0, 0), null);
  um.destroy();
  ydoc.destroy();
});

test('300 random orders of changes by two people, with cuts, undo, redo and refused pastes, change only what each step names', () => {
  const COUNT = 300;
  let taken = 0;
  let kept = 0;
  let compared = 0;
  let left = 0;
  for (let seed = 1; seed <= COUNT; seed += 1) {
    let state = seed;
    const random = (below: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 2 ** 32) * below);
    };
    const { snapshot, ydoc } = sheet();
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc));
    ydoc.on('update', (update: Uint8Array, origin: unknown) => { if (origin !== 'synced') Y.applyUpdate(other, update, 'synced'); });
    other.on('update', (update: Uint8Array, origin: unknown) => { if (origin !== 'synced') Y.applyUpdate(ydoc, update, 'synced'); });
    // As the sheet itself makes it.
    const um = new Y.UndoManager([
      ...[SHEET_YDOC_KEYS.meta, SHEET_YDOC_KEYS.deletedRows, SHEET_YDOC_KEYS.deletedCols, SHEET_YDOC_KEYS.colMeta, SHEET_YDOC_KEYS.cells].map((name) => ydoc.getMap(name)),
      ydoc.getArray(SHEET_YDOC_KEYS.rows), ydoc.getArray(SHEET_YDOC_KEYS.cols),
    ], { trackedOrigins: new Set([LOCAL_UNDO_ORIGIN]) });
    const read = (doc = ydoc) => {
      const { rows, cells } = yDocToSnapshot(doc);
      return new Map(rows.flatMap((row) => snapshot.cols.map((col) => [cellKey(row, col), cells[cellKey(row, col)] ?? null] as const)));
    };
    const start = read();
    const theirs = new Set<string>(); // cells the other person wrote to
    const theirText = new Map<string, unknown>(); // what stands there from them, until this person writes over it
    // Yjs does not bring back what a cell held before it was cleared, filled and emptied by undo, once a new change has
    // ended the redo steps. Such cells are left out of the last comparison.
    const emptiedByUndo = new Set<string>();
    const given = new Set<string>();
    const inStep = new Set<string>();
    let cut: CutStep | null = null;
    let held: Record<string, string | number | boolean | null> = {};
    let untouched = false; // nothing at all happened since the cut
    let cutCellWritten = false;
    const story: string[] = [];
    const say = (what: string) => `seed ${seed}: ${[...story, what].join(', ')}`;

    for (let step = 0; step < 16; step += 1) {
      const before = read();
      const keys = [...before.keys()];
      const key = keys[random(keys.length)]!;
      const kind = random(12);
      // Changes made one after the other quickly are one undo step. Yjs does not bring back what a cell held before such a
      // step when the step filled and emptied the cell, so no step here writes to a cell twice.
      if (random(2) || inStep.has(key)) { um.stopCapturing(); inStep.clear(); }
      inStep.add(key);
      let may = new Set<string>();
      const mine = (values: Record<string, string | null>) => {
        may = new Set(Object.keys(values));
        const was = Object.fromEntries(Object.keys(values).map((k) => [k, before.get(k)!]));
        assert.equal(applyCellBatchToYDocIfUnchanged(ydoc, values, was).ok, true);
        for (const k of may) theirText.delete(k);
        // Clearing a blank cell writes nothing.
        if (Object.entries(values).some(([k, value]) => k in held && (value !== null || was[k] !== null))) cutCellWritten = true;
        untouched = false;
      };
      const theirsNow = (value: string | null) => {
        may.add(key);
        applyCellBatchToYDoc(other, { [key]: value }, 'typed');
        theirs.add(key);
        if (value === null) theirText.delete(key); else theirText.set(key, value);
        if (key in held && (value !== null || before.get(key) !== null)) cutCellWritten = true;
        untouched = false;
      };
      if (kind <= 1) { story.push(`write ${keys.indexOf(key)}`); mine({ [key]: `mine ${step}` }); }
      else if (kind === 2) { story.push(`clear ${keys.indexOf(key)}`); mine({ [key]: null }); }
      else if (kind === 3) { story.push(`their write ${keys.indexOf(key)}`); theirsNow(`theirs ${step}`); }
      else if (kind === 4) { story.push(`their clear ${keys.indexOf(key)}`); theirsNow(null); }
      else if (kind === 5 && before.size > 6) {
        story.push(`their row ${keys.indexOf(key)}`);
        const row = key.split(':')[0]!;
        assert.equal(deleteRowsInYDoc(other, [row], 'typed').ok, true);
        for (const k of keys) if (k.startsWith(`${row}:`)) { may.add(k); theirs.add(k); theirText.delete(k); if (k in held) cutCellWritten = true; }
        untouched = false;
      } else if (kind === 6 || kind === 5) {
        const second = keys[random(keys.length)]!;
        story.push(`cut ${keys.indexOf(key)} ${keys.indexOf(second)}`);
        cut?.stop();
        held = { [key]: before.get(key)!, [second]: before.get(second)! };
        may = new Set([key, second]);
        const result = cutCellsInYDoc(ydoc, um, held);
        assert.equal(result.res.ok, true);
        cut = result.cut;
        assert.equal(cut !== null, Object.values(held).some((value) => value !== null), say('a step for text only'));
        for (const k of may) theirText.delete(k);
        untouched = true;
        cutCellWritten = false;
      } else if (kind === 7 || kind === 8) {
        story.push(kind === 7 ? 'undo' : 'redo');
        const step = kind === 7 ? um.undo() : um.redo();
        // Undo and redo change this person's own cells. What the other person wrote stands.
        may = new Set(keys.filter((k) => !theirText.has(k)));
        if (step) {
          untouched = false;
          if (Object.keys(held).some((k) => read().get(k) !== before.get(k))) cutCellWritten = true;
        }
      } else if (cut) {
        story.push('refused paste');
        const back = takeCutBackInYDoc(ydoc, um, cut);
        const now = read();
        if (untouched) assert.equal(back, true, say('a cut nobody touched is taken back'));
        if (cutCellWritten) assert.equal(back, false, say('a cell written to since stays as it is'));
        if (back) {
          may = new Set(Object.keys(held));
          for (const [k, value] of Object.entries(held)) assert.equal(now.get(k), value, say(`cell ${keys.indexOf(k)} has its text again`));
          taken += 1;
        } else kept += 1;
        cut = null;
        held = {};
      }
      const after = read();
      if (kind === 7 || kind === 8) {
        for (const [k, value] of after) if (value === null && before.get(k) !== null) emptiedByUndo.add(k); else if (value !== null) emptiedByUndo.delete(k);
      } else if (um.redoStack.length === 0) {
        for (const k of emptiedByUndo) given.add(k);
        emptiedByUndo.clear();
      }
      for (const [k, value] of after) if (!may.has(k)) assert.equal(value, before.get(k), say(`cell ${keys.indexOf(k)} was not part of the last step`));
      assert.deepEqual(read(other), after, say('both have the same sheet'));
    }

    // Text of theirs that was cut or written over comes back too; only cells they never wrote to are compared.
    while (um.undoStack.length > 0) um.undo();
    for (const [k, value] of read()) {
      if (theirs.has(k)) continue;
      if (given.has(k) && start.get(k) !== null) { left += 1; continue; }
      assert.equal(value, start.get(k), say(`everything undone, cell ${k}`));
      compared += 1;
    }
    um.destroy();
    ydoc.destroy();
    other.destroy();
  }
  assert.ok(taken >= 40 && kept >= 20, `both ends of a refused paste were tried: ${taken} and ${kept}`);
  assert.ok(left * 50 < compared, `nearly every cell was compared: ${compared}, without ${left}`);
});

test('a new column is named by its place, not counting a deleted column that is still listed', async (t) => {
  const { ydoc } = sheet();
  const gone = generateColId();
  ydoc.transact(() => {
    ydoc.getArray<string>(SHEET_YDOC_KEYS.cols).insert(0, [gone]);
    ydoc.getMap<boolean>(SHEET_YDOC_KEYS.deletedCols).set(gone, true);
  }, 'remote');
  await mounted(t, editor(ydoc), { text: 'a\tb\tc' }, async (page) => {
    await page.pick('0:2');
    await page.press('Paste');
    const now = yDocToSnapshot(ydoc);
    assert.deepEqual(now.cols.map((id) => now.colMeta[id]!.name), ['A', 'B', 'C', 'D', 'E']);
  });
  ydoc.destroy();
});

test('the selection after a paste is on the pasted cells, also when a row above went meanwhile', async (t) => {
  const { snapshot, ydoc } = sheet();
  const clipboard: Clipboard = { text: 'a\tb\nc\td\ne\tf' };
  await mounted(t, editor(ydoc), clipboard, async (page) => {
    await page.pick('3:2');
    await pasteWhile(page, clipboard, () => deleteRowsInYDoc(ydoc, [snapshot.rows[1]!], 'remote'));
    assert.deepEqual(grid(ydoc).slice(2), [[null, null, 'a', 'b'], [null, null, 'c', 'd'], [null, null, 'e', 'f']]);
    assert.equal(page.selection(), 'C3:D5');
  });
  ydoc.destroy();
});

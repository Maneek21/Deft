import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { act, createElement, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '@/lib/api';
import { renderToStaticMarkup } from 'react-dom/server';
import * as Y from 'yjs';
import {
  cellKey,
  createEmptySnapshot,
  evaluateSheet,
  SHEET_LIMITS,
  SHEET_YDOC_KEYS,
  snapshotToYDoc,
  validateSheetYDoc,
  yDocToSnapshot,
  type ColumnMeta,
} from '@deft/sheet-schema';
import { createSpreadsheetInDrive, NewDocumentMenu } from '../documents/new-document-menu';
import { SheetEditor, SheetReadOnly } from './sheet-editor';
import {
  applyCellBatchToYDoc,
  deleteColsInYDoc,
  deleteRowsInYDoc,
  LOCAL_UNDO_ORIGIN,
  sanitizeColumnMetaPatch,
} from './use-sheet-model';

test('SheetReadOnly virtualises a 5,000 × 50 grid to bounded DOM cells with WAI-ARIA grid, header row, active-cell focus, and frozen bands', () => {
  const snap = createEmptySnapshot(SHEET_LIMITS.maxRows, SHEET_LIMITS.maxCols);
  snap.meta.frozenRows = 1;
  snap.meta.frozenCols = 1;
  snap.colMeta[snap.cols[1]!] = { name: 'Done', type: 'checkbox', width: SHEET_LIMITS.defaultColWidth };
  snap.cells[cellKey(snap.rows[0]!, snap.cols[0]!)] = 'Revenue';
  snap.cells[cellKey(snap.rows[1]!, snap.cols[0]!)] = 4200;
  snap.cells[cellKey(snap.rows[1]!, snap.cols[1]!)] = true;
  const computed = evaluateSheet(snap);

  const html = renderToStaticMarkup(createElement(SheetReadOnly, {
    snapshot: snap,
    computed,
    names: new Map(),
  }));

  // WAI-ARIA Grid: 1 header row + 5,000 data rows = 5,001, single roving tabIndex on active gridcell
  assert.match(html, /role="grid"[^>]*tabindex="-1"/i);
  assert.match(html, /aria-rowcount="5001"/);
  assert.match(html, /aria-colcount="50"/);
  assert.doesNotMatch(html, /aria-activedescendant=/);
  assert.match(html, /role="row"[^>]*aria-rowindex="1"/);
  assert.match(html, /role="row"[^>]*aria-rowindex="2"/);
  assert.match(html, /role="columnheader"[^>]*aria-sort="none"/);
  assert.match(html, /id="sheet-cell-0-0"[^>]*role="gridcell"[^>]*tabindex="0"/i);
  assert.match(html, /id="sheet-cell-0-1"[^>]*role="gridcell"[^>]*tabindex="-1"/i);
  // Every internal button & checkbox inside role="grid" has tabindex="-1", leaving strictly one tab stop
  const gridHtml = html.slice(html.indexOf('role="grid"'));
  assert.equal((gridHtml.match(/tabindex="0"/gi) ?? []).length, 1);
  assert.doesNotMatch(gridHtml, /<(?:button|input)(?![^>]*tabindex="-1")/i);
  assert.match(html, /data-sheet-frozen-rows=""/);
  assert.match(html, /data-sheet-frozen-cols=""/);
  // Virtualizer paddingStart incorporates HEADER_HEIGHT (32px) and GUTTER_WIDTH (48px):
  // total height = 32 + 5000*30 = 150032px, total width = 48 + 50*defaultColWidth = 6048px,
  // and first non-frozen row (index 1) sits at top:62px with first non-frozen col (index 1) at left:0px.
  assert.match(html, new RegExp(`width:${48 + SHEET_LIMITS.maxCols * SHEET_LIMITS.defaultColWidth}px;height:150032px`));
  assert.match(html, /aria-rowindex="3"[^>]*style="top:62px;/);
  assert.match(html, /id="sheet-cell-1-1"[^>]*style="left:0(?:px)?;/);
  assert.match(html, /id="sheet-cell-1-2"[^>]*style="left:120px;/);
  assert.match(html, /aria-live="polite"/);
  assert.match(html, />Revenue</);
  assert.match(html, />4200</);

  const mountedCells = (html.match(/role="gridcell"/g) ?? []).length;
  assert.ok(mountedCells > 0 && mountedCells < 600, `Expected bounded virtualised DOM cells (1..599), got ${mountedCells}`);
});

test('leading-apostrophe escaped literals render unescaped in grid cells and raw in the formula bar', () => {
  const snap = createEmptySnapshot(5, 3);
  snap.cells[cellKey(snap.rows[0]!, snap.cols[0]!)] = "'=SUM(A1:A5)";
  const computed = evaluateSheet(snap);

  const html = renderToStaticMarkup(createElement(SheetReadOnly, {
    snapshot: snap,
    computed,
    names: new Map(),
  }));

  assert.match(html, />=SUM\(A1:A5\)</);
  assert.match(html, /data-sheet-formula-input=""[^>]*value="(?:&#x27;|&#39;|')=SUM\(A1:A5\)"/);
});

test('sanitizeColumnMetaPatch normalizes fractional decimals and strips select options when switching column types', () => {
  const selectCol: ColumnMeta = {
    name: 'Status',
    type: 'select',
    width: 140,
    options: [{ id: 'opt1', label: 'Open' }],
  };
  const switched = sanitizeColumnMetaPatch(selectCol, {
    type: 'number',
    format: { decimals: 1.6, thousands: true },
    width: 120.4,
  });
  assert.equal(switched.type, 'number');
  assert.equal(switched.options, undefined);
  assert.equal(switched.format?.decimals, 2);
  assert.equal(switched.width, 120);

  // Verify the sanitized metadata strictly passes server pre-apply Y.Doc validation
  const snap = createEmptySnapshot(3, 2);
  const ydoc = snapshotToYDoc(snap);
  try {
    ydoc.getMap<ColumnMeta>(SHEET_YDOC_KEYS.colMeta).set(snap.cols[0]!, switched);
    assert.doesNotThrow(() => validateSheetYDoc(ydoc));
  } finally {
    ydoc.destroy();
  }
});

test('Yjs mutation helpers write deletion tombstones atomically, support Y.UndoManager undo, and reject overlong values fail-closed', () => {
  const snap = createEmptySnapshot(4, 3);
  const ydoc = snapshotToYDoc(snap);
  const um = new Y.UndoManager(
    [
      ydoc.getMap(SHEET_YDOC_KEYS.meta),
      ydoc.getArray(SHEET_YDOC_KEYS.rows),
      ydoc.getArray(SHEET_YDOC_KEYS.cols),
      ydoc.getMap(SHEET_YDOC_KEYS.deletedRows),
      ydoc.getMap(SHEET_YDOC_KEYS.deletedCols),
      ydoc.getMap(SHEET_YDOC_KEYS.colMeta),
      ydoc.getMap(SHEET_YDOC_KEYS.cells),
    ],
    { trackedOrigins: new Set([LOCAL_UNDO_ORIGIN]) },
  );
  try {
    // 1. Overlong cell text and formula rejected before mutating Yjs
    const overText = applyCellBatchToYDoc(ydoc, { [cellKey(snap.rows[0]!, snap.cols[0]!)]: 'x'.repeat(SHEET_LIMITS.maxCellChars + 1) });
    assert.equal(overText.ok, false);
    assert.equal(ydoc.getMap(SHEET_YDOC_KEYS.cells).size, 0);

    const overFormula = applyCellBatchToYDoc(ydoc, { [cellKey(snap.rows[0]!, snap.cols[0]!)]: `="${'a'.repeat(SHEET_LIMITS.maxFormulaChars)}"` });
    assert.equal(overFormula.ok, false);
    assert.equal(ydoc.getMap(SHEET_YDOC_KEYS.cells).size, 0);

    // 2. Row & column deletion write tombstones atomically and UndoManager restores them cleanly
    const targetRow = snap.rows[1]!;
    const targetCol = snap.cols[1]!;
    assert.equal(deleteRowsInYDoc(ydoc, [targetRow]).ok, true);
    assert.equal(ydoc.getMap(SHEET_YDOC_KEYS.deletedRows).get(targetRow), true);
    assert.equal(yDocToSnapshot(ydoc).rows.includes(targetRow), false);

    um.undo();
    assert.equal(ydoc.getMap(SHEET_YDOC_KEYS.deletedRows).get(targetRow), undefined);
    assert.equal(yDocToSnapshot(ydoc).rows.includes(targetRow), true);

    assert.equal(deleteColsInYDoc(ydoc, [targetCol]).ok, true);
    assert.equal(ydoc.getMap(SHEET_YDOC_KEYS.deletedCols).get(targetCol), true);
    assert.equal(yDocToSnapshot(ydoc).cols.includes(targetCol), false);

    um.undo();
    assert.equal(ydoc.getMap(SHEET_YDOC_KEYS.deletedCols).get(targetCol), undefined);
    assert.equal(yDocToSnapshot(ydoc).cols.includes(targetCol), true);
    assert.doesNotThrow(() => validateSheetYDoc(ydoc));
  } finally {
    um.destroy();
    ydoc.destroy();
  }
});

test('NewDocumentMenu hides "New spreadsheet" when sheets_enabled is absent/false and createSpreadsheetInDrive posts kind=spreadsheet', async () => {
  const html = renderToStaticMarkup(createElement(NewDocumentMenu, {
    driveId: 'drive-1',
    scope: 'org-1:user-a:s:0',
    disabled: false,
    onCreated: () => {},
  }));
  assert.doesNotMatch(html, /aria-label="New spreadsheet"/);

  let sentPath = '';
  let sentBody: unknown = null;
  const fakeClient = {
    async post(path: string, body?: unknown) {
      sentPath = path;
      sentBody = body;
      return new Response(JSON.stringify({ document: { id: 'sheet-123' } }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
  const outcome = await createSpreadsheetInDrive(fakeClient, 'drive-1');
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome, { ok: true, id: 'sheet-123' });
  assert.equal(sentPath, '/api/documents');
  assert.deepEqual(sentBody, { drive_id: 'drive-1', kind: 'spreadsheet' });
});

test('SheetReadOnly renders spreadsheet comment badges with tabindex=-1 and preserves single roving tab stop', () => {
  const snap = createEmptySnapshot(5, 4);
  const computed = evaluateSheet(snap);
  const r1 = snap.rows[1]!;
  const r2 = snap.rows[2]!;
  const c1 = snap.cols[1]!;
  const c2 = snap.cols[2]!;

  const html = renderToStaticMarkup(createElement(SheetReadOnly, {
    snapshot: snap,
    computed,
    names: new Map(),
    canComment: true,
    onComment: () => {},
    activeCommentId: 'thread-1',
    comments: [{
      id: 'thread-1',
      block_id: cellKey(r1, c1),
      anchor: {
        kind: 'sheet_range',
        startRowId: r1,
        endRowId: r2,
        startColId: c1,
        endColId: c2,
        rowIds: [r1, r2],
        colIds: [c1, c2],
        label: 'B2:C3',
      },
      body_json: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Check sum' }] }] },
      author: { id: 'u1', name: 'Ava' },
      agent: null,
      replies: [],
      resolved_at: null,
      resolved_by: null,
      orphaned: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }],
  }));

  assert.match(html, /data-sheet-comment-badge="thread-1"/);
  const gridHtml = html.slice(html.indexOf('role="grid"'));
  assert.equal((gridHtml.match(/tabindex="0"/gi) ?? []).length, 1);
  assert.doesNotMatch(gridHtml, /<(?:button|input)(?![^>]*tabindex="-1")/i);
});

test('CSV replacement waits for confirmation and cancel leaves the sheet untouched', async (t) => {
  const docSchema = createRequire(new URL('../../../../../packages/doc-schema/package.json', import.meta.url));
  const { Window } = docSchema('happy-dom') as { Window: new () => Window & typeof globalThis };
  const win = new Window();
  const globals = {
    window: win, document: win.document, HTMLElement: win.HTMLElement,
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  const ydoc = snapshotToYDoc(createEmptySnapshot(2, 2));
  const post = t.mock.method(api, 'post', async () => new Response(null, { status: 204 }));
  Object.assign(globalThis, globals);
  const root = createRoot(win.document.body.appendChild(win.document.createElement('div')));
  try {
    await act(async () => root.render(createElement(SheetEditor, {
      documentId: 'example', ydoc, canEdit: true, names: new Map(),
      provider: {} as ComponentProps<typeof SheetEditor>['provider'],
    })));
    const input = win.document.querySelector<HTMLInputElement>('input[type=file]')!;
    const file = new File(['Item\nTea'], 'items.csv');
    const choose = () => act(async () => {
      Object.defineProperty(input, 'files', { configurable: true, value: [file] });
      input.dispatchEvent(new win.Event('change', { bubbles: true }));
    });
    const click = (text: string) => act(async () => {
      const buttons = win.document.querySelectorAll<HTMLButtonElement>('[role=dialog] button');
      Array.from(buttons).find((button) => button.textContent === text)!.click();
    });
    await choose();
    assert.equal(post.mock.callCount(), 0);
    assert.match(win.document.querySelector('[role=dialog]')!.textContent!, /items.csv/);
    const header = win.document.querySelector<HTMLInputElement>('[role=dialog] input[type=checkbox]');
    assert.ok(header?.checked, 'The first row defaults to column names');
    await act(async () => header.click());
    await click('Cancel');
    assert.equal(win.document.querySelector('[role=dialog]'), null);
    assert.equal(post.mock.callCount(), 0);
    await choose();
    await click('Replace sheet');
    assert.equal(post.mock.callCount(), 1);
    assert.deepEqual(post.mock.calls[0]!.arguments, [
      '/api/documents/example/sheet/import-csv', { csv: 'Item\nTea', mode: 'replace', has_header: true },
    ]);
    await choose();
    await act(async () => win.document.querySelector<HTMLInputElement>('[role=dialog] input[type=checkbox]')!.click());
    await click('Replace sheet');
    assert.deepEqual(post.mock.calls[1]!.arguments[1], { csv: 'Item\nTea', mode: 'replace', has_header: false });
  } finally {
    await act(async () => root.unmount());
    ydoc.destroy();
    win.close();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('SheetReadOnly renders Export CSV when documentId is provided, omits Import CSV when read-only, and preserves single roving tab stop', () => {
  const snap = createEmptySnapshot(4, 3);
  const html = renderToStaticMarkup(createElement(SheetReadOnly, {
    documentId: 'sheet-doc-1',
    snapshot: snap,
    computed: evaluateSheet(snap),
    names: new Map(),
  }));

  assert.match(html, /aria-label="Export CSV"/);
  assert.doesNotMatch(html, /aria-label="Import CSV"/);
  const gridHtml = html.slice(html.indexOf('role="grid"'));
  assert.equal((gridHtml.match(/tabindex="0"/gi) ?? []).length, 1);
  assert.doesNotMatch(gridHtml, /<(?:button|input)(?![^>]*tabindex="-1")/i);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { cellKey, createEmptySnapshot, evaluateSheet, SHEET_LIMITS } from '@deft/sheet-schema';
import { createSpreadsheetInDrive, NewDocumentMenu } from '../documents/new-document-menu';
import { SheetReadOnly } from './sheet-editor';

test('SheetReadOnly virtualises a 5,000 × 50 grid to bounded DOM cells with WAI-ARIA grid attributes', () => {
  const snap = createEmptySnapshot(SHEET_LIMITS.maxRows, SHEET_LIMITS.maxCols);
  snap.cells[cellKey(snap.rows[0]!, snap.cols[0]!)] = 'Revenue';
  snap.cells[cellKey(snap.rows[1]!, snap.cols[0]!)] = 4200;
  const computed = evaluateSheet(snap);

  const html = renderToStaticMarkup(createElement(SheetReadOnly, {
    snapshot: snap,
    computed,
    names: new Map(),
  }));

  assert.match(html, /role="grid"/);
  assert.match(html, /aria-rowcount="5000"/);
  assert.match(html, /aria-colcount="50"/);
  assert.match(html, /role="columnheader"[^>]*aria-sort="none"/);
  assert.match(html, /role="gridcell"[^>]*aria-readonly="true"/);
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

  // Grid cell displays unescaped "=SUM(A1:A5)"
  assert.match(html, />=SUM\(A1:A5\)</);
  // Formula bar input carries raw escaped "'=SUM(A1:A5)" for lossless re-editing
  assert.match(html, /data-sheet-formula-input=""[^>]*value="(?:&#x27;|&#39;|')=SUM\(A1:A5\)"/);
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
  assert.deepEqual(outcome, { ok: true, id: 'sheet-123' });
  assert.equal(sentPath, '/api/documents');
  assert.deepEqual(sentBody, { drive_id: 'drive-1', kind: 'spreadsheet' });
});

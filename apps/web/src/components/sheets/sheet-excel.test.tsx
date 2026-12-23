import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test, { type TestContext } from 'node:test';
import { act, createElement, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { createEmptySnapshot, snapshotToYDoc } from '@deft/sheet-schema';
import { api } from '@/lib/api';
import { excelImportNotes, type ExcelPreview } from '@/lib/sheet-excel';
import { SheetEditor, SheetReadOnly } from './sheet-editor';

const layout = { columns: ['Item', 'Cost'], rows: [['Tea', '$3.00']], row_count: 1, col_count: 2, cell_count: 2 };
const nothing = { tabs: 0, formulas: 0, formulas_without_result: 0, charts: 0, pictures: 0, merged: 0 };
const preview: ExcelPreview = {
  tab: 'Budget', left_out: nothing, hidden_included: false, percent: false,
  with_header: layout, without_header: { columns: ['A', 'B'], rows: [['Item', 'Cost'], ['Tea', '$3.00']], row_count: 2, col_count: 2, cell_count: 4 },
};
const notes = (left: Partial<typeof nothing>, more: Partial<ExcelPreview> = {}) => excelImportNotes({ ...preview, left_out: { ...nothing, ...left }, ...more });

test('the window says in plain words what is left out', () => {
  assert.deepEqual(notes({ tabs: 2, formulas: 14, charts: 3 }).slice(0, 2), [
    'Only the first tab, Budget, is imported.', '2 other tabs, 14 formulas (their last results are kept) and 3 charts are not.',
  ]);
  assert.deepEqual(notes({ tabs: 1 }).slice(0, 2), ['Only the first tab, Budget, is imported.', '1 other tab is not.']);
  assert.deepEqual(notes({ formulas: 1, pictures: 1 }).slice(0, 2), ['The tab Budget is imported.', '1 formula (its last result is kept) and 1 picture are not.']);
  assert.deepEqual(notes({ formulas: 2, formulas_without_result: 2 }).slice(1, 3), ['2 formulas are not.', '2 formulas have no saved result, so their cells stay empty.']);
  assert.deepEqual(notes({ formulas: 3, formulas_without_result: 1 }).slice(1, 3), ['3 formulas (their last results are kept) are not.', '1 formula has no saved result, so its cell stays empty.']);
  assert.deepEqual(notes({ merged: 1 }, { hidden_included: true, percent: true }).slice(1), [
    '1 merged area keeps its value in the first cell.', 'Percentages become plain numbers: 25% is 0.25.', 'Hidden rows and columns are imported too.',
    'Colors, comments and other formatting are not imported.',
  ]);
});

test('someone who can only read a sheet can export it as Excel and has no import', () => {
  const html = renderToStaticMarkup(createElement(SheetReadOnly, { documentId: 'd', snapshot: createEmptySnapshot(2, 2), names: new Map() }));
  assert.match(html, /aria-label="Export Excel"/);
  assert.doesNotMatch(html, /Import Excel/);
});

async function mounted(t: TestContext, answer: (path: string, signal?: AbortSignal | null) => Response | Promise<Response>, run: (ui: {
  choose: (name?: string, size?: number) => Promise<void>; click: (text: string, times?: number) => Promise<void>; dialog: () => HTMLElement | null; calls: () => string[];
  press: (label: string) => Promise<void>; imported: () => number; root: Document;
}) => Promise<void>) {
  const docSchema = createRequire(new URL('../../../../../packages/doc-schema/package.json', import.meta.url));
  const { Window } = docSchema('happy-dom') as { Window: new () => Window & typeof globalThis };
  const win = new Window();
  const globals = {
    window: win, document: win.document, HTMLElement: win.HTMLElement, HTMLInputElement: win.HTMLInputElement,
    requestAnimationFrame: win.requestAnimationFrame.bind(win), cancelAnimationFrame: win.cancelAnimationFrame.bind(win), IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  const ydoc = snapshotToYDoc(createEmptySnapshot(2, 2));
  const paths: string[] = [];
  let imported = 0;
  t.mock.method(api, 'fetch', async (path: string, options?: RequestInit) => { paths.push(path); return answer(path, options?.signal); });
  Object.assign(globalThis, globals);
  const root = createRoot(win.document.body.appendChild(win.document.createElement('div')));
  const dialog = () => win.document.querySelector<HTMLElement>('[role=dialog]');
  try {
    await act(async () => root.render(createElement(SheetEditor, {
      documentId: 'example', ydoc, canEdit: true, names: new Map(), onCsvImported: () => { imported += 1; },
      provider: {} as ComponentProps<typeof SheetEditor>['provider'],
    })));
    await run({
      root: win.document, dialog, calls: () => paths, imported: () => imported,
      choose: (name = 'plan.xlsx', size) => act(async () => {
        const input = win.document.querySelector<HTMLInputElement>('input[type=file][accept*=".xlsx"]')!;
        const file = new File(['PK'], name);
        if (size) Object.defineProperty(file, 'size', { value: size });
        Object.defineProperty(input, 'files', { configurable: true, value: [file] });
        input.dispatchEvent(new win.Event('change', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 5));
      }),
      click: (text, times = 1) => act(async () => {
        const button = [...dialog()!.querySelectorAll('button')].find((found) => found.textContent === text)!;
        for (let n = 0; n < times; n += 1) button.click();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }),
      press: (label) => act(async () => { win.document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click(); }),
    });
  } finally {
    await act(async () => root.unmount());
    ydoc.destroy();
    win.close();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!); else Reflect.deleteProperty(globalThis, key);
    }
  }
}

test('nothing is imported before Import, and the choice of column names is sent with it', async (t) => {
  await mounted(t, (path) => Response.json(path.endsWith('/preview') ? { preview } : { revision: 2 }), async (ui) => {
    await ui.choose();
    assert.deepEqual(ui.calls(), ['/api/documents/example/sheet/import-xlsx/preview']);
    assert.match(ui.dialog()!.textContent!, /plan\.xlsx.*replace all data in this sheet/);
    assert.deepEqual([...ui.dialog()!.querySelectorAll('th')].map((th) => th.textContent), ['Item', 'Cost']);
    await ui.click('Cancel');
    assert.equal(ui.dialog(), null);
    assert.equal(ui.calls().length, 1);

    await ui.choose();
    await act(async () => ui.dialog()!.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    assert.deepEqual([...ui.dialog()!.querySelectorAll('th')].map((th) => th.textContent), ['A', 'B']);
    await ui.click('Import');
    assert.deepEqual(ui.calls().slice(2), ['/api/documents/example/sheet/import-xlsx?mode=replace&has_header=0']);
    assert.equal(ui.dialog(), null);
    assert.equal(ui.imported(), 1);
  });
});

test('a refused file shows why and cannot be imported', async (t) => {
  await mounted(t, () => Response.json({ error: 'This file has a password.', code: 'PASSWORD_PROTECTED' }, { status: 400 }), async (ui) => {
    await ui.choose();
    assert.match(ui.dialog()!.querySelector('[role=alert]')!.textContent!, /This file has a password\./);
    assert.ok(![...ui.dialog()!.querySelectorAll('button')].some((b) => b.textContent === 'Import'));
    await ui.click('Close');
    await ui.choose('big.xlsx', 11 * 1024 * 1024);
    assert.match(ui.dialog()!.textContent!, /larger than 10 MB/);
    assert.equal(ui.calls().length, 1, 'a file over the limit is not sent');
  });
});

test('when only one way to read the first row fits, the other says why', async (t) => {
  const answer = { ...preview, with_header: { error: 'Cell A1 has 90 characters.' } };
  await mounted(t, () => Response.json({ preview: answer }), async (ui) => {
    await ui.choose();
    const box = ui.dialog()!.querySelector<HTMLInputElement>('input[type=checkbox]')!;
    assert.equal(box.checked, false);
    await act(async () => box.click());
    assert.match(ui.dialog()!.querySelector('[role=alert]')!.textContent!, /90 characters/);
    assert.ok([...ui.dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Import')!.disabled);
  });
});

test('the export window says that formulas become results, and a failed export says so', async (t) => {
  await mounted(t, () => Response.json({ error: 'Document not found', code: 'NOT_FOUND' }, { status: 404 }), async (ui) => {
    await ui.press('Export Excel');
    assert.equal(ui.calls().length, 0);
    assert.match(ui.dialog()!.textContent!, /results.*not the formulas/i);
    await ui.click('Export');
    assert.deepEqual(ui.calls(), ['/api/documents/example/sheet/export.xlsx']);
    assert.match(ui.dialog()!.querySelector('[role=alert]')!.textContent!, /Document not found/);
  });
});

/** An answer that never comes, unless the request is stopped. */
const waiting = (signal?: AbortSignal | null) => new Promise<Response>((_, reject) => {
  signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
});

test('two quick clicks on Export start one download, and Cancel stops it', async (t) => {
  let stopped = 0;
  await mounted(t, (_, signal) => { signal?.addEventListener('abort', () => { stopped += 1; }); return waiting(signal); }, async (ui) => {
    await ui.press('Export Excel');
    await ui.click('Export', 2);
    assert.equal(ui.calls().length, 1);
    assert.equal(stopped, 0);
    await ui.click('Cancel');
    assert.equal(ui.dialog(), null);
    assert.equal(stopped, 1);
    await ui.press('Export Excel');
    assert.equal(ui.dialog()!.querySelector('[role=alert]'), null);
    await ui.click('Export');
    assert.equal(ui.calls().length, 2);
  });
});

test('an export that failed can be tried again', async (t) => {
  await mounted(t, () => Response.json({ error: 'Busy' }, { status: 503 }), async (ui) => {
    await ui.press('Export Excel');
    await ui.click('Export');
    await ui.click('Export');
    assert.equal(ui.calls().length, 2);
  });
});

test('Cancel stops a preview that is running, and another file is read at once', async (t) => {
  const signals: Array<AbortSignal | null | undefined> = [];
  await mounted(t, (_, signal) => {
    signals.push(signal);
    return signals.length === 1 ? waiting(signal) : Response.json({ preview });
  }, async (ui) => {
    await ui.choose('large.xlsx');
    assert.match(ui.dialog()!.textContent!, /Reading large\.xlsx/);
    assert.equal(signals[0]?.aborted, false);
    await ui.click('Cancel');
    assert.equal(ui.dialog(), null);
    assert.equal(signals[0]?.aborted, true);
    await ui.choose('small.xlsx');
    assert.match(ui.dialog()!.textContent!, /Importing small\.xlsx/);
    assert.equal(signals[1]?.aborted, false);
  });
});

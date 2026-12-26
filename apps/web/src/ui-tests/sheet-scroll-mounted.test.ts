import assert from 'node:assert/strict';
import test, { after, before, type TestContext } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { dateKeys } from '../../test/mounted/date-keys';

// Scrolling a sheet away from its selected cell, in a real browser with real wheel, touch and key events.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const HARNESS = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { cellKey, createEmptySnapshot, SHEET_YDOC_KEYS, snapshotToYDoc, yDocToSnapshot } from '@deft/sheet-schema';
import { SheetEditor } from './src/components/sheets/sheet-editor';

const { rows, cols, frozenRows = 0, frozenCols = 0, wide, dates } = window.__sheet;
const snap = createEmptySnapshot(rows, cols);
snap.meta.frozenRows = frozenRows;
snap.meta.frozenCols = frozenCols;
if (wide) snap.colMeta[snap.cols[1]].width = wide;
if (dates !== undefined) snap.colMeta[snap.cols[dates]].type = 'date';
const key = (r, c) => cellKey(snap.rows[r], snap.cols[c]);
for (let r = 0; r < Math.min(rows, 200); r += 1) snap.cells[key(r, 0)] = r % 2 ? 'odd' : 'even';
snap.cells[key(4, 1)] = 'Tea';
const ydoc = snapshotToYDoc(snap);
window.__at = (r, c) => yDocToSnapshot(ydoc).cells[key(r, c)] ?? null;
/** Someone else adds a row or a column, or deletes a row. */
window.__others = {
  addRow: (at) => ydoc.transact(() => ydoc.getArray(SHEET_YDOC_KEYS.rows).insert(at, ['rAdded0' + at]), 'remote'),
  addCol: (at) => ydoc.transact(() => {
    ydoc.getMap(SHEET_YDOC_KEYS.colMeta).set('cAdded0' + at, { name: 'New', type: 'auto', width: 120 });
    ydoc.getArray(SHEET_YDOC_KEYS.cols).insert(at, ['cAdded0' + at]);
  }, 'remote'),
  deleteRow: (at) => ydoc.transact(() => ydoc.getArray(SHEET_YDOC_KEYS.rows).delete(at, 1), 'remote'),
};
const states = new Map();
const listeners = new Set();
const awareness = { clientID: 1, getStates: () => states, setLocalStateField() {}, on: (_, f) => listeners.add(f), off: (_, f) => listeners.delete(f) };
window.__peer = (r, c) => {
  states.set(2, { user: { id: 'u2', color: '#ff0000' }, sheetSelection: { startRowId: snap.rows[r], endRowId: snap.rows[r], startColId: snap.cols[c], endColId: snap.cols[c] } });
  listeners.forEach((f) => f());
};
const names = new Map([['u2', 'Ana']]);
createRoot(document.getElementById('root')).render(
  <main data-ready style={{ display: 'flex', flexDirection: 'column', height: '100vh' }}>
    <input aria-label="Before" />
    <SheetEditor documentId="d1" ydoc={ydoc} provider={{ awareness }} canEdit userId="u1" names={names} />
    <input aria-label="After" />
  </main>);`;

type Sheet = { rows: number; cols: number; frozenRows?: number; frozenCols?: number; wide?: number; dates?: number };
let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/components/sheets']);
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent',
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://deft.test"' },
    alias: { '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'), '@': path.join(web, 'src') },
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function open(t: TestContext, sheet: Sheet, size = { width: 1000, height: 700 }, touch = false) {
  const context = await browser.newContext({ viewport: size, hasTouch: touch, isMobile: touch, permissions: ['clipboard-read', 'clipboard-write'] });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }));
  await page.goto('http://127.0.0.1/');
  await page.evaluate((value: Sheet) => { (window as any).__sheet = value; }, sheet);
  await page.addScriptTag({ content: js });
  await page.locator('[data-ready]').waitFor({ state: 'attached' }).catch((error: Error) => assert.fail(`${errors.join(' ')} ${error.message}`));

  const cell = (name: string) => {
    const [, letter, row] = /^([A-Z])(\d+)$/.exec(name)!;
    return page.locator(`[data-cell="${Number(row) - 1}:${letter!.charCodeAt(0) - 65}"]`);
  };
  const settle = async () => {
    for (let frame = 0; frame < 3; frame += 1) await page.evaluate(() => new Promise((done) => { requestAnimationFrame(done); }));
  };
  const place = () => page.evaluate(() => {
    const port = document.querySelector('[role="grid"]')!.parentElement!;
    return { top: port.scrollTop, left: port.scrollLeft, maxTop: port.scrollHeight - port.clientHeight, maxLeft: port.scrollWidth - port.clientWidth };
  });
  const hover = async () => {
    const box = await page.locator('[role="grid"]').locator('..').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  };
  /** Turns the wheel until the sheet ends or `turns` is reached; every turn must move the sheet on, never back. */
  const wheel = async (axis: 'down' | 'up' | 'right' | 'left', step = 240, turns = 400) => {
    await hover();
    const sign = axis === 'down' || axis === 'right' ? 1 : -1;
    const vertical = axis === 'down' || axis === 'up';
    for (let turn = 0; turn < turns; turn += 1) {
      const from = await place();
      const was = vertical ? from.top : from.left;
      const end = sign < 0 ? 0 : vertical ? from.maxTop : from.maxLeft;
      if (Math.abs(end - was) < 1) return;
      await page.mouse.wheel(vertical ? 0 : sign * step, vertical ? sign * step : 0);
      await settle();
      await settle();
      const to = await place();
      const now = vertical ? to.top : to.left;
      const wanted = sign > 0 ? Math.min(end, was + step) : Math.max(end, was - step);
      assert.ok(Math.abs(now - wanted) < 2, `turn ${turn + 1} ${axis}: from ${was} to ${now}, not ${wanted}`);
    }
  };
  /** The part of the page where scrolling cells show: below the header and frozen rows, right of the row numbers and frozen columns. */
  const inView = (name: string) => cell(name).evaluate((el: HTMLElement, { frozenRows = 0, frozenCols = 0 }: Sheet) => {
    const port = document.querySelector('[role="grid"]')!.parentElement!.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    return box.top >= port.top + 32 + frozenRows * 30 - 1 && box.bottom <= port.bottom + 1
      && box.left >= port.left + 48 + frozenCols * 120 - 1 && box.right <= port.right + 1;
  }, sheet);
  const shows = async (name: string) => { await settle(); await settle(); assert.equal(await inView(name), true, `${name} is in view`); };
  const selected = () => page.locator('[data-sheet-selection-label]').textContent();
  const at = (row: number, col: number) => page.evaluate(([r, c]: number[]) => (window as any).__at(r, c), [row, col]);
  const stays = async (what: () => Promise<unknown>) => {
    const { top, left } = await place();
    await what();
    await settle();
    await settle();
    const now = await place();
    assert.deepEqual({ top: now.top, left: now.left }, { top, left }, 'the sheet did not move');
  };
  return { page, cell, settle, place, wheel, inView, shows, selected, at, stays, errors };
}

const SHEET = { rows: 100, cols: 20 };

test('the wheel goes from a selected cell to the last row and back, and the selection stays', async (t) => {
  const { page, cell, wheel, selected, place, shows } = await open(t, SHEET);
  await cell('B5').click();
  await wheel('down');
  const { top, maxTop } = await place();
  assert.ok(maxTop > 2000 && maxTop - top < 1, 'the last row is reached');
  await shows('B100');
  assert.equal(await selected(), 'B5');
  await wheel('up');
  assert.equal(await selected(), 'B5');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-cell')), '4:1');
});

test('the wheel goes from a selected cell to the last column and back, and the selection stays', async (t) => {
  const { cell, wheel, selected, shows } = await open(t, SHEET);
  await cell('B5').click();
  await wheel('right');
  await shows('T5');
  assert.equal(await selected(), 'B5');
  await wheel('left');
  assert.equal(await selected(), 'B5');
});

test('scrolling is free away from the last cell of a very large sheet, and it draws few cells', async (t) => {
  const { page, cell, wheel, selected, place, shows } = await open(t, { rows: 5000, cols: 26 });
  await cell('B5').click();
  await wheel('down', 20_000);
  await wheel('right', 900);
  await shows('Z5000');
  await cell('Z5000').click();
  await wheel('up', 20_000);
  await wheel('left', 900);
  assert.equal((await place()).top, 0);
  assert.equal(await selected(), 'Z5000');
  assert.ok(await page.locator('[role="gridcell"]').count() < 900);
});

test('scrolling is free with frozen rows and columns, whichever part the selected cell is in', async (t) => {
  const { page, cell, wheel, selected, shows } = await open(t, { ...SHEET, frozenRows: 2, frozenCols: 1 });
  for (const name of ['A1', 'C1', 'A5', 'C5']) {
    await cell(name).click();
    await wheel('down', 700);
    await wheel('right', 700);
    assert.equal(await selected(), name);
    await wheel('up', 700);
    await wheel('left', 700);
  }
  await wheel('down', 700);
  await wheel('right', 700);
  await page.keyboard.press('ArrowUp');
  assert.equal(await selected(), 'C4');
  await shows('C4');
});

test('scrolling is free on a narrow screen, by touch', async (t) => {
  const { page, cell, place, selected, settle } = await open(t, SHEET, { width: 390, height: 700 }, true);
  await cell('B5').tap();
  const session = await page.context().newCDPSession(page);
  /** False once the edge is reached. */
  const swipe = async (xDistance: number, yDistance: number, first: boolean) => {
    const was = await place();
    const [before, end, least] = yDistance ? [was.top, was.maxTop, 100] : [was.left, was.maxLeft, 50];
    if (!first && end - before < 1) return false;
    const send = (type: string, touchPoints: { x: number; y: number }[]) => session.send('Input.dispatchTouchEvent', { type, touchPoints });
    await send('touchStart', [{ x: 250, y: 500 }]);
    for (let step = 1; step <= 10; step += 1) await send('touchMove', [{ x: 250 + (xDistance * step) / 10, y: 500 + (yDistance * step) / 10 }]);
    await send('touchEnd', []);
    await settle();
    await settle();
    const now = await place();
    const after = yDistance ? now.top : now.left;
    // How far a swipe glides differs, so a later one may move less and end at the edge.
    assert.ok(after > before + least || (!first && after > before && end - after < 1), `moved on: ${JSON.stringify([was, now])}`);
    return end - after >= 1;
  };
  for (let i = 0, more = true; more && i < 6; i += 1) more = await swipe(0, -250, i === 0);
  for (let i = 0, more = true; more && i < 6; i += 1) more = await swipe(-150, 0, i === 0);
  assert.equal(await selected(), 'B5');
});

test('scrolling is free in a narrow window, and typing in a column wider than it follows the text', async (t) => {
  const { page, cell, wheel, selected, place, settle, shows } = await open(t, { ...SHEET, wide: 600 }, { width: 390, height: 700 });
  await cell('B5').click();
  await wheel('down');
  await wheel('right');
  await shows('T100');
  assert.equal(await selected(), 'B5');
  await page.keyboard.type('a');
  await settle();
  await settle();
  const { top, left } = await place();
  assert.ok(top <= 120 && left <= 600, `the cell is back: ${top}, ${left}`);
  for (const letter of 'bcdef') {
    await page.keyboard.type(letter);
    await settle();
    assert.equal((await place()).left, left, 'the sheet does not shake while typing');
  }
  assert.equal(await page.locator('[role="gridcell"] input').inputValue(), 'abcdef');
});

test('a sheet moved by its scrollbar stays where it was put', async (t) => {
  const { page, cell, place, selected, stays } = await open(t, SHEET);
  await cell('B5').click();
  await page.evaluate(() => { document.querySelector('[role="grid"]')!.parentElement!.scrollTo(900, 1800); });
  await stays(async () => {});
  assert.deepEqual([(await place()).top, (await place()).left], [1800, 900]);
  assert.equal(await selected(), 'B5');
});

test('a range keeps its cells while the sheet scrolls, and Shift with a press far away extends it there', async (t) => {
  const { page, cell, wheel, selected, stays } = await open(t, SHEET);
  await cell('B5').click();
  await cell('C7').click({ modifiers: ['Shift'] });
  await wheel('down', 500, 3);
  assert.equal(await selected(), 'B5:C7');
  await stays(() => cell('D60').click({ modifiers: ['Shift'] }));
  assert.equal(await selected(), 'B5:D60');
  // The same when the focus was outside the sheet.
  await page.getByLabel('Before', { exact: true }).click();
  await stays(() => cell('D58').click({ modifiers: ['Shift'] }));
  assert.equal(await selected(), 'B5:D58');
});

test("another person's selection does not move the sheet", async (t) => {
  const { page, cell, wheel, stays, selected } = await open(t, SHEET);
  await cell('B5').click();
  await wheel('down', 500, 3);
  await stays(() => page.evaluate(() => (window as any).__peer(90, 3)));
  await wheel('down', 500);
  assert.match(await cell('D91').getAttribute('style'), /rgb\(255, 0, 0\)|#ff0000/);
  assert.equal(await selected(), 'B5');
});

for (const [what, change] of [
  ['a row below', () => (window as any).__others.addRow(9)],
  ['a row above', () => (window as any).__others.addRow(1)],
  ['a column', () => (window as any).__others.addCol(1)],
] as const) {
  test(`${what} that someone else adds does not move the sheet`, async (t) => {
    const { page, cell, wheel, stays, shows, selected } = await open(t, SHEET);
    await cell('B5').click();
    await wheel('down', 500, 3);
    await stays(() => page.evaluate(change));
    const now = what === 'a row above' ? 'B6' : what === 'a column' ? 'C5' : 'B5';
    assert.equal(await selected(), now, 'the same cell is selected');
    await page.keyboard.press('ArrowDown');
    await shows(`${now[0]}${Number(now[1]) + 1}`);
  });
}

test('a selected row that someone else deletes does not move the sheet', async (t) => {
  const { page, cell, wheel, stays } = await open(t, SHEET);
  await cell('B5').click();
  await wheel('down', 500, 3);
  await stays(() => page.evaluate(() => (window as any).__others.deleteRow(4)));
});

test('scrolling is free in a filtered sheet', async (t) => {
  const { page, cell, wheel, selected, shows } = await open(t, SHEET);
  await page.getByLabel(/^Column A.* menu$/).click();
  await page.getByPlaceholder('Value…').fill('even');
  await page.getByRole('button', { name: 'Apply filter' }).click();
  assert.equal(await page.locator('[role="grid"]').getAttribute('aria-rowcount'), '51');
  await cell('B5').click();
  await wheel('down');
  await shows('B50');
  // The fifth row shown is row 9 of the sheet, which holds the fifth even number.
  assert.equal(await selected(), 'B9');
  await page.keyboard.press('ArrowDown');
  await shows('B6');
});

for (const [name, key, next] of [['down', 'ArrowDown', 'B6'], ['up', 'ArrowUp', 'B4'], ['right', 'ArrowRight', 'C5'], ['left', 'ArrowLeft', 'A5'], ['with Tab', 'Tab', 'C5']] as const) {
  test(`after scrolling away, moving ${name} goes on from the selected cell and shows it`, async (t) => {
    const { page, cell, wheel, selected, shows } = await open(t, SHEET);
    await cell('B5').click();
    await wheel('down', 700);
    await wheel('right', 700);
    await page.keyboard.press(key);
    assert.equal(await selected(), next);
    await shows(next);
  });
}

test('after scrolling away, typing, Enter and F2 edit the selected cell and show it', async (t) => {
  const { page, cell, wheel, at, shows } = await open(t, { ...SHEET, frozenRows: 1, frozenCols: 1 });
  for (const [key, text] of [[null, 'Coffee'], ['Enter', 'Coffee pot'], ['F2', 'Coffee pot pot']] as const) {
    await cell('B5').click();
    await wheel('down', 700);
    await wheel('right', 700);
    if (key) await page.keyboard.press(key);
    await page.keyboard.type(key ? ' pot' : 'Coffee');
    await shows('B5');
    await page.keyboard.press('Enter');
    assert.equal(await at(4, 1), text);
  }
});

test('after scrolling away, copy and paste use the selected cell', async (t) => {
  const { page, cell, wheel, at, stays, selected } = await open(t, SHEET);
  await cell('B5').click();
  await wheel('down', 700);
  await stays(() => page.keyboard.press('Control+c'));
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'Tea');
  await page.evaluate(() => navigator.clipboard.writeText('Milk'));
  await page.keyboard.press('Control+v');
  assert.equal(await at(4, 1), 'Milk');
  assert.equal(await selected(), 'B5');
});

test('an open editor scrolled away keeps its text, takes more of it and saves it', async (t) => {
  const { page, cell, wheel, at, shows } = await open(t, { ...SHEET, frozenRows: 1, frozenCols: 1 });
  await cell('B5').click();
  await page.keyboard.type('Green');
  await wheel('down', 700);
  await wheel('right', 700);
  await page.keyboard.type(' tea');
  await shows('B5');
  assert.equal(await page.locator('[role="gridcell"] input').inputValue(), 'Green tea');
  await wheel('down', 700);
  await page.getByLabel('After', { exact: true }).click();
  assert.equal(await at(4, 1), 'Green tea');
});

test('the formula bar edits the selected cell while it is out of view, and the sheet stays', async (t) => {
  const { page, cell, wheel, at, stays, shows, selected } = await open(t, SHEET);
  await cell('B5').click();
  await wheel('down', 700, 2);
  await stays(async () => {
    await page.getByLabel('Formula bar').click();
    await page.keyboard.press('End');
    await page.keyboard.type(' leaf');
  });
  await wheel('down', 300, 1);
  await page.keyboard.press('Enter');
  assert.equal(await at(4, 1), 'Tea leaf');
  assert.equal(await selected(), 'B6');
  await shows('B6');
});

test('a formula being typed takes a cell pressed far away, and the sheet stays', async (t) => {
  const { page, cell, wheel, at, stays } = await open(t, SHEET);
  await cell('B5').click();
  await page.keyboard.type('=');
  await wheel('down', 700, 2);
  await stays(() => cell('A50').click());
  assert.equal(await page.locator('[role="gridcell"] input').inputValue(), '=A50');
  await page.keyboard.press('Enter');
  assert.match(String(await at(4, 1)), /^=/);
});

test('tabbing into the sheet shows the selected cell', async (t) => {
  const { page, cell, wheel, shows, selected } = await open(t, { ...SHEET, frozenRows: 1, frozenCols: 1 });
  for (const [from, key] of [['After', 'Shift+Tab'], ['last button', 'Tab']] as const) {
    await cell('C5').click();
    await wheel('down', 700);
    await wheel('right', 700);
    await page.getByLabel('After', { exact: true }).click();
    if (from !== 'After') await page.getByLabel('Formula bar').click();
    await page.keyboard.press(key);
    for (let i = 0; i < 4 && !await page.evaluate(() => document.activeElement?.matches('[role="gridcell"], [role="grid"]')); i += 1) await page.keyboard.press(key);
    await shows('C5');
    assert.equal(await selected(), 'C5');
  }
});

test('coming back to the window leaves the sheet where it was', async (t) => {
  const { page, cell, wheel, stays } = await open(t, SHEET);
  await cell('B5').click();
  await wheel('down', 700);
  // What the browser sends when its window is left and entered again: the focused element itself stays the same.
  await stays(() => page.evaluate(() => {
    const el = document.activeElement!;
    el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    el.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  }));
});

test('focus that has left for another field is not taken back when the selected cell scrolls into view', async (t) => {
  const { page, cell, wheel } = await open(t, SHEET);
  await cell('B5').click();
  await wheel('down', 700);
  await page.getByLabel('Before', { exact: true }).click();
  await wheel('up', 700);
  await page.keyboard.type('note');
  assert.equal(await page.getByLabel('Before', { exact: true }).inputValue(), 'note');
});

test('a date typed on a selected cell is the date that was typed', async (t) => {
  const { page, cell, at, errors } = await open(t, { ...SHEET, dates: 2 });
  const { keyboard } = page;
  const keys = await dateKeys(page);
  await cell('C3').click();
  await keyboard.type(keys('2026-12-25'));
  await keyboard.press('Enter');
  assert.equal(await at(2, 2), '2026-12-25');
  // The next cell is selected: a two-digit year is of this century.
  await keyboard.type(keys('26-10-07'));
  await keyboard.press('Enter');
  assert.equal(await at(3, 2), '2026-10-07');
  // Over a date that is there; left by a click elsewhere.
  await cell('C3').click();
  await keyboard.type(keys('2027-01-31'));
  await cell('A1').click();
  assert.equal(await at(2, 2), '2027-01-31');
  // Opened with a double-click.
  await cell('C6').dblclick();
  await keyboard.type(keys('2026-11-30'));
  await keyboard.press('Enter');
  assert.equal(await at(5, 2), '2026-11-30');
  assert.deepEqual(errors, []);
});

test('a date typed the way the sheet shows it, year first, is that date in every browser', async (t) => {
  const { page, cell, at, errors } = await open(t, { ...SHEET, dates: 2 });
  const { keyboard } = page;
  const notice = page.getByText('That date was not finished, so it was not saved.');
  await cell('C3').click();
  for (const [row, typed, date] of [[2, '2026-12-25', '2026-12-25'], [3, '2026-07-01', '2026-07-01'], [4, '2026/7/1', '2026-07-01'], [5, '2026.11.30', '2026-11-30']] as const) {
    await keyboard.type(typed);
    await keyboard.press('Enter');
    assert.equal(await at(row, 2), date, typed);
  }
  assert.equal(await notice.count(), 0);
  // Over a date that is there, opened with a double-click and left by a click elsewhere.
  await cell('C3').dblclick();
  await keyboard.type('2027-01-31');
  await cell('A1').click();
  assert.equal(await at(2, 2), '2027-01-31');
  for (const typed of ['2026-12', '2026-02-31']) {
    await cell('C3').click();
    await keyboard.type(typed);
    await keyboard.press('Enter');
    await notice.waitFor();
    assert.equal(await at(2, 2), '2027-01-31', typed);
  }
  // More than a date is text, as when it begins with a letter.
  await cell('C7').click();
  await keyboard.type('2026-27 budget');
  await keyboard.press('Enter');
  assert.equal(await at(6, 2), '2026-27 budget');
  assert.deepEqual(errors, []);
});

test('a date left half typed changes nothing and says so; Escape and other text work as before', async (t) => {
  const { page, cell, at } = await open(t, { ...SHEET, dates: 2 });
  const { keyboard } = page;
  const keys = await dateKeys(page);
  await cell('C3').click();
  await keyboard.type(keys('2026-12-25'));
  await keyboard.press('Enter');
  await cell('C3').click();
  await keyboard.type('11');
  await keyboard.press('Enter');
  await page.getByText('That date was not finished, so it was not saved.').waitFor();
  assert.equal(await at(2, 2), '2026-12-25');
  await cell('C3').click();
  await keyboard.type('11');
  await keyboard.press('Escape');
  assert.equal(await at(2, 2), '2026-12-25');
  await cell('C4').click();
  await keyboard.type('after lunch 2');
  await keyboard.press('Enter');
  assert.equal(await at(3, 2), 'after lunch 2');
  await cell('C5').click();
  await keyboard.type('=1+1');
  await keyboard.press('Enter');
  assert.equal(await at(4, 2), '=1+1');
});

test('where the first digit does not reach the date field, the typing goes on as text with every digit', async (t) => {
  const { page, cell, at } = await open(t, { ...SHEET, dates: 2 });
  await cell('C3').click();
  // A key event made by a script opens the field and writes nothing, as in such a browser.
  await cell('C3').evaluate((el: HTMLElement) => el.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true, cancelable: true })));
  await page.locator('[data-cell="2:2"] input[type="date"]').waitFor();
  await page.keyboard.type('026-12-25');
  await page.keyboard.press('Enter');
  assert.equal(await at(2, 2), '2026-12-25');
});

test('copy, cut and paste work on the focused cell when the browser sends them to the page', async (t) => {
  const { page, cell, at, settle } = await open(t, SHEET);
  // As Firefox does while no text is selected. Returns what is on the clipboard then, and whether the sheet took the event.
  const send = (type: string, text = '') => page.evaluate(([name, given]: string[]) => {
    const clipboardData = new DataTransfer();
    if (given) clipboardData.setData('text/plain', given);
    const taken = !document.body.dispatchEvent(new ClipboardEvent(name!, { clipboardData, bubbles: true, cancelable: true }));
    return { taken, text: clipboardData.getData('text/plain') };
  }, [type, text]);

  await cell('B5').click();
  assert.deepEqual(await send('copy'), { taken: true, text: 'Tea' });
  await cell('D2').click();
  assert.equal((await send('paste', 'one\ttwo')).taken, true);
  await settle();
  assert.deepEqual([await at(1, 3), await at(1, 4)], ['one', 'two']);
  await cell('B5').click();
  assert.deepEqual(await send('cut'), { taken: true, text: 'Tea' });
  await settle();
  assert.equal(await at(4, 1), null);

  // Outside the sheet they are left alone, and a cell takes a real paste once.
  await page.getByLabel('Before', { exact: true }).click();
  assert.equal((await send('paste', 'no')).taken, false);
  await page.evaluate(() => navigator.clipboard.writeText('real'));
  await cell('C3').click();
  await page.keyboard.press('ControlOrMeta+v');
  await settle();
  assert.equal(await at(2, 2), 'real');
});

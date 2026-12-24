import assert from 'node:assert/strict';
import test, { after, before, type TestContext } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Typing on a chosen cell in a real browser, with real composition events: Chinese, Japanese and Korean, dead keys, emoji.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const HARNESS = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { cellKey, createEmptySnapshot, SHEET_YDOC_KEYS, snapshotToYDoc, yDocToSnapshot } from '@deft/sheet-schema';
import { SheetEditor } from './src/components/sheets/sheet-editor';
import { isEditableEventTarget } from './src/lib/global-shortcuts';

// The app layout acts on keys pressed outside a text field, and on some with Ctrl anywhere.
window.__shortcuts = [];
document.addEventListener('keydown', (e) => {
  if (!e.defaultPrevented && !e.isComposing && (e.ctrlKey || !isEditableEventTarget(e.target))) window.__shortcuts.push(e.key);
});

const snap = createEmptySnapshot(20, 8);
snap.meta.frozenRows = 0;
snap.colMeta[snap.cols[2]].type = 'date';
Object.assign(snap.colMeta[snap.cols[3]], { type: 'select', options: [{ id: 'a', label: 'Open' }] });
snap.colMeta[snap.cols[4]].type = 'checkbox';
const key = (r, c) => cellKey(snap.rows[r], snap.cols[c]);
snap.cells[key(1, 1)] = 'Tea';
snap.cells[key(2, 1)] = 42;
const ydoc = snapshotToYDoc(snap);
window.__at = (r, c) => yDocToSnapshot(ydoc).cells[key(r, c)] ?? null;
window.__write = (r, c, v) => ydoc.transact(() => ydoc.getMap(SHEET_YDOC_KEYS.cells).set(key(r, c), v), 'remote');
window.__addRow = (at) => ydoc.transact(() => ydoc.getArray(SHEET_YDOC_KEYS.rows).insert(at, ['rAdded01']), 'remote');
window.__deleteRow = (r) => ydoc.transact(() => {
  const rows = ydoc.getArray(SHEET_YDOC_KEYS.rows);
  rows.delete(rows.toArray().indexOf(snap.rows[r]), 1);
  ydoc.getMap(SHEET_YDOC_KEYS.deletedRows).set(snap.rows[r], true);
}, 'remote');
createRoot(document.getElementById('root')).render(
  <main data-ready style={{ display: 'flex', flexDirection: 'column', height: '100vh' }}>
    <SheetEditor documentId="d1" ydoc={ydoc} provider={{}} canEdit={!window.__viewer} names={new Map()} />
    <input aria-label="After" />
  </main>);`;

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

async function open(t: TestContext, { touch = false, viewer = false } = {}) {
  const context = await browser.newContext({ viewport: { width: touch ? 390 : 1000, height: 700 }, hasTouch: touch, isMobile: touch, permissions: ['clipboard-read', 'clipboard-write'] });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  page.on('console', (message: any) => { if (message.type() === 'error') errors.push(message.text()); });
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }));
  await page.goto('http://127.0.0.1/');
  await page.evaluate((value: boolean) => { (window as any).__viewer = value; }, viewer);
  await page.addScriptTag({ content: js });
  await page.locator('[data-ready]').waitFor({ state: 'attached' });
  const cdp = await context.newCDPSession(page);
  const cell = (name: string) => page.locator(`[data-cell="${Number(name.slice(1)) - 1}:${name.charCodeAt(0) - 65}"]`);
  /** A key the input method takes: the page sees only that it was one (key code 229). */
  const imeKey = async (key = 'Process') => {
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, windowsVirtualKeyCode: 229 });
  };
  /** The text as it stands while composing. */
  const compose = async (text: string) => {
    await imeKey();
    await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
  };
  const insert = (text: string) => cdp.send('Input.insertText', { text });
  /** Ends a composition with Enter, as an input method does. */
  const accept = async (text: string) => { await imeKey('Enter'); await insert(text); };
  const at = (row: number, col: number) => page.evaluate(([r, c]: number[]) => (window as any).__at(r, c), [row, col]);
  const selected = () => page.locator('[data-sheet-selection-label]').textContent();
  const bar = () => page.getByLabel('Formula bar').inputValue();
  const editor = page.locator('[role="gridcell"] input:not([type="checkbox"])');
  return { page, cell, compose, insert, accept, imeKey, at, selected, bar, editor, errors, keyboard: page.keyboard };
}

test('a Japanese word composed on a chosen cell arrives whole, and the Enter that ends it does not move the cell', async (t) => {
  const { cell, compose, accept, at, selected, bar, errors, keyboard } = await open(t);
  await cell('B2').click();
  for (const text of ['k', 'か', 'かn', 'かんj', 'かんじ', '漢字']) {
    await compose(text);
    assert.equal(await cell('B2').innerText(), text);
    assert.equal(await bar(), text, 'the formula bar follows');
  }
  assert.equal(await at(1, 1), 'Tea', 'nothing is saved yet');
  await accept('漢字');
  assert.equal(await selected(), 'B2');
  await keyboard.press('Enter');
  assert.equal(await at(1, 1), '漢字');
  assert.equal(await selected(), 'B3');
  assert.deepEqual(errors, []);
});

test('the next cell takes a composition too, over a number, and by moving on with Tab', async (t) => {
  const { cell, compose, accept, at, selected, errors, keyboard } = await open(t);
  await cell('B2').click();
  await compose('n');
  await accept('你好');
  await keyboard.press('Enter');
  await compose('z');
  await compose('zai');
  await accept('在');
  await keyboard.press('Tab');
  assert.deepEqual([await at(1, 1), await at(2, 1)], ['你好', '在']);
  assert.equal(await selected(), 'C3');
  assert.deepEqual(errors, []);
});

test('Korean goes from one syllable straight into the next, then on to plain letters', async (t) => {
  const { cell, compose, insert, at, editor, errors, keyboard } = await open(t);
  await cell('A1').click();
  for (const text of ['ㅎ', '하', '한']) await compose(text);
  await insert('한');
  for (const text of ['ㄱ', '그', '글']) await compose(text);
  await insert('글');
  await keyboard.type(' ok');
  assert.equal(await editor.inputValue(), '한글 ok');
  await compose('ㅏ');
  await insert('ㅏ');
  await keyboard.press('Enter');
  assert.equal(await at(0, 0), '한글 okㅏ');
  assert.deepEqual(errors, []);
});

test('Escape cancels the composition only: the cell keeps its value and stays chosen', async (t) => {
  const { cell, compose, imeKey, insert, at, selected, bar, page, errors, keyboard } = await open(t);
  await cell('B2').click();
  await compose('か');
  await imeKey('Escape');
  await compose('');
  assert.equal(await cell('B2').innerText(), 'Tea');
  assert.equal(await bar(), 'Tea');
  assert.equal(await selected(), 'B2');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-cell')), '1:1');
  // After a word that was accepted, only the new composition goes.
  await compose('茶');
  await insert('茶');
  await compose('か');
  await imeKey('Escape');
  await compose('');
  assert.equal(await cell('B2').innerText(), '茶');
  await keyboard.press('Escape');
  assert.equal(await cell('B2').innerText(), 'Tea');
  assert.equal(await at(1, 1), 'Tea');
  await keyboard.type('x');
  await keyboard.press('Enter');
  assert.equal(await at(1, 1), 'x');
  assert.deepEqual(errors, []);
});

test('an emoji and a letter made with a dead key start the cell', async (t) => {
  const { cell, compose, insert, at, errors, keyboard, page } = await open(t);
  await cell('A1').click();
  await insert('👩‍💻');
  await insert('🎉');
  await keyboard.press('Enter');
  assert.equal(await at(0, 0), '👩‍💻🎉');
  // macOS and Linux compose the letter.
  await compose('´');
  await insert('é');
  await keyboard.type('té');
  await keyboard.press('Enter');
  assert.equal(await at(1, 0), 'été');
  // Windows sends the dead key, then the letter without its accent as the key and with it as the text.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Dead', code: 'BracketLeft', windowsVirtualKeyCode: 221 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'e', code: 'KeyE', windowsVirtualKeyCode: 69, text: 'ê', unmodifiedText: 'e' });
  await keyboard.type('tre');
  await keyboard.press('Enter');
  assert.equal(await at(2, 0), 'être');
  assert.deepEqual(errors, []);
});

test('a composition is saved by a press on another cell and by leaving the sheet', async (t) => {
  const { cell, compose, at, selected, errors, page } = await open(t);
  await cell('A1').click();
  await compose('漢字');
  await cell('A5').click();
  assert.equal(await at(0, 0), '漢字');
  assert.equal(await selected(), 'A5');
  await compose('字');
  await page.getByLabel('After', { exact: true }).click();
  assert.equal(await at(4, 0), '字');
  assert.equal(await cell('A5').innerText(), '字', 'shown once');
  assert.deepEqual(errors, []);
});

test('the open editor and the formula bar also keep the Enter and Escape of a composition to themselves', async (t) => {
  const { cell, compose, accept, imeKey, at, selected, editor, errors, keyboard, page } = await open(t);
  await cell('B2').click();
  await keyboard.press('F2');
  await compose('か');
  await imeKey('Escape');
  await compose('');
  assert.equal(await editor.inputValue(), 'Tea');
  await compose('かんじ');
  await accept('漢字');
  assert.equal(await selected(), 'B2');
  assert.equal(await editor.inputValue(), 'Tea漢字');
  await keyboard.press('Enter');
  assert.equal(await at(1, 1), 'Tea漢字');
  await cell('A1').click();
  await page.getByLabel('Formula bar').click();
  await compose('かんじ');
  await accept('漢字');
  assert.equal(await selected(), 'A1');
  await keyboard.press('Enter');
  assert.equal(await at(0, 0), '漢字');
  assert.deepEqual(errors, []);
});

test('a composition on a cell scrolled out of view brings it back, and a composed formula takes a pressed cell', async (t) => {
  const { cell, compose, insert, at, editor, errors, keyboard, page } = await open(t);
  await cell('A1').click();
  await page.setViewportSize({ width: 600, height: 300 });
  await page.evaluate(() => { document.querySelector('[role="grid"]')!.parentElement!.scrollTo(400, 400); });
  await compose('漢字');
  await insert('漢字');
  assert.equal(await page.evaluate(() => document.querySelector('[role="grid"]')!.parentElement!.scrollTop), 0);
  await keyboard.press('Enter');
  assert.equal(await at(0, 0), '漢字');
  await insert('=');
  await cell('B2').click();
  assert.equal(await editor.inputValue(), '=B2');
  await keyboard.press('Enter');
  assert.match(String(await at(1, 0)), /^=#/);
  assert.deepEqual(errors, []);
});

test('a key right after a press finds the caret in the chosen cell, wherever the press left it', async (t) => {
  const { cell, at, compose, accept, page, errors, keyboard } = await open(t);
  await page.evaluate(() => navigator.clipboard.writeText('Milk'));
  await cell('B2').click();
  // The press is over and the caret is still outside the sheet, as before the browser has told of its move.
  await page.evaluate(() => {
    window.addEventListener('keydown', (e) => { if (e.key === 'v') document.getSelection()!.collapse(document.body, 0); }, true);
  });
  await keyboard.press('Control+v');
  assert.equal(await at(1, 1), 'Milk');
  // A range made with Shift and a press: its first cell takes the text.
  await cell('A5').click();
  await cell('B7').click({ modifiers: ['Shift'] });
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-cell')), '4:0');
  await compose('かんじ');
  await accept('漢字');
  await keyboard.press('Enter');
  assert.equal(await at(4, 0), '漢字');
  assert.deepEqual(errors, []);
});

test('copy and paste reach a tick box and a pick-list cell chosen after a cell that takes text', async (t) => {
  const { cell, at, page, errors, keyboard } = await open(t);
  // The caret may still be outside the sheet when the key comes.
  await page.evaluate(() => {
    window.addEventListener('keydown', (e) => { if (e.key === 'v' || e.key === 'x') document.getSelection()!.collapse(document.body, 0); }, true);
  });
  for (const name of ['E2', 'D2']) {
    await cell('B2').click();
    await cell(name).click({ position: { x: 5, y: 5 } });
    await page.evaluate(() => navigator.clipboard.writeText('Milk'));
    await keyboard.press('Control+v');
    assert.equal(await at(1, name === 'E2' ? 4 : 3), 'Milk', name);
    await cell('B3').click();
    await cell(name).click({ position: { x: 5, y: 5 } });
    await page.waitForTimeout(100);
    await keyboard.press('Control+x');
    assert.equal(await at(1, name === 'E2' ? 4 : 3), null, name);
    await cell('A9').click();
    await keyboard.press('Control+v');
    assert.equal(await at(8, 0), 'Milk', name);
    await keyboard.press('Delete');
  }
  assert.deepEqual(errors, []);
});

test('a sign typed after composed text is text, not a shortcut of the app; one with Ctrl still is', async (t) => {
  const { cell, compose, insert, editor, page, errors, keyboard } = await open(t);
  const shortcuts = () => page.evaluate(() => (window as any).__shortcuts.splice(0).filter((key: string) => !['Control', 'Shift'].includes(key)));
  await cell('A1').click();
  await compose('뭐');
  await insert('뭐');
  await shortcuts();
  await keyboard.type('?');
  assert.equal(await editor.inputValue(), '뭐?');
  assert.deepEqual(await shortcuts(), []);
  await keyboard.press('Escape');
  await insert('뭐');
  await shortcuts();
  await keyboard.press('Control+k');
  assert.deepEqual(await shortcuts(), ['k']);
  assert.deepEqual(errors, []);
});

test('Safari sends the Enter after the composition has ended: it does not move the cell either', async (t) => {
  const { cell, compose, insert, imeKey, at, selected, keyboard } = await open(t);
  await cell('A1').click();
  await compose('かんじ');
  await insert('漢字');
  await imeKey('Enter');
  assert.equal(await selected(), 'A1');
  await keyboard.press('Enter');
  assert.equal(await at(0, 0), '漢字');
});

test('while composing, a change by someone else elsewhere leaves the text alone', async (t) => {
  const { cell, compose, accept, at, page, selected, errors, keyboard } = await open(t);
  await cell('B2').click();
  await compose('か');
  await page.evaluate(() => { (window as any).__write(5, 5, 'Theirs'); (window as any).__addRow(0); });
  assert.equal(await selected(), 'B3', 'the cell moved down');
  await compose('かん');
  await accept('漢');
  await keyboard.press('Enter');
  assert.equal(await at(1, 1), '漢');
  // The row being typed in goes: the text is not written anywhere else, and is quoted.
  await compose('字');
  await page.evaluate(() => (window as any).__deleteRow(2));
  await page.getByText('That cell is no longer visible, so your text was not saved: “字”').waitFor();
  assert.equal(await page.getByText('字', { exact: true }).count(), 0);
  assert.deepEqual(errors, []);
});

test('a date column takes composed text; a pick-list and a tick box keep their own ways', async (t) => {
  const { cell, compose, accept, at, page, errors, keyboard } = await open(t);
  await cell('C1').click();
  await compose('らいしゅう');
  await accept('来週');
  await keyboard.press('Enter');
  assert.equal(await at(0, 2), '来週');
  await cell('D1').click();
  await keyboard.press('Enter');
  await page.getByLabel('Pick-list value').selectOption({ label: 'Open' });
  assert.equal(await at(0, 3), 'a');
  await cell('E1').click({ position: { x: 5, y: 5 } });
  await keyboard.press('Space');
  assert.equal(await at(0, 4), true);
  await page.getByRole('checkbox', { name: 'Checkbox row 1 col 5' }).click();
  assert.equal(await at(0, 4), false);
  assert.deepEqual(errors, []);
});

test('keys, Delete, F2, copy, cut, paste and undo on a chosen cell work as before, and the browser writes nothing itself', async (t) => {
  const { cell, at, selected, page, errors, keyboard } = await open(t);
  await cell('B2').click();
  for (const [key, to] of [['ArrowDown', 'B3'], ['ArrowUp', 'B2'], ['ArrowRight', 'C2'], ['ArrowLeft', 'B2'], ['Tab', 'C2'], ['Shift+Tab', 'B2'], ['End', 'H2'], ['Home', 'A2'], ['ArrowRight', 'B2'], ['Shift+ArrowDown', 'B2:B3'], ['Control+a', 'A1:H20']] as const) {
    await keyboard.press(key);
    assert.equal(await selected(), to, key);
  }
  await cell('B2').click();
  await keyboard.press('Control+b');
  await keyboard.press('Control+c');
  await keyboard.press('Delete');
  assert.equal(await at(1, 1), null);
  await keyboard.press('Control+z');
  assert.equal(await at(1, 1), 'Tea');
  await cell('A7').click();
  await keyboard.press('Control+v');
  assert.equal(await at(6, 0), 'Tea');
  await keyboard.press('Control+x');
  assert.equal(await at(6, 0), null);
  await cell('B2').click();
  await keyboard.press('F2');
  await keyboard.type(' pot');
  await keyboard.press('Escape');
  assert.equal(await cell('B2').innerText(), 'Tea');
  await page.evaluate(() => document.execCommand('undo'));
  assert.equal(await cell('B2').innerText(), 'Tea');
  assert.deepEqual(errors, []);
});

test('a screen reader hears the chosen cell as it did: the focused thing is the cell, by its place and its text', async (t) => {
  const { cell, compose, page } = await open(t);
  await cell('B2').click();
  const read = async () => {
    const cdp = await page.context().newCDPSession(page);
    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    const focused = nodes.filter((node: any) => node.properties?.some((p: any) => p.name === 'focused' && p.value.value === true) && node.role.value !== 'RootWebArea');
    return focused.map((node: any) => [node.role.value, node.name.value || node.value?.value]);
  };
  assert.deepEqual(await read(), [['gridcell', 'Tea']]);
  assert.equal(await cell('B2').getAttribute('aria-colindex'), '2');
  await compose('か');
  assert.equal((await read())[0]![0], 'gridcell');
});

test('on a touch screen, and for someone who may only read, a chosen cell takes no text, so no keyboard opens', async (t) => {
  for (const how of [{ touch: true }, { viewer: true }]) {
    const { cell, page } = await open(t, how);
    if ('touch' in how) await cell('B2').tap(); else await cell('B2').click();
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-cell')), '1:1');
    assert.equal(await page.locator('[contenteditable]').count(), 0);
  }
});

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
import React, { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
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
window.__listDeleted = () => ydoc.transact(() => {
  ydoc.getMap(SHEET_YDOC_KEYS.deletedRows).set(snap.rows[0], true);
  ydoc.getMap(SHEET_YDOC_KEYS.deletedCols).set(snap.cols[0], true);
}, 'remote');
window.__setColumn = (c, meta) => ydoc.transact(() => {
  const metas = ydoc.getMap(SHEET_YDOC_KEYS.colMeta);
  metas.set(snap.cols[c], { ...metas.get(snap.cols[c]), ...meta });
}, 'remote');
const comments = [[1, 1], [4, 1]].map(([r, c], i) => ({
  id: 'c' + i, resolved_at: null, anchor: { kind: 'sheet_range', startRowId: snap.rows[r], endRowId: snap.rows[r], startColId: snap.cols[c], endColId: snap.cols[c], rowIds: [snap.rows[r]], colIds: [snap.cols[c]] },
}));
// Something else on the page that keeps updating.
let restless;
function Restless() {
  const [count, setCount] = useState(0);
  const [on, setOn] = useState(false);
  restless = setOn;
  useEffect(() => { if (on) setCount(count + 1); }, [on, count]);
  return null;
}
window.__restless = (on) => restless(on);
/** The next event of this kind finds so many updates in a row that React refuses the first one made for it. */
window.__crowd = (kind) => {
  // An update left over from the crowd before would count too, and React would then refuse one of these and not the letter.
  flushSync(() => restless(false));
  window.addEventListener(kind, () => {
    try {
      for (let update = 0; update < 52; update += 1) flushSync(() => restless(update + 1));
    } catch {
      throw new Error('React refused the crowd, not what was typed');
    }
  }, { capture: true, once: true });
};
function App() {
  const [canEdit, setCanEdit] = useState(!window.__viewer);
  window.__setCanEdit = setCanEdit;
  return (
    <main data-ready style={{ display: 'flex', flexDirection: 'column', height: '100vh' }}>
      <SheetEditor documentId="d1" ydoc={ydoc} provider={{}} canEdit={canEdit} names={new Map()} comments={window.__comments ? comments : []} />
      <input aria-label="After" />
      <Restless />
    </main>
  );
}
createRoot(document.getElementById('root')).render(<App />);`;

let css = '';
let js = '';
let productionJs = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/components/sheets']);
  const bundle = async (mode: string) => (await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent',
    banner: { js: 'var process = { env: { NODE_ENV: "' + mode + '" } };' },
    define: { 'process.env.NODE_ENV': JSON.stringify(mode), 'process.env.NEXT_PUBLIC_API_URL': '"http://deft.test"' },
    alias: { '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'), '@': path.join(web, 'src') },
  })).outputFiles[0].text;
  [js, productionJs] = await Promise.all([bundle('test'), bundle('production')]);
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function open(t: TestContext, { touch = false, viewer = false, comments = false, plaintextOnly = true, production = false } = {}) {
  const context = await browser.newContext({ viewport: { width: touch ? 390 : 1000, height: 700 }, hasTouch: touch, isMobile: touch, permissions: ['clipboard-read', 'clipboard-write'] });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  page.on('console', (message: any) => { if (message.type() === 'error') errors.push(message.text()); });
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }));
  await page.goto('http://127.0.0.1/');
  await page.evaluate((value: object) => Object.assign(window, value), { __viewer: viewer, __comments: comments });
  // A browser that does not know "plaintext-only" takes such an element for one that is no text field.
  if (!plaintextOnly) await page.evaluate(() => {
    const own = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'contentEditable')!;
    Object.defineProperty(HTMLElement.prototype, 'contentEditable', {
      get(this: HTMLElement) { return ['true', 'false'].includes(this.getAttribute('contenteditable') ?? '') ? own.get!.call(this) : 'inherit'; },
      set(this: HTMLElement, value: string) { if (!['true', 'false'].includes(value)) throw new SyntaxError(value); own.set!.call(this, value); },
    });
  });
  await page.addScriptTag({ content: production ? productionJs : js });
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
  /** An editing command from the browser's own menu, without a key the page could act on. */
  const command = (name: string) => cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Shift', windowsVirtualKeyCode: 16, commands: [name] });
  const insert = (text: string) => cdp.send('Input.insertText', { text });
  /** Ends a composition with Enter, as an input method does. */
  const accept = async (text: string) => { await imeKey('Enter'); await insert(text); };
  /** The same in Safari: the Enter comes right behind the end of the composition. */
  const acceptLate = (text: string) => Promise.all([insert(text), imeKey('Enter')]);
  const at = (row: number, col: number) => page.evaluate(([r, c]: number[]) => (window as any).__at(r, c), [row, col]);
  const selected = () => page.locator('[data-sheet-selection-label]').textContent();
  const bar = () => page.getByLabel('Formula bar').inputValue();
  const editor = page.locator('[role="gridcell"] input:not([type="checkbox"])');
  return { page, cell, compose, command, insert, accept, acceptLate, imeKey, at, selected, bar, editor, errors, keyboard: page.keyboard };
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
  const { cell, compose, acceptLate, at, selected, keyboard } = await open(t);
  await cell('A1').click();
  await compose('かんじ');
  await acceptLate('漢字');
  assert.equal(await selected(), 'A1');
  await keyboard.press('Enter');
  assert.equal(await at(0, 0), '漢字');
});

test('while composing, a change by someone else elsewhere leaves the text alone', async (t) => {
  const { cell, compose, accept, at, page, selected, errors, keyboard } = await open(t);
  await cell('B2').click();
  await compose('か');
  await page.evaluate(() => { (window as any).__write(5, 5, 'Theirs'); (window as any).__addRow(0); });
  // The cell moved down, once the change is drawn.
  await page.waitForFunction(() => document.querySelector('[data-sheet-selection-label]')?.textContent === 'B3');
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

test('a screen reader hears the content of a chosen cell that has a comment, and that there is one', async (t) => {
  const { cell, compose, page } = await open(t, { comments: true });
  const name = async () => {
    const cdp = await page.context().newCDPSession(page);
    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    const node = nodes.find((n: any) => n.properties?.some((p: any) => p.name === 'focused' && p.value.value === true) && n.role.value !== 'RootWebArea');
    return [node.role.value, node.name.value];
  };
  await cell('B2').click();
  assert.deepEqual(await name(), ['gridcell', 'Tea, has a comment']);
  await cell('B5').click();
  assert.deepEqual(await name(), ['gridcell', 'Empty, has a comment']);
  await compose('か');
  assert.doesNotMatch((await name())[1], /Empty/);
});

test('losing the right to edit ends an open edit at once, shows the saved content and quotes changed text', async (t) => {
  const { cell, compose, insert, at, bar, editor, page, errors, keyboard } = await open(t);
  const setCanEdit = async (value: boolean) => {
    await page.evaluate((v: boolean) => (window as any).__setCanEdit(v), value);
    await page.locator(`[data-cell="1:1"]${value ? ':not([aria-readonly])' : '[aria-readonly]'}`).waitFor();
  };
  const notice = (text: string) => page.getByRole('alert').getByText(`You can no longer edit this sheet, so your text was not saved: “${text}”`, { exact: true });
  await cell('B2').click();
  await setCanEdit(false);
  assert.equal(await page.locator('[contenteditable]').count(), 0);
  await compose('か');
  await insert('漢字');
  await keyboard.type('x');
  assert.equal(await cell('B2').innerText(), 'Tea');
  assert.equal(await at(1, 1), 'Tea');
  assert.equal(await page.getByRole('alert').count(), 0, 'nothing was being typed');
  await setCanEdit(true);

  const ways: Array<[string, string, () => Promise<unknown>]> = [
    ['composing in the cell', 'か', () => compose('か')],
    ['a word typed in the cell', '茶', async () => { await compose('ち'); await insert('茶'); }],
    ['the cell\'s input', 'Tea pot', async () => { await keyboard.press('F2'); await keyboard.type(' pot'); }],
    ['composing in the cell\'s input', 'Tea茶', async () => { await keyboard.press('F2'); await compose('茶'); }],
    ['the formula bar', 'Tea cup', async () => { await page.getByLabel('Formula bar').click(); await keyboard.press('End'); await keyboard.type(' cup'); }],
  ];
  for (const [way, text, type] of ways) {
    await type();
    await setCanEdit(false);
    await notice(text).waitFor();
    assert.equal(await page.getByRole('alert').count(), 1, way);
    assert.equal(await editor.count(), 0, way);
    assert.deepEqual([await cell('B2').innerText(), await bar(), await at(1, 1)], ['Tea', 'Tea', 'Tea'], way);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-cell')), '1:1', way);
    await keyboard.press('Enter');
    assert.equal(await at(1, 1), 'Tea', way);
    await page.getByRole('button', { name: 'Dismiss' }).click();
    // Back again, for example after a reconnection: the cell takes text as before.
    await setCanEdit(true);
    await cell('B2').click();
  }
  // An edit that changed nothing ends without a word.
  for (const start of [() => keyboard.press('F2'), () => page.getByLabel('Formula bar').click()]) {
    await start();
    await setCanEdit(false);
    assert.equal(await editor.count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Commit edit' }).count(), 0);
    assert.equal(await page.getByRole('alert').count(), 0);
    await setCanEdit(true);
    await cell('B2').click();
  }
  await cell('D2').click({ position: { x: 5, y: 5 } });
  await keyboard.press('Enter');
  await setCanEdit(false);
  assert.equal(await page.getByLabel('Pick-list value').count(), 0);
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.deepEqual(errors, []);
});

test('a browser without plain-text editing takes the same text, and no formatting, drops or line breaks', async (t) => {
  const { cell, compose, command, accept, at, page, errors, keyboard } = await open(t, { plaintextOnly: false });
  await cell('B2').click();
  assert.equal(await cell('B2').getAttribute('contenteditable'), 'true');
  const markup = () => cell('B2').evaluate((el: HTMLElement) => el.innerHTML);
  const before = await markup();
  for (const name of ['insertLineBreak', 'insertNewline', 'toggleBold', 'deleteBackward', 'undo']) await command(name);
  assert.equal(await markup(), before);
  await compose('かんじ');
  await accept('漢字');
  const slot = () => cell('B2').locator('[data-cell-typing]').evaluate((el: HTMLElement) => el.innerHTML);
  await command('selectAll');
  for (const name of ['toggleBold', 'toggleItalic', 'insertLineBreak', 'insertNewline']) await command(name);
  assert.equal(await slot(), '漢字');
  await page.getByLabel('After', { exact: true }).evaluate((el: HTMLInputElement) => { el.value = 'dropped'; });
  await keyboard.press('Enter');
  assert.equal(await at(1, 1), '漢字');

  await cell('B2').click();
  const after = page.getByLabel('After', { exact: true });
  await after.evaluate((el: HTMLInputElement) => el.setSelectionRange(0, 7));
  const from = (await after.boundingBox())!;
  const to = (await cell('B2').boundingBox())!;
  await page.mouse.move(from.x + 10, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + 20, to.y + 10, { steps: 5 });
  await page.mouse.up();
  assert.equal(await cell('B2').innerText(), '漢字');
  assert.deepEqual(errors, []);
});

test('Enter, Backspace and letters with key code 229 and no composition work in the cell, its input, the formula bar and the column menu', async (t) => {
  const { cell, imeKey, at, selected, bar, page, editor, errors, keyboard } = await open(t);
  await cell('A1').click();
  await keyboard.press('F2');
  await keyboard.type('one');
  await imeKey('Enter');
  assert.deepEqual([await at(0, 0), await selected()], ['one', 'A2']);
  await page.getByLabel('Formula bar').click();
  await keyboard.type('two');
  assert.equal(await bar(), 'two');
  await imeKey('Enter');
  assert.deepEqual([await at(1, 0), await selected()], ['two', 'A3']);
  await cell('A1').click();
  await imeKey('Backspace');
  assert.equal(await at(0, 0), null);
  await imeKey('Enter');
  assert.equal(await editor.count(), 1, 'Enter opens the cell');
  await keyboard.press('Escape');
  await page.getByRole('button', { name: 'Column B menu' }).click();
  await page.getByLabel('Column name').fill('Price');
  await imeKey('Enter');
  await page.getByRole('button', { name: 'Column B · Price menu' }).waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.deepEqual(errors, []);
});

test('the Enter that ends a composition is kept once, also in the formula bar and the column menu, and the next one counts', async (t) => {
  const { cell, compose, acceptLate, imeKey, at, selected, page, errors } = await open(t);
  await cell('A1').click();
  await page.getByLabel('Formula bar').click();
  await compose('かんじ');
  await acceptLate('漢字');
  assert.equal(await selected(), 'A1');
  await imeKey('Enter');
  assert.deepEqual([await at(0, 0), await selected()], ['漢字', 'A2']);
  await page.getByRole('button', { name: 'Column B menu' }).click();
  await page.getByLabel('Column name').fill('');
  await compose('ねだん');
  await acceptLate('値段');
  assert.equal(await page.getByRole('dialog').count(), 1);
  await imeKey('Enter');
  await page.getByRole('button', { name: 'Column B · 値段 menu' }).waitFor();
  assert.deepEqual(errors, []);
});

test('an Enter with key code 229 that is pressed after a composition counts: a moment later, after its own Enter, or in another field', async (t) => {
  const { cell, compose, insert, accept, imeKey, at, selected, page, errors } = await open(t);
  await cell('A1').click();
  await compose('かんじ');
  await insert('漢字');
  await page.waitForTimeout(80);
  await imeKey('Enter');
  assert.deepEqual([await at(0, 0), await selected()], ['漢字', 'A2']);
  await compose('かんじ');
  await accept('漢字');
  assert.equal(await selected(), 'A2');
  await imeKey('Enter');
  assert.deepEqual([await at(1, 0), await selected()], ['漢字', 'A3']);
  // The composition ends in the cell, and the Enter comes in the formula bar.
  await compose('茶');
  await page.evaluate(() => document.querySelector<HTMLElement>('[data-sheet-formula-input]')!.focus());
  await imeKey('Enter');
  assert.deepEqual([await at(2, 0), await selected()], ['茶', 'A4']);
  assert.deepEqual(errors, []);
});

test('a composition whose first key shows its letter starts in the cell, and the next one goes on there', async (t) => {
  const { cell, compose, insert, imeKey, at, errors, keyboard, page } = await open(t);
  await cell('B2').click();
  for (const [key, text] of [['k', 'か'], ['j', '字']] as const) {
    await imeKey(key);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-cell')), '1:1');
    await compose(text);
    await insert(text);
  }
  assert.equal(await cell('B2').innerText(), 'か字');
  await keyboard.press('Enter');
  assert.equal(await at(1, 1), 'か字');
  assert.deepEqual(errors, []);
});

test('the Cancel button of the formula bar cancels what is being typed in the cell', async (t) => {
  const { cell, compose, insert, at, bar, page, errors, keyboard } = await open(t);
  const cancel = page.getByRole('button', { name: 'Cancel edit' });
  await cell('B2').click();
  await compose('かんじ');
  await cancel.click();
  assert.deepEqual([await at(1, 1), await cell('B2').innerText(), await bar()], ['Tea', 'Tea', 'Tea']);
  await compose('字');
  await insert('字');
  await cancel.click();
  assert.deepEqual([await at(1, 1), await cell('B2').innerText()], ['Tea', 'Tea']);
  await keyboard.type('x');
  await cancel.click();
  assert.deepEqual([await at(1, 1), await cell('B2').innerText()], ['Tea', 'Tea']);
  // The cell is chosen and ready, and the other button saves.
  await compose('茶');
  await page.getByRole('button', { name: 'Commit edit' }).click();
  assert.deepEqual([await at(1, 1), await cell('B2').innerText()], ['茶', '茶']);
  await keyboard.press('ArrowDown');
  await compose('字');
  await insert('字');
  await keyboard.press('Enter');
  assert.equal(await at(2, 1), '字');
  assert.deepEqual(errors, []);
});

test('going to the formula bar goes on with the same text, and nothing is saved before Enter', async (t) => {
  const { cell, compose, insert, at, bar, page, errors, keyboard } = await open(t);
  for (const end of [true, false]) {
    await cell('B2').click();
    await compose('漢字');
    if (end) await insert('漢字');
    await page.getByLabel('Formula bar').click();
    assert.deepEqual([await bar(), await at(1, 1)], ['漢字', 'Tea']);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Formula bar');
    await keyboard.press('End');
    await keyboard.type('!');
    assert.equal(await bar(), '漢字!');
    await keyboard.press('Escape');
    assert.deepEqual([await at(1, 1), await cell('B2').innerText()], ['Tea', 'Tea']);
  }
  await compose('漢字');
  await page.getByLabel('Formula bar').click();
  await keyboard.press('Enter');
  assert.equal(await at(1, 1), '漢字');
  assert.deepEqual(errors, []);
});

test('text the browser hands over after the cell lost the focus changes nothing', async (t) => {
  const { cell, compose, at, page, errors } = await open(t);
  const late = (name: string) => cell(name).evaluate((el: HTMLElement) => {
    (el.querySelector('[data-cell-typing]') ?? el).append('late');
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'late' }));
  });
  await cell('B2').click();
  await compose('漢字');
  await page.getByLabel('After', { exact: true }).click();
  await late('B2');
  assert.deepEqual([await at(1, 1), await cell('B2').innerText()], ['漢字', '漢字']);
  await cell('B2').click();
  await compose('茶');
  await cell('A5').click();
  await late('B2');
  assert.deepEqual([await at(1, 1), await cell('B2').innerText()], ['茶', '茶']);
  assert.equal(await page.locator('[role="gridcell"] input:not([type="checkbox"])').count(), 0);
  assert.deepEqual(errors, []);
});

test('when someone else changes the type of the column being typed in, the cell goes on in the way of that type', async (t) => {
  const { cell, compose, insert, at, editor, page, selected, errors, keyboard } = await open(t);
  const setColumn = (col: number, meta: object) => page.evaluate(([c, m]: [number, object]) => (window as any).__setColumn(c, m), [col, meta]);
  const slots = () => page.locator('[data-cell-typing]').count();
  await cell('B2').click();
  await compose('かん');
  await setColumn(1, { type: 'checkbox' });
  assert.equal(await editor.inputValue(), 'かん', 'the text goes on in the input');
  assert.equal(await slots(), 0);
  await insert('漢');
  await keyboard.press('Escape');
  assert.equal(await cell('B2').innerText(), '');
  assert.equal(await cell('B2').getByRole('checkbox').count(), 1);
  assert.equal(await at(1, 1), 'Tea');

  await cell('A1').click();
  await compose('漢字');
  await setColumn(0, { type: 'select', options: [{ id: 'a', label: 'Open' }] });
  await page.getByText('This column is a pick-list now, so your text was not saved: “漢字”').waitFor();
  assert.deepEqual([await at(0, 0), await cell('A1').innerText(), await selected()], [null, '', 'A1']);
  await keyboard.press('Enter');
  await page.getByLabel('Pick-list value').selectOption({ label: 'Open' });
  assert.equal(await at(0, 0), 'a');
  assert.deepEqual(errors, []);
});

const PICK_LIST = { type: 'select', options: [{ id: 'a', label: 'Open' }] };
const setColumn = (page: any, col: number, meta: object) => page.evaluate(([c, m]: [number, object]) => (window as any).__setColumn(c, m), [col, meta]);
/** No editor is open, B2 shows what is saved, and it is the chosen cell with the focus. */
async function editIsOver({ page, cell, editor, bar, at, selected }: Awaited<ReturnType<typeof open>>) {
  // An edit that ends without a message leaves nothing else to wait for before the page is drawn again.
  await page.getByRole('button', { name: 'Commit edit' }).waitFor({ state: 'detached', timeout: 2000 });
  assert.equal(await page.getByLabel('Pick-list value').count(), 0);
  assert.equal(await editor.count(), 0);
  assert.deepEqual([await cell('B2').innerText(), await bar(), await at(1, 1), await selected()], ['Tea', 'Tea', 'Tea', 'B2']);
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-cell') === '1:1', null, { timeout: 2000 });
}

const WAYS: Array<[string, string, (sheet: Awaited<ReturnType<typeof open>>) => Promise<unknown>]> = [
  ['in the cell', '漢', ({ compose }) => compose('漢')],
  ['in the input after F2', 'Tea pot', async ({ keyboard }) => { await keyboard.press('F2'); await keyboard.type(' pot'); }],
  ['a composition in the input', 'Tea茶', async ({ keyboard, compose }) => { await keyboard.press('F2'); await compose('茶'); }],
  ['in the input after a double click', 'Tea cup', async ({ keyboard, cell }) => { await cell('B2').dblclick(); await keyboard.press('End'); await keyboard.type(' cup'); }],
  ['in the input after a composed word', '漢字a', async ({ keyboard, compose, insert }) => { await compose('漢字'); await insert('漢字'); await keyboard.type('a'); }],
  ['in the formula bar', 'Tea bag', async ({ keyboard, page }) => { await page.getByLabel('Formula bar').click(); await keyboard.press('End'); await keyboard.type(' bag'); }],
];
for (const [way, text, type] of WAYS) {
  test(`typing ends with one message that quotes the text when the column becomes a pick-list: ${way}`, async (t) => {
    const sheet = await open(t);
    const { cell, page, errors } = sheet;
    await cell('B2').click();
    await type(sheet);
    await setColumn(page, 1, PICK_LIST);
    await page.getByRole('alert').getByText(`This column is a pick-list now, so your text was not saved: “${text}”`, { exact: true }).waitFor({ timeout: 2000 });
    await editIsOver(sheet);
    await page.getByRole('button', { name: 'Dismiss' }).click();
    await page.getByLabel('After', { exact: true }).click();
    assert.equal(await page.getByRole('alert').count(), 0, 'told once');
    assert.deepEqual(errors, []);
  });
}

test('an unchanged edit ends without a message when the column becomes a pick-list, and one that began in a pick-list goes on', async (t) => {
  const sheet = await open(t);
  const { cell, at, editor, page, errors, keyboard } = sheet;
  for (const start of [() => keyboard.press('F2'), () => page.getByLabel('Formula bar').click()]) {
    await cell('B2').click();
    await start();
    await page.getByRole('button', { name: 'Commit edit' }).waitFor({ timeout: 2000 });
    await setColumn(page, 1, PICK_LIST);
    await editIsOver(sheet);
    assert.equal(await page.getByRole('alert').count(), 0);
    await setColumn(page, 1, { type: 'auto' });
  }
  await cell('D2').click({ position: { x: 5, y: 5 } });
  await keyboard.press('Enter');
  await setColumn(page, 3, { options: [{ id: 'a', label: 'Open' }, { id: 'b', label: 'Closed' }] });
  await page.getByLabel('Pick-list value').selectOption({ label: 'Closed' });
  assert.equal(await at(1, 3), 'b');
  // The column takes text for a while: what was typed then is quoted too.
  await keyboard.press('Enter');
  await setColumn(page, 3, { type: 'auto' });
  await editor.focus();
  await keyboard.press('End');
  await keyboard.type('ig');
  await setColumn(page, 3, { type: 'select' });
  await page.getByText('This column is a pick-list now, so your text was not saved: “big”').waitFor();
  assert.equal(await at(1, 3), 'b');
  assert.deepEqual(errors, []);
});

test('when the row being typed in goes, the text is never shown at another cell', async (t) => {
  const { cell, page, errors, keyboard } = await open(t);
  await cell('B2').click();
  await keyboard.press('F2');
  await keyboard.type(' pot');
  // What stands on the page each time it has changed, before it can be painted.
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as any).__editsSeen = seen;
    new MutationObserver(() => { seen.push(`${document.querySelector('[data-sheet-selection-label]')!.textContent} ${document.querySelector('[role="grid"] input:not([type="checkbox"])') ? 'open' : 'closed'} ${document.querySelector('[role="alert"]') ? 'told' : 'silent'}`); }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    (window as any).__deleteRow(1);
  });
  await page.getByText('That cell is no longer visible, so your text was not saved: “Tea pot”').waitFor();
  const seen: string[] = await page.evaluate(() => (window as any).__editsSeen);
  assert.deepEqual(seen.filter((state) => state.endsWith('silent')), [], 'the first change already has the message');
  assert.deepEqual(errors, []);
});

test('two letters made with a dead key in a row both arrive', async (t) => {
  const { cell, at, compose, insert, imeKey, errors, keyboard, page } = await open(t);
  const cdp = await page.context().newCDPSession(page);
  await cell('A1').click();
  for (let i = 0; i < 2; i += 1) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Dead', code: 'BracketLeft', windowsVirtualKeyCode: 221 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'e', code: 'KeyE', windowsVirtualKeyCode: 69, text: 'ê', unmodifiedText: 'e' });
  }
  await keyboard.type('s');
  await keyboard.press('Enter');
  assert.equal(await at(0, 0), 'êês');
  // macOS and Linux compose the letter.
  for (let i = 0; i < 2; i += 1) {
    await imeKey('Dead');
    await compose('´');
    await insert('é');
  }
  await keyboard.type('s');
  await keyboard.press('Enter');
  assert.equal(await at(1, 0), 'éés');
  assert.deepEqual(errors, []);
});

test('line breaks in text pasted while typing in the cell come out as in the cell\'s input', async (t) => {
  const { cell, compose, insert, command, editor, page, errors, keyboard } = await open(t);
  await page.evaluate(() => navigator.clipboard.write([new ClipboardItem({
    'text/plain': new Blob(['one\r\ntwo\nthree\n'], { type: 'text/plain' }), 'text/html': new Blob(['<b>one</b>'], { type: 'text/html' }),
  })]));
  await cell('A1').click();
  await keyboard.press('F2');
  await keyboard.type('字');
  await command('paste');
  const usual = await editor.inputValue();
  assert.match(usual, /^字one two three/);
  await keyboard.press('Enter');
  await compose('字');
  await insert('字');
  await command('paste');
  assert.equal(await editor.inputValue(), usual);
  await keyboard.type('!');
  assert.equal(await editor.inputValue(), `${usual}!`);
  assert.deepEqual(errors, []);
});

test('typing on in a cell that was scrolled away brings it back', async (t) => {
  const { cell, compose, insert, at, errors, keyboard, page } = await open(t);
  await cell('A1').click();
  await page.setViewportSize({ width: 600, height: 300 });
  const scroller = (top: number) => page.evaluate((to: number) => {
    const el = document.querySelector('[role="grid"]')!.parentElement!;
    if (to) el.scrollTo(400, to);
    return [el.scrollLeft, el.scrollTop];
  }, top);
  // Where typing in the input ends up.
  await keyboard.press('F2');
  await keyboard.type('a');
  await scroller(300);
  await page.waitForTimeout(100);
  await keyboard.type('b');
  const usual = await scroller(0);
  assert.equal(usual[1], 0);
  await keyboard.press('Escape');

  await compose('か');
  assert.deepEqual(await scroller(300), [400, 300]);
  await page.waitForTimeout(100);
  await compose('かん');
  assert.deepEqual(await scroller(0), usual);
  await insert('漢');
  await scroller(300);
  await page.waitForTimeout(100);
  await insert('字');
  assert.deepEqual(await scroller(0), usual);
  await keyboard.press('Enter');
  assert.equal(await at(0, 0), '漢字');
  assert.deepEqual(errors, []);
});

test('the first key after a composed word does what it does in a text field', async (t) => {
  const { cell, compose, insert, at, editor, page, errors, keyboard } = await open(t);
  await page.evaluate(() => navigator.clipboard.writeText('Milk'));
  const text = async () => (await editor.count()) ? editor.inputValue() : cell('A1').innerText();
  const keys: Array<[string, string[], string, string]> = [
    // The keys, what is there then, and after one more letter.
    ['Backspace', ['Backspace'], '漢', '漢x'],
    ['Delete', ['Delete'], '漢字', '漢字x'],
    ['ArrowLeft', ['ArrowLeft'], '漢字', '漢x字'],
    ['Home', ['Home'], '漢字', 'x漢字'],
    ['Ctrl+A and a letter', ['Control+a', 'b'], 'b', 'bx'],
    ['Ctrl+V', ['Control+v'], '漢字Milk', '漢字Milkx'],
    ['a letter', ['a'], '漢字a', '漢字ax'],
    ['a space', ['Space'], '漢字 ', '漢字 x'],
  ];
  for (const [name, press, then, after] of keys) {
    await cell('A1').click();
    await compose('かんじ');
    await insert('漢字');
    for (const key of press) await keyboard.press(key);
    assert.equal(await text(), then, name);
    await keyboard.press('x');
    assert.equal(await text(), after, name);
    await keyboard.press('Enter');
    assert.equal(await at(0, 0), after, name);
  }
  await cell('A1').click();
  await compose('かんじ');
  await insert('漢字');
  await compose('ち');
  assert.equal(await text(), '漢字ち');
  await insert('茶');
  await keyboard.press('x');
  assert.equal(await text(), '漢字茶x');
  await keyboard.press('Enter');
  assert.equal(await at(0, 0), '漢字茶x');
  assert.deepEqual(errors, []);
});

test('the cell\'s input has the text, the focus and the caret before the key event is over', async (t) => {
  const { cell, compose, insert, page, errors } = await open(t);
  await cell('A1').click();
  await compose('かんじ');
  await insert('漢字');
  // Sent from a script, so nothing that waits its turn has run when the event ends.
  const state = await page.evaluate(() => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
    const el = document.activeElement as HTMLInputElement;
    return [el.tagName, el.value, el.selectionStart, el.selectionEnd];
  });
  assert.deepEqual(state, ['INPUT', '漢字', 2, 2]);
  assert.deepEqual(errors, []);
});

test('text pasted from a menu arrives also where the browser does not insert it itself', async (t) => {
  const { cell, compose, insert, command, editor, at, page, errors, keyboard } = await open(t);
  await page.evaluate(() => { document.execCommand = () => false; return navigator.clipboard.writeText('Milk'); });
  await cell('A1').click();
  await compose('字');
  await insert('字');
  await command('paste');
  assert.equal(await editor.inputValue(), '字Milk');
  await keyboard.type('!');
  await keyboard.press('Enter');
  assert.equal(await at(0, 0), '字Milk!');
  assert.deepEqual(errors, []);
});

test('a change by someone else that is drawn just as typing begins never gets into the typed text', async (t) => {
  const { cell, at, bar, editor, page, errors, keyboard } = await open(t);
  await cell('A1').click();
  // The first key comes right after the other value is drawn, before the grid has finished with it.
  await page.evaluate(() => new Promise<void>((resolve) => {
    const target = document.querySelector<HTMLElement>('[data-cell="0:0"]')!;
    const drawn = new MutationObserver(() => {
      if (!target.textContent!.includes('C-0001')) return;
      drawn.disconnect();
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'A', bubbles: true, cancelable: true }));
      resolve();
    });
    drawn.observe(target, { childList: true, characterData: true, subtree: true });
    (window as any).__write(0, 0, 'C-0001');
  }));
  await editor.waitFor();
  assert.equal(await editor.inputValue(), 'A');
  await keyboard.type('-0001');
  assert.equal(await bar(), 'A-0001');
  await keyboard.press('Enter');
  assert.equal(await at(0, 0), 'A-0001');
  assert.deepEqual(errors, []);
});

test('typed and pasted text is saved without U+0000', async (t) => {
  const { cell, at, page, errors, keyboard } = await open(t);
  await cell('A1').click();
  await keyboard.press('Enter');
  await page.locator('[data-cell="0:0"] input').evaluate((input: HTMLInputElement) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'North\0wind');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await keyboard.press('Enter');
  assert.equal(await at(0, 0), 'Northwind');
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData('text/plain', 'South\0wind');
    document.activeElement!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  assert.equal(await at(1, 0), 'Southwind');
  assert.deepEqual(errors, []);
});

test('Ctrl+Z takes back a row that was added or deleted, without a press on a cell first', async (t) => {
  const { cell, at, page, errors, keyboard } = await open(t);
  const rows = async () => Number(await page.locator('[role="grid"]').getAttribute('aria-rowcount')) - 1;
  const undone = async (what: string) => {
    await page.waitForFunction(() => document.activeElement !== document.body);
    await keyboard.press('Control+z');
    assert.equal(await rows(), 20, what);
  };
  await cell('B2').click();
  for (const [item, count] of [['Insert row above', 21], ['Insert row below', 21], ['Delete row 2', 19]] as const) {
    await page.getByRole('button', { name: 'Row 2 actions' }).click();
    await page.getByRole('menuitem', { name: item }).click();
    assert.equal(await rows(), count);
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-cell') === '1:1');
    await undone(item);
  }
  await page.getByRole('button', { name: 'Row', exact: true }).click();
  assert.equal(await rows(), 21);
  await undone('the Row button');
  await keyboard.press('Control+Shift+z');
  assert.equal(await rows(), 21, 'and again');
  assert.equal(await at(1, 1), 'Tea');
  assert.deepEqual(errors, []);
});

test('the column menu opens at its arrow, and Escape closes it and gives the keyboard back to the sheet', async (t) => {
  const { cell, at, selected, page, errors, keyboard } = await open(t);
  const menu = page.getByRole('dialog', { name: /^Column .* options$/ });
  await cell('B2').click();
  for (const letter of ['A', 'D']) {
    const arrow = page.getByRole('button', { name: `Column ${letter} menu` });
    await arrow.click();
    const [from, box] = [await arrow.boundingBox(), await menu.boundingBox()];
    assert.ok(Math.abs(box!.x - from!.x) < 2, `${letter}: ${box!.x} and ${from!.x}`);
    assert.ok(box!.y >= from!.y && box!.y - from!.y < 60);
    await keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-cell') === '1:1');
  }
  // Its own arrow closes it too.
  const arrow = page.getByRole('button', { name: 'Column D menu' });
  await arrow.click();
  await menu.waitFor();
  await arrow.click();
  await menu.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-cell') === '1:1');
  assert.equal(await selected(), 'B2');
  await keyboard.press('Delete');
  assert.equal(await at(1, 1), null);
  // At the right edge it stays on the screen.
  await page.getByRole('button', { name: 'Column H menu' }).click();
  const last = (await menu.boundingBox())!;
  assert.ok(last.x + last.width <= 1000);
  assert.deepEqual(errors, []);
});

test('a column name typed in the menu is saved by a press outside it, and not by Escape', async (t) => {
  const { cell, page, errors, keyboard } = await open(t);
  const rename = async (name: string) => {
    await page.getByRole('button', { name: /^Column A.* menu$/ }).click();
    await page.getByLabel('Column name').fill(name);
  };
  await rename('Item');
  await keyboard.press('Escape');
  await page.getByRole('button', { name: 'Column A menu' }).waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  await rename('Item');
  await cell('F5').click();
  await page.getByRole('button', { name: 'Column A · Item menu' }).waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.deepEqual(errors, []);
});

test('a column that becomes dates while a cell of it is open keeps what is typed', async (t) => {
  const { cell, at, editor, page, errors, keyboard } = await open(t);
  await cell('B2').click();
  await keyboard.press('F2');
  await keyboard.type(' for two');
  await page.evaluate(() => (window as any).__setColumn(1, { type: 'date' }));
  await page.waitForFunction(() => (document.querySelector('[aria-label="Column type"]') as HTMLSelectElement).value === 'date');
  assert.equal(await editor.inputValue(), 'Tea for two');
  await keyboard.press('Enter');
  assert.equal(await at(1, 1), 'Tea for two');
  // Opened now, a cell of the column is a date field.
  await cell('B5').click();
  await keyboard.press('F2');
  assert.equal(await editor.getAttribute('type'), 'date');
  assert.deepEqual(errors, []);
});

test('an open cell goes on in the formula bar as one edit, which Escape still takes back', async (t) => {
  const { cell, at, bar, page, errors, keyboard } = await open(t);
  const goOn = async () => {
    await cell('B2').click();
    await keyboard.press('F2');
    await keyboard.type(' pot');
    await page.getByLabel('Formula bar').click();
    assert.equal(await at(1, 1), 'Tea', 'nothing is saved yet');
    assert.equal(await bar(), 'Tea pot');
    await keyboard.press('End');
    await keyboard.type('s');
  };
  await goOn();
  await keyboard.press('Escape');
  assert.equal(await at(1, 1), 'Tea');
  assert.equal(await bar(), 'Tea');
  await goOn();
  await keyboard.press('Enter');
  assert.equal(await at(1, 1), 'Tea pots');
  assert.deepEqual(errors, []);
});

test('Escape closes an open pick-list and leaves its cell chosen', async (t) => {
  const { cell, at, page, errors, keyboard } = await open(t);
  await cell('D1').click();
  await keyboard.press('Enter');
  await page.getByLabel('Pick-list value').waitFor();
  await keyboard.press('Escape');
  await page.getByLabel('Pick-list value').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-cell')), '0:3');
  assert.equal(await at(0, 3), null);
  assert.deepEqual(errors, []);
});

test('a new row or column lands where it was asked for, also when a deleted one is still listed', async (t) => {
  const { cell, page, errors } = await open(t);
  // Two people at once can leave a deleted row or column in the shared list.
  await page.evaluate(() => (window as any).__listDeleted());
  const names = () => page.locator('[role="columnheader"]').evaluateAll((heads: HTMLElement[]) => heads.map((head) => head.innerText.trim()));
  assert.equal((await names())[0], 'A · B');
  await page.getByRole('button', { name: 'Column B · C menu' }).click();
  await page.getByRole('button', { name: 'Insert right' }).click();
  assert.deepEqual((await names()).slice(0, 4), ['A · B', 'B · C', 'C', 'D']);
  assert.equal(await cell('A1').innerText(), 'Tea', 'row 1 is the deleted one');
  await page.getByRole('button', { name: 'Row 1 actions' }).click();
  await page.getByRole('menuitem', { name: 'Insert row above' }).click();
  assert.equal(await cell('A2').innerText(), 'Tea');
  await page.getByRole('button', { name: 'Row 2 actions' }).click();
  await page.getByRole('menuitem', { name: 'Insert row below' }).click();
  assert.deepEqual([await cell('A2').innerText(), await cell('A3').innerText(), await cell('A4').innerText()], ['Tea', '', '42']);
  assert.deepEqual(errors, []);
});

test('the focus ring of a cell lies inside it, where the cells around it do not cut it off', async (t) => {
  const { cell, page, editor, errors, keyboard } = await open(t);
  await cell('B2').click();
  await keyboard.press('ArrowRight');
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-cell') === '1:2');
  const ring = () => cell('C2').evaluate((el: HTMLElement) => {
    const { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(el);
    return [el.matches(':focus-visible'), outlineStyle, outlineWidth, outlineOffset];
  });
  assert.deepEqual(await ring(), [true, 'solid', '2px', '-2px']);
  await cell('F2').click();
  await keyboard.press('F2');
  assert.equal(await editor.evaluate((el: HTMLElement) => getComputedStyle(el).outlineStyle), 'none', 'the open cell has its own ring');
  assert.deepEqual(errors, []);
});

/** Real edits by the browser. Between them React draws the last one, and nothing it left for later gets its turn. */
const typeAtOnce = (page: any, text: string) => page.evaluate(async (letters: string) => {
  for (const letter of letters) {
    document.execCommand('insertText', false, letter);
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  }
}, text);

test('a long text typed without a pause arrives whole, in the cell, its input and the formula bar', async (t) => {
  const { page, cell, editor, bar, at, errors, keyboard } = await open(t);
  const text = 'abcdefghij'.repeat(15);
  await cell('A1').click();
  await keyboard.type('=');
  await typeAtOnce(page, text);
  assert.equal(await editor.inputValue(), `=${text}`);
  await keyboard.press('Escape');
  await typeAtOnce(page, text);
  assert.equal(await cell('A1').innerText(), text);
  await keyboard.press('Enter');
  assert.equal(await at(0, 0), text);
  await page.getByLabel('Formula bar').click();
  await typeAtOnce(page, text);
  assert.equal(await bar(), text);
  await keyboard.press('Enter');
  assert.equal(await at(1, 0), text);
  assert.deepEqual(errors, []);
});

/** What only the thrown refusal says, in development and in production; the warning of the development build says neither. */
const refusals = (errors: string[]) => errors.filter((error) => /React limits the number of nested updates|Minified React error #185;/.test(error)).length;
const crowd = (page: any, kind: string) => page.evaluate((name: string) => (window as any).__crowd(name), kind);
const restless = (page: any, on: boolean) => page.evaluate((value: boolean) => (window as any).__restless(value), on);

test('typed text arrives whole while something else on the page keeps updating', async (t) => {
  const { page, cell, editor, bar, errors, keyboard } = await open(t);
  const text = 'abcdefghij'.repeat(15);
  await cell('A1').click();
  await keyboard.type('=');
  await restless(page, true);
  await typeAtOnce(page, text);
  await restless(page, false);
  assert.equal(await editor.inputValue(), `=${text}`);
  const inInput = refusals(errors);
  assert.ok(inInput > 0, 'the refusal is reported');
  await keyboard.press('Escape');
  await restless(page, true);
  await typeAtOnce(page, text);
  await restless(page, false);
  assert.equal(await cell('A1').innerText(), text);
  assert.equal(await bar(), text);
  const inCell = refusals(errors);
  assert.ok(inCell > inInput);
  await keyboard.press('Escape');
  await page.getByLabel('Formula bar').click();
  await restless(page, true);
  await typeAtOnce(page, text);
  await restless(page, false);
  assert.equal(await bar(), text);
  assert.ok(refusals(errors) > inCell);
});

for (const production of [false, true]) {
  test(`the key and the browser's own text that start a cell arrive once, in that cell${production ? ', in production' : ''}`, async (t) => {
    const { page, cell, editor, insert, at, selected, bar, errors, keyboard } = await open(t, { production });
    await cell('A1').click();
    await crowd(page, 'keydown');
    await keyboard.press('x');
    // The count comes after the text each time: reading the page waits for the errors it reported before.
    assert.equal(await editor.inputValue(), 'x');
    assert.equal(refusals(errors), 1, 'the key was refused once');
    await crowd(page, 'input');
    await keyboard.press('y');
    assert.equal(await editor.inputValue(), 'xy');
    assert.equal(refusals(errors), 2);
    // Straight on to the next cell: nothing of the first one follows.
    await keyboard.press('Enter');
    assert.equal(await selected(), 'A2');
    await crowd(page, 'input');
    await insert('é');
    assert.equal(await cell('A2').innerText(), 'é');
    assert.equal(await bar(), 'é');
    assert.equal(refusals(errors), 3);
    await crowd(page, 'input');
    await insert('ü');
    assert.equal(await cell('A2').innerText(), 'éü');
    assert.equal(await bar(), 'éü');
    assert.equal(refusals(errors), 4);
    await keyboard.press('Enter');
    await restless(page, false);
    assert.equal(await selected(), 'A3');
    assert.deepEqual([await at(0, 0), await at(1, 0), await at(2, 0)], ['xy', 'éü', null]);
  });
}

test('texts typed one after the other land each in its own cell while something else keeps updating', async (t) => {
  const { page, cell, at, errors } = await open(t);
  const words = ['abcdefghij', 'klmnopqrst', 'uvwxyzabcd'].map((word) => word.repeat(6));
  await cell('A1').click();
  await restless(page, true);
  for (const word of words) {
    await typeAtOnce(page, word);
    await page.keyboard.press('Enter');
  }
  await restless(page, false);
  assert.ok(refusals(errors) > 0);
  assert.deepEqual([await at(0, 0), await at(1, 0), await at(2, 0), await at(3, 0)], [...words, null]);
});

test('Enter, F2, the formula bar and a date typed as text open while something else keeps updating', async (t) => {
  const { page, cell, editor, bar, errors, keyboard } = await open(t);
  for (const [n, key] of ['Enter', 'F2'].entries()) {
    await cell('B2').click();
    await crowd(page, 'keydown');
    await keyboard.press(key);
    assert.equal(refusals(errors), n + 1, key);
    assert.equal(await editor.inputValue(), 'Tea');
    await keyboard.press('Escape');
  }
  await crowd(page, 'focusin');
  await page.getByLabel('Formula bar').focus();
  assert.equal(refusals(errors), 3);
  await keyboard.press('End');
  await keyboard.type('s');
  assert.equal(await bar(), 'Teas');
  await keyboard.press('Escape');
  await cell('C2').click();
  await keyboard.type('2026');
  await crowd(page, 'keydown');
  await keyboard.press('-');
  assert.equal(refusals(errors), 4);
  assert.equal(await editor.inputValue(), '2026-');
  await restless(page, false);
});

test('an error of another kind is not tried again', async (t) => {
  const { page, cell, errors, keyboard } = await open(t);
  await cell('A1').click();
  await page.evaluate(() => {
    const view = document.querySelector('[role="grid"]')!.parentElement!;
    (window as any).__tries = 0;
    view.scrollTo = () => { (window as any).__tries += 1; throw new Error('Something else'); };
  });
  await keyboard.press('x');
  assert.equal(await page.evaluate(() => (window as any).__tries), 1);
  assert.deepEqual(errors.filter((error) => error.includes('Something else')).length, 1);
});

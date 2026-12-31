import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ORIGIN = 'http://127.0.0.1';
const UNDO_KEY = process.platform === 'darwin' ? 'Meta+z' : 'Control+z';

let script = '';
let browser: any;

before(async () => {
  const result = await build({
    stdin: {
      contents: `import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import * as Y from 'yjs';
import { yUndoPluginKey } from '@tiptap/y-tiptap';
import { DocumentEditor } from ${JSON.stringify(path.join(web, 'src/components/documents/document-editor.tsx'))};
const root = createRoot(document.getElementById('root'));
const names = new Map();
const user = { id: 'u1', color: '#333' };
window.stopUndoCapture = () => {
  yUndoPluginKey.getState(window.editor.state)?.undoManager?.stopCapturing();
};
window.showEditor = () => {
  const ydoc = window.ydoc = new Y.Doc();
  const provider = { on() {}, off() {}, awareness: { clientID: ydoc.clientID, doc: ydoc, states: new Map(), getStates: () => new Map(), getLocalState: () => null, setLocalState() {}, setLocalStateField() {}, on() {}, off() {} } };
  root.render(h(DocumentEditor, { documentId: 'doc1', provider, ydoc, user, names, editable: true, onNotice: () => {}, onEditor: (e) => { window.editor = e; } }));
};`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    define: {
      'process.env.NODE_ENV': '"test"',
      'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN),
      'process.env.NEXT_PUBLIC_WS_URL': JSON.stringify(ORIGIN),
    },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|dynamic)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({
          contents: args.path === 'next/navigation'
            ? 'export const usePathname = () => "/d/doc1"; export const useParams = () => ({}); export const useRouter = () => ({ push() {}, replace() {}, prefetch() {} }); export const useSearchParams = () => new URLSearchParams();'
            : args.path === 'next/link'
              ? "import { createElement } from 'react'; export default function Link({ children, prefetch, ...rest }) { return createElement('a', rest, children); }"
              : 'export default function dynamic() { return () => null; }',
          loader: 'js',
          resolveDir: web,
        }));
      },
    }],
  });
  script = result.outputFiles[0].text;
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});

after(async () => {
  await browser?.close();
});

test('typing /table in the document editor inserts a 3x3 table, puts the cursor in its first cell, and one undo restores /table', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10_000);
  try {
    await page.route('**/*', (route: any) => {
      const url = new URL(route.request().url());
      if (url.origin === ORIGIN && url.pathname === '/d/doc1') {
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html><body><div id="root"></div></body>' });
      }
      return route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"x","code":"X"}' });
    });
    await page.goto(`${ORIGIN}/d/doc1`);
    await page.addScriptTag({ content: script });
    await page.evaluate(() => (window as any).showEditor());
    await page.locator('.ProseMirror').waitFor();
    await page.locator('.ProseMirror').click();

    await page.keyboard.type('/table');
    // Wait for the slash menu listbox to appear and check the first item is "Table".
    const menuItems = page.locator('[data-slash-menu] button, [role="listbox"] [role="option"], .tippy-box button');
    await menuItems.first().waitFor();
    const firstLabel = (await menuItems.first().innerText()).split('\n')[0]?.trim();
    assert.equal(firstLabel, 'Table', `expected first /table option to be Table, got: ${firstLabel}`);

    await page.evaluate(() => (window as any).stopUndoCapture());
    await page.keyboard.press('Enter');
    const counts = await page.evaluate(() => ({
      tables: document.querySelectorAll('.ProseMirror table').length,
      headers: document.querySelectorAll('.ProseMirror table th').length,
      cells: document.querySelectorAll('.ProseMirror table td').length,
      tocs: document.querySelectorAll('.ProseMirror [data-table-of-contents]').length,
      text: document.querySelector('.ProseMirror')?.textContent ?? '',
    }));
    assert.equal(counts.tables, 1, 'one table inserted');
    assert.equal(counts.headers, 3, 'three header cells');
    assert.equal(counts.cells, 6, 'six body cells');
    assert.equal(counts.tocs, 0, 'no table of contents inserted');
    assert.equal(counts.text.includes('/table'), false, 'typed /table removed');

    // Cursor is already in the first cell: typing lands in the first header cell.
    await page.evaluate(() => (window as any).stopUndoCapture());
    await page.keyboard.type('Name');
    const firstHeader = await page.evaluate(() => document.querySelector('.ProseMirror table th')?.textContent ?? '');
    assert.equal(firstHeader, 'Name', 'cursor landed in the first cell');

    // Undo the typed "Name", then one undo removes the table and restores "/table".
    await page.keyboard.press(UNDO_KEY);
    const afterTextUndo = await page.evaluate(() => ({
      tables: document.querySelectorAll('.ProseMirror table').length,
      firstHeader: document.querySelector('.ProseMirror table th')?.textContent ?? '',
    }));
    assert.equal(afterTextUndo.tables, 1, 'table still present after undoing cell text');
    assert.equal(afterTextUndo.firstHeader, '', 'cell text cleared by first undo');

    await page.keyboard.press(UNDO_KEY);
    const afterUndo = await page.evaluate(() => ({
      tables: document.querySelectorAll('.ProseMirror table').length,
      text: document.querySelector('.ProseMirror')?.textContent ?? '',
    }));
    assert.equal(afterUndo.tables, 0, 'table removed by one undo');
    assert.equal(afterUndo.text.trim(), '/table', 'typed /table restored by one undo');
  } finally {
    await page.close();
  }
});

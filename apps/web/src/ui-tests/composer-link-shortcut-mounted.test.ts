import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Ctrl/Cmd+K in the message composer (170, Q02), with the real RichComposer in a browser: with text selected it opens
// "Insert link" and does not open Search; with nothing selected, and anywhere else on the page, it is Search.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
let bundle = '';
let browser: any;

before(async () => {
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { RichComposer } from ${JSON.stringify(path.join(web, 'src/components/rich-composer.tsx'))};
import { isQuickFindShortcut } from ${JSON.stringify(path.join(web, 'src/lib/global-shortcuts.ts'))};
// What the command palette does (components/command-palette.tsx): the same document, the same test, set up before the composer.
window.__search = 0;
document.addEventListener('keydown', (e) => { if (e.defaultPrevented) return; if (isQuickFindShortcut(e)) { e.preventDefault(); window.__search += 1; } });
createRoot(document.getElementById('root')).render(createElement('div', null,
  createElement('button', { id: 'outside' }, 'Outside'),
  createElement(RichComposer, {
    draftKey: null, placeholder: 'Message', spaceId: 'space-a', onSend: async () => {},
    pendingFiles: [], onRemovePendingFile() {}, onFileSelect() {}, onPaste() {}, uploading: false, uploadProgress: 0,
  })));`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', banner: { js: 'var process = { env: {} };' }, jsx: 'automatic', loader: { '.css': 'empty' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
  });
  bundle = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function open() {
  const context = await browser.newContext();
  const tab = await context.newPage();
  tab.setDefaultTimeout(6000);
  await tab.route('**/*', (route: any) => {
    const url = new URL(route.request().url());
    if (url.origin === ORIGIN && url.pathname === '/chat') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    return route.abort();
  });
  await tab.goto(`${ORIGIN}/chat`);
  await tab.addScriptTag({ content: 'window.__name = (value) => value;' });
  await tab.addScriptTag({ content: bundle });
  await tab.locator('.deft-editor').waitFor();
  return { context, tab };
}
const searches = (tab: any): Promise<number> => tab.evaluate(() => (window as any).__search);

for (const modifier of ['Control', 'Meta']) {
  test(`${modifier}+K with text selected in the composer opens Link, not Search; with nothing selected, and elsewhere, it is Search`, async () => {
    const { context, tab } = await open();
    try {
      const editor = tab.locator('.deft-editor');
      await editor.click();
      await tab.keyboard.type('see the plan');
      await tab.keyboard.press('Control+A');
      await tab.keyboard.press(`${modifier}+K`);
      await tab.getByRole('dialog', { name: 'Insert link' }).waitFor();
      assert.equal(await searches(tab), 0, 'Search stayed shut');
      await tab.keyboard.press('Escape');
      await tab.getByRole('dialog', { name: 'Insert link' }).waitFor({ state: 'detached' });

      // The cursor is in the composer but nothing is selected: Search.
      await editor.click();
      await tab.keyboard.press('End');
      // A character in and out: the editor has taken the cursor into its own state before the key is pressed.
      await tab.keyboard.type('x');
      await tab.keyboard.press('Backspace');
      assert.equal(await tab.evaluate(() => getSelection()?.isCollapsed), true, 'the cursor is in the composer with nothing selected');
      assert.equal(await tab.evaluate(() => document.activeElement?.closest('.deft-editor') !== null), true, 'and the composer has the focus');
      await tab.keyboard.press(`${modifier}+K`);
      assert.equal(await searches(tab), 1, 'an empty selection leaves the key to Search');
      assert.equal(await tab.getByRole('dialog', { name: 'Insert link' }).count(), 0);

      // Away from the composer it is Search too.
      await tab.locator('#outside').focus();
      await tab.keyboard.press(`${modifier}+K`);
      assert.equal(await searches(tab), 2);
      assert.equal(await tab.getByRole('dialog', { name: 'Insert link' }).count(), 0);
    } finally { await context.close(); }
  });
}

test('the command palette leaves a key that something else already took', () => {
  const palette = readFileSync(path.join(web, 'src/components/command-palette.tsx'), 'utf8');
  assert.match(palette, /if \(e\.defaultPrevented\) return;\s+if \(isQuickFindShortcut\(e\)\)/);
});

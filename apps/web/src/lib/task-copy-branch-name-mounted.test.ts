import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appStyles, appHtml } from '../../test/mounted/app-styles';

// "Copy branch name" on the task page copies PREFIX-N-short-slug, the name the GitHub sync reads back from a merged
// PR's branch to close the task. Mounted in Chromium with a stand-in clipboard, desktop and phone, light and dark.

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

async function bundle() {
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { CopyBranchNameButton } from './src/components/copy-branch-name-button';
window.__copied = [];
Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
  writeText: async (text) => { if (window.__refuse) throw new Error('refused'); window.__copied.push(text); },
} });
createRoot(document.getElementById('root')).render(<div style={{ display: 'flex', gap: 8, padding: 16 }}>
  <CopyBranchNameButton prefix="REF" number={12} title="Repaint the hull before launch" />
</div>);` },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') }, define: { 'process.env.NODE_ENV': '"test"' },
  });
  return result.outputFiles[0].text;
}

const NAME = 'REF-12-repaint-the-hull-before-launch';

test('Copy branch name copies PREFIX-N-slug, says so, and says so when the copy is refused', async () => {
  const css = await appStyles(['src/components/copy-branch-name-button.tsx']);
  const js = await bundle();
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    for (const [width, theme] of [[1280, 'light'], [390, 'dark']] as const) {
      const context = await browser.newContext({ viewport: { width, height: 800 } });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (error: Error) => errors.push(error.message));
      await page.setContent(appHtml({ theme, css }));
      await page.addScriptTag({ content: js });

      const button = page.getByRole('button', { name: 'Copy branch name' });
      await button.waitFor();
      assert.equal(await button.getAttribute('title'), `Copy branch name: ${NAME}`, 'the tooltip shows the name it copies');
      const box = (await button.boundingBox())!;
      assert.ok(box.width >= 24 && box.height >= 24, `${width}px: the button is at least 24 by 24 (${box.width}x${box.height})`);

      await button.click();
      await page.waitForFunction(() => (window as any).__copied.length === 1);
      assert.deepEqual(await page.evaluate(() => (window as any).__copied), [NAME]);
      await page.getByRole('status').filter({ hasText: 'Branch name copied' }).waitFor();

      // From the keyboard too.
      await button.focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => (window as any).__copied.length === 2);

      // A refused copy says so and shows the name, so it can still be copied by hand.
      await page.evaluate(() => { (window as any).__refuse = true; });
      await button.click();
      const refused = page.getByRole('status').filter({ hasText: /Couldn.t copy/ });
      await refused.waitFor();
      assert.match(await refused.innerText(), new RegExp(NAME));
      assert.equal(await page.evaluate(() => (window as any).__copied.length), 2);

      assert.deepEqual(errors, [], `${width}px ${theme}: no page errors`);
      await context.close();
    }
  } finally { await browser.close(); }
});

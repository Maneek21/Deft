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
document.execCommand = () => false; // no other way to copy here (copy-buttons-mounted.test.ts has that one)
Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
  writeText: async (text) => { if (window.__refuse) throw new Error('refused'); window.__copied.push(text); },
} });
const root = createRoot(document.getElementById('root'));
const render = (number, title) => root.render(<div style={{ display: 'flex', gap: 8, padding: 16 }}>
  <CopyBranchNameButton prefix="REF" number={number} title={title} />
  <span data-testid="digits"><CopyBranchNameButton prefix="A1" number={5} title="Digits in the key" /></span>
</div>);
window.__openTask = render;
render(12, 'Repaint the hull before launch');` },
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
      await context.clock.install({ time: Date.parse('2026-12-11T09:00:00Z') });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (error: Error) => errors.push(error.message));
      await page.setContent(appHtml({ theme, css }));
      await page.addScriptTag({ content: js });
      // tsx names the functions it compiles with a helper the page doesn't have; functions defined inside evaluate need it.
      await page.addScriptTag({ content: 'window.__name = (value) => value;' });

      const button = page.getByRole('button', { name: 'Copy branch name' });
      await button.waitFor();
      // A project key the sync could not read back gets no button at all.
      assert.equal(await page.getByTestId('digits').getByRole('button').count(), 0, 'no branch name for a key with digits');
      assert.equal(await button.count(), 1);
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

      // The name stays until it is closed: it is the only way left to copy it.
      await page.clock.fastForward(60_000);
      assert.ok(await refused.isVisible(), 'the name is still there a minute later');
      await page.getByRole('button', { name: 'Close' }).click();
      await refused.waitFor({ state: 'detached' });
      assert.ok(await button.evaluate((element: Element) => element === document.activeElement), 'closing puts focus back on the button');

      // Pressing Escape closes it too.
      await button.click();
      await refused.waitFor();
      await page.keyboard.press('Escape');
      await refused.waitFor({ state: 'detached' });

      // Another task opened in the same panel starts clean: no message about a copy it never tried.
      await button.click();
      await refused.waitFor();
      await page.evaluate(() => (window as any).__openTask(13, 'Varnish the mast'));
      await page.waitForFunction(() => document.querySelector('button[aria-label="Copy branch name"]')?.getAttribute('title')
        === 'Copy branch name: REF-13-varnish-the-mast');
      assert.equal(await page.getByRole('status').filter({ hasText: /Couldn.t copy|copied/ }).count(), 0);
      await page.evaluate(() => { (window as any).__refuse = false; });
      await button.click();
      await page.getByRole('status').filter({ hasText: 'Branch name copied' }).waitFor();
      // Record every state the page shows while the panel switches task, so no state with the other task's tick goes unseen.
      // React (19) commits the new task, then lets the page paint before it runs effects; the recorder sees that state.
      await page.evaluate(() => {
        const seen: string[] = [];
        (window as any).__seen = seen;
        const record = () => {
          const button = document.querySelector('button[aria-label="Copy branch name"]');
          seen.push(`${button?.getAttribute('title')} | ${document.querySelector('[role="status"]')?.textContent ?? ''}`);
        };
        (window as any).__recorder = new MutationObserver(record);
        (window as any).__recorder.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
        (window as any).__openTask(12, 'Repaint the hull before launch');
      });
      await page.waitForFunction((name: string) => document.querySelector('button[aria-label="Copy branch name"]')?.getAttribute('title')
        === `Copy branch name: ${name}`, NAME);
      const seen: string[] = await page.evaluate(() => { (window as any).__recorder.disconnect(); return (window as any).__seen; });
      assert.deepEqual(seen.filter((state) => state.includes(NAME) && state.includes('Branch name copied')), [],
        'a new task never shows the tick of a copy made on another task');
      assert.equal(await page.getByRole('status').filter({ hasText: 'Branch name copied' }).count(), 0, 'a new task shows no tick');
      await page.evaluate(() => { (window as any).__refuse = true; });

      assert.deepEqual(errors, [], `${width}px ${theme}: no page errors`);
      await context.close();
    }
  } finally { await browser.close(); }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appStyles, appHtml } from '../../test/mounted/app-styles';

// Blind hostile tests of the real CopyBranchNameButton, mounted in Chromium with a controllable stand-in clipboard.
// Judged against the spec: tick + polite announcement on success; a refused or missing clipboard shows
// "Couldn't copy. Branch name: …" until Close or Escape; Escape closes only the message; another task clears it;
// a copy that settles after the task changed or the panel closed shows nothing.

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
const w = window;
w.__copied = [];
w.__mode = 'ok'; // ok | refuse | hold
w.__held = [];
w.__panelEscapes = 0;
const clipboard = {
  writeText: (text) => {
    if (w.__mode === 'refuse') return Promise.reject(new Error('refused'));
    if (w.__mode === 'hold') return new Promise((resolve, reject) => w.__held.push({
      text, resolve: () => { w.__copied.push(text); resolve(); }, reject: () => reject(new Error('refused late')),
    }));
    w.__copied.push(text);
    return Promise.resolve();
  },
};
w.__setClipboard = (present) => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: present ? clipboard : undefined });
w.__setClipboard(true);
document.execCommand = () => false; // no other way to copy here (copy-buttons-mounted.test.ts has that one)
// The panel around the button closes on Escape from document, like the task page does.
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') w.__panelEscapes += 1; });
const root = createRoot(document.getElementById('root'));
w.__open = (prefix, number, title) => root.render(<div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, padding: 16 }}>
  <CopyBranchNameButton prefix={prefix} number={number} title={title} />
</div>);
w.__closePanel = () => root.render(<div data-testid="closed" />);
w.__open('REF', 12, 'Repaint the hull');` },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') }, define: { 'process.env.NODE_ENV': '"test"' },
  });
  return result.outputFiles[0].text;
}

const NAME = 'REF-12-repaint-the-hull';

async function withPage(fn: (page: any) => Promise<void>) {
  const css = await appStyles(['src/components/copy-branch-name-button.tsx']);
  const js = await bundle();
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.clock.install({ time: Date.parse('2026-12-11T09:00:00Z') });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error: Error) => errors.push(error.message));
    await page.setContent(appHtml({ theme: 'light', css }));
    await page.addScriptTag({ content: js });
    // tsx names the functions it compiles with a helper the page doesn't have; functions defined inside evaluate need it.
    await page.addScriptTag({ content: 'window.__name = (value) => value;' });
    await page.getByRole('button', { name: 'Copy branch name' }).waitFor();
    await fn(page);
    assert.deepEqual(errors, [], 'no page errors');
    await context.close();
  } finally { await browser.close(); }
}

const copyButton = (page: any) => page.getByRole('button', { name: 'Copy branch name' });
const failure = (page: any) => page.getByRole('status').filter({ hasText: /Couldn.t copy/ });
const success = (page: any) => page.getByRole('status').filter({ hasText: 'Branch name copied' });
const statusText = async (page: any) => ((await page.locator('[role="status"]').allInnerTexts()) as string[]).join('|').trim();
const setMode = (page: any, mode: 'ok' | 'refuse' | 'hold') => page.evaluate((m: string) => { (window as any).__mode = m; }, mode);
const settleHeld = (page: any, how: 'resolve' | 'reject') => page.evaluate((h: string) => {
  const held = (window as any).__held as Array<{ resolve: () => void; reject: () => void }>;
  (window as any).__held = [];
  for (const one of held) one[h as 'resolve' | 'reject']();
}, how);
const flush = (page: any) => page.evaluate(() => new Promise((resolve) => queueMicrotask(() => queueMicrotask(() => resolve(null)))));

test('blind: the live region is polite and present before any copy; tooltip names the branch', async () => {
  await withPage(async (page) => {
    const region = page.locator('[role="status"]');
    assert.equal(await region.count(), 1, 'one live region, there before the first copy so it is announced');
    assert.equal(await region.getAttribute('aria-live'), 'polite');
    assert.equal(await copyButton(page).getAttribute('title'), `Copy branch name: ${NAME}`);
  });
});

test('blind: two quick copies both copy; the tick shows, lasts a moment from the last copy, then goes', async () => {
  await withPage(async (page) => {
    const button = copyButton(page);
    const idle = await button.innerHTML();
    await button.click();
    await page.clock.fastForward(1500);
    await button.click();
    await page.waitForFunction(() => (window as any).__copied.length === 2);
    assert.deepEqual(await page.evaluate(() => (window as any).__copied), [NAME, NAME]);
    await success(page).waitFor();
    assert.notEqual(await button.innerHTML(), idle, 'the icon shows a tick');
    await page.clock.fastForward(1000);
    assert.notEqual(await button.innerHTML(), idle, 'the second copy keeps the tick up for its own moment');
    await page.clock.fastForward(1500);
    await page.waitForFunction((html: string) => document.querySelector('button[aria-label="Copy branch name"]')!.innerHTML === html, idle);
    assert.equal(await failure(page).count(), 0);
  });
});

test('blind: a refused copy, then a successful one: the refusal message gives way to the success', async () => {
  await withPage(async (page) => {
    await setMode(page, 'refuse');
    await copyButton(page).click();
    await failure(page).waitFor();
    const text = await failure(page).innerText();
    assert.match(text, /Couldn.t copy\. Branch name:/);
    assert.ok(text.includes(NAME), text);
    // The name is selectable as one piece.
    const select = await page.getByText(NAME, { exact: true }).evaluate((el: Element) => getComputedStyle(el).userSelect);
    assert.equal(select, 'all');
    await setMode(page, 'ok');
    await copyButton(page).click();
    await success(page).waitFor();
    assert.equal(await failure(page).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Close' }).count(), 0);
  });
});

test('blind: a missing clipboard says so and shows the name', async () => {
  await withPage(async (page) => {
    await page.evaluate(() => (window as any).__setClipboard(false));
    await copyButton(page).click();
    await failure(page).waitFor();
    assert.ok((await failure(page).innerText()).includes(NAME));
    assert.equal(await page.evaluate(() => String(getSelection())), NAME, 'the name is selected');
  });
});

test('blind: the message stays until closed; Escape on the Close button closes only the message', async () => {
  await withPage(async (page) => {
    await setMode(page, 'refuse');
    await copyButton(page).click();
    await failure(page).waitFor();
    await page.clock.fastForward(5 * 60_000);
    assert.ok(await failure(page).isVisible(), 'still there five minutes later');

    const close = page.getByRole('button', { name: 'Close' });
    await close.focus();
    const before = await page.evaluate(() => (window as any).__panelEscapes);
    await page.keyboard.press('Escape');
    await failure(page).waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => (window as any).__panelEscapes), before, 'Escape did not reach the panel');
    assert.ok(await copyButton(page).evaluate((el: Element) => el === document.activeElement), 'focus goes back to the button');

    // Escape on the copy button with the message open: same.
    await copyButton(page).click();
    await failure(page).waitFor();
    await copyButton(page).focus();
    await page.keyboard.press('Escape');
    await failure(page).waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => (window as any).__panelEscapes), before);

    // With no message open, Escape reaches the panel (the test's panel listener really works).
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => (window as any).__panelEscapes), before + 1);
  });
});

test('blind: a new title or another task clears the message; a key with no name removes the button', async () => {
  await withPage(async (page) => {
    await setMode(page, 'refuse');
    await copyButton(page).click();
    await failure(page).waitFor();

    await page.evaluate(() => (window as any).__open('REF', 12, 'Repaint the hull twice'));
    await page.waitForFunction(() => document.querySelector('button[aria-label="Copy branch name"]')?.getAttribute('title')
      === 'Copy branch name: REF-12-repaint-the-hull-twice');
    assert.equal(await failure(page).count(), 0, 'a renamed task starts clean');

    await copyButton(page).click();
    await failure(page).waitFor();
    for (const [prefix, number] of [['ref', 12], ['R1', 12], ['REF', 0], ['REF', 2.5]] as const) {
      await page.evaluate(([p, n]: [string, number]) => (window as any).__open(p, n, 'Whatever'), [prefix, number]);
      await page.waitForFunction(() => !document.querySelector('button[aria-label="Copy branch name"]'));
      assert.equal(await page.getByRole('button').count(), 0, `${prefix} ${number}: no button, no Close`);
      assert.equal(await statusText(page), '', `${prefix} ${number}: nothing announced`);
    }
    await page.evaluate(() => (window as any).__open('OPS', 3, 'Fresh one'));
    await copyButton(page).waitFor();
    assert.equal(await copyButton(page).getAttribute('title'), 'Copy branch name: OPS-3-fresh-one');
    assert.equal(await failure(page).count(), 0, 'no message carried over through a key with no name');
  });
});

test('blind: a copy that settles after another task opened shows nothing (success and refusal)', async () => {
  await withPage(async (page) => {
    for (const how of ['resolve', 'reject'] as const) {
      await page.evaluate(() => (window as any).__open('REF', 12, 'Repaint the hull'));
      await setMode(page, 'hold');
      await copyButton(page).click();
      await page.waitForFunction(() => (window as any).__held.length === 1);
      await page.evaluate(() => (window as any).__open('REF', 13, 'Varnish the mast'));
      await page.waitForFunction(() => document.querySelector('button[aria-label="Copy branch name"]')?.getAttribute('title')
        === 'Copy branch name: REF-13-varnish-the-mast');
      const idle = await copyButton(page).innerHTML();
      await settleHeld(page, how);
      await flush(page);
      await page.clock.runFor(50);
      assert.equal(await statusText(page), '', `${how}: nothing announced for the other task`);
      assert.equal(await copyButton(page).innerHTML(), idle, `${how}: no tick on the other task`);
      assert.equal(await page.getByRole('button', { name: 'Close' }).count(), 0);
    }
  });
});

test('blind: a copy that settles after the panel closed shows nothing and throws nothing', async () => {
  await withPage(async (page) => {
    for (const how of ['resolve', 'reject'] as const) {
      await page.evaluate(() => (window as any).__open('REF', 12, 'Repaint the hull'));
      await setMode(page, 'hold');
      await copyButton(page).click();
      await page.waitForFunction(() => (window as any).__held.length === 1);
      await page.evaluate(() => (window as any).__closePanel());
      await page.getByTestId('closed').waitFor({ state: 'attached' });
      await settleHeld(page, how);
      await flush(page);
      await page.clock.runFor(2500);
      assert.equal(await page.locator('[role="status"]').count(), 0);
    }
  });
});

test('blind: a copy started on task A settles after A -> B -> A: it was started before the task changed, so it shows nothing', async () => {
  await withPage(async (page) => {
    await setMode(page, 'hold');
    await copyButton(page).click();
    await page.waitForFunction(() => (window as any).__held.length === 1);
    await page.evaluate(() => (window as any).__open('REF', 13, 'Varnish the mast'));
    await page.waitForFunction(() => document.querySelector('button[aria-label="Copy branch name"]')?.getAttribute('title')
      === 'Copy branch name: REF-13-varnish-the-mast');
    await page.evaluate(() => (window as any).__open('REF', 12, 'Repaint the hull'));
    await page.waitForFunction((name: string) => document.querySelector('button[aria-label="Copy branch name"]')?.getAttribute('title')
      === `Copy branch name: ${name}`, NAME);
    await settleHeld(page, 'reject');
    await flush(page);
    await page.clock.runFor(50);
    assert.equal(await failure(page).count(), 0, 'a refusal from before the task changed is not shown on the reopened task');
  });
});

test('a copy that settles the moment another task opens shows nothing there (success and refusal)', async () => {
  await withPage(async (page) => {
    for (const how of ['resolve', 'reject'] as const) {
      await page.evaluate(() => (window as any).__open('REF', 12, 'Repaint the hull'));
      await setMode(page, 'hold');
      await copyButton(page).click();
      await page.waitForFunction(() => (window as any).__held.length === 1);
      // Settle the copy right after the other task's render reaches the page, before anything React runs later.
      await page.evaluate((h: string) => {
        const w = window as any;
        const observer = new MutationObserver(() => {
          observer.disconnect();
          const held = w.__held as Array<{ resolve: () => void; reject: () => void }>;
          w.__held = [];
          for (const one of held) one[h as 'resolve' | 'reject']();
        });
        observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
        w.__open('REF', 13, 'Varnish the mast');
      }, how);
      await page.waitForFunction(() => document.querySelector('button[aria-label="Copy branch name"]')?.getAttribute('title')
        === 'Copy branch name: REF-13-varnish-the-mast');
      await flush(page);
      await page.clock.runFor(2500);
      assert.equal(await statusText(page), '', `${how}: nothing shown on the other task`);
      assert.equal(await success(page).count(), 0, `${how}: no tick on the other task`);
      assert.equal(await page.getByRole('button', { name: 'Close' }).count(), 0, `${how}: no message to close`);
    }
  });
});

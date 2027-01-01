import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const HARNESS = `
import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AppMenu } from './src/components/overlay-primitives';

const INITIAL = [
  { label: 'Alpha' },
  { label: 'Beta' },
  { label: 'Gamma' },
];

function Harness() {
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState(INITIAL);
  const [query, setQuery] = useState('');
  const triggerRef = useRef(null);

  useEffect(() => {
    window.__setEntries = (next) => setEntries(next);
  }, []);

  return (
    <main data-ready style={{ padding: 16 }}>
      <button ref={triggerRef} type="button" onClick={() => setOpen((v) => !v)}>
        Open status menu
      </button>
      <button type="button" id="outside-control">Outside control</button>
      <AppMenu
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={triggerRef}
        ariaLabel="Task status"
        header={<input aria-label="Filter entries" value={query} onChange={(e) => setQuery(e.target.value)} />}
        items={entries.map((entry) => ({
          ...entry,
          onSelect() {
            window.__selected = [...(window.__selected || []), entry.label];
          },
        }))}
      />
    </main>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
`;

let css = '';
let js = '';
let browser: any;

before(async () => {
  css = await appStyles(['src/components/overlay-primitives.tsx']);
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE
      ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE }
      : {}),
  });
});

after(async () => {
  await browser?.close();
});

async function openHarness(t: any, mobile = false) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
    hasTouch: mobile,
    isMobile: mobile,
  });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (err: Error) => errors.push(err.message));
  await page.setContent(appHtml({ theme: 'light', css }));
  await page.addScriptTag({ content: js });
  await page.locator('[data-ready]').waitFor();
  return { page, errors };
}

const activeInfo = (page: any) =>
  page.evaluate(() => ({
    tag: document.activeElement?.tagName ?? null,
    role: document.activeElement?.getAttribute('role') ?? null,
    id: document.activeElement?.id ?? '',
    ariaLabel: document.activeElement?.getAttribute('aria-label') ?? null,
    text: document.activeElement?.textContent ?? '',
  }));

const setEntries = (page: any, entries: Array<{ label: string; disabled?: boolean }>) =>
  page.evaluate((next: any) => (window as any).__setEntries(next), entries);

test('AppMenu keeps focus on the nearest enabled entry when the focused entry is disabled or removed, and arrows and typing keep working', async (t) => {
  for (const mobile of [false, true]) {
    const { page, errors } = await openHarness(t, mobile);
    await page.getByRole('button', { name: 'Open status menu' }).click();
    await page.getByRole('menu', { name: 'Task status' }).waitFor();
    await page.waitForFunction(() => document.activeElement?.textContent === 'Alpha');

    // Move to Beta, then disable Beta while Gamma is enabled: focus moves to Gamma.
    await page.keyboard.press('ArrowDown');
    assert.equal((await activeInfo(page)).text, 'Beta');
    await setEntries(page, [{ label: 'Alpha' }, { label: 'Beta', disabled: true }, { label: 'Gamma' }]);
    await page.waitForFunction(() => document.activeElement?.textContent === 'Gamma');

    // Arrow keys and typing continue working without clicking.
    await page.keyboard.press('ArrowUp');
    assert.equal((await activeInfo(page)).text, 'Alpha');
    await page.keyboard.press('g');
    assert.equal((await activeInfo(page)).text, 'Gamma');

    // Remove Gamma while Beta is disabled: focus skips disabled Beta and lands on Alpha.
    await setEntries(page, [{ label: 'Alpha' }, { label: 'Beta', disabled: true }]);
    await page.waitForFunction(() => document.activeElement?.textContent === 'Alpha');

    // Disable the remaining enabled entry: focus moves to the menu element itself.
    await setEntries(page, [{ label: 'Alpha', disabled: true }, { label: 'Beta', disabled: true }]);
    await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menu');

    // Once an entry becomes enabled again, arrow keys and typing from the menu element reach it.
    await setEntries(page, [{ label: 'Alpha', disabled: true }, { label: 'Beta' }]);
    await page.keyboard.press('ArrowDown');
    assert.equal((await activeInfo(page)).text, 'Beta');

    // Removing every entry moves focus to the menu element itself.
    await setEntries(page, []);
    await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menu');

    assert.deepEqual(errors, []);
  }
});

test('AppMenu does not move focus when focus is in a field inside the menu or outside the menu', async (t) => {
  const { page, errors } = await openHarness(t, false);
  await page.getByRole('button', { name: 'Open status menu' }).click();
  await page.getByRole('menu', { name: 'Task status' }).waitFor();
  await page.waitForFunction(() => document.activeElement?.textContent === 'Alpha');

  // Focus the filter input inside the menu header; disabling and removing entries leaves focus in the input.
  const input = page.getByLabel('Filter entries');
  await input.focus();
  await setEntries(page, [{ label: 'Alpha', disabled: true }, { label: 'Beta' }]);
  await page.waitForTimeout(50);
  assert.equal((await activeInfo(page)).ariaLabel, 'Filter entries');
  await setEntries(page, []);
  await page.waitForTimeout(50);
  assert.equal((await activeInfo(page)).ariaLabel, 'Filter entries');

  // Restore entries, focus an item, then move focus outside the menu; live changes leave outside focus alone.
  await setEntries(page, [{ label: 'Alpha' }, { label: 'Beta' }]);
  await page.getByRole('menuitem', { name: 'Alpha' }).focus();
  await page.evaluate(() => (document.getElementById('outside-control') as HTMLButtonElement).focus());
  assert.equal((await activeInfo(page)).id, 'outside-control');
  await setEntries(page, [{ label: 'Alpha', disabled: true }]);
  await page.waitForTimeout(50);
  assert.equal((await activeInfo(page)).id, 'outside-control');
  await setEntries(page, []);
  await page.waitForTimeout(50);
  assert.equal((await activeInfo(page)).id, 'outside-control');

  assert.deepEqual(errors, []);
});

test('AppMenu keeps tracking the focused entry across window blur and recovers focus if that entry is removed while blurred', async (t) => {
  const { page, errors } = await openHarness(t, false);
  await page.getByRole('button', { name: 'Open status menu' }).click();
  await page.getByRole('menu', { name: 'Task status' }).waitFor();
  await page.waitForFunction(() => document.activeElement?.textContent === 'Alpha');

  await page.keyboard.press('End');
  assert.equal((await activeInfo(page)).text, 'Gamma');

  // Window blur fires focusout/blur on the focused menuitem while document.activeElement stays on it.
  await page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    active?.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    active?.dispatchEvent(new FocusEvent('blur', { bubbles: false, relatedTarget: null }));
    window.dispatchEvent(new FocusEvent('blur'));
  });
  assert.equal((await activeInfo(page)).text, 'Gamma');

  // While the window is blurred, Gamma is removed from the menu.
  await setEntries(page, [{ label: 'Alpha' }, { label: 'Beta' }]);

  // When the window regains focus, focus is in the menu on the nearest enabled entry (Beta).
  await page.evaluate(() => {
    window.dispatchEvent(new FocusEvent('focus'));
  });
  await page.waitForFunction(() => document.activeElement?.textContent === 'Beta');
  await page.keyboard.press('ArrowUp');
  assert.equal((await activeInfo(page)).text, 'Alpha');

  assert.deepEqual(errors, []);
});

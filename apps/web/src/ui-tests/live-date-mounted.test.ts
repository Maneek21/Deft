import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { dateKeys } from '../../test/mounted/date-keys';

// A date that is used while it is typed goes with what else was chosen meanwhile.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const bundle = () => build({
  stdin: {
    contents: `import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DateField } from ${JSON.stringify(path.join(web, 'src/components/controls/date-field.tsx'))};
const Filter = () => {
  const [filters, set] = useState({ from: window.saved ?? '', status: '' });
  const [shown, show] = useState(true);
  Object.assign(window, { filters, show, choose: (status) => set({ ...filters, status }) });
  return shown && createElement(DateField, { live: true, value: filters.from, onCommit: (from) => set({ ...filters, from: from ?? '' }), 'aria-label': 'From' });
};
createRoot(document.getElementById('root')).render(createElement(Filter));`,
    resolveDir: web, loader: 'tsx',
  },
  bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent', alias: { '@': path.join(web, 'src') }, define: { 'process.env.NODE_ENV': '"test"' },
});

test('a typed date that is used after the pause, or when the field goes, keeps a filter set meanwhile', async () => {
  const out = await bundle();
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    for (const goes of [false, true]) {
      const page = await browser.newPage();
      await page.setContent('<div id="root"></div>');
      await page.addScriptTag({ content: out.outputFiles[0].text });
      const keys = await dateKeys(page);
      await page.getByLabel('From').focus();
      await page.keyboard.type(keys('2027-11-15'));
      await page.evaluate(() => (window as any).choose('todo'));
      await page.waitForFunction(() => (window as any).filters.status === 'todo');
      assert.equal(await page.evaluate(() => (window as any).filters.from), '', 'still waiting');
      if (goes) await page.evaluate(() => (window as any).show(false));
      await page.waitForFunction(() => (window as any).filters.from);
      assert.deepEqual(await page.evaluate(() => (window as any).filters), { from: '2027-11-15', status: 'todo' });
      await page.close();
    }
  } finally { await browser.close(); }
});

test('no pause ends while the person is still busy with the field, and Clear in the calendar is no date at once', async (t) => {
  const out = await bundle();
  // With the day first, the year 2012 makes a whole date on its way: the 20th of December.
  const browser = await chromium.launch({ headless: true, env: { ...process.env, LANGUAGE: 'en_GB' }, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  t.after(() => browser.close());
  const on = async () => {
    const page = await browser.newPage();
    await page.setContent('<div id="root"></div>');
    await page.evaluate(() => { (window as any).saved = '2026-12-26'; });
    await page.addScriptTag({ content: out.outputFiles[0].text });
    const field = page.getByLabel('From');
    await field.focus();
    return {
      page, field,
      from: (): Promise<string> => page.evaluate(() => (window as any).filters.from),
      empty: async () => { for (let part = 0; part < 3; part += 1) { await page.keyboard.press('Backspace'); await page.keyboard.press('ArrowRight'); } },
      calendar: async (how: string) => {
        const at = await field.boundingBox();
        if (how === 'pointer') await page.mouse.click(at!.x + at!.width - 12, at!.y + at!.height / 2);
        else await page.keyboard.press('Alt+ArrowDown');
        await page.waitForFunction(() => document.querySelector('input')!.matches(':open'));
        // Its keys are heard once it is drawn.
        await page.waitForTimeout(200);
      },
      // The first button of the calendar after the day.
      clear: async () => { await page.keyboard.press('Tab'); await page.keyboard.press('Enter'); },
    };
  };
  for (const how of ['pointer', 'keyboard']) {
    await t.test(`the calendar opened by ${how} soon after emptying`, async () => {
      const { page, from, empty, calendar, clear } = await on();
      await empty();
      await calendar(how);
      await page.waitForTimeout(1000);
      assert.equal(await from(), '2026-12-26', 'the calendar is open');
      await clear();
      await page.waitForFunction(() => (window as any).filters.from === '', null, { timeout: 500 });
    });
    await t.test(`Clear in the calendar opened by ${how} after a typed digit`, async () => {
      const { page, from, empty, calendar, clear } = await on();
      await empty();
      await page.keyboard.type('1');
      await calendar(how);
      await page.waitForTimeout(1000);
      assert.equal(await from(), '2026-12-26');
      await clear();
      await page.waitForFunction(() => (window as any).filters.from === '', null, { timeout: 500 });
    });
  }
  for (const year of ['2027', '2012']) await t.test(`the year ${year} typed first`, async () => {
    const { page, field, from } = await on();
    await page.keyboard.type(`${year}-`);
    await page.waitForTimeout(1000);
    assert.equal(await from(), '2026-12-26');
    assert.equal(await field.inputValue(), `${year}-`);
    await page.keyboard.type('11-15');
    await page.waitForFunction((date: string) => (window as any).filters.from === date, `${year}-11-15`);
  });
  await t.test('a key that is held, and one that goes to the next part', async () => {
    const { page, field, from } = await on();
    await page.keyboard.press('ArrowUp');
    const next = await field.inputValue();
    assert.notEqual(next, '2026-12-26');
    await page.waitForTimeout(500);
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(400);
    assert.equal(await from(), '2026-12-26', 'counted from the last key');
    await page.keyboard.down('ArrowRight');
    await page.waitForTimeout(1000);
    assert.equal(await from(), '2026-12-26', 'held');
    await page.keyboard.up('ArrowRight');
    await page.waitForFunction((date: string) => (window as any).filters.from === date, next);
  });
  await t.test('a date typed before the calendar was opened is used when the field goes', async () => {
    const { page, field, from, calendar } = await on();
    await page.keyboard.press('ArrowUp');
    const next = await field.inputValue();
    await calendar('keyboard');
    await page.waitForTimeout(1000);
    assert.equal(await from(), '2026-12-26');
    await page.evaluate(() => (window as any).show(false));
    await page.waitForFunction((date: string) => (window as any).filters.from === date, next);
  });
});

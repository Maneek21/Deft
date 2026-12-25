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

test('a typed date that is used after the pause, or when the field goes, keeps a filter set meanwhile', async () => {
  const out = await build({
    stdin: {
      contents: `import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DateField } from ${JSON.stringify(path.join(web, 'src/components/controls/date-field.tsx'))};
const Filter = () => {
  const [filters, set] = useState({ from: '', status: '' });
  const [shown, show] = useState(true);
  Object.assign(window, { filters, show, choose: (status) => set({ ...filters, status }) });
  return shown && createElement(DateField, { live: true, value: filters.from, onCommit: (from) => set({ ...filters, from: from ?? '' }), 'aria-label': 'From' });
};
createRoot(document.getElementById('root')).render(createElement(Filter));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent', alias: { '@': path.join(web, 'src') }, define: { 'process.env.NODE_ENV': '"test"' },
  });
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

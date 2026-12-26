import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Safari writes today's date in an empty date field. The rule for Safari in globals.css is tried here without its
// condition, on the real field: empty shows no text, and a date, or a field somebody is in, does.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

test('an empty date field shows no date in Safari, and a set or focused one does', async () => {
  const rule = /@supports \(-webkit-nbsp-mode: space\) \{\n([^}]*\})\n\}/.exec(readFileSync(path.join(web, 'src/app/globals.css'), 'utf8'))?.[1];
  assert.ok(rule, 'the rule is there');
  const out = await build({
    stdin: {
      contents: `import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DateField } from ${JSON.stringify(path.join(web, 'src/components/controls/date-field.tsx'))};
const Field = () => { const [value, set] = useState(''); window.set = set; return createElement(DateField, { value, onCommit: (date) => set(date ?? ''), 'aria-label': 'Due' }); };
createRoot(document.getElementById('root')).render(createElement(Field));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent', alias: { '@': path.join(web, 'src') }, define: { 'process.env.NODE_ENV': '"test"' },
  });
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const tab = await browser.newPage();
    // Without a frame or a ring, so that only the text can differ.
    await tab.setContent(`<style>input { border: 0; outline: 0 !important; background: #fff; } .bare::-webkit-datetime-edit { visibility: hidden; } ${rule}</style><div id="root"></div>`);
    await tab.addScriptTag({ content: out.outputFiles[0].text });
    const field = tab.getByLabel('Due');
    const showsText = async () => {
      const now = await field.screenshot();
      await field.evaluate((input: HTMLElement) => input.classList.add('bare'));
      const bare = await field.screenshot();
      await field.evaluate((input: HTMLElement) => input.classList.remove('bare'));
      return !now.equals(bare);
    };
    assert.equal(await showsText(), false, 'empty');
    await tab.evaluate(() => (window as any).set('2026-12-30'));
    assert.equal(await showsText(), true, 'with a date');
    await tab.evaluate(() => (window as any).set(''));
    assert.equal(await showsText(), false, 'cleared');
    await field.focus();
    assert.equal(await showsText(), true, 'somebody is in it');
  } finally { await browser.close(); }
});

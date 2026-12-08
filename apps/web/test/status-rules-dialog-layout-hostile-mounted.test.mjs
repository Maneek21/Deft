import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');
const postcss = require('postcss');
const tailwind = require('@tailwindcss/postcss');

test('date action preserves control sizes and themes at narrow and breakpoint widths', async (t) => {
  const stubs = path.join(web, 'test/mounted/status-rules-dialog-stubs.ts');
  const js = await build({ entryPoints: [path.join(web, 'test/mounted/status-rules-dialog-harness.tsx')], bundle: true, write: false, platform: 'browser', format: 'iife', define: { 'process.env.NODE_ENV': '"test"' }, banner: { js: 'var process = {env:{NODE_ENV:"test"}};' }, alias: { '@/lib/api': stubs, '@/lib/auth-context': stubs, '@': path.join(web, 'src') } });
  const source = (await readFile(path.join(web, 'src/app/globals.css'), 'utf8')).replace('@import "tailwindcss";', '@import "tailwindcss" source(none);\n' + ['../components/modules/module-status-rules-dialog.tsx', '../components/overlay-primitives.tsx', '../components/control-sizes.ts', '../../test/mounted/status-rules-dialog-harness.tsx'].map((s) => `@source "${s}";`).join('\n'));
  const css = await postcss([tailwind({ base: web })]).process(source, { from: path.join(web, 'src/app/globals.css') });
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    for (const width of [320, 640, 768]) for (const theme of ['light', 'dark']) await t.test(`${width}px ${theme}`, async () => {
      const page = await browser.newPage({ viewport: { width, height: 844 } });
      page.setDefaultTimeout(8000);
      try {
        await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: `<html class="${theme}"><body><div id="root"></div></body></html>` }));
        await page.goto('http://127.0.0.1/modules/releases');
        await page.evaluate(() => { window.__rules = { rules: [], members: [] }; });
        await page.addStyleTag({ content: css.css });
        await page.addScriptTag({ content: js.outputFiles[0].text });
        await page.getByRole('button', { name: 'Status rules', exact: true }).click();
        const dialog = page.getByRole('dialog');
        await dialog.getByText('No rules yet.', { exact: true }).waitFor();
        await dialog.locator('select').nth(2).selectOption('set_date_today');
        assert.equal(await dialog.locator('select').count(), 4, 'date action removes the person selector');
        const measurements = await dialog.evaluate((node) => ({
          controls: [...node.querySelectorAll('button,select,input[type=checkbox]')].map((input) => {
            const control = input.type === 'checkbox' ? input.closest('label') : input;
            const box = control.getBoundingClientRect();
            const style = getComputedStyle(control);
            return { tag: control.tagName, text: control.textContent.trim(), height: box.height, font: style.fontSize, scheme: style.colorScheme, left: box.left, right: box.right };
          }),
          overflow: node.scrollWidth - node.clientWidth,
        }));
        for (const control of measurements.controls) {
          assert.ok(Math.abs(control.height - 36) <= 0.5, `${control.tag} ${control.text}: ${control.height}px tall`);
          assert.equal(control.font, control.tag === 'SELECT' && width < 768 ? '16px' : '12px');
          if (control.tag === 'SELECT') assert.equal(control.scheme, theme);
          assert.ok(control.left >= 0 && control.right <= width, `${control.tag} extends outside viewport`);
        }
        assert.ok(measurements.overflow <= 1, `dialog overflows by ${measurements.overflow}`);
      } finally { await page.close(); }
    });
  } finally { await browser.close(); }
});

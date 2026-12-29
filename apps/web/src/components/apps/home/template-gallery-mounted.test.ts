import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The starters in Chromium: looking at one sends nothing, the second shelf opens, and focus never gets lost.
const web = fileURLToPath(new URL('../../../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ORIGIN = 'http://127.0.0.1';

async function bundle(): Promise<string> {
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { APP_TEMPLATES } from '@/lib/app-templates';
import { TemplateGallery } from '@/components/apps/home/template-gallery';
window.installs = [];
const starter = (key, shelf) => ({ ...APP_TEMPLATES.find((item) => item.key === key), shelf });
const templates = [starter('hiring-pipeline', 'first'), starter('vendor-tracker', 'more')];
createRoot(document.getElementById('root')).render(createElement(TemplateGallery, { templates, busy: false, onInstall: async (template, name, withSamples) => { window.installs.push([template.key, name, withSamples]); return true; } }));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' }, loader: { '.css': 'empty' },
    alias: { '@': path.join(web, 'src') }, define: { 'process.env.NODE_ENV': '"test"' },
  });
  return result.outputFiles[0].text;
}

test('look, copy, close, open the second shelf and install, with the keyboard alone', { timeout: 120_000 }, async () => {
  const script = await bundle();
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const requests: string[] = [], errors: string[] = [];
    page.on('pageerror', (error: Error) => errors.push(error.message));
    page.on('console', (message: any) => { if (message.type() === 'error') errors.push(message.text()); });
    await page.route('**/*', (route: any) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: script });
      if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><link rel="icon" href="data:,"><div id="root"></div><script src="/bundle.js"></script>' });
      requests.push(pathname);
      return route.fulfill({ status: 404, body: '' });
    });
    await page.goto(`${ORIGIN}/`);
    await page.evaluate(`Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { window.copied = text; } } })`);
    const focused = () => page.evaluate(() => document.activeElement?.id);
    const settle = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

    // Opening a starter puts the focus on its name, not in the name field.
    await page.getByRole('button', { name: 'Preview the Hiring pipeline template' }).focus();
    await page.keyboard.press('Enter');
    await page.getByRole('region', { name: 'Stage: Interview' }).getByText('Dana W.', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Hiring pipeline');

    // The other record type and the table are one arrow away.
    await page.getByRole('tab', { name: 'Pipeline' }).focus();
    await page.keyboard.press('ArrowRight');
    await page.getByRole('tabpanel').getByText('Sam O.', { exact: true }).first().waitFor();
    assert.equal(await page.getByRole('region', { name: 'Stage: Interview' }).count(), 0);
    await page.getByRole('tab', { name: 'Candidates', exact: true }).focus();
    await page.keyboard.press('ArrowRight');
    await page.getByRole('region', { name: 'Status: Open' }).getByText('Project manager', { exact: true }).waitFor();

    // A copied question names the app as typed.
    await page.getByLabel('Name', { exact: true }).fill('Our hiring');
    await page.getByRole('button', { name: 'Copy the question: Who waits for a next step that is late?' }).click();
    await page.getByRole('button', { name: 'Copied: Who waits for a next step that is late?' }).waitFor();
    assert.match(await page.evaluate(() => (window as any).copied), /“Our hiring”.*Today is the date on which I ask this/s);

    // Closing goes back to the starter it came from.
    await page.getByRole('button', { name: 'Back to all starters' }).click();
    await settle();
    assert.equal(await focused(), 'template-hiring-pipeline');

    // The second shelf is closed at first, and stays open after a look at one of its starters.
    const more = page.getByRole('button', { name: /^More starters/ });
    assert.equal(await more.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.getByRole('button', { name: 'Preview the Vendor tracker template' }).count(), 0);
    await more.focus();
    await page.keyboard.press('Enter');
    assert.equal(await more.getAttribute('aria-expanded'), 'true');
    await page.getByRole('button', { name: 'Preview the Vendor tracker template' }).click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await settle();
    assert.equal(await focused(), 'template-vendor-tracker');
    assert.deepEqual(await page.evaluate(() => (window as any).installs), []);

    // Only the button installs, without samples when the box is cleared.
    await page.keyboard.press('Enter');
    await page.getByRole('checkbox', { name: /sample records/ }).uncheck();
    await page.getByRole('button', { name: 'Install Vendor tracker' }).click();
    await page.getByRole('button', { name: 'Preview the Hiring pipeline template' }).waitFor();
    assert.deepEqual(await page.evaluate(() => (window as any).installs), [['vendor-tracker', 'Vendor tracker', false]]);
    assert.deepEqual(requests, []);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

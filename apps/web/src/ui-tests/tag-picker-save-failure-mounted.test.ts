import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// TagPicker (mounted on Task Detail) create-and-apply path when POST /api/tags
// fails with 503, drops the network, or is clicked twice while in flight.
const web = fileURLToPath(new URL('../..', import.meta.url));
const req = createRequire(path.join(web, 'package.json'));
const { chromium } = req('playwright');
const { build } = req('esbuild');
const ORIGIN = 'http://127.0.0.1';

const ENTRY = `import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { TagPicker } from '@/components/tag-picker';
import { Toasts } from '@/components/toast';

function Host() {
  const [tags, setTags] = useState([]);
  return createElement('div', { style: { padding: '24px' } },
    createElement(TagPicker, {
      entityType: 'task',
      entityId: 'task-1',
      appliedTags: tags,
      onTagsChange: (change) => setTags((now) => change(now)),
    }),
    createElement(Toasts),
  );
}
createRoot(document.getElementById('root')).render(createElement(Host));`;

let browser: any;
let js = '';
let css = '';

before(async () => {
  css = await appStyles([
    'src/components/tag-picker.tsx',
    'src/components/overlay-primitives.tsx',
    'src/components/toast.tsx',
    'src/components/task-label-chip.tsx',
  ]);
  js = (await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    logLevel: 'silent',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  })).outputFiles[0].text;
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});

after(() => browser?.close());

async function mountTagPicker(overrideJs: string) {
  const page = await browser.newPage({ viewport: { width: 1024, height: 700 } });
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => (
    route.request().url().startsWith(`${ORIGIN}/`)
      ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) })
      : route.abort()
  ));
  await page.goto(`${ORIGIN}/tasks`);
  await page.evaluate((fnSrc: string) => {
    (window as any).__tagPosts = 0;
    (window as any).__deftApiOverride = eval(`(${fnSrc})`);
  }, overrideJs);
  await page.addScriptTag({ content: js });
  page.setDefaultTimeout(5_000);
  return { page, errors };
}

test('TagPicker tells the user when creating a new tag fails with 503', async () => {
  const { page, errors } = await mountTagPicker(`(method, bare) => {
    if (method === 'GET' && bare === '/api/tags') return { status: 200, body: [] };
    if (method === 'POST' && bare === '/api/tags') {
      window.__tagPosts += 1;
      return { status: 503, body: { error: 'Service unavailable', code: 'SERVICE_UNAVAILABLE' } };
    }
    return { status: 200, body: {} };
  }`);
  try {
    await page.getByRole('button', { name: 'Tag' }).click();
    const input = page.getByRole('textbox', { name: 'Search or create tag' });
    await input.fill('release-blocker');
    await page.getByRole('button', { name: /Create “#release-blocker”/ }).click();
    await page.locator('[role="alert"]').first().waitFor();
    assert.equal(await page.evaluate(() => (window as any).__tagPosts), 1);
    assert.equal(await input.inputValue(), 'release-blocker', 'typed tag name stays in the input');
    const alerts = await page.evaluate(() => document.querySelectorAll('[role="alert"], [role="status"]').length);
    assert.ok(alerts > 0, `expected an error notice after POST /api/tags returned 503, found ${alerts}`);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('TagPicker catches network errors and does not throw unhandled rejections on tag creation', async () => {
  const { page, errors } = await mountTagPicker(`(method, bare) => {
    if (method === 'GET' && bare === '/api/tags') return { status: 200, body: [] };
    if (method === 'POST' && bare === '/api/tags') {
      window.__tagPosts += 1;
      return 'network-error';
    }
    return { status: 200, body: {} };
  }`);
  try {
    await page.getByRole('button', { name: 'Tag' }).click();
    const input = page.getByRole('textbox', { name: 'Search or create tag' });
    await input.fill('offline-tag');
    await page.getByRole('button', { name: /Create “#offline-tag”/ }).click();
    await page.locator('[role="alert"]').first().waitFor();
    assert.equal(await page.evaluate(() => (window as any).__tagPosts), 1);
    const alerts = await page.evaluate(() => document.querySelectorAll('[role="alert"], [role="status"]').length);
    assert.deepEqual(errors, [], `unexpected unhandled error: ${errors.join('; ')}`);
    assert.ok(alerts > 0, `expected an error notice after network failure, found ${alerts}`);
  } finally {
    await page.close();
  }
});

test('TagPicker does not send duplicate POST /api/tags requests on double-click', async () => {
  const { page, errors } = await mountTagPicker(`(method, bare) => {
    if (method === 'GET' && bare === '/api/tags') return { status: 200, body: [] };
    if (method === 'POST' && bare === '/api/tags') {
      window.__tagPosts += 1;
      return new Promise((resolve) => {
        window.__resolveTag = () => resolve({ status: 201, body: { id: 'tag-1', name: 'double-click', color: null } });
      });
    }
    if (method === 'POST' && bare === '/api/tags/tag-1/apply') return { status: 200, body: {} };
    return { status: 200, body: {} };
  }`);
  try {
    await page.getByRole('button', { name: 'Tag' }).click();
    const input = page.getByRole('textbox', { name: 'Search or create tag' });
    await input.fill('double-click');
    const createBtn = page.getByRole('button', { name: /Create “#double-click”/ });
    await createBtn.click();
    assert.equal(await createBtn.isDisabled(), true, 'Create button is disabled while tag creation is in flight');
    await createBtn.click({ force: true });
    await input.press('Enter');
    await page.waitForTimeout(100);
    assert.equal(
      await page.evaluate(() => (window as any).__tagPosts),
      1,
      'double-clicking Create must not fire a second POST /api/tags while the first is in flight',
    );
    await page.evaluate(() => (window as any).__resolveTag?.());
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('A new tag is offered in the list once it is on the task, and what was typed meanwhile stays', async () => {
  const { page, errors } = await mountTagPicker(`(method, bare) => {
    if (method === 'GET' && bare === '/api/tags') return { status: 200, body: [] };
    if (method === 'POST' && bare === '/api/tags') return { status: 201, body: { id: 'tag-1', name: 'release', color: null } };
    if (method === 'POST' && bare === '/api/tags/tag-1/apply') {
      window.__applies = (window.__applies || 0) + 1;
      return new Promise((resolve) => { window.__applied = () => resolve({ status: 200, body: {} }); });
    }
    return { status: 200, body: {} };
  }`);
  try {
    await page.getByRole('button', { name: 'Tag' }).click();
    const input = page.getByRole('textbox', { name: 'Search or create tag' });
    await input.fill('release');
    await page.getByRole('button', { name: /Create “#release”/ }).click();
    await page.waitForFunction(() => (window as any).__applied);
    assert.equal(await page.getByRole('button', { name: '#release', exact: true }).count(), 0);
    await input.fill('rel');
    await page.evaluate(() => (window as any).__applied());
    await page.locator('button[aria-busy="true"]').waitFor({ state: 'detached' });
    assert.equal(await input.inputValue(), 'rel');
    assert.equal(await page.evaluate(() => (window as any).__applies), 1);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

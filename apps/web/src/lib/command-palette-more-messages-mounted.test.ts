import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { appStyles } from '../../test/mounted/app-styles';

// Search lists more than 10 messages (168 S1). The real command palette is
// mounted in Chromium with the network, socket and auth boundaries replaced
// (test/mounted). The first search answers 10 messages and a cursor; "Show more
// messages" asks /api/search/messages for the next page with that cursor and adds
// it under the ones listed, with the mouse or with the arrow keys and Enter. When
// the server has no more, the row goes away. A failed page keeps what is listed.
// With DEFT_PALETTE_SHOTS set to a folder, the first test also saves the palette
// before and after "Show more" there (evidence is made on CI only).

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const NEXT_STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ src, alt, priority, fill, ...rest }) { return createElement('img', { src: typeof src === 'string' ? src : '', alt, ...rest }); }",
  'simple-peer': 'export default class Peer {}',
};
const SHOW_MORE = 'Show more messages';
const LOAD_FAILED = 'More messages could not be loaded. Please try again.';

const HARNESS = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { CommandPalette } from '@/components/command-palette';
localStorage.setItem('deft-access-token', 'mounted-test-token');
createRoot(document.getElementById('root')).render(createElement(CommandPalette));`;

let bundled: { js: string; css: string } | null = null;
async function bundle(): Promise<{ js: string; css: string }> {
  if (bundled) return bundled;
  const result = await build({
    stdin: { contents: HARNESS, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic',
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^(next\/(link|image)|simple-peer)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  const css = await appStyles(['src/components/command-palette.tsx']);
  bundled = { js: result.outputFiles[0].text as string, css };
  return bundled;
}

/**
 * The fake server, in the page. Messages "Launch note 1".."Launch note 25" in
 * #general, newest first. The first search answers 1-10 and cursor "c10"; a
 * page from cursor "cN" answers the next `limit` and a cursor while more remain
 * (and repeats the message before the page, which the palette must not list
 * twice). `__deftFailNext` makes the next page answer 500 once. Every page
 * request's full path is kept in `__deftPageRequests`. Message 1 is written in Markdown, as Defty writes, and reads as plain words.
 */
const SERVER = `(() => {
  const total = window.__deftTotal;
  const message = (n) => ({ id: 'm-' + n, content: n === 1 ? '**Launch** _note_ 1' : 'Launch note ' + n, space_id: 's-general', space_name: 'general', user_name: 'Asha Rao' });
  const range = (from, to) => { const out = []; for (let n = from; n <= Math.min(to, total); n += 1) out.push(message(n)); return out; };
  window.__deftPageRequests = [];
  window.__deftFailNext = false;
  return (method, bare, full) => {
    if (method !== 'GET') return { body: {} };
    if (bare === '/api/search') {
      return { body: { spaces: [], tasks: [], people: [], messages: range(1, 10), tags: [], modules: [], wiki: [], documents: [], decisions: [],
        messages_next_cursor: total > 10 ? 'c10' : null } };
    }
    if (bare === '/api/search/messages') {
      window.__deftPageRequests.push(full);
      if (window.__deftFailNext) { window.__deftFailNext = false; return { status: 500, body: { error: 'Search failed', code: 'INTERNAL_ERROR' } }; }
      const params = new URL(full, 'http://x').searchParams;
      const after = Number((params.get('cursor') || 'c0').slice(1));
      const limit = Number(params.get('limit') || '20');
      const last = Math.min(after + limit, total);
      return { body: { messages: [message(after), ...range(after + 1, last)], next_cursor: last < total ? 'c' + last : null } };
    }
    if (bare.startsWith('/api/')) return { body: [] };
    return undefined;
  };
})()`;

let browser: any;
test.before(async () => {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});
test.after(async () => { await browser?.close(); });

async function openPalette(total: number) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(8000);
  const errors: Error[] = [];
  page.on('pageerror', (error: Error) => errors.push(error));
  const { js, css } = await bundle();
  const html = `<!doctype html><html data-theme="dark"><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div></body></html>`;
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: html })
    : route.abort());
  await page.goto(`${ORIGIN}/dashboard`);
  await page.evaluate((n: number) => { (window as any).__deftTotal = n; }, total);
  await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
  await page.addScriptTag({ content: js });
  await page.waitForFunction(() => document.getElementById('root')?.childElementCount !== undefined);
  await page.evaluate(() => document.dispatchEvent(new Event('deft:open-command-palette')));
  const input = page.getByPlaceholder('Search anything...');
  await input.waitFor();
  await input.fill('launch');
  await page.getByText('Launch note 10', { exact: true }).waitFor();
  return { page, errors, input };
}

/** The message rows listed, top to bottom, by their text. */
const listed = (page: any): Promise<string[]> => page.evaluate(() =>
  Array.from(document.querySelectorAll('[data-index] span.flex-1'))
    .map((span) => (span.textContent ?? '').trim())
    .filter((text) => text.startsWith('Launch note')));
const notes = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `Launch note ${from + i}`);
const pageRequests = (page: any): Promise<string[]> => page.evaluate(() => (window as any).__deftPageRequests as string[]);
const selectedRow = (page: any): Promise<string | null> => page.evaluate(() => {
  for (const row of Array.from(document.querySelectorAll('[data-index]'))) {
    const button = row.querySelector('button');
    if (button && button.getAttribute('style')?.includes('var(--bg-hover)')) return (row.querySelector('span.flex-1')?.textContent ?? '').trim();
  }
  return null;
});

async function shot(page: any, name: string) {
  const dir = process.env.DEFT_PALETTE_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${name}-1280.png`) });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(dir, `${name}-390.png`) });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.waitForTimeout(200);
}

test('"Show more messages" adds the next page under the first 10, until no more match', async () => {
  const { page, errors } = await openPalette(25);
  try {
    assert.deepEqual(await listed(page), notes(1, 10));
    const more = page.getByRole('button', { name: SHOW_MORE });
    await more.waitFor();
    await shot(page, '01-palette-first-10');

    await more.click();
    await page.getByText('Launch note 25', { exact: true }).waitFor();
    // Page 2 repeats note 10; it is listed once.
    assert.deepEqual(await listed(page), notes(1, 25));
    const [request] = await pageRequests(page);
    const params = new URL(request!, 'http://x').searchParams;
    assert.equal(params.get('q'), 'launch');
    assert.equal(params.get('cursor'), 'c10');
    assert.equal(params.get('limit'), '20');
    // A click keeps the focus in the search box, so the keyboard still works.
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.placeholder), 'Search anything...');
    // The server said there is no more: the row is gone.
    assert.equal(await page.getByRole('button', { name: SHOW_MORE }).count(), 0);
    await shot(page, '02-palette-after-show-more');
    assert.deepEqual(errors.map((error) => error.message), []);
  } finally {
    await page.close();
  }
});

test('ten or fewer messages: no "Show more messages" row', async () => {
  const { page, errors } = await openPalette(10);
  try {
    assert.deepEqual(await listed(page), notes(1, 10));
    assert.equal(await page.getByRole('button', { name: SHOW_MORE }).count(), 0);
    assert.deepEqual(errors.map((error) => error.message), []);
  } finally {
    await page.close();
  }
});

test('the arrow keys reach "Show more messages", Enter loads the page and the first new message is selected', async () => {
  const { page, errors, input } = await openPalette(45);
  try {
    for (let i = 0; i < 10; i += 1) await input.press('ArrowDown');
    await page.waitForFunction(() => {
      const button = document.querySelector('[data-more-messages]');
      return !!button && (button.getAttribute('style') ?? '').includes('var(--bg-hover)');
    });
    await input.press('Enter');
    await page.getByText('Launch note 30', { exact: true }).waitFor();
    assert.deepEqual(await listed(page), notes(1, 30));
    assert.equal(await selectedRow(page), 'Launch note 11');
    // More remain: the row stays, after the new messages, and still pages on.
    const more = page.getByRole('button', { name: SHOW_MORE });
    await more.waitFor();
    await more.click();
    await page.getByText('Launch note 45', { exact: true }).waitFor();
    assert.deepEqual(await listed(page), notes(1, 45));
    assert.deepEqual((await pageRequests(page)).map((full) => new URL(full, 'http://x').searchParams.get('cursor')), ['c10', 'c30']);
    assert.deepEqual(errors.map((error) => error.message), []);
  } finally {
    await page.close();
  }
});

test('a page that fails keeps the listed messages and "Show more messages", and a second try loads it', async () => {
  const { page, errors } = await openPalette(25);
  try {
    await page.evaluate(() => { (window as any).__deftFailNext = true; });
    await page.getByRole('button', { name: SHOW_MORE }).click();
    await page.getByText(LOAD_FAILED).waitFor();
    assert.deepEqual(await listed(page), notes(1, 10));
    await page.getByRole('button', { name: SHOW_MORE }).click();
    await page.getByText('Launch note 25', { exact: true }).waitFor();
    assert.deepEqual(await listed(page), notes(1, 25));
    assert.equal(await page.getByText(LOAD_FAILED).count(), 0);
    assert.deepEqual(errors.map((error) => error.message), []);
  } finally {
    await page.close();
  }
});

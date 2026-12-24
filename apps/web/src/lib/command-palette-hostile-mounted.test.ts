import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appStyles } from '../../test/mounted/app-styles';

// S1 (release 168), blind hostile tests: "Show more messages" in the command
// palette. The real CommandPalette is mounted in Chromium with the network,
// socket, auth and router boundaries replaced (test/mounted). The fake server
// answers GET /api/search at once and holds every GET /api/search/messages
// until the test releases it, so a page can come back late: after the query
// changed, after the palette closed, after a second Enter.
//
// Run: pnpm --filter @deft/web exec tsx --test src/lib/command-palette-hostile-mounted.test.ts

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
const MORE = 'Show more messages';
const LOADING = 'Loading more messages…';
const FAILED = 'More messages could not be loaded. Please try again.';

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
 * The fake server, in the page. "pine" has 10 messages and more to come
 * (cursor cur-pine-1); "cedar" has 3 and no more. Every page request is held
 * in window.__pending until the test releases it with window.__release.
 */
const SERVER = `(() => {
  window.__searches = [];
  window.__pageCalls = [];
  window.__pending = [];
  const msg = (word, n) => ({ id: 'm-' + word.toLowerCase() + '-' + n, content: word + ' note ' + n, user_name: 'Asha Rao',
    space_id: 'sp-1', space_name: 'general', created_at: '2026-12-01T10:00:00.000Z' });
  const range = (word, from, to) => { const out = []; for (let n = from; n <= to; n += 1) out.push(msg(word, n)); return out; };
  const empty = { spaces: [], tasks: [], people: [], tags: [], documents: [], notes: [], wiki: [], privateNotes: [], decisions: [], modules: [] };
  window.__release = (index, spec) => {
    const entry = window.__pending[index];
    if (!entry) throw new Error('no page request ' + index);
    if (spec.status && spec.status >= 400) { entry.resolve({ status: spec.status, body: { error: 'Search failed', code: 'INTERNAL_ERROR' } }); return; }
    const messages = spec.ids ? spec.ids.map(([word, n]) => msg(word, n)) : range(spec.word, spec.from, spec.to);
    entry.resolve({ body: { messages, next_cursor: spec.next ?? null } });
  };
  return (method, bare, full) => {
    if (method !== 'GET') return undefined;
    const params = new URL(full, 'http://x').searchParams;
    if (bare === '/api/search') {
      const q = params.get('q');
      window.__searches.push(q);
      if (q === 'pine') return { body: { ...empty, messages: range('Pine', 1, 10), messages_next_cursor: 'cur-pine-1' } };
      if (q === 'cedar') return { body: { ...empty, messages: range('Cedar', 1, 3), messages_next_cursor: null } };
      return { body: { ...empty, messages: [], messages_next_cursor: null } };
    }
    if (bare === '/api/search/messages') {
      window.__pageCalls.push(full);
      return new Promise((resolve) => { window.__pending.push({ full, resolve }); });
    }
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

async function open() {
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
  await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
  await page.addScriptTag({ content: js });
  return { page, errors };
}

const input = (page: any) => page.getByPlaceholder('Search anything...');
const moreRow = (page: any) => page.getByRole('button', { name: new RegExp(`^(${MORE}|${LOADING})$`) });
const rowsOf = async (page: any, word: string): Promise<string[]> =>
  page.evaluate((w: string) => [...document.querySelectorAll('span')].map((s) => s.textContent ?? '').filter((t) => t.startsWith(`${w} note `)), word);
const pending = (page: any): Promise<number> => page.evaluate(() => (window as any).__pending.length as number);
const pageCalls = (page: any): Promise<string[]> => page.evaluate(() => (window as any).__pageCalls as string[]);
const release = (page: any, index: number, spec: Record<string, unknown>) =>
  page.evaluate(([i, s]: [number, Record<string, unknown>]) => (window as any).__release(i, s), [index, spec]);
const settle = (page: any) => page.waitForTimeout(500);

/** Opens the palette with Ctrl+K and searches "pine": 10 messages and the "Show more" row. */
async function openAndSearch(page: any, q = 'pine') {
  // The shortcut's handler is attached by an effect after React's first commit, which on a busy runner can come
  // after addScriptTag returns: a press before then does nothing. Press again only while the palette is still
  // closed after a wait (the shortcut toggles, so a press while it is opening would close it), a bounded number of times.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await page.keyboard.press('Control+k');
    if (await input(page).waitFor({ timeout: 2000 }).then(() => true, () => false)) break;
  }
  await input(page).waitFor();
  await input(page).fill(q);
  if (q === 'pine') {
    await page.getByText('Pine note 10', { exact: true }).waitFor();
    await page.getByRole('button', { name: MORE }).waitFor();
  }
}

/** Arrows down to the "Show more" row: the 10 messages come first (no spaces, tasks or people). */
async function arrowToMore(page: any) {
  for (let i = 0; i < 12; i += 1) await page.keyboard.press('ArrowDown');
}

test('a page that comes back after the query changed is dropped; the new query\'s list stays as it is', async () => {
  const { page, errors } = await open();
  try {
    await openAndSearch(page);
    await page.getByRole('button', { name: MORE }).click();
    await page.waitForFunction(() => (window as any).__pending.length === 1);
    await input(page).fill('cedar');
    await page.getByText('Cedar note 3', { exact: true }).waitFor();
    await release(page, 0, { word: 'Pine', from: 11, to: 12, next: 'cur-pine-2' });
    await settle(page);
    assert.deepEqual(await rowsOf(page, 'Pine'), [], 'no pine message, late or not');
    assert.deepEqual(await rowsOf(page, 'Cedar'), ['Cedar note 1', 'Cedar note 2', 'Cedar note 3']);
    assert.equal(await moreRow(page).count(), 0, 'cedar has no more: no row, not a stale one');
    assert.equal(await page.getByText(FAILED).count(), 0);
    assert.deepEqual(errors.map((error) => error.message), []);
  } finally {
    await page.close();
  }
});

test('a late page is dropped even when the query went away and came back to the same words', async () => {
  const { page, errors } = await open();
  try {
    await openAndSearch(page);
    await page.getByRole('button', { name: MORE }).click();
    await page.waitForFunction(() => (window as any).__pending.length === 1);
    await input(page).fill('cedar');
    await page.getByText('Cedar note 3', { exact: true }).waitFor();
    await input(page).fill('pine');
    await page.getByText('Pine note 10', { exact: true }).waitFor();
    await page.getByRole('button', { name: MORE }).waitFor();
    // The page asked for by the first "pine" comes back now.
    await release(page, 0, { word: 'Pine', from: 11, to: 12, next: 'cur-pine-2' });
    await settle(page);
    assert.equal((await rowsOf(page, 'Pine')).length, 10, 'only the fresh first page');
    assert.equal(await page.getByText('Pine note 11', { exact: true }).count(), 0);
    // The row is ready to use, not stuck loading, and asks again from the fresh cursor.
    const more = page.getByRole('button', { name: MORE });
    assert.equal(await more.isEnabled(), true);
    await more.click();
    await page.waitForFunction(() => (window as any).__pending.length === 2);
    const [, second] = await pageCalls(page);
    assert.match(second!, /[?&]cursor=cur-pine-1(&|$)/);
    assert.match(second!, /[?&]q=pine(&|$)/);
    assert.deepEqual(errors.map((error) => error.message), []);
  } finally {
    await page.close();
  }
});

test('Enter twice on "Show more" asks for one page; then Enter opens the first new message', async () => {
  const { page, errors } = await open();
  try {
    await openAndSearch(page);
    await arrowToMore(page);
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await settle(page);
    assert.equal(await pending(page), 1, 'one request for three presses while it loads');
    assert.ok(!(await page.evaluate(() => location.search)).includes('message='), 'Enter while loading opens nothing');
    await release(page, 0, { word: 'Pine', from: 11, to: 13, next: 'cur-pine-2' });
    await page.getByText('Pine note 13', { exact: true }).waitFor();
    assert.equal((await rowsOf(page, 'Pine')).length, 13);
    // The first new message is the one selected: Enter opens it.
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => location.search.includes('message='));
    assert.match(await page.evaluate(() => location.search), /[?&]message=m-pine-11(&|$)/);
    assert.equal(await pending(page), 1, 'and no second page was asked for');
    assert.deepEqual(errors.map((error) => error.message), []);
  } finally {
    await page.close();
  }
});

test('a double click on "Show more" asks for one page', async () => {
  const { page, errors } = await open();
  try {
    await openAndSearch(page);
    await page.getByRole('button', { name: MORE }).dblclick();
    await settle(page);
    assert.equal(await pending(page), 1);
    // Focus stayed in the search box, where the arrows, Enter and Escape are heard, even though the
    // second click of the pair landed on the row while it was disabled.
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('placeholder')), 'Search anything...',
      'a double click does not take the keyboard away from the search box');
    // A click while it loads does nothing either.
    await moreRow(page).click({ force: true });
    await settle(page);
    assert.equal(await pending(page), 1);
    assert.deepEqual(errors.map((error) => error.message), []);
  } finally {
    await page.close();
  }
});

test('Escape after a page loaded: reopening starts fresh, and "Show more" asks from the first cursor again', async () => {
  const { page, errors } = await open();
  try {
    await openAndSearch(page);
    await arrowToMore(page);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => (window as any).__pending.length === 1);
    await release(page, 0, { word: 'Pine', from: 11, to: 12, next: 'cur-pine-2' });
    await page.getByText('Pine note 12', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await input(page).waitFor({ state: 'detached' });
    await page.keyboard.press('Control+k');
    await input(page).waitFor();
    assert.equal(await input(page).inputValue(), '');
    assert.deepEqual(await rowsOf(page, 'Pine'), [], 'nothing from before');
    assert.equal(await moreRow(page).count(), 0);
    await input(page).fill('pine');
    await page.getByText('Pine note 10', { exact: true }).waitFor();
    await settle(page);
    assert.equal((await rowsOf(page, 'Pine')).length, 10, 'the first page only');
    await page.getByRole('button', { name: MORE }).click();
    await page.waitForFunction(() => (window as any).__pending.length === 2);
    assert.match((await pageCalls(page))[1]!, /[?&]cursor=cur-pine-1(&|$)/, 'not the cursor from before Escape');
    assert.deepEqual(errors.map((error) => error.message), []);
  } finally {
    await page.close();
  }
});

test('Escape while a page loads: the late page never lands, not even in the reopened palette with the same query', async () => {
  const { page, errors } = await open();
  try {
    await openAndSearch(page);
    await arrowToMore(page);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => (window as any).__pending.length === 1);
    await page.keyboard.press('Escape');
    await input(page).waitFor({ state: 'detached' });
    await openAndSearch(page);
    await release(page, 0, { word: 'Pine', from: 11, to: 12, next: 'cur-pine-2' });
    await settle(page);
    assert.equal(await page.getByText('Pine note 11', { exact: true }).count(), 0);
    assert.equal((await rowsOf(page, 'Pine')).length, 10);
    const more = page.getByRole('button', { name: MORE });
    assert.equal(await more.count(), 1, 'the row says "Show more", not "Loading"');
    assert.equal(await more.isEnabled(), true);
    assert.equal(await page.getByText(FAILED).count(), 0);
    assert.deepEqual(errors.map((error) => error.message), []);
  } finally {
    await page.close();
  }
});

test('a failed page keeps the list and says so; a retry clears the message; a repeat is listed once; null ends the row', async () => {
  const { page, errors } = await open();
  try {
    await openAndSearch(page);
    await page.getByRole('button', { name: MORE }).click();
    await page.waitForFunction(() => (window as any).__pending.length === 1);
    await release(page, 0, { status: 500 });
    await page.getByText(FAILED, { exact: true }).waitFor();
    assert.equal((await rowsOf(page, 'Pine')).length, 10, 'the list is kept');
    const more = page.getByRole('button', { name: MORE });
    assert.equal(await more.isEnabled(), true, 'and can be tried again');
    await more.click();
    await page.waitForFunction(() => (window as any).__pending.length === 2);
    assert.match((await pageCalls(page))[1]!, /[?&]cursor=cur-pine-1(&|$)/, 'the retry asks for the same page');
    // The server repeats two listed messages and adds one; the list ends.
    await release(page, 1, { ids: [['Pine', 9], ['Pine', 10], ['Pine', 11]], next: null });
    await page.getByText('Pine note 11', { exact: true }).waitFor();
    assert.deepEqual(await rowsOf(page, 'Pine'), Array.from({ length: 11 }, (_, i) => `Pine note ${i + 1}`), 'no repeats');
    assert.equal(await page.getByText(FAILED).count(), 0, 'the failure message is gone');
    assert.equal(await moreRow(page).count(), 0, 'no more to show');
    assert.deepEqual(errors.map((error) => error.message), []);
  } finally {
    await page.close();
  }
});

test('Set reminder shows a duration, and a day with a time, as examples', async () => {
  const { page, errors } = await open();
  try {
    await openAndSearch(page, '/set reminder');
    await page.getByText('Set reminder', { exact: true }).click();
    const box = page.getByPlaceholder('e.g. 30m check email, tomorrow 9am check email');
    await box.waitFor();
    await box.fill('1h 30 check email');
    await page.keyboard.press('Enter');
    await page.getByText('That time is not clear. Try "1h30m check email" or "tomorrow 3pm check email".').waitFor();
    assert.equal(await box.inputValue(), '1h 30 check email');
    assert.deepEqual(errors.map((error) => error.message), []);
  } finally {
    await page.close();
  }
});

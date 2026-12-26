import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appStyles } from '../../test/mounted/app-styles';

// The command palette's Files group and its message filters. The real CommandPalette is mounted in
// Chromium with the network, socket, auth and router boundaries replaced
// (test/mounted), and answers from a fake server in the page.
//
// Run: pnpm --filter @deft/web exec tsx --test src/lib/command-palette-files-filters-mounted.test.ts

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
 * The fake server, in the page. A search with words finds one decision and two
 * files, or with a filter only messages: fifteen, ten to a page. Two people are
 * called Asha Rao, one Ben Ode, and there is one space, general. Every search
 * address is kept in `__searches`.
 */
const SERVER = `(() => {
  const none = { spaces: [], tasks: [], people: [], messages: [], tags: [], modules: [], wiki: [], documents: [], decisions: [], files: [] };
  const note = (n) => ({ id: 'm' + n, content: 'Note ' + n, space_id: 's1', space_name: 'general', user_name: 'Ben Ode' });
  const notes = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => note(from + i));
  const people = [['u-asha-1', 'Asha Rao', 'asha@one.test'], ['u-asha-2', 'Asha Rao', 'asha@two.test'], ['u-ben', 'Ben Ode', 'ben@one.test'], ['u-priya', 'Priya Shah', 'priya@deft.test']]
    .map(([id, name, detail]) => ({ id, name, detail, kind: 'human' }));
  const spaces = [{ id: 's1', name: 'general', detail: 'Public · 3 members', kind: 'public' }];
  const matchOf = (name, q) => name.toLowerCase() === q ? 'exact' : name.toLowerCase().split(' ').includes(q) ? 'word' : 'part';
  window.__searches = [];
  return (method, bare, full) => {
    if (method !== 'GET') return { body: {} };
    const params = new URL(full, 'http://x').searchParams;
    if (bare === '/api/search/suggestions') {
      if (window.__failSuggestions) return { status: 500, body: { error: 'Suggestions failed', code: 'INTERNAL_ERROR' } };
      if (window.__noSuggestions) return { body: { items: [] } };
      const q = params.get('q').toLowerCase();
      const items = (params.get('kind') === 'from' ? people : spaces).filter((one) => one.name.toLowerCase().includes(q)).map((one) => ({ ...one, match: matchOf(one.name, q) }));
      return { body: { items } };
    }
    if (bare === '/api/search/messages') {
      window.__searches.push(full);
      return { body: { messages: notes(11, 15), next_cursor: null } };
    }
    if (bare === '/api/search') {
      window.__searches.push(full);
      if (['author_id', 'space_id', 'before', 'after'].some((key) => params.has(key))) {
        const empty = params.get('author_id') === 'u-priya';
        return { body: { ...none, messages: empty ? [] : notes(1, 10), messages_next_cursor: empty ? null : 'c10' } };
      }
      return { body: { ...none, messages_next_cursor: null,
        decisions: [{ id: 'd1', title: 'Lease decision', summary: null, slug: 'lease', source_id: 'd1' }],
        files: [
          { id: 'f1', name: 'Lease.pdf', mime_type: 'application/pdf', url: '/f/f1', folder_name: 'Contracts', drive: { name: 'Workspace', kind: 'open', is_mine: false, owner_name: null } },
          { id: 'f2', name: 'Old lease.png', mime_type: 'image/png', url: '/f/f2', folder_name: 'From the room', drive: null },
        ] } };
    }
    return bare.startsWith('/api/') ? { body: [] } : undefined;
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

/** `signedOut`: nobody is on the screen, so From has no "Me" to offer. */
async function openPalette({ signedOut = false, screen = { viewport: { width: 1280, height: 900 } } as object } = {}) {
  const page = await browser.newPage(screen);
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  const { js, css } = await bundle();
  const html = `<!doctype html><html data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`;
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: html })
    : route.abort());
  await page.goto(`${ORIGIN}/dashboard`);
  if (signedOut) await page.evaluate(() => { (window as any).__deftLiveUser = true; });
  await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
  await page.addScriptTag({ content: js });
  await page.waitForFunction(() => document.getElementById('root')?.childElementCount !== undefined);
  if (signedOut) await page.evaluate(() => (window as any).__deftSignOut());
  await page.evaluate(() => document.dispatchEvent(new Event('deft:open-command-palette')));
  const input = page.getByPlaceholder('Search anything...');
  await input.waitFor();
  return { page, errors, input };
}

test('files are listed after the other groups, with where they are, and open their page', async () => {
  const { page, errors, input } = await openPalette();
  try {
    await input.fill('lease');
    await page.getByText('Lease.pdf', { exact: true }).waitFor();
    const rows: string[] = await page.locator('[data-index]').allTextContents();
    assert.deepEqual(rows, ['Lease decision', 'Lease.pdfWorkspace · Contracts', 'Old lease.pngFrom the room']);
    await input.press('ArrowDown');
    await input.press('ArrowDown');
    await input.press('Enter');
    await page.waitForFunction(() => window.location.pathname === '/f/f2');
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

const pill = (page: any, name: string) => page.getByRole('button', { name, exact: true });
const lastSearch = (page: any): Promise<Record<string, string>> => page.evaluate(() =>
  Object.fromEntries(new URL((window as any).__searches.at(-1), 'http://x').searchParams));
const searches = (page: any): Promise<number> => page.evaluate(() => (window as any).__searches.length);

test('typing from: suggests people; the arrows and Enter choose one, and only messages are searched', async () => {
  const { page, errors, input } = await openPalette();
  try {
    await input.pressSequentially('launch from:asha');
    const options = page.getByRole('option');
    await options.nth(1).waitFor();
    assert.deepEqual(await options.allTextContents(), ['Asha Raoasha@one.test', 'Asha Raoasha@two.test'], 'namesakes are told apart');
    await page.getByText('Several people fit “asha”. Choose one.').waitFor();
    await input.press('Enter');
    assert.equal(await input.inputValue(), 'launch from:asha', 'Enter does not take the first of several');
    await input.press('ArrowDown');
    await input.press('ArrowDown');
    assert.equal(await input.getAttribute('aria-activedescendant'), await options.nth(1).getAttribute('id'));
    await input.press('Enter');
    await pill(page, 'Remove filter From: Asha Rao').waitFor();
    assert.equal(await input.inputValue(), 'launch ');
    await page.getByText('Note 10', { exact: true }).waitFor();
    assert.deepEqual(await lastSearch(page), { q: 'launch', author_id: 'u-asha-2' });
    assert.equal(await page.getByText('Lease.pdf').count(), 0);
    // More results keep the filter.
    await page.getByRole('button', { name: 'Show more messages' }).click();
    await page.getByText('Note 15', { exact: true }).waitFor();
    const more = await lastSearch(page);
    assert.deepEqual([more.author_id, more.cursor, more.q], ['u-asha-2', 'c10', 'launch']);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('a name typed in full is taken when it fits one person, and asks when it fits several', async () => {
  const { page, errors, input } = await openPalette();
  try {
    await input.fill('from:"Ben Ode" plan');
    await pill(page, 'Remove filter From: Ben Ode').waitFor();
    assert.equal(await input.inputValue(), 'plan');
    await input.fill('from:asha plan');
    await page.getByText('Several people fit “asha”. Choose one.').waitFor();
    const before = await searches(page);
    await input.press('Enter');
    await page.waitForTimeout(300);
    assert.equal(await searches(page), before, 'Enter does not guess');
    assert.equal(await pill(page, 'Remove filter From: Ben Ode').count(), 1);
    await input.press('ArrowDown');
    await input.press('Enter');
    await pill(page, 'Remove filter From: Asha Rao').waitFor();
    assert.equal(await input.inputValue(), 'plan');
    await input.fill('from:nobody plan');
    await page.getByText('No one is called “nobody”.').waitFor();
    await input.fill('in:secret plan');
    await page.getByText('No space is called “secret”.').waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('from:me, a space and a day, without words; the answer says when nothing matches', async () => {
  const { page, errors, input } = await openPalette();
  try {
    await input.fill('from:me in:general after:2026-01-31 ');
    await pill(page, 'Remove filter After: 2026-01-31').waitFor();
    await pill(page, 'Remove filter In: general').waitFor();
    await pill(page, 'Remove filter From: Me').waitFor();
    await page.getByText('No messages match.').waitFor();
    assert.equal(await input.inputValue(), '');
    const { tz, ...asked } = await lastSearch(page);
    assert.deepEqual(asked, { q: '', author_id: 'u-priya', space_id: 's1', after: '2026-01-31' });
    assert.ok(tz);
    // The same filter twice is one filter.
    await input.fill('from:me from:me after:2026-01-31 after:2026-01-31 in:general in:general plan');
    await page.waitForFunction(() => (document.querySelector('input') as HTMLInputElement).value === 'plan');
    await input.fill('before:2026-02-30 x');
    await page.getByText('“2026-02-30” is not a date.').waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('a pill starts its filter; Backspace, Delete and Enter remove one and keep the keyboard in the field', async () => {
  const { page, errors, input } = await openPalette();
  const focused = () => input.evaluate((field: Element) => field === document.activeElement);
  try {
    await pill(page, 'Filter messages: In').click();
    assert.equal(await input.inputValue(), 'in:');
    assert.ok(await focused());
    await page.getByRole('option', { name: /general/ }).click();
    await pill(page, 'Remove filter In: general').waitFor();
    await pill(page, 'Filter messages: Before').click();
    await page.getByRole('option', { name: /Yesterday/ }).click();
    await page.getByRole('button', { name: /^Remove filter Before/ }).waitFor();
    assert.ok(await focused());
    await input.press('Backspace');
    await pill(page, 'Filter messages: Before').waitFor();
    assert.equal(await pill(page, 'Remove filter In: general').count(), 1, 'one at a time, the last first');
    await pill(page, 'Remove filter In: general').press('Delete');
    await pill(page, 'Filter messages: In').waitFor();
    assert.ok(await focused());
    await page.getByText('Start typing to search...').waitFor();
    await input.fill('from:ben ');
    await pill(page, 'Remove filter From: Ben Ode').press('Enter');
    await pill(page, 'Filter messages: From').waitFor();
    // Closing forgets the filters.
    await input.fill('from:ben ');
    await pill(page, 'Remove filter From: Ben Ode').waitFor();
    await input.press('Escape');
    await page.evaluate(() => document.dispatchEvent(new Event('deft:open-command-palette')));
    await pill(page, 'Filter messages: From').waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('another filter’s pill takes the place of the one being typed', async () => {
  const { page, errors, input } = await openPalette();
  const list = page.getByRole('listbox');
  try {
    await input.fill('plan ');
    for (const [name, key] of [['From', 'from'], ['In', 'in'], ['From', 'from'], ['Before', 'before'], ['In', 'in']]) {
      await pill(page, `Filter messages: ${name}`).click();
      assert.equal(await input.inputValue(), `plan ${key}:`);
    }
    await list.getByRole('option', { name: /general/ }).click();
    await pill(page, 'Remove filter In: general').waitFor();
    assert.equal(await input.inputValue(), 'plan ');
    await page.getByText('Note 1', { exact: true }).waitFor();
    assert.deepEqual(await lastSearch(page), { q: 'plan', space_id: 's1' });
    // The same one twice, and typing goes on where it was.
    await pill(page, 'Filter messages: From').click();
    await pill(page, 'Filter messages: From').click();
    assert.equal(await input.inputValue(), 'plan from:');
    await input.pressSequentially('ben');
    assert.equal(await input.inputValue(), 'plan from:ben');
    await list.getByRole('option', { name: /Ben Ode/ }).click();
    await pill(page, 'Remove filter From: Ben Ode').waitFor();
    assert.equal(await input.inputValue(), 'plan ');
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('spaces around the words are left out of a search, and alone search nothing', async () => {
  const { page, errors, input } = await openPalette();
  try {
    await input.fill('lease ');
    await page.getByText('Lease.pdf', { exact: true }).waitFor();
    assert.deepEqual(await lastSearch(page), { q: 'lease' });
    const before = await searches(page);
    await input.fill('   ');
    await page.getByText('Start typing to search...').waitFor();
    await page.waitForTimeout(300);
    assert.equal(await searches(page), before);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('with nothing typed and nothing to offer, the message says so', async () => {
  const { page, errors, input } = await openPalette({ signedOut: true });
  try {
    await page.evaluate(() => { (window as any).__noSuggestions = true; });
    await input.fill('in:');
    await page.getByText('No spaces to filter by.').waitFor();
    await input.fill('from:');
    await page.getByText('No people to filter by.').waitFor();
    await input.fill('in:attic');
    await page.getByText('No space is called “attic”.').waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('ordinary colons search as before, and a failed suggestion says so', async () => {
  const { page, errors, input } = await openPalette();
  try {
    for (const text of ['fix: login', '10:30', 'https://deft.test/from:x']) {
      await input.fill(text);
      await page.waitForFunction((q: string) => new URL((window as any).__searches.at(-1) ?? '/', 'http://x').searchParams.get('q') === q, text);
      await page.getByText('Lease.pdf', { exact: true }).waitFor();
      assert.deepEqual(await lastSearch(page), { q: text });
    }
    await page.evaluate(() => { (window as any).__failSuggestions = true; });
    await input.fill('in:gen');
    await page.getByText('Suggestions are unavailable. Please try again.').waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('by touch the search closes with a ×, and its field is 44 px to press; with a mouse the key ESC is there', async () => {
  const touch = { isMobile: true, hasTouch: true };
  for (const [screen, phone] of [[{ ...touch, viewport: { width: 390, height: 844 } }, true], [{ ...touch, viewport: { width: 844, height: 390 } }, true], [{ viewport: { width: 1280, height: 900 } }, false]] as const) {
    const { page, errors, input } = await openPalette({ screen });
    try {
      const button = page.getByRole('button', { name: phone ? 'Close' : 'ESC', exact: true });
      await button.waitFor();
      assert.equal(await page.getByText('ESC', { exact: true }).isVisible(), !phone);
      assert.equal(await button.locator('svg').isVisible(), phone);
      const [field, close] = [(await input.boundingBox())!, (await button.boundingBox())!];
      if (phone) {
        assert.ok(field.height >= 44 && close.height >= 44 && close.width >= 44, `${field.height}, ${close.width} by ${close.height}`);
        // A press at the upper edge of the field, away from the words.
        await input.evaluate((el: HTMLElement) => el.blur());
        await page.touchscreen.tap(field.x + field.width / 2, field.y + 3);
        assert.ok(await input.evaluate((el: Element) => el === document.activeElement), 'the field takes the press');
        await button.tap();
      } else {
        assert.ok(field.height < 24, `${field.height}`);
        await button.click();
      }
      await input.waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  }
});

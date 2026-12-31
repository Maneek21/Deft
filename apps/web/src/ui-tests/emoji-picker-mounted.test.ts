import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { after, before, type TestContext } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// The emoji picker in a browser (170, Q07): it opens on emoji, sits against the button that opened it even when that
// button is inside a clipped, transformed toolbar, lists each symbol once, and lazily loads the English CLDR search
// index when opened.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const HARNESS = `
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { EmojiPicker } from './src/components/emoji-picker';
function Harness() {
  const [open, setOpen] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const [picked, setPicked] = useState('');
  const anchor = useRef(null);
  return <main data-ready style={{ position: 'relative', height: 900, padding: 12 }}>
    {/* The toolbar a message shows on hover: it clips what is inside it and makes its own box for position: fixed. */}
    <div style={{ position: 'absolute', top: 600, left: 360, overflow: 'hidden', transform: 'translateZ(0)', padding: 4, border: '1px solid #999' }}>
      <div className="relative">
        <button type="button" title="React" onClick={() => setOpen((v) => !v)}>React</button>
        {open && <EmojiPicker onSelect={(e) => { setPicked(e); setOpen(false); }} onClose={() => setOpen(false)} />}
      </div>
    </div>
    <div style={{ position: 'absolute', top: 700, left: 40 }}>
      <button type="button" ref={anchor} title="Emoji" onClick={() => setComposerOpen((v) => !v)}>Emoji</button>
      {/* The composer's picker is drawn beside the button, not inside its wrapper, and is given the button to sit against. */}
      {composerOpen && <EmojiPicker anchorRef={anchor} onSelect={(e) => { setPicked(e); setComposerOpen(false); }} onClose={() => setComposerOpen(false)} />}
    </div>
    <output id="picked">{picked}</output>
  </main>;
}
createRoot(document.getElementById('root')).render(<Harness />);
`;

let browser: any;
let css = '';
let js = '';
let cldrJson = '';
before(async () => {
  css = await appStyles(['src/components/emoji-picker.tsx']);
  cldrJson = readFileSync(path.join(web, 'public/emoji/cldr-en-v1.json'), 'utf8');
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' }, alias: { '@': path.join(web, 'src') }, define: { 'process.env.NODE_ENV': '"test"' },
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

type OpenOptions = {
  onIndexRequest?: (route: any) => void | Promise<void>;
};

async function open(t: TestContext, options: OpenOptions = {}) {
  // No entrance animation: the boxes are measured where they stay.
  const context = await browser.newContext({ viewport: { width: 1000, height: 900 }, reducedMotion: 'reduce' });
  t.after(() => context.close());
  // tsx wraps named functions in this helper, including functions sent to page.evaluate / page.waitForFunction.
  await context.addInitScript('globalThis.__name = (value) => value;');
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const indexRequests: string[] = [];
  const pageErrors: string[] = [];
  page.on('pageerror', (error: Error) => pageErrors.push(error.message));

  await page.route('**/*', async (route: any) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') {
      return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) });
    }
    if (url.pathname === '/emoji/cldr-en-v1.json') {
      indexRequests.push(url.pathname);
      if (options.onIndexRequest) return options.onIndexRequest(route);
      return route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=31536000, immutable',
        },
        body: cldrJson,
      });
    }
    return route.fulfill({ status: 404, body: '' });
  });

  await page.goto('http://127.0.0.1/');
  await page.addScriptTag({ content: js });
  await page.locator('[data-ready]').waitFor();
  return { page, indexRequests, pageErrors };
}

test('Q07: the picker opens on emoji, against the button, and not inside the clipped toolbar', async (t) => {
  const { page } = await open(t);
  await page.getByRole('button', { name: 'React' }).click();
  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await picker.waitFor();
  assert.ok(await picker.locator('button:not([aria-label])').count() > 30, 'emoji show in the grid, not a blank strip');
  assert.equal(await picker.evaluate((el: Element) => el.parentElement === document.body), true, 'drawn on the page');
  const [box, button] = await Promise.all([picker.boundingBox(), page.getByRole('button', { name: 'React' }).boundingBox()]);
  const gap = button!.y - (box!.y + box!.height);
  assert.ok(gap >= 0 && gap <= 16, `the picker ends ${gap}px above its button`);
  assert.ok(Math.abs(box!.x - button!.x) <= 4, 'and starts at its left edge');
  // The search field takes the focus first; Escape gives it back to the button that opened the picker.
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Search emoji');
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.getAttribute('title') === 'React');
});

test('Q07: searching rocket lists one rocket, and picking it works', async (t) => {
  const { page } = await open(t);
  await page.getByRole('button', { name: 'Emoji' }).click();
  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await picker.getByRole('textbox', { name: 'Search emoji' }).fill('rocket');
  const found = picker.locator('button:not([aria-label])');
  await found.first().waitFor();
  const labels = (await found.allTextContents()).map((text: string) => text.trim());
  assert.equal(labels[0], '🚀');
  assert.equal(labels.filter((item: string) => item === '🚀').length, 1, 'rocket is listed once');
  assert.equal(new Set(labels).size, labels.length, 'no duplicate emoji');
  await found.first().click();
  assert.equal((await page.locator('#picked').textContent())?.trim(), '🚀');
});

async function waitForFrames(page: any): Promise<void> {
  await withTimeout(
    page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    ),
    'animation frames',
    5_000,
  );
}

async function withTimeout<T>(promise: Promise<T>, label: string, ms = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

test('the picker lazily fetches the CLDR index on open, resolves :fox:/:thumbsup:/+1/-1, and caches across reopens', async (t) => {
  const { page, indexRequests, pageErrors } = await open(t);
  // Zero network fetch while the picker stays closed.
  await waitForFrames(page);
  assert.equal(indexRequests.length, 0, 'no fetch before the picker opens');

  await page.getByRole('button', { name: 'Emoji', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await picker.waitFor();
  const search = picker.getByRole('textbox', { name: 'Search emoji' });

  await search.fill(':fox:');
  await page.waitForFunction(() => {
    const buttons = [...document.querySelectorAll('[role="dialog"][aria-label="Emoji"] button:not([aria-label])')];
    return buttons.length > 0 && buttons[0]?.textContent?.trim() === '🦊';
  });
  assert.deepEqual(indexRequests, ['/emoji/cldr-en-v1.json']);

  for (const [query, expected] of [[':thumbsup:', '👍'], ['+1', '👍'], ['-1', '👎']] as const) {
    await search.fill(query);
    const first = (await picker.locator('button:not([aria-label])').first().textContent())?.trim();
    assert.equal(first, expected, `query ${query} resolves ${expected} first`);
  }

  // Closing and reopening reuses the cached CLDR index without issuing another fetch.
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Emoji', exact: true }).click();
  await picker.waitFor();
  await picker.getByRole('textbox', { name: 'Search emoji' }).fill(':fox:');
  assert.equal((await picker.locator('button:not([aria-label])').first().textContent())?.trim(), '🦊');
  await waitForFrames(page);
  assert.equal(indexRequests.length, 1, 'cached index is reused on reopen');
  assert.deepEqual(pageErrors, []);
});

test('the picker falls back safely to built-in keywords when CLDR index fetch fails', async (t) => {
  const { page, indexRequests, pageErrors } = await open(t, {
    onIndexRequest: (route) => route.fulfill({ status: 500, body: 'server error' }),
  });

  const failResponse = page.waitForResponse(
    (response: any) => new URL(response.url()).pathname === '/emoji/cldr-en-v1.json',
    { timeout: 5_000 },
  );

  await page.getByRole('button', { name: 'Emoji', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await picker.waitFor();
  const response = await failResponse;
  assert.equal(response.status(), 500);
  await waitForFrames(page);
  const search = picker.getByRole('textbox', { name: 'Search emoji' });

  await search.fill('coffee');
  assert.equal((await picker.locator('button:not([aria-label])').first().textContent())?.trim(), '☕');
  await search.fill(':fox:');
  await picker.getByText('No emoji found').waitFor();
  assert.equal(indexRequests.length, 1);
  assert.deepEqual(pageErrors, []);
});

test('closing the picker before CLDR fetch resolves causes no stale update or error', async (t) => {
  const parsedCldr = JSON.parse(cldrJson) as {
    schemaVersion: 1;
    locale: string;
    source: Record<string, string>;
    entries: Array<{ emoji: string; name: string; aliases: string[]; keywords: string[] }>;
  };
  const staleCldrJson = JSON.stringify({
    ...parsedCldr,
    entries: parsedCldr.entries.map((entry) =>
      entry.emoji === '🦊'
        ? { emoji: '🦊', name: 'stale first attempt', aliases: ['stale_first_attempt'], keywords: ['stale'] }
        : entry,
    ),
  });

  let sawRequest!: () => void;
  const requestArrived = new Promise<void>((resolve) => { sawRequest = resolve; });
  let releaseFirst!: () => void;
  const holdFirst = new Promise<void>((resolve) => { releaseFirst = resolve; });
  t.after(() => releaseFirst());
  let markFirstRouteSettled!: () => void;
  const firstRouteSettled = new Promise<void>((resolve) => { markFirstRouteSettled = resolve; });
  let attempt = 0;

  const { page, indexRequests, pageErrors } = await open(t, {
    onIndexRequest: async (route) => {
      attempt += 1;
      if (attempt === 1) {
        sawRequest();
        await holdFirst;
        try {
          await route.fulfill({
            status: 200,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: staleCldrJson,
          }).catch(() => {});
        } finally {
          markFirstRouteSettled();
        }
        return;
      }
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: cldrJson,
      });
    },
  });

  const consoleErrors: string[] = [];
  page.on('console', (msg: any) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });

  await page.getByRole('button', { name: 'Emoji', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await picker.waitFor();
  await withTimeout(requestArrived, 'initial CLDR request', 5_000);

  const firstRequestFailed = page.waitForEvent('requestfailed', {
    predicate: (request: any) => new URL(request.url()).pathname === '/emoji/cldr-en-v1.json',
    timeout: 5_000,
  });

  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'detached' });
  await waitForFrames(page);

  releaseFirst();
  const [failedRequest] = await Promise.all([
    firstRequestFailed,
    withTimeout(firstRouteSettled, 'first CLDR route settlement', 5_000),
  ]);
  await waitForFrames(page);
  assert.equal(new URL(failedRequest.url()).pathname, '/emoji/cldr-en-v1.json', 'first in-flight request was aborted');
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);

  // Reopening fetches cleanly (attempt 2) and never reuses attempt 1's sentinel payload.
  await page.getByRole('button', { name: 'Emoji', exact: true }).click();
  await picker.waitFor();
  const search = picker.getByRole('textbox', { name: 'Search emoji' });
  await search.fill(':fox:');
  await page.waitForFunction(() => {
    const buttons = [...document.querySelectorAll('[role="dialog"][aria-label="Emoji"] button:not([aria-label])')];
    return buttons.length > 0 && buttons[0]?.textContent?.trim() === '🦊';
  });
  assert.equal(attempt, 2);
  assert.equal(indexRequests.length, 2);
  await search.fill('stale_first_attempt');
  await picker.getByText('No emoji found').waitFor();
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});

// Round 2: the picker has one height, so it stays against its button after a search and after a tab switch,
// for both callers (the button's own wrapper, and the composer's Emoji button given as `anchorRef`).
for (const [caller, name] of [['the toolbar React button', 'React'], ['the composer Emoji button', 'Emoji']] as const) {
  test(`the picker keeps its place after a search and a tab switch (${caller})`, async (t) => {
    const { page } = await open(t);
    const button = page.getByRole('button', { name, exact: true });
    await button.click();
    const picker = page.getByRole('dialog', { name: 'Emoji' });
    await picker.waitFor();
    const gap = async () => {
      const [box, b] = await Promise.all([picker.boundingBox(), button.boundingBox()]);
      return { box: box!, gap: b!.y - (box!.y + box!.height), below: box!.y - (b!.y + b!.height) };
    };
    const first = await gap();
    const place = (g: Awaited<ReturnType<typeof gap>>) => {
      const near = (g.gap >= 0 && g.gap <= 16) || (g.below >= 0 && g.below <= 16);
      assert.ok(near, `the picker is ${g.gap}px above and ${g.below}px below its button`);
    };
    place(first);
    const search = picker.getByRole('textbox', { name: 'Search emoji' });
    await search.fill('rocket');
    const searched = await gap();
    place(searched);
    assert.equal(searched.box.height, first.box.height, 'a search does not change its height');
    assert.equal(searched.box.y, first.box.y, 'or its top edge');
    await search.fill('');
    for (const tab of ['Flags', 'Smileys', 'Objects']) {
      const tabButton = picker.getByRole('button', { name: tab, exact: true });
      if (await tabButton.count() === 0) continue;
      await tabButton.click();
      const g = await gap();
      place(g);
      assert.equal(g.box.height, first.box.height, `${tab} does not change its height`);
      assert.equal(g.box.y, first.box.y, `or its top edge (${tab})`);
    }
  });
}

test('the picker follows its button when the window is resized', async (t) => {
  const { page } = await open(t);
  await page.getByRole('button', { name: 'Emoji', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await picker.waitFor();
  // Shorter than the picker's own 400 px, so it has to become shorter too.
  await page.setViewportSize({ width: 1000, height: 300 });
  // The picker is placed again when the window's resize reaches it.
  await page.waitForFunction(() => {
    const at = (document.querySelector('[role="dialog"][aria-label="Emoji"]') as HTMLElement | null)!.getBoundingClientRect();
    return at.top >= 0 && at.bottom <= 300 && at.height <= 300 - 16;
  });
  const box = await picker.boundingBox();
  assert.ok(box!.y >= 0 && box!.y + box!.height <= 300, 'inside the shorter window');
  assert.ok(box!.height <= 300 - 16, 'and not taller than it');
});

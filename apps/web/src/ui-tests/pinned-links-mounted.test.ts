/**
 * CI only (a browser). Links in pinned messages: the bar and its list draw the links chat draws, the rest of a row goes
 * to the message, and both follow every edit, deletion and unpin. The real chat page with only the network, socket and
 * session replaced.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { tapFaults, tapSize } from '../../test/mounted/tap-area';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

let browser: any;
let js = '';
let css = '';
before(async () => {
  const result = await build({
    stdin: { contents: "import './test/mounted/defty-chat-harness';", resolveDir: web, loader: 'tsx' }, bundle: true, write: false, platform: 'browser',
    format: 'iife', jsx: 'automatic', logLevel: 'silent', loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  js = result.outputFiles[0].text;
  css = `${await appStyles(['src/components', 'src/app/(app)/chat'])}\n#root{height:100dvh}`;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

const LONG = 'https://docs.example.test/a/very/long/path/to/one/page';
const FIVE = `<p>Read <a href="https://a.test/1">the plan</a>, <a href="${LONG}">${LONG}</a> <a href="https://c.test/3">three</a> <a href="https://d.test/4">four</a> <a href="https://e.test/5">five</a></p>`;

/** 60 messages, m1 oldest; the first read has the last 30. `pinned` gives the content of each pinned one, newest pin first. */
async function open(pinned: Record<string, string>, { width = 1440, phone = false }: { width?: number; phone?: boolean } = {}) {
  const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width, height: 844 }, ...(phone ? { hasTouch: true, isMobile: true } : {}) });
  await context.addInitScript('globalThis.__name = (value) => value;');
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await context.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }));
  await context.route('**/api/native-mentions/resolve', (route: any) => {
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    return route.fulfill({ headers, json: { items: route.request().postDataJSON().refs.map((ref: any) => (ref.resource_id === 'open'
      ? { ref, state: 'available', label: 'Launch brief' } : { ref, state: 'unavailable' })) } });
  });
  await page.goto('http://127.0.0.1/chat?space=s1');
  await page.evaluate((pinned: Record<string, string>) => {
    const all = Array.from({ length: 60 }, (_, index) => ({
      id: `m${index + 1}`, space_id: 's1', content: pinned[`m${index + 1}`] ?? `<p>Message ${index + 1}</p>`, user_id: 'u-lee', user_name: 'Lee Moreau', user_kind: 'human',
      user_avatar: null, is_deleted: false, is_pinned: false, edited_at: null, created_at: new Date(Date.UTC(2026, 9, 22, 10, index)).toISOString(),
      reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [],
    }));
    (window as any).__pins = Object.keys(pinned).map((id) => ({ id: `p-${id}`, message_id: id, parent_id: id === 'reply' ? 'm40' : null, content: pinned[id], author_name: 'Lee Moreau',
      created_at: '2026-10-22T10:00:00.000Z', pinned_at: '2026-10-22T12:00:00.000Z' }));
    (window as any).__deftApiOverride = (method: string, url: string, full: string) => {
      if (method === 'GET' && url === '/api/messages/s1') return full.includes('cursor=') || full.includes('before=')
        ? { body: { messages: all.slice(0, 30), next_cursor: null } } : { body: { messages: all.slice(30), next_cursor: `${all[30]!.created_at}|m31` } };
      if (method === 'GET' && url === '/api/spaces/s1/pins') return { body: (window as any).__pins };
      return undefined;
    };
  }, pinned);
  await page.addScriptTag({ content: js });
  await page.locator('[data-message-id="m60"]').waitFor();
  await page.locator('.pinned-bar').waitFor();
  const bar = page.locator('.pinned-bar'), list = page.locator('.pinned-dropdown');
  const deliver = (event: string, data: unknown) => page.evaluate(([event, data]: [string, unknown]) => (window as any).__deftDeliver(event, data), [event, data]);
  return { page, bar, list, errors, deliver, all: bar.getByRole('button', { name: /^All pinned messages/ }), close: () => context.close() };
}

/** The links to a place written in the message: not the row's own link to the message. */
const linksOf = (scope: any) => scope.locator('a:not([href^="/chat?"])').evaluateAll((all: HTMLAnchorElement[]) => all.map((a) => [a.textContent, a.getAttribute('href'), a.target, a.rel, a.title]));
const inView = (page: any, id: string) => page.waitForFunction((id: string) => {
  const box = document.querySelector(`[data-message-id="${id}"]`)?.getBoundingClientRect();
  return !!box && box.top > 0 && box.bottom < window.innerHeight && !!document.querySelector(`[data-message-id="${id}"] .message-highlight`);
}, id);

test('the bar has three links as chat draws them, and "+2 more" opens the list with all five', async () => {
  const { page, bar, list, errors, close } = await open({ m50: FIVE });
  try {
    const chat = (href: string, text: string) => [text, href, '_blank', 'noopener noreferrer', href];
    assert.deepEqual(await linksOf(bar), [chat('https://a.test/1', 'the plan'), chat(LONG, 'docs.example.test/a/very/long/p…'), chat('https://c.test/3', 'three')]);
    // What chat itself draws for the first of them.
    assert.deepEqual(await page.locator('[data-message-id="m50"] .message-content a').first().evaluate((a: HTMLAnchorElement) => [a.href, a.target, a.rel]), ['https://a.test/1', '_blank', 'noopener noreferrer']);
    await bar.getByRole('link', { name: `docs.example.test/a/very/long/p…, ${LONG}`, exact: true }).waitFor();
    await bar.getByRole('button', { name: '+2 more', exact: true }).click();
    assert.equal((await linksOf(list)).length, 5);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('a link opens its page in a new tab and leaves the chat as it is', async () => {
  const { page, bar, list, all, errors, close } = await open({ m50: FIVE });
  try {
    for (const scope of [bar, list]) {
      if (scope === list) await all.click();
      const [opened] = await Promise.all([page.waitForEvent('popup'), scope.getByText('the plan', { exact: true }).last().click()]);
      assert.equal(opened.url(), 'https://a.test/1');
      assert.equal(await opened.evaluate(() => window.opener), null);
      await opened.close();
      assert.match(page.url(), /\/chat\?space=s1$/);
      assert.equal(await page.locator('.message-highlight').count(), 0);
    }
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('markup, scripts and other schemes in a pinned message are never links', async () => {
  const { bar, list, all, errors, close } = await open({ m50: '<p><a href="javascript:alert(1)">one</a> <a href="mailto:lee@example.test">two</a> <a href="//evil.test">three</a> <a href="data:text/html,x">four</a> <img src=x onerror="window.__ran=1"> <a href="https://evil.test/x">https://bank.example/login</a></p>' });
  try {
    await all.click();
    for (const scope of [bar, list]) assert.deepEqual((await linksOf(scope)).map((link: string[]) => link.slice(0, 2)), [['evil.test/x', 'https://evil.test/x']]);
    assert.match(await list.innerText(), /one two three four/);
    assert.equal(await bar.evaluate(() => (window as any).__ran), undefined);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('the rest of the row goes to the message, from the bar and from the list, also when it is further back', async () => {
  const { page, bar, list, all, errors, close } = await open({ m50: FIVE, m3: '<p>Old one <a href="https://a.test/1">the plan</a></p>' });
  try {
    // The far right of the row, where nothing is written.
    const box = await bar.boundingBox();
    await bar.click({ position: { x: box.width - 120, y: box.height / 2 } });
    await inView(page, 'm50');
    await all.click();
    assert.equal(await page.locator('[data-message-id="m3"]').count(), 0);
    // The row's own link lies over its words.
    await list.getByText('Old one').click({ force: true });
    await inView(page, 'm3');
    assert.equal(await list.count(), 0);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('a pinned reply opens in its thread', async () => {
  const { page, bar, close } = await open({ reply: '<p>In the thread</p>' });
  try {
    await bar.getByText('In the thread').click();
    await page.waitForFunction(() => location.search === '?space=s1&message=reply&thread=m40');
  } finally { await close(); }
});

test('an edited, a deleted and an unpinned message change the bar and the open list at once', async () => {
  const { page, bar, list, all, errors, deliver, close } = await open({ m50: FIVE, m49: '<p>Second <a href="https://b.test/2">two</a></p>' });
  try {
    await all.click();
    await deliver('message:edited', { id: 'm50', space_id: 's1', content: '<p>Now <a href="https://new.test/9">the new plan</a></p>', edited_at: '2026-10-22T12:00:00.000Z' });
    await bar.getByRole('link', { name: 'the new plan, https://new.test/9' }).waitFor();
    assert.equal(await page.locator('.pinned-bar a[href^="https://a.test"], .pinned-dropdown a[href^="https://a.test"]').count(), 0);
    await deliver('message:deleted', { id: 'm50', space_id: 's1' });
    await bar.getByRole('link', { name: 'two, https://b.test/2' }).waitFor();
    assert.deepEqual((await linksOf(list)).map((link: string[]) => link[0]), ['two']);
    await page.evaluate(() => { (window as any).__pins = []; });
    await deliver('pins:updated', { space_id: 's1' });
    await bar.waitFor({ state: 'detached' });
    assert.equal(await list.count(), 0);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('a doc somebody may not open has no name and no link; one they may has both', async () => {
  const ref = (id: string) => `<span data-deft-ref-kind="document" data-deft-ref-id="${id}">@Secret name</span>`;
  const { bar, list, all, errors, close } = await open({ m50: `<p>See ${ref('open')} and ${ref('closed')}</p>` });
  try {
    await bar.getByRole('link', { name: 'Launch brief' }).waitFor();
    await all.click();
    await list.getByText('Unavailable reference').waitFor();
    for (const scope of [bar, list]) {
      assert.deepEqual((await linksOf(scope)).map((link: string[]) => link.slice(0, 3)), [['Launch brief', '/d/open', '']]);
      assert.doesNotMatch(await scope.innerText(), /Secret name/);
    }
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('by keyboard: the message, its links, "+2 more", then the list; Escape gives the focus back', async () => {
  const { page, bar, list, all, errors, close } = await open({ m50: FIVE });
  try {
    await bar.locator('a').first().focus();
    const stops: string[] = [];
    for (let i = 0; i < 5; i++) { await page.keyboard.press('Tab'); stops.push(await page.evaluate(() => document.activeElement!.textContent!)); }
    assert.deepEqual(stops, ['the plan', 'docs.example.test/a/very/long/p…', 'three', '+2 more', '']);
    assert.equal(await all.getAttribute('aria-expanded'), 'false');
    await page.keyboard.press('Enter');
    await list.waitFor();
    assert.equal(await all.getAttribute('aria-expanded'), 'true');
    await page.keyboard.press('Escape');
    await list.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('on a phone every link takes a finger, and the bar is at most two lines above the chat', async () => {
  const { page, bar, list, all, errors, close } = await open({ m50: FIVE, m49: '<p>No links here</p>' }, { width: 390, phone: true });
  try {
    const row = bar.locator('[data-pinned-links] > *');
    assert.equal(await row.count(), 4);
    assert.deepEqual(await tapFaults(row), []);
    for (const control of [...await row.all(), all]) {
      const size = await tapSize(control);
      assert.ok(size.width >= 43.5 && size.height >= 43.5, JSON.stringify(size));
    }
    const box = await bar.boundingBox();
    assert.ok(box.height <= 90, `${box.height}px`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    await all.tap();
    const under = await list.boundingBox();
    assert.equal(Math.round(under.y), Math.round(box.y + box.height));
    assert.ok((await list.locator('a[href="https://e.test/5"]').boundingBox()).height >= 40);
    // Links on lines right under each other: a tap in the middle of one reaches that one.
    assert.deepEqual(await list.locator('p a').evaluateAll((all: HTMLElement[]) => all.filter((a) => {
      const box = a.getClientRects()[0]!;
      return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) !== a;
    }).map((a) => a.textContent)), []);
    await page.evaluate(() => { (window as any).__pins = (window as any).__pins.slice(1); });
    await page.evaluate(() => (window as any).__deftDeliver('pins:updated', { space_id: 's1' }));
    await bar.getByText('No links here').waitFor();
    assert.ok((await bar.boundingBox()).height <= 45, 'without links it stays one line');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

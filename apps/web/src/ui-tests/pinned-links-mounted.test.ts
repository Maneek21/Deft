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
import { serializeQuotedMessage } from '../lib/message-presentation';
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
async function open(pinned: Record<string, string>, { width = 1440, phone = false, at = '/chat?space=s1' }: { width?: number; phone?: boolean; at?: string } = {}) {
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
    return route.fulfill({ headers, json: { items: route.request().postDataJSON().refs.map((ref: any) => (ref.resource_id !== 'closed'
      ? { ref, state: 'available', label: ref.resource_id === 'open' ? 'Launch brief' : 'A' } : { ref, state: 'unavailable' })) } });
  });
  await page.goto(`http://127.0.0.1${at}`);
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
      if (method === 'GET' && url === '/api/messages/m40/thread') return { body: { parent: all[39], replies: [{ ...all[39], id: 'reply', parent_id: 'm40', content: pinned.reply }] } };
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

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms: ${label}`)), ms);
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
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

/** How often the channel's messages were asked for. */
const historyReads = (page: any) => page.evaluate(() => (window as any).__deftApiCalls.filter((call: any) => call.method === 'GET' && /^\/api\/messages\/s1(\?|$)/.test(call.path)).length);

for (const [from, at] of [['the channel', '/chat?space=s1'], ['a link to one message', '/chat?space=s1&message=m45']] as const) {
  test(`from ${from}, a pinned reply opens in its thread and the channel behind it stays as it is`, async () => {
    const { page, bar, errors, close } = await open({ reply: '<p>In the thread</p>' }, { at });
    try {
      if (at.includes('m45')) await inView(page, 'm45');
      const reads = await historyReads(page);
      await page.evaluate(() => {
        (window as any).__row = document.querySelector('[data-message-id="m60"]');
        (window as any).__address = [];
        const push = history.pushState.bind(history);
        history.pushState = (state, title, url) => { (window as any).__address.push(new URL(String(url), location.href).search); push(state, title, url); };
      });
      await bar.getByText('In the thread').click();
      const thread = page.locator('[data-message-id="reply"], [data-thread-reply-id="reply"]').or(page.locator('.message-content').filter({ hasText: 'In the thread' })).first();
      await thread.waitFor();
      assert.deepEqual(await page.evaluate(() => (window as any).__address), ['?space=s1&message=reply&thread=m40']);
      await page.getByRole('button', { name: 'Close thread' }).click();
      await thread.waitFor({ state: 'detached' });
      await page.waitForTimeout(300);
      assert.equal(await historyReads(page), reads);
      assert.equal(await page.evaluate(() => (window as any).__row.isConnected), true, 'the same rows');
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });
}

test('a link from outside to a reply reads the channel once, opens it at its end and opens the thread', async () => {
  const { page, close } = await open({ reply: '<p>In the thread</p>' }, { at: '/chat?space=s1&message=reply&thread=m40' });
  try {
    await page.getByRole('button', { name: 'Close thread' }).waitFor();
    await page.waitForFunction(() => location.search === '?space=s1&thread=m40');
    await page.waitForTimeout(300);
    assert.equal(await historyReads(page), 1);
    assert.equal(await page.locator('[data-message-id="m60"]').first().evaluate((row: HTMLElement) => row.getBoundingClientRect().bottom < window.innerHeight), true);
  } finally { await close(); }
});

test('a link to a message still goes there after a thread was open over the channel', async () => {
  const { page, bar, close } = await open({ reply: '<p>In the thread</p>' }, { at: '/chat?space=s1&message=m45' });
  try {
    await inView(page, 'm45');
    await bar.getByText('In the thread').click();
    await page.getByRole('button', { name: 'Close thread' }).click();
    await page.waitForFunction(() => location.search === '?space=s1' && !document.querySelector('.message-highlight'));
    await page.evaluate(() => (window as any).__deftRouter.push('/chat?space=s1&message=m45'));
    await inView(page, 'm45');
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

test('a name inside a quote shows as in the chat', async () => {
  const { bar, list, all, errors, close } = await open({
    m50: `${serializeQuotedMessage({ userName: 'Ana', content: '[[deft:person:p1]] and [[deft:person:closed]] read [[deft:document:open]]' })}<p>Yes.</p>`,
  });
  try {
    await all.click();
    for (const scope of [bar, list.locator('p')]) {
      await scope.getByText('@Launch brief').first().waitFor();
      assert.match((await scope.innerText()).replace(/\s+/g, ' '), /Ana @A and @Person read @Launch brief Yes\./);
      assert.equal(await scope.locator('a[href^="/d/"]').count(), 0);
    }
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('a doc named inside a link is named by the same answer, never by its stored text', async () => {
  const closed = '<span data-deft-ref-kind="document" data-deft-ref-id="closed">@Secret name</span>';
  const { bar, list, all, errors, close } = await open({
    m50: `<p>Start <a href="https://out.test/1">notes on ${closed} today</a> and <a href="/tasks?project=1">${closed}</a></p>`,
  });
  try {
    await all.click();
    await list.getByText('Unavailable reference').nth(1).waitFor();
    for (const scope of [bar, list]) {
      assert.doesNotMatch(await scope.evaluate((el: HTMLElement) => el.outerHTML), /Secret/);
      assert.match(await scope.innerText(), /notes on/);
    }
    assert.deepEqual((await linksOf(list)).map((link: string[]) => link.slice(0, 2)), [['notes on', 'https://out.test/1'], ['today', 'https://out.test/1'], ['/tasks?project=1', '/tasks?project=1']]);
    assert.equal((await list.locator('p').innerText()).replace(/\s+/g, ' '), 'Start notes on Unavailable reference today and Unavailable reference /tasks?project=1');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('a link whose words name another site says where it goes, also when its words are too long for the bar', async () => {
  const { bar, list, all, errors, close } = await open({ m50: `<p><a href="https://evil.test/x">docs.company.com/${'a'.repeat(60)}</a></p>` });
  try {
    await all.click();
    const site = bar.getByText('(evil.test)');
    const [link, box] = [await bar.locator('[data-pinned-links] a').boundingBox(), await site.boundingBox()];
    assert.ok(box.width > 40 && box.x + box.width <= link.x + link.width + 0.5, 'the site is not cut off');
    assert.match(await list.innerText(), /a \(evil\.test\)/);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

for (const [how, leave] of [
  ['unpinned in the list', async ({ list }: any) => { await list.getByRole('button', { name: 'Unpin' }).click(); }],
  ['deleted', async ({ deliver }: any) => { await deliver('message:deleted', { id: 'm50', space_id: 's1' }); }],
] as const) {
  test(`the last pin ${how} closes the list: Escape is free again and the next pin does not open it`, async () => {
    const opened = await open({ m50: FIVE });
    const { page, bar, list, all, errors, deliver, close } = opened;
    try {
      await all.click();
      await list.waitFor();
      await leave(opened);
      await bar.waitFor({ state: 'detached' });
      // Nothing under it is held back: an Escape that a closed list took would be marked as used.
      assert.equal(await page.evaluate(() => {
        const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        document.body.dispatchEvent(event);
        return event.defaultPrevented;
      }), false);
      await deliver('pins:updated', { space_id: 's1' });
      await bar.waitFor();
      assert.equal(await list.count(), 0);
      assert.equal(await all.getAttribute('aria-expanded'), 'false');
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });
}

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
    // From inside the list, Escape gives the focus to the button it was opened with.
    const header = page.locator('button[aria-expanded]').filter({ has: page.locator('.lucide-pin') }).first();
    for (const [name, opener] of [['the arrow', all], ['+2 more', bar.getByRole('button', { name: '+2 more', exact: true })], ['the count in the header', header]] as const) {
      if (await list.count() === 0) { await opener.focus(); await page.keyboard.press('Enter'); await list.waitFor(); }
      await list.locator('a').first().focus();
      await page.keyboard.press('Escape');
      await list.waitFor({ state: 'detached' });
      assert.equal(await opener.evaluate((el: Element) => document.activeElement === el), true, name);
    }
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('on a phone every link takes a finger, and the bar is at most two lines above the chat', async () => {
  const { page, bar, list, all, errors, close } = await open({ m50: FIVE, m49: '<p>No links here</p>' }, { width: 390, phone: true });
  try {
    const row = bar.locator('[data-pinned-links] > *');
    assert.equal(await row.count(), 4);
    assert.deepEqual(await tapFaults(row), []);
    // The address is cut, the words are not.
    assert.deepEqual(await row.locator('.truncate').evaluateAll((all: HTMLElement[]) => all.map((el) => {
      const words = document.createRange();
      words.selectNodeContents(el);
      // A hundredth of a pixel too little already draws "…".
      return words.getBoundingClientRect().width > el.getBoundingClientRect().width + 0.01;
    })), [false, true, false]);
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

test('on a phone every site named in brackets can be read', async () => {
  const other = (n: number) => `<a href="https://elsewhere${n}.example/x">docs.company.example</a>`;
  const { page, bar, errors, close } = await open({ m50: `<p>${other(1)} ${other(2)} ${other(3)}</p>` }, { width: 390, phone: true });
  try {
    const boxes = [];
    for (const n of [1, 2, 3]) boxes.push(await bar.getByText(`(elsewhere${n}.example)`).boundingBox());
    const links = await bar.locator('[data-pinned-links] a').evaluateAll((all: HTMLElement[]) => all.map((a) => { const { left, right, top, bottom } = a.getBoundingClientRect(); return { left, right, top, bottom }; }));
    boxes.forEach((box, n) => {
      assert.ok(box.x + box.width <= 390 && box.x + box.width <= links[n].right + 0.5, 'inside its link');
      links.forEach((link: any, m: number) => assert.ok(m === n || link.left >= box.x + box.width || link.right <= box.x || link.top >= box.y + box.height || link.bottom <= box.y, 'not over another link'));
    });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('on a phone a doc takes a finger as the links beside it do', async () => {
  const ref = '<span data-deft-ref-kind="document" data-deft-ref-id="short">@Doc</span>';
  const { bar, list, all, errors, close } = await open({ m50: `<p>See ${ref} and <a href="https://a.test/1">the plan</a> for it</p>` }, { width: 390, phone: true });
  try {
    const inBar = bar.locator('a[href="/d/short"]');
    await inBar.waitFor();
    const size = await inBar.boundingBox();
    assert.ok(size.width >= 43.5 && size.height >= 43.5, JSON.stringify(size));
    await all.tap();
    /** How far up and down from its middle a tap still reaches the link. */
    const reach = (link: any) => link.evaluate((a: HTMLElement) => {
      const box = a.getBoundingClientRect();
      const x = box.left + box.width / 2, y = box.top + box.height / 2;
      let height = 0;
      for (let d = -40; d <= 40; d++) if (a.contains(document.elementFromPoint(x, y + d))) height++;
      return height;
    });
    const doc = await reach(list.locator('a[href="/d/short"]')), link = await reach(list.locator('a[href="https://a.test/1"]'));
    assert.ok(link >= 40 && Math.abs(doc - link) <= 2, `${doc} and ${link}`);
    const line = await list.locator('p').boundingBox(); assert.ok(line.height <= 30, `its line is not taller: ${line.height}`);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('a pinned code-only message shows its code text without raw HTML tags', { timeout: 30_000 }, async () => {
  const { bar, list, all, errors, close } = await withTimeout(
    open({ m50: '<pre><code>const deploy = 42;</code></pre>' }),
    15_000,
    'open pinned code page',
  );
  try {
    await withTimeout(bar.getByText('const deploy = 42;').waitFor(), 10_000, 'wait for code text in pinned bar');
    const barText: string = await withTimeout(bar.innerText(), 5_000, 'read pinned bar text');
    assert.ok(barText.includes('const deploy = 42;'), barText);
    assert.doesNotMatch(barText, /<\/?(?:pre|code)\b/i);
    await withTimeout(all.click(), 10_000, 'open pinned list');
    await withTimeout(list.getByText('const deploy = 42;').waitFor(), 10_000, 'wait for code text in pinned list');
    const listText: string = await withTimeout(list.innerText(), 5_000, 'read pinned list text');
    assert.ok(listText.includes('const deploy = 42;'), listText);
    assert.doesNotMatch(listText, /<\/?(?:pre|code)\b/i);
    assert.deepEqual(errors, []);
  } finally {
    await withTimeout(close(), 5_000, 'close pinned context');
  }
});

/**
 * CI only (a browser). The green dot (170) on a phone, by touch, in light and
 * dark. The real chat page with only the network, socket and session replaced;
 * the stand-in server lists a message's pages only when the chat asks about
 * that message by id, as the real one does.
 *
 * - Channel: a page saved in this chat (the room hears an id-only notice)
 *   shows the dot at once in the message's own 44px corner beside the "…".
 *   A tap on the last word, on "(edited)" or on a long name never opens it;
 *   taps near the corner's edges do; it ends above the next message; the
 *   message's text does not move.
 * - Thread: "…" > Save to Knowledge on a reply shows its dot with the socket
 *   silent (the save reads the dots again itself).
 * - A notice from another chat reads nothing; a removed page's dot goes at
 *   once, before the read comes back; a capture receipt alone and a deleted
 *   message never show a dot.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

/** --success in each mode (SPEC: "Done, running" text). */
const GREEN = { light: 'rgb(51, 105, 63)', dark: 'rgb(124, 197, 147)' } as const;
const TEXT = {
  root: 'We ship the launch on Friday after the last review',
  next: 'Crates go out at noon',
  long: 'Pallets are wrapped and labelled',
  after: 'Doors open at nine',
  reply: 'The van is booked for Thursday',
} as const;
const LONG_NAME = 'Maximiliana Alexandra Konstantinopoulou Featherstonehaugh';
const PAGE = { slug: 'ship-on-friday', title: 'Ship on Friday' } as const;

// The stand-in server, and the page-side probes the test asks for (kept in a script, so nothing is compiled into it).
const SERVER = `(() => {
  const at = (m) => new Date(Date.UTC(2026, 11, 15, 9, m)).toISOString();
  const base = { space_id: 's1', user_avatar: null, is_deleted: false, edited_at: null, reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [], user_kind: 'human' };
  const text = ${JSON.stringify(TEXT)};
  const channel = [
    { ...base, id: 'root', created_at: at(0), user_id: 'u-rahul', user_name: 'Rahul Mehta', content: text.root, edited_at: at(1), reply_count: 1 },
    { ...base, id: 'next', created_at: at(1), user_id: 'u-rahul', user_name: 'Rahul Mehta', content: text.next },
    { ...base, id: 'long', created_at: at(10), user_id: 'u-max', user_name: ${JSON.stringify(LONG_NAME)}, content: text.long },
    { ...base, id: 'gone', created_at: at(11), user_id: 'u-asha', user_name: 'Asha Rao', content: '', is_deleted: true },
    { ...base, id: 'after', created_at: at(20), user_id: 'u-asha', user_name: 'Asha Rao', content: text.after },
  ];
  const reply = { ...base, id: 'reply', parent_id: 'root', created_at: at(5), user_id: 'u-asha', user_name: 'Asha Rao', content: text.reply };
  const row = (messageId, pageId) => ({ message_id: messageId, page_id: pageId, slug: 'page-' + pageId, title: 'Page ' + pageId });
  // A deleted message's page: the chat never asks about it, so it never shows.
  window.__pages = { gone: [row('gone', 'p-gone')] };
  window.__row = row;
  window.__sourceReads = 0;
  window.__hold = null;
  window.__holdSources = () => { window.__hold = new Promise((resolve) => { window.__release = resolve; }); };
  window.__saveFor = null;
  window.__deftApiOverride = (method, path, full) => {
    if (method === 'GET' && path === '/api/messages/s1') return { body: { messages: channel } };
    if (method === 'GET' && path === '/api/messages/root/thread') return { body: { parent: channel[0], replies: [reply] } };
    if (method === 'GET' && path === '/api/spaces/s1/knowledge/sources') {
      window.__sourceReads += 1;
      const asked = new Set((full.split('?ids=')[1] || '').split(',').map(decodeURIComponent));
      const answer = () => ({ body: { sources: Object.values(window.__pages).flat().filter((one) => asked.has(one.message_id)) } });
      return window.__hold ? window.__hold.then(answer) : answer();
    }
    // A capture receipt naming a page for 'next': the dot never reads it.
    if (method === 'GET' && path === '/api/work-intents') return { body: { intents: [{ id: 'wi-1', status: 'converted', title: 'Noon', source_message_id: 'next', proposed_action: 'wiki_create', metadata: { converted_wiki_slug: 'noon', converted_wiki_page_id: 'p-noon' } }] } };
    if (method === 'POST' && path === '/api/spaces/s1/knowledge') {
      if (window.__saveFor) window.__pages[window.__saveFor] = [{ message_id: window.__saveFor, page_id: 'p-1', slug: ${JSON.stringify(PAGE.slug)}, title: ${JSON.stringify(PAGE.title)} }];
      return { status: 201, body: { id: 'p-1' } };
    }
    return undefined;
  };
  // What a tap at (x, y) lands on: a dot, or not.
  window.__hitsDot = (x, y) => Boolean(document.elementFromPoint(x, y)?.closest('[data-knowledge-dot]'));
  // The box of the last word in an element's text.
  window.__lastWord = (el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let last = null;
    while (walker.nextNode()) if (walker.currentNode.textContent.trim()) last = walker.currentNode;
    const words = last.textContent.trimEnd();
    const range = document.createRange();
    range.setStart(last, words.lastIndexOf(' ') + 1);
    range.setEnd(last, words.length);
    const r = range.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  };
  window.__box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
})()`;

type Box = { left: number; right: number; top: number; bottom: number };
type ApiCall = { method: string; path: string };
const centre = (b: Box) => [b.left + (b.right - b.left) / 2, b.top + (b.bottom - b.top) / 2] as const;
const overlaps = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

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

async function openPhone(theme: 'light' | 'dark', query = '') {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme, css }) }));
  await page.goto(`http://127.0.0.1/chat?space=s1${query}`);
  await page.addScriptTag({ content: SERVER });
  await page.addScriptTag({ content: js });
  return { context, page, errors };
}

const box = (locator: any): Promise<Box> => locator.evaluate((el: Element) => (window as any).__box(el));
const lastWord = (locator: any): Promise<Box> => locator.evaluate((el: Element) => (window as any).__lastWord(el));
const hitsDot = (page: any, [x, y]: readonly [number, number]): Promise<boolean> => page.evaluate(([px, py]: [number, number]) => (window as any).__hitsDot(px, py), [x, y]);

/** The 44px corner's link, its 8px dot and their colours. */
async function slotLooks(link: any) {
  return link.evaluate((el: Element) => {
    const mark = el.querySelector('span')!;
    const outer = el.getBoundingClientRect();
    const inner = mark.getBoundingClientRect();
    return {
      link: [Math.round(outer.width), Math.round(outer.height)],
      dot: [Math.round(inner.width), Math.round(inner.height)],
      centred: Math.abs(outer.left + outer.width / 2 - (inner.left + inner.width / 2)) < 1 && Math.abs(outer.top + outer.height / 2 - (inner.top + inner.height / 2)) < 1,
      colour: getComputedStyle(mark).backgroundColor,
      opacity: getComputedStyle(el).opacity,
    };
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`a phone, ${theme}: a page saved in this chat shows its dot at once in the message's own 44px corner, over no words`, async () => {
    const { context, page, errors } = await openPhone(theme);
    try {
      const text = page.getByText(TEXT.root).last();
      await text.waitFor();
      await page.getByText(TEXT.after).waitFor();
      assert.equal(await page.locator('[data-knowledge-dot]:visible').count(), 0, 'no dot before the save; none for a deleted message or a receipt alone');
      const before = await box(text);

      // Saved by someone in this chat: the server lists it, and the room hears ids only.
      await page.evaluate(() => {
        const w = window as any;
        w.__pages.root = [{ message_id: 'root', page_id: 'p-1', slug: 'ship-on-friday', title: 'Ship on Friday' }];
        w.__pages.next = [w.__row('next', 'p-2')];
        w.__pages.long = [w.__row('long', 'p-3')];
        w.__deftDeliver('knowledge:created', { id: 'p-1', space_id: 's1', source_message_id: 'root' });
      });
      const dot = page.getByRole('link', { name: `Captured in Knowledge: ${PAGE.title}` });
      await dot.waitFor();
      await page.getByRole('link', { name: 'Captured in Knowledge: Page p-3' }).waitFor();
      assert.equal(await page.locator('[data-knowledge-dot]:visible').count(), 3, 'root, its grouped follow-up and the long name; not the deleted message');
      assert.equal(await dot.getAttribute('href'), `/knowledge?slug=${PAGE.slug}`);
      assert.equal(await dot.getAttribute('data-knowledge-slot'), '', 'its own corner, not the inline dot');

      const looks = await slotLooks(dot);
      assert.deepEqual(looks.link, [44, 44], '44px by touch');
      assert.deepEqual(looks.dot, [8, 8]);
      assert.equal(looks.centred, true);
      assert.equal(looks.colour, GREEN[theme], 'the success token, full strength');
      assert.equal(looks.opacity, '1');
      const now = await box(text);
      assert.deepEqual([now.left, now.top], [before.left, before.top], 'the message text does not move');

      const slot = await box(dot);
      // Taps near the corner's edges open the page (the target is round: 2px inside each side, at its middle).
      const [midX, midY] = centre(slot);
      for (const point of [[slot.left + 2, midY], [slot.right - 2, midY], [midX, slot.top + 2], [midX, slot.bottom - 2]] as const) {
        assert.equal(await hitsDot(page, point), true, `a tap at ${point.map(Math.round)} inside the corner opens the page`);
      }
      // Taps on the words, "(edited)" and the long name never do, and none of them lies under it.
      const word = await lastWord(text);
      const edited = await box(page.getByRole('button', { name: '(edited)' }).first());
      const nextDot = await box(page.getByRole('link', { name: 'Captured in Knowledge: Page p-2' }));
      const longDot = await box(page.getByRole('link', { name: 'Captured in Knowledge: Page p-3' }));
      const name = await lastWord(page.getByRole('button', { name: LONG_NAME }));
      const probes = [
        ['the last word', word, slot], ['"(edited)"', edited, slot],
        ['the last word, by the grouped message\'s corner', word, nextDot], ['"(edited)", by the grouped message\'s corner', edited, nextDot],
        ['the long name', name, longDot],
      ] as const;
      for (const [label, target, against] of probes) {
        assert.equal(overlaps(target, against), false, `${label} lies clear of the dot's corner`);
        assert.equal(await hitsDot(page, centre(target)), false, `a tap on ${label} does not open a page`);
      }
      const urlBefore = page.url();
      await page.touchscreen.tap(...centre(word));
      assert.equal(page.url(), urlBefore, 'tapping the last word stays in the chat');

      // Each corner ends above the next message's words.
      const nextText = await box(page.getByText(TEXT.next).last());
      const afterText = await box(page.getByText(TEXT.after).last());
      assert.ok(slot.bottom <= nextText.top + 0.5, `the first corner (bottom ${slot.bottom}) ends above the grouped message (top ${nextText.top})`);
      assert.ok(longDot.bottom <= afterText.top + 0.5, `the long name's corner (bottom ${longDot.bottom}) ends above the next message (top ${afterText.top})`);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  test(`a phone, ${theme}: "…" > Save to Knowledge on a thread reply shows its dot, with the socket silent`, async () => {
    const { context, page, errors } = await openPhone(theme, '&thread=root');
    try {
      const text = page.getByText(TEXT.reply).last();
      await text.waitFor();
      const before = await box(text);
      await page.evaluate(() => { (window as any).__saveFor = 'reply'; });
      // The reply's own "…": in the nearest block that holds one.
      const row = text.locator('xpath=ancestor::div[.//button[@aria-label="More message actions"]][1]');
      await row.getByRole('button', { name: 'More message actions' }).click();
      await page.getByRole('menuitem', { name: 'Save to Knowledge' }).click();
      const dot = page.getByRole('link', { name: `Captured in Knowledge: ${PAGE.title}` });
      await dot.waitFor();
      const calls = await page.evaluate(() => (window as any).__deftApiCalls as Array<{ method: string; path: string }>);
      assert.equal(calls.filter((call: ApiCall) => call.method === 'POST' && call.path === '/api/spaces/s1/knowledge').length, 1, 'one save');
      assert.ok(calls.some((call: ApiCall) => call.method === 'GET' && call.path.startsWith('/api/spaces/s1/knowledge/sources?ids=') && call.path.includes('reply')), 'the thread asks about its reply by id');

      const looks = await slotLooks(dot);
      assert.deepEqual(looks.link, [44, 44]);
      assert.deepEqual(looks.dot, [8, 8]);
      assert.equal(looks.colour, GREEN[theme]);
      const slot = await box(dot);
      const word = await lastWord(text);
      assert.equal(overlaps(word, slot), false, 'the last word lies clear of the corner');
      assert.equal(await hitsDot(page, centre(word)), false, 'a tap on the last word does not open the page');
      const now = await box(text);
      assert.deepEqual([now.left, now.top], [before.left, before.top], 'the reply text does not move');
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test('a phone: a notice from another chat reads nothing; a removed page\'s dot goes at once; a receipt alone never draws one', async () => {
  const { context, page, errors } = await openPhone('light');
  try {
    await page.getByText(TEXT.root).last().waitFor();
    await page.waitForFunction(() => (window as any).__sourceReads > 0);
    const reads = await page.evaluate(() => (window as any).__sourceReads as number);
    await page.evaluate(() => {
      const w = window as any;
      w.__pages.root = [{ message_id: 'root', page_id: 'p-1', slug: 'ship-on-friday', title: 'Ship on Friday' }];
      w.__deftDeliver('knowledge:created', { id: 'p-1', space_id: 's2', source_message_id: 'elsewhere' });
    });
    await page.waitForTimeout(400);
    assert.equal(await page.evaluate(() => (window as any).__sourceReads), reads, 'another chat\'s notice reads nothing');
    assert.equal(await page.locator('[data-knowledge-dot]:visible').count(), 0);

    await page.evaluate(() => { (window as any).__deftDeliver('knowledge:created', { id: 'p-1', space_id: 's1', source_message_id: 'root' }); });
    const dot = page.getByRole('link', { name: 'Captured in Knowledge: Ship on Friday' });
    await dot.waitFor();

    // Removed: the dot goes before the read comes back (the read is held, and would still list it).
    await page.evaluate(() => {
      const w = window as any;
      w.__holdSources();
      w.__deftDeliver('knowledge:deleted', { id: 'p-1', space_id: 's1', source_message_id: null });
    });
    await dot.waitFor({ state: 'detached' });
    await page.evaluate(() => { const w = window as any; delete w.__pages.root; w.__hold = null; w.__release(); });
    await page.waitForTimeout(200);
    assert.equal(await page.locator('[data-knowledge-dot]:visible').count(), 0);

    const calls = await page.evaluate(() => (window as any).__deftApiCalls as Array<{ method: string; path: string }>);
    assert.equal(calls.some((call: ApiCall) => call.path.startsWith('/api/work-intents')), false, 'the dot never reads capture receipts');
    const asked = calls.filter((call: ApiCall) => call.path.startsWith('/api/spaces/s1/knowledge/sources?ids=')).map((call: ApiCall) => call.path).join(',');
    assert.match(asked, /root/);
    assert.doesNotMatch(asked, /gone/, 'a deleted message is never asked about');
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

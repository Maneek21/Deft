/**
 * CI only (a browser). The green dot (170) in the real chat page, with only the
 * network, socket and session replaced; the stand-in server lists a message's
 * pages only when the chat asks about that message by id, as the real one does.
 *
 * - A phone, light and dark: a page saved in this chat (the room hears an
 *   id-only notice) shows at once as a green badge on the message's "…",
 *   whose name says "Captured in Knowledge"; the sheet's first row opens the
 *   page. Nothing moves when it arrives: not the last word, not "(edited)",
 *   not the next message, also for a line that just fits beside the "…".
 * - A phone thread: "…" > Save to Knowledge on a reply shows the badge with
 *   the socket silent; the reply's last word and the next reply stay put, also
 *   for a line that just fits; the menu's first item opens the page.
 * - A touch tablet with Knowledge lying over the chat and a message's tools
 *   showing: the dot's 44px line lies clear of both and a tap there opens it.
 * - A mouse: the dot follows the last word on its line, 16px, like one more
 *   word, and the words do not move; never a line of its own. A saved clip,
 *   and a message ending in a list, have it beside the time (the hover time's
 *   place for a grouped message). The same in the thread panel. By touch on a
 *   tablet a saved clip has it on a 44px line under the card.
 * - A notice from another chat reads nothing; a removed page's dot goes at
 *   once, before the read comes back; a capture receipt alone and a deleted
 *   message never show a dot.
 * - The Knowledge panel: a list read begun before a delete, answering after
 *   it, does not bring the page back.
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
  fit: 'Keys are at the front desk',
  last: 'Lights off at ten',
  reply: 'The van is booked for Thursday',
  reply2: 'Driver confirmed',
} as const;
const LONG_NAME = 'Maximiliana Alexandra Konstantinopoulou Featherstonehaugh';
const PAGE = { slug: 'ship-on-friday', title: 'Ship on Friday' } as const;
const CAPTURED = 'Open message actions, Captured in Knowledge';
const THREAD_CAPTURED = 'More message actions, Captured in Knowledge';

// The stand-in server, and the page-side probes the test asks for (kept in a script, so nothing is compiled into it).
const SERVER = `(() => {
  const at = (m) => new Date(Date.UTC(2026, 11, 15, 9, m)).toISOString();
  const base = { space_id: 's1', user_avatar: null, is_deleted: false, edited_at: null, reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [], user_kind: 'human' };
  const text = ${JSON.stringify(TEXT)};
  const channel = [
    { ...base, id: 'root', created_at: at(0), user_id: 'u-rahul', user_name: 'Rahul Mehta', content: text.root, edited_at: at(1), reply_count: 2 },
    { ...base, id: 'next', created_at: at(1), user_id: 'u-rahul', user_name: 'Rahul Mehta', content: text.next },
    { ...base, id: 'long', created_at: at(10), user_id: 'u-max', user_name: ${JSON.stringify(LONG_NAME)}, content: text.long },
    { ...base, id: 'gone', created_at: at(11), user_id: 'u-asha', user_name: 'Asha Rao', content: '', is_deleted: true },
    { ...base, id: 'after', created_at: at(20), user_id: 'u-asha', user_name: 'Asha Rao', content: text.after },
    { ...base, id: 'fit', created_at: at(21), user_id: 'u-asha', user_name: 'Asha Rao', content: text.fit },
    { ...base, id: 'last', created_at: at(22), user_id: 'u-asha', user_name: 'Asha Rao', content: text.last },
  ];
  // Only the tests that ask for them (with a window tall enough that the chat never scrolls) get these two.
  if (window.__clipAndList) channel.push(
    // A recorded clip, its summary already in the message (so the card reads nothing).
    { ...base, id: 'clip', created_at: at(30), user_id: 'u-rahul', user_name: 'Rahul Mehta', content: '[[clip:clip-1:ready]]',
      metadata: { clip_status: 'ready', clip_summary: { tldr: 'Standup recap', decisions: [], actions: [], blockers: [] }, clip_duration_s: 42, clip_user_name: 'Rahul Mehta', clip_has_transcript: false } },
    // Grouped under the clip, ending in a list.
    { ...base, id: 'list', created_at: at(31), user_id: 'u-rahul', user_name: 'Rahul Mehta', content: '<p>Steps for Friday:</p><ul><li>Pack the crates</li><li>Load the van</li></ul>' },
  );
  const replies = [
    { ...base, id: 'reply', parent_id: 'root', created_at: at(5), user_id: 'u-asha', user_name: 'Asha Rao', content: text.reply },
    { ...base, id: 'reply2', parent_id: 'root', created_at: at(6), user_id: 'u-max', user_name: 'Max Field', content: text.reply2 },
  ];
  // Only the tests that ask for them get these: words that end in a link, a mention, a task key or a hard break,
  // and an agent reply whose words change when its approval resolves.
  if (window.__endings) {
    channel.push(
      { ...base, id: 'link', created_at: at(40), user_id: 'u-asha', user_name: 'Asha Rao', content: 'Notes are at https://example.com/notes' },
      { ...base, id: 'mention', created_at: at(41), user_id: 'u-asha', user_name: 'Asha Rao', content: 'Agreed with <@u-mei|Mei>' },
      { ...base, id: 'task', created_at: at(42), user_id: 'u-asha', user_name: 'Asha Rao', content: 'Tracked in DEFT-12' },
      { ...base, id: 'brk', created_at: at(50), user_id: 'u-rahul', user_name: 'Rahul Mehta', content: '<p>See you Friday<br></p>' },
      { ...base, id: 'agent', created_at: at(55), user_id: 'u-defty', user_name: 'Defty', user_kind: 'agent', metadata: { is_agent_reply: true },
        content: 'Pack the crates by Friday. This task will be queued for your approval. You can approve it for it to be created.' },
    );
    replies.push(
      { ...base, id: 'replyMention', parent_id: 'root', created_at: at(7), user_id: 'u-asha', user_name: 'Asha Rao', content: 'Ask <@u-mei|Mei>' },
      { ...base, id: 'replyBreak', parent_id: 'root', created_at: at(8), user_id: 'u-asha', user_name: 'Asha Rao', content: '<p>Bring the keys<br></p>' },
    );
  }
  // The agent reply's approval, pending until a test resolves it.
  window.__pending = window.__endings ? [{ id: 'act-agent', message_id: 'agent', action: 'create_task', params: { title: 'Pack the crates', description: 'For Friday.' },
    approval_status: 'pending', approval_tier: 'quick', created_at: at(56), proposer: 'defty',
    // Everything a card needs to be approved from the chat itself.
    review_level: 'card', connected_tool: false, content_withheld: false, content_redacted: false, target: null }] : [];
  const row = (messageId, pageId) => ({ message_id: messageId, page_id: pageId, slug: 'page-' + pageId, title: 'Page ' + pageId });
  // A deleted message's page: the chat never asks about it, so it never shows.
  window.__pages = { gone: [row('gone', 'p-gone')] };
  window.__row = row;
  window.__sourceReads = 0;
  window.__hold = null;
  window.__holdSources = () => { window.__hold = new Promise((resolve) => { window.__release = resolve; }); };
  window.__saveFor = null;
  // The Knowledge panel's list: each read answers with the list as it is when asked; one read can be held.
  window.__entries = [];
  window.__listReads = 0;
  window.__listHold = null;
  window.__holdList = () => { window.__listHold = new Promise((resolve) => { window.__releaseList = resolve; }); };
  window.__deftApiOverride = (method, path, full) => {
    if (method === 'GET' && path === '/api/messages/s1') return { body: { messages: channel } };
    if (method === 'GET' && path === '/api/messages/root/thread') return { body: { parent: channel[0], replies } };
    if (method === 'GET' && path === '/api/agent/actions/pending-by-space') return { body: window.__pending };
    // The agent reply's card, pressed: an approval captures the message (its page exists from then on), or fails
    // with its reason; a dismissal captures nothing. Either way the card no longer waits.
    if (method === 'POST' && path === '/api/agent/actions/act-agent/approve') {
      window.__pending = [];
      if (window.__approveFails) return { body: { success: false, status: 'failed', error: 'The calendar refused the event.' } };
      window.__pages.agent = [row('agent', 'p-agent')];
      return { body: { status: 'approved' } };
    }
    if (method === 'POST' && path === '/api/agent/actions/act-agent/reject') {
      window.__pending = [];
      return { body: { status: 'rejected', success: true } };
    }
    if (method === 'GET' && path === '/api/spaces/s1/knowledge/sources') {
      window.__sourceReads += 1;
      const asked = new Set((full.split('?ids=')[1] || '').split(',').map(decodeURIComponent));
      const answer = () => ({ body: { sources: Object.values(window.__pages).flat().filter((one) => asked.has(one.message_id)) } });
      return window.__hold ? window.__hold.then(answer) : answer();
    }
    if (method === 'GET' && path === '/api/spaces/s1/knowledge') {
      window.__listReads += 1;
      const answer = { body: { entries: JSON.parse(JSON.stringify(window.__entries)) } };
      const held = window.__listHold;
      window.__listHold = null;
      return held ? held.then(() => answer) : answer;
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
  // Whether a tap at (x, y) lands on el.
  window.__hits = (el, x, y) => el.contains(document.elementFromPoint(x, y));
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
  // A message's corner (the room its "…" keeps) and the column it floats in.
  const cornerOf = (el) => {
    for (let at = el.parentElement; at; at = at.parentElement) {
      const corner = [...at.children].find((child) => child.matches('[data-phone-room], [data-thread-room]'));
      if (corner) return { column: at, corner };
    }
    return null;
  };
  // How a message's words lie: their lines, and the room left between the last word and the corner.
  window.__lineRoom = (el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const tops = new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top)));
    const { corner } = cornerOf(el);
    return { lines: tops.size, spare: corner.getBoundingClientRect().left - range.getBoundingClientRect().right };
  };
  // Narrows the message's column until its one line just fits beside the corner, less than 1px to spare.
  window.__justFit = (el) => {
    const { column } = cornerOf(el);
    const { spare } = window.__lineRoom(el);
    const padding = parseFloat(getComputedStyle(column).paddingRight) || 0;
    column.style.paddingRight = (padding + spare - 0.5) + 'px';
    return window.__lineRoom(el);
  };
  // The badge on a "…": its size, colour, and whether it lies inside the button.
  window.__badge = (button) => {
    const badge = button.querySelector('[data-knowledge-badge]');
    if (!badge) return null;
    const b = badge.getBoundingClientRect();
    const o = button.getBoundingClientRect();
    return {
      size: [Math.round(b.width), Math.round(b.height)],
      button: [Math.round(o.width), Math.round(o.height)],
      inside: b.left >= o.left && b.right <= o.right && b.top >= o.top && b.bottom <= o.bottom,
      colour: getComputedStyle(badge).backgroundColor,
      hidden: badge.getAttribute('aria-hidden'),
      tapGoesToButton: button.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)),
    };
  };
})()`;

type Box = { left: number; right: number; top: number; bottom: number };
type ApiCall = { method: string; path: string };
type LineRoom = { lines: number; spare: number };
const centre = (b: Box) => [b.left + (b.right - b.left) / 2, b.top + (b.bottom - b.top) / 2] as const;
const overlaps = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

let browser: any;
let js = '';
let css = '';
before(async () => {
  const result = await build({
    // A signed-in session, as in the app: a decided approval is kept on its card only for one (lib/approval-decision.ts).
    stdin: { contents: "import { setActiveSessionCacheScope } from './src/lib/session-cache';\nimport './test/mounted/defty-chat-harness';\nsetActiveSessionCacheScope('mounted-session');", resolveDir: web, loader: 'tsx' }, bundle: true, write: false, platform: 'browser',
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

/**
 * The chat page: a phone by default; `room` is the width the page has. `clipAndList` adds a clip and a
 * message ending in a list, `endings` messages and replies ending in a link, a mention, a task key or a hard
 * break and an agent reply with an approval; pass a `height` that keeps the chat from scrolling with them.
 */
async function openChat({ theme = 'light', query = '', width = 390, height = 844, room, touch = true, clipAndList = false, endings = false }: { theme?: 'light' | 'dark'; query?: string; width?: number; height?: number; room?: number; touch?: boolean; clipAndList?: boolean; endings?: boolean } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, ...(touch ? { hasTouch: true, isMobile: true } : {}) });
  // tsx wraps named functions in this helper, also the ones sent to the page.
  await context.addInitScript('globalThis.__name = (value) => value;');
  if (clipAndList) await context.addInitScript('globalThis.__clipAndList = true;');
  if (endings) await context.addInitScript('globalThis.__endings = true;');
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  const sized = room ? `${css}\n#root{width:${room}px}` : css;
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme, css: sized }) }));
  await page.goto(`http://127.0.0.1/chat?space=s1${query}`);
  await page.addScriptTag({ content: SERVER });
  await page.addScriptTag({ content: js });
  return { context, page, errors };
}

const box = (locator: any): Promise<Box> => locator.evaluate((el: Element) => (window as any).__box(el));
const lastWord = (locator: any): Promise<Box> => locator.evaluate((el: Element) => (window as any).__lastWord(el));
const lineRoom = (locator: any): Promise<LineRoom> => locator.evaluate((el: Element) => (window as any).__lineRoom(el));
const justFit = (locator: any): Promise<LineRoom> => locator.evaluate((el: Element) => (window as any).__justFit(el));
const badge = (locator: any) => locator.evaluate((el: Element) => (window as any).__badge(el));
const hitsDot = (page: any, [x, y]: readonly [number, number]): Promise<boolean> => page.evaluate(([px, py]: [number, number]) => (window as any).__hitsDot(px, py), [x, y]);

/** Whatever must not move when a dot arrives. */
async function positions(entries: Array<[string, Promise<Box>]>) {
  const out: Record<string, Box> = {};
  for (const [name, at] of entries) out[name] = await at;
  return out;
}

for (const theme of ['light', 'dark'] as const) {
  test(`a phone, ${theme}: a page saved in this chat is a green badge on the message's "…"; nothing moves`, async () => {
    const { context, page, errors } = await openChat({ theme });
    try {
      const root = page.getByText(TEXT.root).last();
      const fit = page.getByText(TEXT.fit).last();
      await root.waitFor();
      await fit.waitFor();
      assert.equal(await page.locator('[data-knowledge-dot]:visible, [data-knowledge-badge]').count(), 0, 'no dot before the save; none for a deleted message or a receipt alone');
      // A line that just fits beside the "…".
      const fitted = await justFit(fit);
      assert.equal(fitted.lines, 1, 'one line');
      assert.ok(fitted.spare >= 0 && fitted.spare < 1, `it just fits (${fitted.spare}px to spare)`);
      const watch = () => positions([
        ['root, last word', lastWord(root)],
        ['"(edited)"', box(page.getByRole('button', { name: '(edited)' }).first())],
        ['the next message', box(page.getByText(TEXT.next).last())],
        ['the long name', lastWord(page.getByRole('button', { name: LONG_NAME }))],
        ['the line that just fits, last word', lastWord(fit)],
        ['the message after it', box(page.getByText(TEXT.last).last())],
      ]);
      const before = await watch();

      // Saved by someone in this chat: the server lists it, and the room hears ids only.
      await page.evaluate(() => {
        const w = window as any;
        w.__pages.root = [{ message_id: 'root', page_id: 'p-1', slug: 'ship-on-friday', title: 'Ship on Friday' }];
        w.__pages.next = [w.__row('next', 'p-2')];
        w.__pages.long = [w.__row('long', 'p-3')];
        w.__pages.fit = [w.__row('fit', 'p-4')];
        w.__deftDeliver('knowledge:created', { id: 'p-1', space_id: 's1', source_message_id: 'root' });
      });
      const more = page.locator('[data-message-id="root"]').getByRole('button', { name: CAPTURED });
      await more.waitFor();
      await page.locator('[data-message-id="fit"]').getByRole('button', { name: CAPTURED }).waitFor();
      assert.equal(await page.getByRole('button', { name: CAPTURED }).count(), 4, 'root, its grouped follow-up, the long name and the line that fits; not the deleted message');
      assert.equal(await page.locator('[data-knowledge-dot]:visible').count(), 0, 'no dot in the words on a phone');

      assert.deepEqual(await watch(), before, 'nothing moved: the words, "(edited)", the next message');
      assert.deepEqual(await lineRoom(fit), fitted, 'the line that just fits still fits, as before');

      const looks = await badge(more);
      assert.deepEqual(looks.size, [8, 8]);
      assert.deepEqual(looks.button, [44, 44], 'the "…" keeps its 44px');
      assert.equal(looks.inside, true, 'the badge lies on the "…"');
      assert.equal(looks.colour, GREEN[theme], 'the success token, full strength');
      assert.equal(looks.hidden, 'true', 'the button\'s name says it');
      assert.equal(looks.tapGoesToButton, true, 'a tap on the badge is a tap on the "…"');

      // The "…" opens the sheet; its first row opens the page.
      await more.tap();
      const first = page.locator('[role="dialog"][aria-modal="true"]').last().locator('.deft-menu-item').first();
      await first.waitFor();
      assert.equal(await first.evaluate((el: Element) => el.tagName), 'A');
      assert.equal(await first.getAttribute('href'), `/knowledge?slug=${PAGE.slug}`);
      assert.equal((await first.innerText()).trim(), `Open in Knowledge: ${PAGE.title}`);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  test(`a phone, ${theme}: "…" > Save to Knowledge on a thread reply shows its badge, with the socket silent; nothing moves`, async () => {
    const { context, page, errors } = await openChat({ theme, query: '&thread=root' });
    try {
      const text = page.getByText(TEXT.reply).last();
      await text.waitFor();
      await page.getByText(TEXT.reply2).last().waitFor();
      const fitted = await justFit(text);
      assert.equal(fitted.lines, 1, 'one line');
      assert.ok(fitted.spare >= 0 && fitted.spare < 1, `it just fits (${fitted.spare}px to spare)`);
      const watch = () => positions([
        ['the reply, last word', lastWord(text)],
        ['the next reply', box(page.getByText(TEXT.reply2).last())],
      ]);
      const before = await watch();
      await page.evaluate(() => { (window as any).__saveFor = 'reply'; });
      // The reply's own "…": in the nearest block that holds one.
      const row = text.locator('xpath=ancestor::div[.//button[starts-with(@aria-label, "More message actions")]][1]');
      await row.getByRole('button', { name: 'More message actions' }).click();
      await page.getByRole('menuitem', { name: 'Save to Knowledge' }).click();
      const more = row.getByRole('button', { name: THREAD_CAPTURED });
      await more.waitFor();
      const calls = await page.evaluate(() => (window as any).__deftApiCalls as Array<{ method: string; path: string }>);
      assert.equal(calls.filter((call: ApiCall) => call.method === 'POST' && call.path === '/api/spaces/s1/knowledge').length, 1, 'one save');
      assert.ok(calls.some((call: ApiCall) => call.method === 'GET' && call.path.startsWith('/api/spaces/s1/knowledge/sources?ids=') && call.path.includes('reply')), 'the thread asks about its reply by id');

      assert.deepEqual(await watch(), before, 'the reply\'s words and the next reply stay put');
      assert.deepEqual(await lineRoom(text), fitted, 'the line that just fits still fits');
      const looks = await badge(more);
      assert.deepEqual(looks.size, [8, 8]);
      assert.deepEqual(looks.button, [44, 44]);
      assert.equal(looks.inside, true);
      assert.equal(looks.colour, GREEN[theme]);
      assert.equal(looks.tapGoesToButton, true);
      assert.equal(await page.locator('[data-knowledge-dot]:visible').count(), 0, 'no dot in the words by touch');

      await more.click();
      const first = page.getByRole('menuitem').first();
      await first.waitFor();
      assert.equal(await first.getAttribute('href'), `/knowledge?slug=${PAGE.slug}`);
      assert.equal((await first.innerText()).trim(), `Open in Knowledge: ${PAGE.title}`);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test('a touch tablet, Knowledge lying over the chat and the message\'s tools showing: the dot\'s 44px line lies clear of both', async () => {
  const { context, page, errors } = await openChat({ width: 1024, height: 1400, room: 774, clipAndList: true });
  try {
    const root = page.getByText(TEXT.root).last();
    await root.waitFor();
    const word = await lastWord(root);
    await page.evaluate(() => {
      const w = window as any;
      w.__pages.root = [{ message_id: 'root', page_id: 'p-1', slug: 'ship-on-friday', title: 'Ship on Friday' }];
      w.__deftDeliver('knowledge:created', { id: 'p-1', space_id: 's1', source_message_id: 'root' });
    });
    const dot = page.getByRole('link', { name: `Captured in Knowledge: ${PAGE.title}` });
    await dot.waitFor();
    assert.equal(await dot.getAttribute('data-knowledge-line'), '', 'a line of its own, not the inline dot');
    assert.equal(await page.locator('[data-knowledge-dot]:visible').count(), 1);
    assert.deepEqual(await lastWord(root), word, 'the words do not move');

    await page.getByRole('button', { name: 'Open knowledge panel' }).click();
    const panel = page.locator('[data-side-panel="over"]');
    await panel.waitFor();
    // The message's tools, by keyboard (after a press, focus() alone does not show them).
    await page.locator('[data-message-id="root"]').getByRole('button', { name: 'More message actions' }).focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    const tools = page.locator('[data-message-id="root"]').getByRole('toolbar', { name: 'Message actions' });
    await tools.waitFor();

    const at = await box(dot);
    assert.deepEqual([Math.round(at.right - at.left), Math.round(at.bottom - at.top)], [44, 44], '44px');
    assert.equal(overlaps(at, await box(tools)), false, 'clear of the message\'s tools');
    assert.equal(overlaps(at, await box(panel)), false, 'clear of the panel');
    const [midX, midY] = centre(at);
    for (const point of [[midX, midY], [at.left + 2, midY], [at.right - 2, midY], [midX, at.top + 2], [midX, at.bottom - 2]] as const) {
      assert.equal(await hitsDot(page, point), true, `a tap at ${point.map(Math.round)} opens the page`);
    }

    // A saved clip: its dot is a 44px line under the card.
    await page.evaluate(() => {
      const w = window as any;
      w.__pages.clip = [w.__row('clip', 'p-clip')];
      w.__deftDeliver('knowledge:created', { id: 'p-clip', space_id: 's1', source_message_id: 'clip' });
    });
    const clipDot = page.getByRole('link', { name: 'Captured in Knowledge: Page p-clip' });
    await clipDot.waitFor();
    assert.equal(await clipDot.getAttribute('data-knowledge-line'), '');
    const clipAt = await box(clipDot);
    assert.deepEqual([Math.round(clipAt.right - clipAt.left), Math.round(clipAt.bottom - clipAt.top)], [44, 44]);
    assert.equal(overlaps(clipAt, await box(panel)), false, 'clear of the panel');
    assert.equal(await hitsDot(page, centre(clipAt)), true, 'a tap on it opens the page');
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

/** Whether two boxes share a line: their middles are less than half a line apart. */
const sameLine = (a: Box, b: Box) => Math.abs((a.top + a.bottom) / 2 - (b.top + b.bottom) / 2) < 6;

test('a mouse: the dot follows the last word on its line, 16px, and the words do not move; a clip and a list have it by the time', async () => {
  const { context, page, errors } = await openChat({ width: 1280, height: 1400, touch: false, clipAndList: true });
  try {
    const root = page.getByText(TEXT.root).last();
    await root.waitFor();
    const word = await lastWord(root);
    await page.evaluate(() => {
      const w = window as any;
      w.__pages.root = [{ message_id: 'root', page_id: 'p-1', slug: 'ship-on-friday', title: 'Ship on Friday' }];
      w.__deftDeliver('knowledge:created', { id: 'p-1', space_id: 's1', source_message_id: 'root' });
    });
    const dot = page.getByRole('link', { name: `Captured in Knowledge: ${PAGE.title}` });
    await dot.waitFor();
    assert.equal(await page.locator('[data-knowledge-dot]:visible').count(), 1, 'one dot');
    assert.equal(await dot.getAttribute('data-knowledge-line'), null);
    const at = await box(dot);
    assert.deepEqual([Math.round(at.right - at.left), Math.round(at.bottom - at.top)], [16, 16]);
    assert.deepEqual(await lastWord(root), word, 'the words do not move');
    assert.ok(sameLine(at, word) && at.left >= word.right, `on the last word's line, after it (dot ${JSON.stringify(at)}, word ${JSON.stringify(word)})`);
    assert.ok(at.left - word.right < 12, 'right after it, a space apart');
    const edited = await box(page.getByRole('button', { name: '(edited)' }).first());
    assert.ok(edited.top >= at.top - 1, '"(edited)" stays after it');
    // The badge is on the phone's "…", which a wider screen does not show.
    assert.equal(await page.locator('[data-knowledge-badge]:visible').count(), 0, 'no badge seen with a mouse in the channel');

    // A saved clip (a name row): beside its time. A message ending in a list (grouped): where its hover time shows.
    await page.evaluate(() => {
      const w = window as any;
      w.__pages.clip = [w.__row('clip', 'p-clip')];
      w.__pages.list = [w.__row('list', 'p-list')];
      w.__deftDeliver('knowledge:created', { id: 'p-clip', space_id: 's1', source_message_id: 'clip' });
    });
    const clipDot = page.getByRole('link', { name: 'Captured in Knowledge: Page p-clip' });
    const listDot = page.getByRole('link', { name: 'Captured in Knowledge: Page p-list' });
    await clipDot.waitFor();
    await listDot.waitFor();
    const clipAt = await box(clipDot);
    assert.deepEqual([Math.round(clipAt.right - clipAt.left), Math.round(clipAt.bottom - clipAt.top)], [16, 16]);
    const clipTime = await box(page.locator('[data-message-id="clip"] .deft-num').first());
    assert.ok(sameLine(clipAt, clipTime) && clipAt.left >= clipTime.right, 'the clip\'s dot is beside its time');
    assert.equal(await hitsDot(page, centre(clipAt)), true, 'a click on it opens the page');
    const listAt = await box(listDot);
    const lastItem = await box(page.getByText('Load the van').last());
    assert.ok(listAt.right <= lastItem.left, 'the list\'s dot is in the time\'s place, left of the words, not in the list');
    assert.equal(await hitsDot(page, centre(listAt)), true);
    assert.equal(await page.locator('[data-message-id="list"] li [data-knowledge-dot]').count(), 0, 'never inside the list');
    // In the gutter, the hover time coming does not move it, and it stays inside the gutter.
    const gutter = await listDot.evaluate((el: Element) => (window as any).__box(el.closest('[data-knowledge-time]')!.parentElement!));
    assert.ok(listAt.left >= gutter.left && listAt.right <= gutter.right, `inside the 32px gutter (dot ${JSON.stringify(listAt)}, gutter ${JSON.stringify(gutter)})`);
    assert.equal(await page.locator('[data-message-id="list"] .deft-num').count(), 0, 'no time before the pointer comes');
    await page.mouse.move(...centre(listAt));
    await page.locator('[data-message-id="list"] .deft-num').first().waitFor();
    assert.deepEqual(await box(listDot), listAt, 'the time showing does not move the dot');
    assert.equal(await hitsDot(page, centre(listAt)), true, 'the point the pointer came to is still the dot');
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('a mouse, the thread panel: a reply saved there shows its dot after its last word', async () => {
  const { context, page, errors } = await openChat({ width: 1280, touch: false, query: '&thread=root' });
  try {
    const text = page.getByText(TEXT.reply).last();
    await text.waitFor();
    const word = await lastWord(text);
    await page.evaluate(() => { (window as any).__saveFor = 'reply'; });
    const row = text.locator('xpath=ancestor::div[.//button[starts-with(@aria-label, "More message actions")]][1]');
    await row.getByRole('button', { name: 'More message actions' }).click();
    await page.getByRole('menuitem', { name: 'Save to Knowledge' }).click();
    const dot = page.getByRole('link', { name: `Captured in Knowledge: ${PAGE.title}` });
    await dot.waitFor();
    const at = await box(dot);
    assert.deepEqual([Math.round(at.right - at.left), Math.round(at.bottom - at.top)], [16, 16]);
    assert.deepEqual(await lastWord(text), word, 'the words do not move');
    assert.ok(sameLine(at, word) && at.left >= word.right && at.left - word.right < 12, 'on the last word\'s line, right after it');
    assert.equal(await page.locator('[data-knowledge-badge]:visible').count(), 0, 'no badge with a mouse at this width');
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

/** A row's dot and the last word of its words, by a piece of its text. */
async function endOf(page: any, words: string) {
  const row = page.locator('[data-knowledge-row]', { has: page.getByText(words, { exact: false }) }).last();
  // The mouse dot, not the 44px line a touch tablet shows (hidden here).
  const dot = row.locator('[data-knowledge-dot]:not([data-knowledge-line])');
  await dot.waitFor();
  return { dot: await box(dot), word: await lastWord(row.locator('.message-content').last()) };
}
const afterLastWord = ({ dot, word }: { dot: Box; word: Box }) => sameLine(dot, word) && dot.left >= word.right && dot.left - word.right < 12;
/** Marks messages as captured, each with a page of its own. */
async function mark(page: any, ids: string[]) {
  await page.evaluate((list: string[]) => {
    const w = window as any;
    for (const id of list) w.__pages[id] = [w.__row(id, 'p-' + id)];
    w.__deftDeliver('knowledge:created', { id: 'p-' + list[0], space_id: 's1', source_message_id: list[0] });
  }, ids);
}

test('a mouse: the dot stays after the last word when the words end in a link, a mention, a task key or a hard break, through hovers and later changes', async () => {
  const { context, page, errors } = await openChat({ width: 1280, height: 1600, touch: false, endings: true });
  try {
    await page.getByText('Tracked in').last().waitFor();
    await mark(page, ['link', 'mention', 'task', 'brk']);
    const ends: Record<string, string> = { link: 'Notes are at', mention: 'Agreed with', task: 'Tracked in', brk: 'See you Friday' };
    for (const [id, words] of Object.entries(ends)) {
      const end = await endOf(page, words);
      assert.ok(afterLastWord(end), `${id}: after the last word, on its line (${JSON.stringify(end)})`);
    }
    // Hovering other messages draws the list again: the links and the chip stay before the dot.
    await page.getByText(TEXT.root).last().hover();
    await page.getByText(TEXT.next).last().hover();
    await page.getByText('Notes are at').last().hover();
    for (const [id, words] of Object.entries(ends)) {
      assert.ok(afterLastWord(await endOf(page, words)), `${id}: still after the last word after hovers`);
    }
    // Anything later drawn after the slot in the words (as a link drawn again would be) puts the slot back after it.
    await page.evaluate(() => {
      const slot = document.querySelector('[data-message-id="task"] [data-knowledge-end]')!;
      const later = document.createElement('b');
      later.textContent = ' later';
      slot.parentElement!.appendChild(later);
    });
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.ok(afterLastWord(await endOf(page, 'Tracked in')), 'after the word drawn later');
    assert.equal(await page.evaluate(() => document.querySelector('[data-message-id="task"] [data-knowledge-end]')!.previousElementSibling?.textContent), ' later');
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('a mouse: an agent reply whose approval resolves keeps its dot after the last word of the words shown', async () => {
  const { context, page, errors } = await openChat({ width: 1280, height: 1600, touch: false, endings: true });
  try {
    await page.getByText('Review the approval card below.').waitFor();
    await mark(page, ['agent']);
    assert.equal(await page.getByText('Pack the crates by Friday.').count(), 1, 'what the reply says stays');
    let end = await endOf(page, 'Review the approval card');
    assert.ok(afterLastWord(end), `pending: after "below." (${JSON.stringify(end)})`);
    await page.evaluate(() => {
      const w = window as any;
      w.__pending = [];
      w.__deftDeliver('attention:updated', { source_type: 'agent_action' });
    });
    await page.getByText('Review the approval card below.').waitFor({ state: 'detached' });
    await page.getByText('Pack the crates by Friday.').waitFor();
    end = await endOf(page, 'Pack the crates by Friday.');
    assert.ok(afterLastWord(end), `resolved: after "created." (${JSON.stringify(end)})`);
    assert.equal(await page.locator('[data-knowledge-end]').count(), 1, 'one slot, in the words shown');
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const press of ['approve', 'dismiss', 'failed approve'] as const) {
  test(`a mouse, the channel's own approval card: ${press} reads the dots again at once, with the socket silent`, async () => {
    const { context, page, errors } = await openChat({ width: 1280, height: 1600, touch: false, endings: true });
    try {
      if (press === 'failed approve') await page.evaluate(() => { (window as any).__approveFails = true; });
      await page.getByText('Review the approval card below.').waitFor();
      const dot = page.locator('[data-message-id="agent"] [data-knowledge-dot]:not([data-knowledge-line])');
      const reads = await page.evaluate(() => (window as any).__sourceReads);
      // No notice is delivered: only the card's own refresh can read the dots again.
      await page.getByRole('button', { name: press === 'dismiss' ? 'Dismiss' : 'Create task' }).click();
      await page.waitForFunction((before: number) => (window as any).__sourceReads > before, reads);
      if (press === 'approve') {
        await dot.waitFor();
        assert.equal(await dot.count(), 1, 'the approved message has its dot');
      } else {
        await page.waitForFunction(() => (window as any).__pending.length === 0);
        await page.waitForTimeout(300);
        assert.equal(await dot.count(), 0, 'no dot');
      }
      if (press === 'failed approve') {
        await page.getByText('The calendar refused the event.').waitFor();
        await page.waitForTimeout(300);
        assert.equal(await page.getByText('The calendar refused the event.').count(), 1, 'the card keeps the reason after the pending list empties');
      }
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test('a mouse, the thread panel: replies ending in a mention or a hard break keep their dot after the last word through hovers', async () => {
  const { context, page, errors } = await openChat({ width: 1280, height: 1600, touch: false, query: '&thread=root', endings: true });
  try {
    await page.getByText('Bring the keys').last().waitFor();
    await mark(page, ['replyMention', 'replyBreak']);
    for (const words of ['Ask @Mei', 'Bring the keys']) {
      assert.ok(afterLastWord(await endOf(page, words)), `"${words}…": after the last word`);
    }
    await page.getByText(TEXT.reply).last().hover();
    await page.getByText(TEXT.reply2).last().hover();
    for (const words of ['Ask @Mei', 'Bring the keys']) {
      assert.ok(afterLastWord(await endOf(page, words)), `"${words}…": still after the last word after hovers`);
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('a phone: a notice from another chat reads nothing; a removed page\'s dot goes at once; a receipt alone never draws one', async () => {
  const { context, page, errors } = await openChat();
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
    assert.equal(await page.locator('[data-knowledge-badge]').count(), 0);

    await page.evaluate(() => { (window as any).__deftDeliver('knowledge:created', { id: 'p-1', space_id: 's1', source_message_id: 'root' }); });
    const more = page.getByRole('button', { name: CAPTURED });
    await more.waitFor();

    // Removed: the badge goes before the read comes back (the read is held, and would still list it).
    await page.evaluate(() => {
      const w = window as any;
      w.__holdSources();
      w.__deftDeliver('knowledge:deleted', { id: 'p-1', space_id: 's1', source_message_id: null });
    });
    await more.waitFor({ state: 'detached' });
    await page.evaluate(() => { const w = window as any; delete w.__pages.root; w.__hold = null; w.__release(); });
    await page.waitForTimeout(200);
    assert.equal(await page.locator('[data-knowledge-badge], [data-knowledge-dot]:visible').count(), 0);

    const calls = await page.evaluate(() => (window as any).__deftApiCalls as Array<{ method: string; path: string }>);
    assert.equal(calls.some((call: ApiCall) => call.path.startsWith('/api/work-intents')), false, 'the dot never reads capture receipts');
    const asked = calls.filter((call: ApiCall) => call.path.startsWith('/api/spaces/s1/knowledge/sources?ids=')).map((call: ApiCall) => call.path).join(',');
    assert.match(asked, /root/);
    assert.doesNotMatch(asked, /gone/, 'a deleted message is never asked about');
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('a mouse: a message that arrives live, or is sent here, is not asked about; a notice and a catch-up ask, in the channel and its thread', async () => {
  const { context, page, errors } = await openChat({ width: 1440, height: 900, touch: false, query: '&thread=root' });
  try {
    await page.getByText(TEXT.reply).last().waitFor();
    await page.evaluate(() => {
      const w = window as any;
      w.__asked = [];
      w.__later = [];
      const before = w.__deftApiOverride;
      w.__live = (id: string, content: string, parent_id?: string) => ({ id, content, space_id: 's1', user_id: 'u-asha', user_name: 'Asha Rao', user_avatar: null, is_deleted: false,
        edited_at: null, reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [], user_kind: 'human', created_at: new Date(Date.UTC(2026, 11, 15, 11, w.__at = (w.__at ?? 0) + 1)).toISOString(), parent_id });
      w.__deftApiOverride = async (method: string, path: string, full: string) => {
        if (path === '/api/spaces/s1/knowledge/sources') w.__asked.push(...full.split('?ids=')[1]!.split(','));
        if (method === 'POST' && path === '/api/messages/s1') return { status: 201, body: w.__live('mine', 'Sent from here') };
        const answer = await before(method, path, full);
        if (method === 'GET' && path === '/api/messages/s1') return { body: { messages: [...answer.body.messages, ...w.__later] } };
        return answer;
      };
    });
    await page.waitForTimeout(300);
    const asked = () => page.evaluate(() => (window as any).__asked.splice(0) as string[]);
    await asked();

    await page.evaluate(() => {
      const w = window as any;
      w.__deftDeliver('message:new', w.__live('live', 'The gate is open'));
      w.__deftDeliver('message:new', w.__live('liveReply', 'The driver has left', 'root'));
    });
    await page.getByText('The gate is open').waitFor();
    await page.getByText('The driver has left').waitFor();
    await page.locator('[contenteditable="true"]').first().click();
    await page.keyboard.type('Sent from here');
    await page.keyboard.press('Enter');
    await page.locator('[data-message-id="mine"]').waitFor();
    await page.waitForTimeout(300);
    assert.deepEqual(await asked(), [], 'nothing is asked about a message that was only just written');

    // Its page is saved: the notice has it asked about with the others.
    await page.evaluate(() => {
      const w = window as any;
      w.__pages.live = [w.__row('live', 'p-live')];
      w.__pages.liveReply = [w.__row('liveReply', 'p-reply')];
      w.__deftDeliver('knowledge:created', { id: 'p-live', space_id: 's1', source_message_id: 'live' });
    });
    await page.locator('[data-knowledge-dot][href*="page-p-live"]:visible').first().waitFor();
    await page.locator('[data-knowledge-dot][href*="page-p-reply"]:visible').first().waitFor();
    const all = await asked();
    for (const id of ['live', 'liveReply', 'mine']) assert.ok(all.includes(id), id);

    // The notice comes first, then the message.
    await page.evaluate(() => {
      const w = window as any;
      w.__pages.early = [w.__row('early', 'p-early')];
      w.__deftDeliver('knowledge:created', { id: 'p-early', space_id: 's1', source_message_id: 'early' });
    });
    await page.waitForTimeout(300);
    assert.ok(!(await asked()).includes('early'), 'not shown yet');
    await page.evaluate(() => { const w = window as any; w.__deftDeliver('message:new', w.__live('early', 'Keys are back')); });
    await page.locator('[data-knowledge-dot][href*="page-p-early"]:visible').first().waitFor();
    assert.deepEqual(await asked(), ['early']);

    // Written while the connection was down: read from the server, so asked about.
    await page.evaluate(() => {
      const w = window as any;
      w.__deftDeliver('disconnect');
      w.__later = [w.__live('missed', 'Said while away')];
      w.__pages.missed = [w.__row('missed', 'p-missed')];
      w.__deftDeliver('connect');
    });
    await page.locator('[data-knowledge-dot][href*="page-p-missed"]:visible').first().waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('the Knowledge panel: a list read begun before a delete and answering after it does not bring the page back', async () => {
  const { context, page, errors } = await openChat({ width: 1280, touch: false });
  try {
    await page.getByText(TEXT.root).last().waitFor();
    await page.evaluate(() => {
      (window as any).__entries = [{
        id: 'p-1', type: 'decision', title: 'Ship on Friday', content: 'We ship on Friday.', metadata: null, source_message_id: 'root', source_space_id: 's1',
        created_by: 'u-rahul', created_at: '2026-12-15T09:00:00.000Z', updated_at: '2026-12-15T09:00:00.000Z', author_name: 'Rahul Mehta', author_avatar: null,
        slug: 'ship-on-friday', scope: 'space', space_id: 's1',
      }];
    });
    await page.getByRole('button', { name: 'Open knowledge panel' }).click();
    const entry = page.getByText(PAGE.title, { exact: true });
    await entry.waitFor();

    // A change in this chat starts a read; it is held, and will answer with the list as it was (the page still in it).
    const reads = await page.evaluate(() => (window as any).__listReads as number);
    await page.evaluate(() => {
      const w = window as any;
      w.__holdList();
      w.__deftDeliver('knowledge:created', { id: 'p-2', space_id: 's1', source_message_id: 'next' });
    });
    await page.waitForFunction((n: number) => (window as any).__listReads > n, reads);
    const held = await page.evaluate(() => (window as any).__listReads as number);

    // The page is removed while that read is on its way.
    await page.evaluate(() => {
      const w = window as any;
      w.__entries = [];
      w.__deftDeliver('knowledge:deleted', { id: 'p-1', space_id: 's1', source_message_id: null });
    });
    await entry.waitFor({ state: 'detached' });
    await page.waitForFunction((n: number) => (window as any).__listReads > n, held);

    // The older answer arrives last.
    await page.evaluate(() => { (window as any).__releaseList(); });
    await page.waitForTimeout(400);
    assert.equal(await entry.count(), 0, 'the deleted page stays gone');
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

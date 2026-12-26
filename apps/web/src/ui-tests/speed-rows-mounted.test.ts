/**
 * A room of 50 messages on the real chat page: how many rows are drawn again when one is hovered, someone's presence
 * changes, a message is typed or a message arrives; and that what a row does acts on what is shown now, not on what
 * was there when the row was last drawn. Only the network, socket and session are replaced.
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

const HARNESS = `
import { Profiler, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ChatPage from '@/app/(app)/chat/page';
import { ChatContext } from '@/lib/chat-context';
import { setActiveSessionCacheScope } from '@/lib/session-cache';
import { setUserTimezone } from '@/lib/time';
import { SPACES } from './test/mounted/deft-chat-fixtures';
import './test/mounted/toasts';

setActiveSessionCacheScope('mounted-session');
const w = window;
// Every other message is the person's own, so each row names its sender.
w.__at = (n) => new Date(Date.UTC(2026, 9, 22, 11, 0, n)).toISOString();
w.__message = (n, extra = {}) => ({
  id: 'm' + n, space_id: 's1', parent_id: null, content: 'Text ' + n, user_avatar: null, user_kind: 'human',
  ...(n % 2 ? { user_id: 'u-rahul', user_name: 'Rahul Mehta' } : { user_id: 'u-priya', user_name: 'Priya Shah' }),
  is_deleted: false, edited_at: null, reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [], created_at: w.__at(n), ...extra });
w.__room = Array.from({ length: 50 }, (_, i) => w.__message(i + 1));
w.__pending = [{ id: 'act-1', message_id: 'm49', action: 'create_task', params: { title: 'Pack the crates', description: 'For Friday.' },
  approval_status: 'pending', approval_tier: 'quick', created_at: w.__at(49), proposer: 'defty', review_level: 'card', connected_tool: false, content_withheld: false, content_redacted: false, target: null }];
w.__writes = []; w.__sources = { sources: [] }; w.__commits = 0;
w.__deftApiOverride = (method, bare) => {
  if (method !== 'GET') w.__writes.push(method + ' ' + bare);
  if (bare === '/api/messages/s1' && method === 'GET') return { body: { messages: w.__room, next_cursor: null } };
  if (bare.endsWith('/knowledge/sources')) return { body: w.__sources };
  if (bare === '/api/agent/actions/pending-by-space') return { body: w.__pending };
  if (bare === '/api/agent/actions/act-1/approve') { w.__pending = []; return { body: { status: 'approved' } }; }
  if (/^\\/api\\/messages\\/m\\d+\\/thread$/.test(bare)) return { body: { parent: w.__room.find((m) => bare.includes('/' + m.id + '/')), replies: [] } };
  return undefined;
};
const noop = () => {};
const none = new Map();
const members = [{ id: 'u-rahul', name: 'Rahul Mehta', avatar_url: null, kind: 'human' }];
function Shell() {
  const [threadMessage, setThreadMessage] = useState(null);
  const [presence, setPresence] = useState(none);
  const [zone, setZone] = useState('UTC');
  w.__setZone = (next) => { setUserTimezone(next); setZone(next); };
  w.__setPresence = (id, state) => setPresence((now) => new Map(now).set(id, state));
  // As the layout gives it: a new value, with new functions, whenever anything in it changes.
  const chat = useMemo(() => ({
    spaces: SPACES, activeSpaceId: 's1', setActiveSpaceId: noop, syncActiveSpaceIdFromUrl: noop, presence, threadMessage, setThreadMessage: (next) => setThreadMessage(next),
    unreadCounts: none, mentionCounts: none, markSpaceRead: noop, refreshSpaces: noop, orgMembers: members, openDmWith: async () => false,
    startHuddle: async () => {}, joinHuddleBySpace: async () => {}, huddleSpaceId: null, huddleBusy: false, huddleError: null,
    clearHuddleError: noop, activeHuddles: none }), [threadMessage, presence, zone]);
  return <ChatContext.Provider value={chat}><div className="h-dvh"><Profiler id="room" onRender={() => { w.__commits += 1; }}><ChatPage /></Profiler></div></ChatContext.Provider>;
}
localStorage.setItem('deft-access-token', 'mounted-test-token');
createRoot(document.getElementById('root')).render(<Shell />);
`;

let browser: any;
let js = '';
let css = '';
before(async () => {
  const result = await build({
    stdin: { contents: HARNESS, resolveDir: web, loader: 'tsx' }, bundle: true, write: false, platform: 'browser', format: 'iife',
    jsx: 'automatic', logLevel: 'silent', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@/lib/time': path.join(web, 'test/mounted/counted-time.ts'),
      '@': path.join(web, 'src'),
    },
  });
  js = result.outputFiles[0].text;
  css = await appStyles(['src/components', 'src/app/(app)/chat']);
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

async function open(t: any, clock = false) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  t.after(() => context.close());
  await context.addInitScript('globalThis.__name = (value) => value;');
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }));
  if (clock) await page.clock.install({ time: new Date('2026-10-22T12:00:00.000Z') });
  await page.goto('http://127.0.0.1/chat?space=s1');
  await page.addScriptTag({ content: js });
  t.after(() => assert.deepEqual(errors, []));
  await row(page, 'm50').waitFor();
  await card(page).waitFor();
  await page.waitForTimeout(600); // the opening reads are in
  return page;
}
const row = (page: any, id: string) => page.locator(`[data-message-id="${id}"]`);
/** The approval card's button (a row's tools have one of the same name, without words). */
const card = (page: any) => page.locator('button').filter({ hasText: /^Create task$/ });
const writes = (page: any): Promise<string[]> => page.evaluate(() => (window as any).__writes);
const deliver = (page: any, event: string, data: unknown) => page.evaluate(([name, payload]: [string, unknown]) => (window as any).__deftDeliver(name, payload), [event, data] as [string, unknown]);
const arrive = (page: any, n: number) => page.evaluate((k: number) => { const w = window as any; w.__deftDeliver('message:new', w.__message(k)); }, n);

/** Which messages' rows are drawn, and how often in all, while `act` runs. */
async function drawnBy(page: any, act: () => Promise<unknown>) {
  await page.evaluate(() => { const drawn = (globalThis as any).__drawn; for (const key of Object.keys(drawn)) delete drawn[key]; });
  await act();
  await page.waitForTimeout(150);
  const drawn: Record<string, number> = await page.evaluate(() => (globalThis as any).__drawn);
  const rows = Object.keys(drawn).map((at) => `m${new Date(at).getUTCMinutes() * 60 + new Date(at).getUTCSeconds()}`).sort();
  return { rows, times: Object.values(drawn).reduce((sum, count) => sum + count, 0) };
}

test('hovering a row draws only the rows the pointer enters and leaves', async (t) => {
  const page = await open(t);
  await row(page, 'm46').hover();
  const { rows, times } = await drawnBy(page, () => row(page, 'm48').hover());
  t.diagnostic(`hover: ${rows.length} rows, ${times} draws`);
  assert.deepEqual(rows, ['m46', 'm48']);
});

test('someone\'s presence draws only their own rows, and the presence of a person not here none', async (t) => {
  const page = await open(t);
  const other = await drawnBy(page, () => page.evaluate(() => (window as any).__setPresence('u-elsewhere', 'online')));
  t.diagnostic(`presence elsewhere: ${other.rows.length} rows, ${other.times} draws`);
  assert.deepEqual(other.rows, []);
  const theirs = await drawnBy(page, () => page.evaluate(() => (window as any).__setPresence('u-rahul', 'online')));
  assert.equal(theirs.rows.length, 25);
});

test('typing a message draws no row', async (t) => {
  const page = await open(t);
  await page.locator('.deft-editor').click();
  const { rows, times } = await drawnBy(page, () => page.keyboard.type('A few words'));
  t.diagnostic(`typing: ${rows.length} rows, ${times} draws`);
  assert.deepEqual(rows, []);
});

test('a message that arrives draws only its own row, and someone typing none', async (t) => {
  const page = await open(t);
  const { rows, times } = await drawnBy(page, async () => { await arrive(page, 51); await row(page, 'm51').waitFor(); });
  t.diagnostic(`new message: ${rows.length} rows, ${times} draws`);
  assert.deepEqual(rows, ['m51']);
  const typing = await drawnBy(page, () => deliver(page, 'typing:start', { user_id: 'u-rahul', user_name: 'Rahul', space_id: 's1' }));
  assert.deepEqual(typing.rows, [], 'someone typing');
});

test('what a row does acts on what is shown now', async (t) => {
  const page = await open(t);
  // Everything around the row changes after it was drawn.
  await arrive(page, 51);
  await page.evaluate(() => (window as any).__setPresence('u-elsewhere', 'online'));
  await row(page, 'm51').waitFor();
  const menu = async (id: string, item: string) => {
    await row(page, id).hover();
    await row(page, id).getByRole('button', { name: 'More message actions' }).click();
    await page.getByRole('menuitem', { name: item, exact: true }).click();
  };

  // A reaction of one's own that came by the socket: a press takes it away; once it is gone, a press adds it.
  await deliver(page, 'reaction:added', { message_id: 'm47', emoji: '🎉', user_id: 'u-priya' });
  await row(page, 'm47').getByRole('button', { name: '🎉' }).click();
  await deliver(page, 'reaction:added', { message_id: 'm47', emoji: '🎉', user_id: 'u-rahul' });
  await deliver(page, 'reaction:removed', { message_id: 'm47', emoji: '🎉', user_id: 'u-priya' });
  await row(page, 'm47').locator('.deft-chip[aria-pressed="false"]').click();
  assert.deepEqual(await writes(page), ['DELETE /api/messages/m47/reactions/%F0%9F%8E%89', 'POST /api/messages/m47/reactions']);

  // Pin, then unpin.
  await row(page, 'm47').hover();
  await row(page, 'm47').getByTitle('Pin', { exact: true }).click();
  await row(page, 'm47').getByTitle('Unpin', { exact: true }).click();
  await row(page, 'm47').getByTitle('Pin', { exact: true }).waitFor();
  assert.deepEqual((await writes(page)).slice(2), ['POST /api/spaces/s1/pins', 'DELETE /api/spaces/s1/pins/m47']);

  // Save, then take it off: the second press knows of the first.
  await row(page, 'm47').getByTitle('Save for later').click();
  await row(page, 'm47').getByTitle('Remove from saved').click();
  await row(page, 'm47').getByTitle('Save for later').waitFor();
  assert.deepEqual((await writes(page)).slice(4), ['POST /api/bookmarks', 'DELETE /api/bookmarks/m47']);

  // Edit: opens with the words edited elsewhere, and saves what was typed.
  await deliver(page, 'message:edited', { id: 'm48', content: '<p>Changed elsewhere</p>', edited_at: '2026-10-22T12:00:00.000Z' });
  await row(page, 'm48').getByText('Changed elsewhere').waitFor();
  await menu('m48', 'Edit');
  await page.locator('[aria-label="Edit message"]').waitFor();
  await page.keyboard.type(' and here');
  await page.keyboard.press('Enter');
  await page.locator('[aria-label="Edit message"]').waitFor({ state: 'detached' });
  assert.match(JSON.stringify(await page.evaluate(() => (window as any).__deftLastPatch)), /Changed elsewhere and here/);
  // An edit that is not saved says so in the open box, and keeps the words.
  await page.evaluate(() => { const w = window as any; const real = w.__deftApiOverride; w.__deftApiOverride = (method: string, bare: string) => (method === 'PATCH' ? { status: 409, body: { error: 'Someone changed it' } } : real(method, bare)); });
  await menu('m48', 'Edit');
  await page.locator('[aria-label="Edit message"]').waitFor();
  await page.keyboard.press('Enter');
  await row(page, 'm48').getByRole('alert').filter({ hasText: 'Someone changed it' }).waitFor();
  await page.keyboard.press('Escape');

  // Quote.
  await menu('m48', 'Quote');
  await page.getByRole('button', { name: 'Remove quote' }).waitFor();
  assert.equal(await page.getByText('Changed elsewhere').count(), 2);

  // Delete one's own.
  await menu('m46', 'Delete');
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await row(page, 'm46').getByText('This message was deleted').waitFor();
  assert.ok((await writes(page)).includes('DELETE /api/messages/m46'));

  // The card.
  await card(page).click();
  await page.waitForFunction(() => (window as any).__writes.includes('POST /api/agent/actions/act-1/approve'));
  await card(page).waitFor({ state: 'detached' });

  // The thread, with its reply count as it is now.
  await deliver(page, 'thread:updated', { parent_id: 'm47', reply_count: 3, latest_reply_at: '2026-10-22T12:10:00.000Z' });
  await row(page, 'm47').getByText('3 thread replies').click();
  await page.getByRole('heading', { name: 'Thread' }).waitFor();
});

test('a link to a message still lights it up after the rows were drawn', async (t) => {
  const page = await open(t);
  await arrive(page, 51);
  await page.evaluate(() => (window as any).__deftRouter.push('/chat?space=s1&message=m20'));
  await page.locator('[data-message-id="m20"] .message-highlight').waitFor();
  await page.locator('[data-message-id="m20"] .message-highlight').waitFor({ state: 'detached' });
  await page.evaluate(() => (window as any).__deftRouter.push('/chat?space=s1&message=m22'));
  await page.locator('[data-message-id="m22"] .message-highlight').waitFor();
});

/** The messages each Knowledge read asked about. */
const marksAsked = (page: any): Promise<number[]> => page.evaluate(() => (window as any).__deftApiCalls
  .filter((call: { path: string }) => call.path.startsWith('/api/spaces/s1/knowledge/sources?ids='))
  .map((call: { path: string }) => call.path.split('?ids=')[1]!.split(',').length));

test('Knowledge marks: opening asks about the 50 messages once, and about a new one with the others after a notice', async (t) => {
  const page = await open(t);
  assert.deepEqual(await marksAsked(page), [50]);
  await arrive(page, 51);
  await row(page, 'm51').waitFor();
  await page.waitForTimeout(200);
  assert.deepEqual(await marksAsked(page), [50]);
  // What the room hears about a page still reads them all, and only that room's.
  await deliver(page, 'knowledge:created', { id: 'p1', space_id: 's1', source_message_id: 'm51' });
  await page.waitForTimeout(200);
  assert.deepEqual(await marksAsked(page), [50, 51]);
  await deliver(page, 'knowledge:created', { id: 'p2', space_id: 's2', source_message_id: 'x' });
  await page.waitForTimeout(200);
  assert.equal((await marksAsked(page)).length, 2);
});

test('Knowledge marks: read again every 2 minutes, every 30 seconds without a connection, and not in a hidden tab', async (t) => {
  const page = await open(t, true);
  const reads = async () => { await page.clock.runFor(50); return (await marksAsked(page)).length; };
  const begin = await reads();
  await page.clock.runFor(100_000);
  assert.equal(await reads(), begin, 'connected: not yet');
  await page.clock.runFor(21_000);
  assert.equal(await reads(), begin + 1);
  await deliver(page, 'disconnect', undefined);
  await page.clock.runFor(31_000);
  assert.equal(await reads(), begin + 2);
  const hide = (hidden: boolean) => page.evaluate((now: boolean) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (now ? 'hidden' : 'visible') });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => now });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  await hide(true);
  await page.clock.runFor(300_000);
  assert.equal(await reads(), begin + 2, 'hidden: none');
  await hide(false);
  assert.equal(await reads(), begin + 3, 'shown again: at once, since it is due');
  await deliver(page, 'connect', undefined);
  assert.equal(await reads(), begin + 4, 'connected again: what was said meanwhile was not heard');
});

test('a time zone change on the same day draws the times again', async (t) => {
  const page = await open(t, true);
  await page.evaluate(() => (window as any).__setZone('UTC'));
  await row(page, 'm48').getByText('11:00 AM').waitFor();
  await page.evaluate(() => (window as any).__setZone('Asia/Kolkata'));
  await row(page, 'm48').getByText('4:30 PM').waitFor({ timeout: 2000 });
});

const back = (page: any) => page.evaluate(() => window.dispatchEvent(new Event('focus')));
const dot = (page: any, id: string) => row(page, id).locator('[data-knowledge-dot]').first();
const PLAN = { sources: [{ message_id: 'm48', page_id: 'p1', slug: 'plan', title: 'Plan' }] };

test('Knowledge marks: coming back to the window reads them again when the last read is older than 15 seconds', async (t) => {
  const page = await open(t, true);
  const reads = async () => { await page.clock.runFor(50); return (await marksAsked(page)).length; };
  await deliver(page, 'knowledge:created', { id: 'p1', space_id: 's1', source_message_id: 'm48' });
  const begin = await reads();
  await page.clock.runFor(10_000);
  await back(page);
  assert.equal(await reads(), begin, 'read 10 seconds ago');
  await page.clock.runFor(6_000);
  await page.evaluate((plan: unknown) => { (window as any).__sources = plan; }, PLAN);
  await back(page);
  assert.equal(await reads(), begin + 1);
  await dot(page, 'm48').waitFor({ state: 'attached' });
  await back(page);
  assert.equal(await reads(), begin + 1, 'once');
});

test('Knowledge marks: a read that changes nothing draws nothing, and a broken answer keeps the dots', async (t) => {
  const page = await open(t);
  await page.waitForTimeout(1500); // what draws once after the opening has done so
  const again = async (answer: unknown) => {
    await page.evaluate((body: unknown) => { const w = window as any; w.__sources = body; w.__commits = 0; }, answer);
    await deliver(page, 'knowledge:updated', { id: 'p1', space_id: 's1', source_message_id: 'm48' });
    await page.waitForTimeout(150);
    return page.evaluate(() => (window as any).__commits);
  };
  assert.ok(await again(PLAN) > 0);
  await dot(page, 'm48').waitFor({ state: 'attached' });
  assert.equal(await again(PLAN), 0);
  for (const broken of [{}, { sources: 'no list' }, { sources: [null] }, { sources: [{ page_id: 'p1' }] }]) {
    assert.equal(await again(broken), 0, JSON.stringify(broken));
    assert.equal(await dot(page, 'm48').count(), 1, JSON.stringify(broken));
  }
  await again({ sources: [] });
  assert.equal(await dot(page, 'm48').count(), 0, 'an answer that says there is none takes it away');
});

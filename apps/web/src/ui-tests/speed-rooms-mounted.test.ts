/**
 * Switching rooms on the real chat page: how often a room's history is read, and that no message is missed or doubled
 * between joining the room and reading it. Only the network, socket and session are replaced.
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
import { useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ChatPage from '@/app/(app)/chat/page';
import { ChatContext } from '@/lib/chat-context';
import { SPACES } from './test/mounted/deft-chat-fixtures';
import './test/mounted/toasts';

const w = window;
w.__message = (id, space, extra = {}) => ({
  id, space_id: space, parent_id: null, content: 'Text ' + id, user_id: 'u-rahul', user_name: 'Rahul Mehta', user_avatar: null, user_kind: 'human',
  is_deleted: false, edited_at: null, reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [],
  created_at: new Date(Date.UTC(2026, 9, 22, 11, 0, Number(id.replace(/\\D/g, '')) || 0)).toISOString(), ...extra });
w.__rooms = { s1: [w.__message('a1', 's1'), w.__message('a2', 's1')], s2: [w.__message('b1', 's2')], s3: [] };
// Each history read, and what a test makes of it: held until released, or a refusal. The answer is what the room holds when it is asked.
w.__reads = []; w.__holdReads = false; w.__heldReads = []; w.__refuse = {};
w.__deftApiOverride = (method, bare, full) => {
  const read = /^\\/api\\/messages\\/(s\\d)$/.exec(bare);
  if (read && method === 'GET') {
    w.__reads.push(read[1]);
    if (w.__refuse[read[1]] === 'offline') return 'network-error';
    if (w.__refuse[read[1]]) return { status: w.__refuse[read[1]], body: { error: 'Refused', code: 'X' } };
    const query = new URL(full, 'http://x').searchParams;
    const limit = Number(query.get('limit') || 50);
    const before = (query.get('cursor') || '').split('|')[1];
    const all = before ? w.__rooms[read[1]].slice(0, w.__rooms[read[1]].findIndex((m) => m.id === before)) : w.__rooms[read[1]];
    const rows = JSON.parse(JSON.stringify(all.slice(-limit)));
    const answer = { body: { messages: rows, next_cursor: rows.length === limit ? rows[0].created_at + '|' + rows[0].id : null } };
    return w.__holdReads ? new Promise((resolve) => w.__heldReads.push(() => resolve(answer))) : answer;
  }
  const part = /^\\/api\\/spaces\\/(s\\d)\\/(members|pins|documents)$/.exec(bare);
  if (part) return { body: part[2] === 'documents' ? { linked_drive: null, can_link: false, shared: [], next_cursor: null } : [] };
  return undefined;
};
// The server's answer to a join: at once, or when the test gives it.
w.__holdJoins = false; w.__heldJoins = [];
const emit = w.__deftSocket.emit;
w.__deftSocket.emit = (event, ...args) => {
  const answer = args.find((arg) => typeof arg === 'function');
  if (event === 'space:join' && w.__holdJoins && answer) { w.__heldJoins.push(answer); return w.__deftSocket; }
  return emit(event, ...args);
};

const noop = () => {};
const none = new Map();
// Where the person had read to in a room, as the space list says it.
w.__lastRead = {};
const spaces = [...SPACES, { ...SPACES[0], id: 's2', name: 'yard', is_default: false }, { ...SPACES[0], id: 's3', name: 'quiet', is_default: false }]
  .map((space) => Object.defineProperty({ ...space }, 'last_read_message_id', { get: () => w.__lastRead[space.id] ?? null }));
function Shell() {
  const [activeSpaceId, setActiveSpaceId] = useState(new URLSearchParams(location.search).get('space') || 's1');
  const [threadMessage, setThreadMessage] = useState(null);
  w.__select = (id) => { setActiveSpaceId(id); w.__deftRouter.push('/chat?space=' + id); };
  const chat = useMemo(() => ({
    spaces, activeSpaceId, setActiveSpaceId, syncActiveSpaceIdFromUrl: setActiveSpaceId, presence: none, threadMessage, setThreadMessage,
    unreadCounts: none, mentionCounts: none, markSpaceRead: noop, refreshSpaces: noop, orgMembers: [], openDmWith: async () => false,
    startHuddle: async () => {}, joinHuddleBySpace: async () => {}, huddleSpaceId: null, huddleBusy: false, huddleError: null,
    clearHuddleError: noop, activeHuddles: none }), [activeSpaceId, threadMessage]);
  return <ChatContext.Provider value={chat}><div className="h-dvh"><ChatPage /></div></ChatContext.Provider>;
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
      '@': path.join(web, 'src'),
    },
  });
  js = result.outputFiles[0].text;
  css = await appStyles(['src/components', 'src/app/(app)/chat']);
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

async function open(t: any, at = '/chat?space=s1') {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  t.after(() => context.close());
  await context.addInitScript('globalThis.__name = (value) => value;');
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }));
  await page.goto(`http://127.0.0.1${at}`);
  await page.addScriptTag({ content: js });
  t.after(() => assert.deepEqual(errors, []));
  await row(page, 'a2').waitFor();
  await settled(page);
  return page;
}
const row = (page: any, id: string) => page.locator(`[data-message-id="${id}"]`);
const ids = (page: any): Promise<string[]> => page.locator('[data-message-id]').evaluateAll((rows: Element[]) => rows.map((el) => el.getAttribute('data-message-id')));
const reads = (page: any, room: string): Promise<number> => page.evaluate((id: string) => (window as any).__reads.filter((read: string) => read === id).length, room);
/** Longer than the opening read waits for a join, so a second read would have been asked for. */
const settled = (page: any) => page.waitForTimeout(700);
const select = (page: any, room: string) => page.evaluate((id: string) => (window as any).__select(id), room);
const say = (page: any, id: string, room: string) => page.evaluate(([mid, space]: string[]) => {
  const w = window as any;
  w.__rooms[space!].push(w.__message(mid, space));
}, [id, room]);
const deliver = (page: any, id: string, room: string) => page.evaluate(([mid, space]: string[]) => {
  const w = window as any;
  w.__deftDeliver('message:new', w.__message(mid, space));
}, [id, room]);

test('opening a room and switching to another each read the history once', async (t) => {
  const page = await open(t);
  assert.equal(await reads(page, 's1'), 1, 'the first room');
  await select(page, 's2');
  await row(page, 'b1').waitFor();
  await settled(page);
  assert.equal(await reads(page, 's2'), 1, 'the room switched to');
});

test('a message sent before the join is confirmed is not lost, with one read', async (t) => {
  const page = await open(t);
  await page.evaluate(() => { (window as any).__holdJoins = true; });
  await select(page, 's2');
  await page.waitForFunction(() => (window as any).__heldJoins.length === 1);
  // The room does not reach this page yet: only a read can bring this message.
  await say(page, 'b2', 's2');
  await page.evaluate(() => (window as any).__heldJoins[0]());
  await row(page, 'b2').waitFor();
  await settled(page);
  assert.equal(await reads(page, 's2'), 1);
  assert.deepEqual(await ids(page), ['b1', 'b2']);
});

test('a message that arrives between the join and the end of the read shows once', async (t) => {
  const page = await open(t);
  await page.evaluate(() => { (window as any).__holdJoins = true; (window as any).__holdReads = true; });
  await select(page, 's2');
  await page.waitForFunction(() => (window as any).__heldJoins.length === 1);
  await say(page, 'b2', 's2');
  await page.evaluate(() => (window as any).__heldJoins[0]());
  await page.waitForFunction(() => (window as any).__heldReads.length === 1);
  // One the read holds too, and one sent after the server answered it.
  await deliver(page, 'b2', 's2');
  await deliver(page, 'b3', 's2');
  await row(page, 'b3').waitFor();
  await page.evaluate(() => (window as any).__heldReads[0]());
  await row(page, 'b1').waitFor();
  await settled(page);
  assert.deepEqual(await ids(page), ['b1', 'b2', 'b3']);
  assert.equal(await reads(page, 's2'), 1);
});

test('a slow join: the room shows without waiting for it, and reads again once it is confirmed', async (t) => {
  const page = await open(t);
  await page.evaluate(() => { (window as any).__holdJoins = true; });
  await select(page, 's2');
  await row(page, 'b1').waitFor({ timeout: 2000 });
  assert.equal(await reads(page, 's2'), 1);
  await say(page, 'b2', 's2');
  await page.evaluate(() => (window as any).__heldJoins[0]());
  await row(page, 'b2').waitFor();
  assert.equal(await reads(page, 's2'), 2);
});

test('a room opened while disconnected reads at once, and catches up after the connection', async (t) => {
  const page = await open(t);
  await page.evaluate(() => (window as any).__deftDeliver('disconnect'));
  await select(page, 's2');
  await row(page, 'b1').waitFor();
  assert.equal(await reads(page, 's2'), 1);
  await say(page, 'b2', 's2');
  await page.evaluate(() => (window as any).__deftDeliver('connect'));
  await row(page, 'b2').waitFor();
  await settled(page);
  assert.equal(await reads(page, 's2'), 2);
});

test('a reconnect and a re-add each read again', async (t) => {
  const page = await open(t);
  await say(page, 'a3', 's1');
  await page.evaluate(() => { (window as any).__deftDeliver('disconnect'); (window as any).__deftDeliver('connect'); });
  await row(page, 'a3').waitFor();
  assert.equal(await reads(page, 's1'), 2);
  await say(page, 'a4', 's1');
  await page.evaluate(() => (window as any).__deftDeliver('space:member_joined', { space_id: 's1', user_id: 'u-priya' }));
  await row(page, 'a4').waitFor();
  assert.equal(await reads(page, 's1'), 3);
});

test('a link to a message in the open room reads it once more and does not wait for a join', async (t) => {
  const page = await open(t);
  await page.evaluate(() => (window as any).__deftRouter.push('/chat?space=s1&message=a1'));
  await page.locator('[data-message-id="a1"] .message-highlight').waitFor();
  await settled(page);
  assert.equal(await reads(page, 's1'), 2);
});

const hold = (page: any) => page.evaluate(() => { const w = window as any; w.__holdReads = true; w.__heldReads.length = 0; });
const release = (page: any) => page.evaluate(() => { const w = window as any; w.__holdReads = false; for (const answer of w.__heldReads.splice(0)) answer(); });
const refuse = (page: any, room: string, how: unknown) => page.evaluate(([id, why]: [string, unknown]) => { (window as any).__refuse[id] = why; }, [room, how] as [string, unknown]);
const leaveAndChange = async (page: any) => {
  await select(page, 's2');
  await row(page, 'b1').waitFor();
};

test('a room opened again shows its messages before the read, and then what the server says now', async (t) => {
  const page = await open(t);
  await leaveAndChange(page);
  await page.evaluate(() => {
    const w = window as any;
    w.__rooms.s1[0].is_deleted = true; w.__rooms.s1[0].content = '';
    w.__rooms.s1[1].content = 'Edited meanwhile'; w.__rooms.s1[1].edited_at = '2026-10-22T11:30:00.000Z';
    w.__rooms.s1.push(w.__message('a3', 's1'));
  });
  await hold(page);
  await select(page, 's1');
  await row(page, 'a2').waitFor({ timeout: 2000 });
  assert.deepEqual(await ids(page), ['a1', 'a2'], 'at once, with the read still out');
  await release(page);
  await row(page, 'a3').waitFor();
  assert.deepEqual(await ids(page), ['a1', 'a2', 'a3']);
  assert.match(await row(page, 'a1').innerText(), /This message was deleted/);
  assert.match(await row(page, 'a2').innerText(), /Edited meanwhile/);
  await settled(page);
  assert.equal(await reads(page, 's1'), 2, 'one read per visit');
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  assert.doesNotMatch(stored, /Text a|Text b/, 'nothing in browser storage');
});

test('a message the server no longer lists goes; one that arrived live during the read stays', async (t) => {
  const page = await open(t);
  await leaveAndChange(page);
  await page.evaluate(() => { (window as any).__rooms.s1.shift(); });
  await hold(page);
  await select(page, 's1');
  await row(page, 'a1').waitFor();
  await deliver(page, 'a9', 's1');
  await row(page, 'a9').waitFor();
  await release(page);
  await row(page, 'a1').waitFor({ state: 'detached' });
  assert.deepEqual(await ids(page), ['a2', 'a9']);
});

for (const status of [403, 404]) test(`a read refused with ${status} takes the kept messages away, for the next visit too`, async (t) => {
  const page = await open(t);
  await leaveAndChange(page);
  await refuse(page, 's1', status);
  await select(page, 's1');
  await page.getByText('Could not load messages.').waitFor();
  assert.deepEqual(await ids(page), []);
  await leaveAndChange(page);
  await refuse(page, 's1', null);
  await hold(page);
  await select(page, 's1');
  await settled(page);
  assert.deepEqual(await ids(page), []);
});

test('a read that does not reach the server leaves the kept messages, says so, and Retry reads again', async (t) => {
  const page = await open(t);
  await leaveAndChange(page);
  await refuse(page, 's1', 'offline');
  await select(page, 's1');
  await page.getByText('Could not load messages.').waitFor();
  assert.deepEqual(await ids(page), ['a1', 'a2']);
  await refuse(page, 's1', null);
  await page.evaluate(() => { (window as any).__rooms.s1.shift(); });
  await page.getByRole('button', { name: 'Retry' }).click();
  await row(page, 'a1').waitFor({ state: 'detached' });
  assert.deepEqual(await ids(page), ['a2']);
});

test('kept messages are not announced as shown, and no divider stands among them, before the read', async (t) => {
  const page = await open(t);
  await leaveAndChange(page);
  await page.evaluate(() => {
    const w = window as any;
    w.__shown = [];
    window.addEventListener('deft:chat-shown', (event) => w.__shown.push((event as CustomEvent).detail.messageId));
    w.__lastRead.s1 = 'a1';
  });
  await hold(page);
  await select(page, 's1');
  await row(page, 'a2').waitFor();
  await settled(page);
  assert.deepEqual(await page.evaluate(() => (window as any).__shown), []);
  assert.equal(await page.getByText('New messages', { exact: true }).count(), 0);
  await release(page);
  await page.getByText('New messages', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => (window as any).__shown), ['a2']);
});

const away = (page: any): Promise<number> => page.evaluate(() => {
  let el = document.querySelector('[data-message-id]') as HTMLElement;
  while (el && !(el.scrollHeight > el.clientHeight + 1 && getComputedStyle(el).overflowY === 'auto')) el = el.parentElement!;
  return el.scrollHeight - el.scrollTop - el.clientHeight;
});

test('a long room opens again at its end, keeps a person who scrolls up during the read, and still loads earlier messages', async (t) => {
  const page = await open(t);
  await page.evaluate(() => { const w = window as any; w.__rooms.s3 = Array.from({ length: 130 }, (_, i) => w.__message(`c${i + 1}`, 's3', { created_at: new Date(Date.UTC(2026, 9, 22, 9, 0, i)).toISOString() })); });
  await select(page, 's3');
  await row(page, 'c130').waitFor();
  await settled(page);
  await leaveAndChange(page);
  await hold(page);
  await select(page, 's3');
  await row(page, 'c130').waitFor();
  assert.equal((await ids(page)).length, 100, 'the newest page');
  await page.waitForTimeout(100);
  assert.ok(await away(page) <= 2, 'at its end');
  assert.equal(await page.getByRole('button', { name: 'Load earlier messages' }).count(), 0, 'not before the read');
  await row(page, 'c120').hover();
  await page.mouse.wheel(0, -600);
  await page.waitForTimeout(200);
  const up = await away(page);
  assert.ok(up > 300);
  await release(page);
  await page.getByRole('button', { name: 'Load earlier messages' }).waitFor();
  await page.waitForTimeout(300);
  assert.ok(await away(page) > 300, 'left where the person is');
  await page.getByRole('button', { name: 'Load earlier messages' }).click();
  await row(page, 'c1').waitFor({ state: 'attached' });
  assert.equal(new Set(await ids(page)).size, 130);
});

test('a link to a message opens as before: read first, then the message', async (t) => {
  const page = await open(t);
  await leaveAndChange(page);
  await hold(page);
  await page.evaluate(() => (window as any).__deftRouter.push('/chat?space=s1&message=a1'));
  await page.waitForFunction(() => (window as any).__heldReads.length === 1);
  assert.deepEqual(await ids(page), []);
  await release(page);
  await page.locator('[data-message-id="a1"] .message-highlight').waitFor();
});

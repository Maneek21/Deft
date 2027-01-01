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
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import ChatPage from '@/app/(app)/chat/page';
import { ChatContext } from '@/lib/chat-context';
import { api } from '@/lib/api';
import { keepOnlyChatDraftsFor } from '@/lib/chat-drafts';
import { clearSessionLocalData } from '@/lib/session-local-data';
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
  if (bare === '/api/scheduled-messages' && method === 'POST') return new Promise((resolve) => { w.__scheduled = resolve; });
  // A post waits for the test, which answers with w.__answer(status or 'offline', what the message is saved as).
  const post = /^\\/api\\/messages\\/(s\\d)$/.exec(bare);
  if (post && method === 'POST') {
    const body = w.__deftLastPost;
    return new Promise((resolve) => w.__posts.push({ room: post[1], body, key: w.__deftLastPostKey, answer: resolve }));
  }
  if (bare === '/api/upload' && method === 'POST') {
    const answer = { status: 201, body: { id: w.__nextFile, url: '/api/files/' + w.__nextFile, name: w.__nextFile === 'f1' ? 'plan.txt' : w.__nextFile + '.txt', type: 'text/plain', size: 12 } };
    return w.__holdUpload ? new Promise((resolve) => { w.__heldUpload = () => resolve(answer); }) : answer;
  }
  if (bare === '/api/documents/recent') return { body: { documents: [{ id: 'd1', title: 'Launch spec', icon: null }] } };
  if (bare === '/api/drives') return { body: { drives: [] } };
  if (bare.endsWith('/knowledge/sources')) return { body: { sources: w.__sources.filter((one) => full.split('?ids=')[1].split(',').includes(one.message_id)) } };
  const part = /^\\/api\\/spaces\\/(s\\d)\\/(members|pins|documents)$/.exec(bare);
  if (part) return { body: part[2] === 'documents' ? { linked_drive: null, can_link: false, shared: [], next_cursor: null } : [] };
  return undefined;
};
w.__posts = []; w.__sources = []; w.__nextFile = 'f1'; w.__signOut = clearSessionLocalData;
w.__signIn = () => keepOnlyChatDraftsFor({ orgId: 'org-1', userId: 'u-priya' }); // as the sign-in does once /me confirms the person
if (!location.search.includes('nodrafts')) w.__signIn();
// The list of names, and the key a message is sent again with, belong to a session that can be told apart.
const token = 'x.' + btoa(JSON.stringify({ id: 'u-priya', org_id: 'org-1', sid: 's' })) + '.x';
api.getAccessToken = () => token;
w.__saved = (at, id, extra = {}) => w.__message(id, w.__posts[at].room, { content: w.__posts[at].body.content, user_id: 'u-priya', user_name: 'Priya Shah', ...extra });
// A live event the page has drawn when this returns, so what the test does next cannot overtake it.
w.__drawn = (event, data) => flushSync(() => w.__deftDeliver(event, data));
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
  .map((space) => Object.defineProperty({ ...space, type: 'public' }, 'last_read_message_id', { get: () => w.__lastRead[space.id] ?? null }));
function Shell() {
  const [activeSpaceId, setActiveSpaceId] = useState(new URLSearchParams(location.search).get('space') || 's1');
  const [threadMessage, setThreadMessage] = useState(null);
  // Another page of the app, without the chat.
  const [away, setAway] = useState(false);
  w.__away = setAway;
  w.__select = (id) => { setActiveSpaceId(id); w.__deftRouter.push('/chat?space=' + id); };
  const chat = useMemo(() => ({
    spaces, activeSpaceId, setActiveSpaceId, syncActiveSpaceIdFromUrl: setActiveSpaceId, presence: none, threadMessage, setThreadMessage,
    unreadCounts: none, mentionCounts: none, markSpaceRead: noop, refreshSpaces: noop, orgMembers: [], openDmWith: async () => false,
    startHuddle: async () => {}, joinHuddleBySpace: async () => {}, huddleSpaceId: null, huddleBusy: false, huddleError: null,
    clearHuddleError: noop, activeHuddles: none }), [activeSpaceId, threadMessage]);
  return <ChatContext.Provider value={chat}><div className="h-dvh">{away ? <p>Another page</p> : <ChatPage />}</div></ChatContext.Provider>;
}
localStorage.setItem('deft-access-token', token);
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

const box = (page: any) => page.locator('.deft-editor');
const sending = (page: any) => page.locator('[data-sending]');
const send = async (page: any, words: string, nth = 1) => {
  await box(page).click();
  await page.keyboard.type(words);
  await page.keyboard.press('Enter');
  await page.waitForFunction((count: number) => (window as any).__posts.length === count, nth);
};
/** The server saves post `at` as `id` and answers it. */
const accept = (page: any, at: number, id: string, extra: object = {}) => page.evaluate(([i, mid, more]: [number, string, object]) => {
  const w = window as any;
  w.__posts[i].answer({ status: 201, body: { ...w.__saved(i, mid), ...more } });
}, [at, id, extra] as [number, string, object]);
/** The live event for post `at`, saved as `id`, on screen when this returns. */
const echo = (page: any, at: number, id: string) => page.evaluate(([i, mid]: [number, string]) => {
  const w = window as any;
  w.__drawn('message:new', w.__saved(i, mid));
}, [at, id] as [number, string]);
const texts = (page: any): Promise<string[]> => page.locator('[data-message-id] .message-content').evaluateAll((all: Element[]) => all.map((el) => el.textContent!.trim()));
/** Every list the page showed while the test ran, so a copy or a jump that lasted one frame is seen. */
const watchList = (page: any) => page.evaluate(() => {
  const w = window as any;
  w.__lists = [];
  const note = () => {
    const now = [...document.querySelectorAll('[data-message-id] .message-content')].map((el) => el.textContent!.trim()).join('|');
    if (w.__lists.at(-1) !== now) w.__lists.push(now);
  };
  note();
  new MutationObserver(note).observe(document.getElementById('root')!, { subtree: true, childList: true, characterData: true });
});
const lists = (page: any): Promise<string[]> => page.evaluate(() => (window as any).__lists);

test('my message shows at once, quietly, with nothing to do on it, and becomes the saved one in place', async (t) => {
  const page = await open(t);
  await watchList(page);
  await send(page, 'On my way');
  assert.deepEqual(await texts(page), ['Text a1', 'Text a2', 'On my way']);
  assert.equal((await box(page).innerText()).trim(), '', 'the box is empty');
  await sending(page).hover();
  assert.match(await sending(page).innerText(), /Sending/);
  assert.equal(await page.getByRole('status').filter({ hasText: 'Sending' }).count(), 1);
  assert.equal(await sending(page).getByRole('button', { name: /actions/i }).count(), 0);
  assert.equal(await sending(page).getByTitle('React', { exact: true }).count(), 0);
  await sending(page).evaluate((el: any) => { el.__same = true; });
  await accept(page, 0, 'm10');
  await row(page, 'm10').waitFor();
  assert.equal(await sending(page).count(), 0);
  assert.equal(await page.getByRole('status').filter({ hasText: 'Sending' }).count(), 0);
  assert.equal(await row(page, 'm10').evaluate((el: Element) => [...el.children].some((child: any) => child.__same)), true, 'the same row, not a new one');
  await echo(page, 0, 'm10');
  await page.waitForTimeout(100);
  assert.deepEqual(await lists(page), ['Text a1|Text a2', 'Text a1|Text a2|On my way'], 'one copy, one place, all along');
  await row(page, 'm10').hover();
  await row(page, 'm10').getByTitle('React', { exact: true }).waitFor();
});

test('the live event before the answer, with another message after it: no second copy and no jump', async (t) => {
  const page = await open(t);
  await watchList(page);
  await send(page, 'First');
  await echo(page, 0, 'm10');
  await deliver(page, 'a20', 's1');
  await row(page, 'a20').waitFor();
  await accept(page, 0, 'm10');
  await row(page, 'm10').waitFor();
  assert.deepEqual(await lists(page), ['Text a1|Text a2', 'Text a1|Text a2|First', 'Text a1|Text a2|First|Text a20']);
});

test('a catch-up that brings the saved message before the answer makes no second copy', async (t) => {
  const page = await open(t);
  await watchList(page);
  await send(page, 'Caught');
  await page.evaluate(() => { const w = window as any; w.__rooms.s1.push(w.__saved(0, 'm10'), w.__message('a20', 's1')); w.__deftDeliver('disconnect'); w.__deftDeliver('connect'); });
  await row(page, 'a20').waitFor();
  await accept(page, 0, 'm10');
  await row(page, 'm10').waitFor();
  assert.deepEqual((await lists(page)).at(-1), 'Text a1|Text a2|Caught|Text a20');
  assert.ok((await lists(page)).every((list) => list.split('Caught').length <= 2));
});

test('two quick messages keep their order', async (t) => {
  const page = await open(t);
  await send(page, 'One');
  await accept(page, 0, 'm10');
  await row(page, 'm10').waitFor();
  await send(page, 'Two', 2);
  await accept(page, 1, 'm11');
  await row(page, 'm11').waitFor();
  await echo(page, 1, 'm11');
  await echo(page, 0, 'm10');
  assert.deepEqual(await ids(page), ['a1', 'a2', 'm10', 'm11']);
});

for (const [status, words] of [
  ['offline', 'Deft could not be reached. Try again.'], [409, 'This room is archived'], [409, 'Use the reviewed private context turn'], [413, 'Message is too long'], [429, 'Too many requests'], [400, 'Invalid message'],
] as const) test(`not sent (${status}: ${words}): the row goes, the words are back, and sending again uses the same key`, async (t) => {
  const page = await open(t);
  await send(page, 'Keep me');
  await page.evaluate(([how, error]: [unknown, string]) => (window as any).__posts[0].answer(how === 'offline' ? 'network-error' : { status: how, body: { error, code: 'X' } }), [status, words] as [unknown, string]);
  await page.getByRole('alert').filter({ hasText: words }).waitFor();
  assert.deepEqual(await ids(page), ['a1', 'a2']);
  assert.equal((await box(page).innerText()).trim(), 'Keep me');
  await box(page).click();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => (window as any).__posts.length === 2);
  const keys = await page.evaluate(() => (window as any).__posts.map((post: any) => post.key));
  assert.ok(keys[0]);
  assert.equal(keys[0], keys[1]);
  await accept(page, 1, 'm10');
  await row(page, 'm10').waitFor();
  assert.deepEqual(await ids(page), ['a1', 'a2', 'm10']);
});

test('a quote and a file go with the message, and come back if it is not sent', async (t) => {
  const page = await open(t);
  await row(page, 'a1').hover();
  await row(page, 'a1').getByRole('button', { name: 'More message actions' }).click();
  await page.getByRole('menuitem', { name: 'Quote' }).click();
  await page.locator('input[type=file]').first().setInputFiles({ name: 'plan.txt', mimeType: 'text/plain', buffer: Buffer.from('a plan here') });
  await page.getByText('plan.txt').waitFor();
  await send(page, 'See this');
  assert.equal(await sending(page).getByText('plan.txt').count(), 1);
  assert.match(await sending(page).innerText(), /Text a1/);
  assert.equal(await page.getByText('plan.txt').count(), 1, 'in the row only');
  assert.equal(await page.getByRole('button', { name: 'Remove quote' }).count(), 0);
  await page.evaluate(() => (window as any).__posts[0].answer({ status: 429, body: { error: 'Too many requests', code: 'X' } }));
  await page.getByRole('button', { name: 'Remove quote' }).waitFor();
  assert.equal(await page.getByText('plan.txt').count(), 1, 'in the box again');
  assert.deepEqual(await ids(page), ['a1', 'a2']);
  await box(page).click();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => (window as any).__posts.length === 2);
  assert.deepEqual(await page.evaluate(() => { const [a, b] = (window as any).__posts; return [a.key === b.key, b.body.file_ids]; }), [true, ['f1']]);
  await accept(page, 1, 'm10', { file_ids: ['f1'], files: [{ id: 'f1', url: '/api/files/f1', name: 'plan.txt', type: 'text/plain', size: 12 }] });
  await row(page, 'm10').getByText('plan.txt').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Remove quote' }).count(), 0);
  assert.equal(await page.getByText('plan.txt').count(), 1);
});

test('leaving the room while sending: the row stays with its room, and is there on return', async (t) => {
  const page = await open(t);
  await send(page, 'Left behind');
  await leaveAndChange(page);
  assert.deepEqual(await ids(page), ['b1']);
  await select(page, 's1');
  await sending(page).waitFor();
  assert.deepEqual(await texts(page), ['Text a1', 'Text a2', 'Left behind']);
  await settled(page);
  await accept(page, 0, 'm10');
  await row(page, 'm10').waitFor();
  assert.deepEqual(await texts(page), ['Text a1', 'Text a2', 'Left behind']);
});

test('answered after leaving: the other room shows nothing of it', async (t) => {
  const page = await open(t);
  await send(page, 'Left behind');
  await leaveAndChange(page);
  await accept(page, 0, 'm10');
  await settled(page);
  assert.deepEqual(await ids(page), ['b1']);
});

test('edit last message does not take the one being sent', async (t) => {
  const page = await open(t);
  await send(page, 'Mine before');
  await accept(page, 0, 'm10');
  await row(page, 'm10').waitFor();
  await send(page, 'Mine now', 2);
  await page.evaluate(() => (window as any).__posts[1].answer({ status: 429, body: { error: 'Too many requests', code: 'X' } }));
  await page.getByRole('alert').filter({ hasText: 'Too many requests' }).waitFor();
  await box(page).click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  await page.keyboard.press('ArrowUp');
  await row(page, 'm10').getByText('Editing').waitFor();
});

test('what the answer says about agents still appears', async (t) => {
  const page = await open(t);
  await send(page, 'Hello agent');
  await accept(page, 0, 'm10', { agent_access_notice: 'Flint does not take messages from you.', agents_not_in_room: [{ user_id: 'u-reed', message: 'Reed is not in this room.', can_add: true }] });
  await page.getByText('Flint does not take messages from you.').waitFor();
  await page.getByText('Reed is not in this room.').waitFor();
  await page.getByRole('button', { name: 'Add to room' }).waitFor();
});

test('the first message of an empty room replaces its opening words at once', async (t) => {
  const page = await open(t);
  await select(page, 's3');
  await page.getByText('This is the start of #quiet').waitFor();
  await send(page, 'Hello');
  assert.equal(await page.getByText('This is the start of #quiet').count(), 0);
  await accept(page, 0, 'm10');
  await row(page, 'm10').waitFor();
});

test('a page removed while the person was in another room leaves no dot on return', async (t) => {
  const page = await open(t);
  await page.evaluate(() => { const w = window as any; w.__sources = [{ message_id: 'a1', page_id: 'p1', slug: 'plan', title: 'Plan' }]; w.__deftDeliver('knowledge:created', { id: 'p1', space_id: 's1', source_message_id: 'a1' }); });
  const dot = row(page, 'a1').locator('[data-knowledge-dot]').first();
  await dot.waitFor({ state: 'attached' });
  await leaveAndChange(page);
  await page.evaluate(() => { (window as any).__sources = []; });
  await select(page, 's1');
  await row(page, 'a1').waitFor();
  await settled(page);
  assert.equal(await dot.count(), 0);
});

const quoteRow = async (page: any, id: string) => {
  await row(page, id).hover();
  await row(page, id).getByRole('button', { name: 'More message actions' }).click();
  await page.getByRole('menuitem', { name: 'Quote' }).click();
};
const boxQuote = (page: any) => page.getByRole('button', { name: 'Remove quote' }).locator('xpath=..');
const attachFile = (page: any) => page.locator('input[type=file]').first().setInputFiles({ name: 'plan.txt', mimeType: 'text/plain', buffer: Buffer.from('a plan here') });
const attachDocument = async (page: any) => {
  await page.getByRole('button', { name: 'Open compose actions' }).click();
  await page.getByRole('button', { name: 'Attach document' }).click();
  await page.getByRole('dialog').getByText('Launch spec').click();
  await page.getByRole('dialog').getByRole('button', { name: /^Attach/ }).click();
  await page.getByRole('dialog').waitFor({ state: 'detached' });
};
/** Writes and sends a message with a mention, a quote, a file and a document. */
const sendFull = async (page: any) => {
  await quoteRow(page, 'a1');
  await attachFile(page);
  await page.getByText('plan.txt').waitFor();
  await attachDocument(page);
  await box(page).click();
  await page.keyboard.type('See this @Ra');
  await page.locator('[data-dock-popup]').getByText('Rahul Mehta').click();
  await box(page).locator('[data-mention-name="Rahul Mehta"]').waitFor();
  await page.keyboard.type('please');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => (window as any).__posts.length === 1);
};
const fail = (page: any, at: number, how: unknown = { status: 429, body: { error: 'Too many requests', code: 'X' } }) =>
  page.evaluate(([i, answer]: [number, unknown]) => (window as any).__posts[i].answer(answer), [at, how] as [number, unknown]);
/** The box has everything `sendFull` sent, once, and Send sends the same again. */
const allBack = async (page: any) => {
  await page.getByRole('alert').filter({ hasText: 'Too many requests' }).waitFor();
  assert.match((await box(page).innerText()).replace(/\s+/g, ' ').trim(), /^See this @Rahul Mehta please$/);
  assert.equal(await box(page).locator('[data-mention-name="Rahul Mehta"]').count(), 1);
  assert.match(await boxQuote(page).innerText(), /Text a1/);
  assert.equal(await page.getByText('plan.txt').count(), 1);
  assert.equal(await page.getByText('Launch spec').count(), 1);
  assert.deepEqual(await ids(page), ['a1', 'a2']);
  await box(page).click();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => (window as any).__posts.length === 2);
  const [first, again] = await page.evaluate(() => (window as any).__posts.map(({ room, body, key }: any) => ({ room, body, key })));
  assert.deepEqual(again, first);
  assert.deepEqual([first.room, first.body.file_ids, first.body.document_ids], ['s1', ['f1'], ['d1']]);
  assert.match(first.body.content, /<@u-rahul\|Rahul Mehta>/);
};
const emptyBox = async (page: any) => {
  assert.equal((await box(page).innerText()).trim(), '');
  assert.equal(await page.getByRole('button', { name: 'Remove quote' }).count(), 0);
  assert.equal(await page.getByText('plan.txt').count(), 0);
  assert.equal(await page.getByText('Launch spec').count(), 0);
  assert.equal(await page.getByRole('alert').count(), 0);
};

test('not sent: the mention and the document are back too', async (t) => {
  const page = await open(t);
  await sendFull(page);
  assert.equal(await box(page).locator('[data-mention-name]').count(), 0);
  await fail(page, 0);
  await allBack(page);
});

test('back in a room whose message is still being sent: its box is free, and has everything again, before what is newer, if that fails', async (t) => {
  const page = await open(t);
  await sendFull(page);
  await leaveAndChange(page);
  await emptyBox(page);
  await select(page, 's1');
  await sending(page).waitFor();
  assert.equal(await box(page).getAttribute('contenteditable'), 'true');
  assert.equal((await box(page).innerText()).trim(), '');
  await fail(page, 0);
  await allBack(page);
});

for (const [name, at] of [['', '/chat?space=s1'], [', without kept drafts', '/chat?space=s1&nodrafts']]) test(`not sent while another room is open: that room gets none of it, its own has everything and the reason on return${name}`, async (t) => {
  const page = await open(t, at);
  await sendFull(page);
  await leaveAndChange(page);
  await fail(page, 0);
  await page.waitForTimeout(100);
  await emptyBox(page);
  assert.equal(await box(page).getAttribute('contenteditable'), 'true');
  await select(page, 's1');
  await row(page, 'a1').waitFor();
  await allBack(page);
});

test('not sent while another page of the app is open: everything is there on return', async (t) => {
  const page = await open(t);
  await sendFull(page);
  await page.evaluate(() => (window as any).__away(true));
  await page.getByText('Another page').waitFor();
  await fail(page, 0);
  await page.waitForTimeout(100);
  await page.evaluate(() => (window as any).__away(false));
  await row(page, 'a1').waitFor();
  await allBack(page);
});

test('accepted after another page and back: the message shows without a live event, and the box is free', async (t) => {
  const page = await open(t);
  await send(page, 'Still here');
  await page.evaluate(() => (window as any).__away(true));
  await page.getByText('Another page').waitFor();
  await page.evaluate(() => (window as any).__away(false));
  await sending(page).waitFor();
  assert.equal(await box(page).getAttribute('contenteditable'), 'true');
  await settled(page);
  await accept(page, 0, 'm10');
  await row(page, 'm10').waitFor();
  assert.deepEqual(await texts(page), ['Text a1', 'Text a2', 'Still here']);
  await emptyBox(page);
});

test('a file whose upload ends after its room was left goes to that room', async (t) => {
  const page = await open(t);
  await page.evaluate(() => { (window as any).__holdUpload = true; });
  await attachFile(page);
  await page.waitForFunction(() => (window as any).__heldUpload);
  await leaveAndChange(page);
  await page.evaluate(() => (window as any).__heldUpload());
  await page.waitForTimeout(150);
  assert.equal(await page.getByText('plan.txt').count(), 0);
  await select(page, 's1');
  await page.getByText('plan.txt').waitFor();
});

const schedule = async (page: any) => {
  await attachFile(page);
  await page.getByText('plan.txt').waitFor();
  await box(page).click();
  await page.keyboard.type('For later');
  await page.getByTitle('Schedule send').click();
  await page.getByRole('button', { name: 'In 1 hour' }).click();
  await page.waitForFunction(() => (window as any).__scheduled);
  await leaveAndChange(page);
};

test('a message scheduled after its room was left takes its file along', async (t) => {
  const page = await open(t);
  await schedule(page);
  await page.evaluate(() => (window as any).__scheduled({ status: 201, body: {} }));
  await page.waitForTimeout(100);
  await select(page, 's1');
  await row(page, 'a1').waitFor();
  await emptyBox(page);
});

test('a message not scheduled comes back above what was written in its room meanwhile', async (t) => {
  const page = await open(t);
  await schedule(page);
  await select(page, 's1');
  await box(page).click();
  await page.keyboard.type('Written since');
  await page.evaluate(() => (window as any).__scheduled({ status: 429, body: { error: 'Too many requests', code: 'X' } }));
  await page.getByRole('alert').filter({ hasText: 'Too many requests' }).waitFor();
  assert.deepEqual((await box(page).innerText()).split(/\n+/), ['For later', 'Written since']);
  assert.equal(await page.getByText('plan.txt').count(), 1);
});

test('a quote chosen while a quoted message is being sent does not take the place of the first when that fails', async (t) => {
  const page = await open(t);
  await quoteRow(page, 'a1');
  await send(page, 'About the first');
  await quoteRow(page, 'a2');
  assert.match(await boxQuote(page).innerText(), /Text a2/);
  await fail(page, 0);
  await page.getByRole('alert').filter({ hasText: 'Too many requests' }).waitFor();
  assert.match(await boxQuote(page).innerText(), /Text a1/);
  await box(page).click();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => (window as any).__posts.length === 2);
  const posts = await page.evaluate(() => (window as any).__posts.map((post: any) => [post.key, post.body.content]));
  assert.deepEqual(posts[1], posts[0]);
  await accept(page, 1, 'm10');
  await row(page, 'm10').waitFor();
  assert.match(await boxQuote(page).innerText(), /Text a2/, 'the second is next');
});

test('my message from another tab shows while one is being sent here', async (t) => {
  const page = await open(t);
  await send(page, 'From here');
  await page.evaluate(() => { const w = window as any; w.__deftDeliver('message:new', w.__message('a15', 's1', { user_id: 'u-priya', user_name: 'Priya Shah', content: 'From my phone' })); });
  await row(page, 'a15').waitFor({ timeout: 2000 });
  assert.deepEqual((await texts(page)).sort(), ['From here', 'From my phone', 'Text a1', 'Text a2']);
  await echo(page, 0, 'm16');
  await accept(page, 0, 'm16');
  await row(page, 'm16').waitFor();
  assert.deepEqual(await texts(page), ['Text a1', 'Text a2', 'From my phone', 'From here']);
});

const mark = (page: any, id: string) => row(page, id).evaluate((el: any) => { el.__same = true; });
const marked = (page: any, id: string) => row(page, id).evaluate((el: any) => el.__same === true);

test('sent again after its answer was lost: never twice, and the row on screen stays the same one', async (t) => {
  const page = await open(t);
  await watchList(page);
  await send(page, 'Once only');
  await page.locator('[data-message-id^="sending:"]').evaluate((el: any) => { el.__same = true; });
  await echo(page, 0, 'm10');
  await fail(page, 0, 'network-error');
  await page.getByRole('alert').waitFor();
  assert.equal(await marked(page, 'm10'), true, 'the saved message goes on in the row');
  await box(page).click();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => (window as any).__posts.length === 2);
  assert.equal(await marked(page, 'm10'), true, 'while it is sent again');
  await accept(page, 1, 'm10');
  await page.locator('.deft-editor[contenteditable="true"]').waitFor();
  assert.equal(await marked(page, 'm10'), true, 'and after');
  assert.deepEqual(await lists(page), ['Text a1|Text a2', 'Text a1|Text a2|Once only']);
  assert.equal(await page.evaluate(() => { const [a, b] = (window as any).__posts; return a.key === b.key; }), true);
});

test('a row that stood for the same words from another tab keeps its place and key when the answer names a later one', async (t) => {
  const page = await open(t);
  await send(page, 'Same');
  await page.locator('[data-message-id^="sending:"]').evaluate((el: any) => { el.__same = true; });
  await echo(page, 0, 'm10');
  await echo(page, 0, 'm11');
  await row(page, 'm11').waitFor();
  await mark(page, 'm11');
  await accept(page, 0, 'm11');
  await row(page, 'm10').waitFor();
  assert.deepEqual(await ids(page), ['a1', 'a2', 'm10', 'm11']);
  assert.deepEqual([await marked(page, 'm10'), await marked(page, 'm11')], [true, true]);
});

const sendLink = async (page: any) => {
  await box(page).click();
  await page.keyboard.type('Read https://example.com/plan now');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => (window as any).__posts.length === 1);
};

test('the keyboard in a sending row stays there when it is saved, with the message\'s tools', async (t) => {
  const page = await open(t);
  await sendLink(page);
  await page.mouse.move(5, 5);
  await page.keyboard.press('Tab');
  await sending(page).locator('a').focus();
  assert.equal(await sending(page).locator('a').evaluate((el: Element) => el.matches(':focus-visible')), true);
  await accept(page, 0, 'm10');
  await row(page, 'm10').getByRole('toolbar', { name: 'Message actions' }).waitFor({ timeout: 2000 });
  assert.equal(await row(page, 'm10').locator('a').first().evaluate((el: Element) => el === document.activeElement), true);
});

test('the pointer over a sending row brings the tools when it is saved, without moving', async (t) => {
  const page = await open(t);
  await send(page, 'Under the pointer');
  // As the pointer entering does, with no pointer there that a change of the page would move again.
  await page.mouse.move(5, 5);
  await sending(page).dispatchEvent('mouseover');
  await accept(page, 0, 'm10');
  await row(page, 'm10').getByRole('toolbar', { name: 'Message actions' }).waitFor({ timeout: 2000 });
});

/** Writes `words` and presses Enter, without waiting for a post. */
const press = async (page: any, words: string) => {
  await box(page).click();
  await page.keyboard.type(words);
  await page.keyboard.press('Enter');
};
const posted = (page: any): Promise<string[]> => page.evaluate(() => (window as any).__posts.map((post: any) => `${post.room} ${new DOMParser().parseFromString(post.body.content, 'text/html').body.textContent}`));
const posts = (page: any, count: number) => page.waitForFunction((n: number) => (window as any).__posts.length >= n, count);
/** Longer than a post that did not wait would take. */
const quiet = (page: any) => page.waitForTimeout(150);
const lines = async (page: any) => (await box(page).innerText()).trim().split(/\n+/);
const inBox = (page: any) => box(page).evaluate((el: Element) => el === document.activeElement);
const backAgain = async (page: any) => {
  await leaveAndChange(page);
  await select(page, 's1');
  await row(page, 'a1').waitFor();
};

test('two messages sent fast one after the other: both arrive once, in order, and the box can be typed in all along', async (t) => {
  const page = await open(t);
  await watchList(page);
  await press(page, 'One');
  await page.keyboard.type('Two');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Three');
  assert.deepEqual([await texts(page), await posted(page)], [['Text a1', 'Text a2', 'One', 'Two'], ['s1 One']]);
  await sending(page).nth(1).evaluate((el: any) => { el.__same = true; });
  await echo(page, 0, 'm10');
  await accept(page, 0, 'm10');
  await posts(page, 2);
  await sending(page).waitFor();
  assert.equal(await sending(page).evaluate((el: any) => el.__same), true, 'the row it waited in');
  await page.keyboard.type(' more');
  await accept(page, 1, 'm11');
  await echo(page, 1, 'm11');
  await row(page, 'm11').waitFor();
  assert.deepEqual(await ids(page), ['a1', 'a2', 'm10', 'm11']);
  assert.deepEqual(await posted(page), ['s1 One', 's1 Two']);
  assert.deepEqual(await lists(page), ['Text a1|Text a2', 'Text a1|Text a2|One', 'Text a1|Text a2|One|Two']);
  assert.deepEqual([await lines(page), await inBox(page)], [['Three more'], true]);
});

test('sent from the room\'s next box while one is still on its way: shown at once, and posted after it', async (t) => {
  const page = await open(t);
  await send(page, 'One');
  await backAgain(page);
  await sending(page).waitFor();
  await watchList(page);
  await press(page, 'Two');
  await sending(page).nth(1).waitFor();
  await quiet(page);
  assert.deepEqual([await texts(page), await posted(page)], [['Text a1', 'Text a2', 'One', 'Two'], ['s1 One']]);
  await accept(page, 0, 'm10');
  await posts(page, 2);
  await accept(page, 1, 'm11');
  await row(page, 'm11').waitFor();
  assert.deepEqual(await posted(page), ['s1 One', 's1 Two']);
  assert.deepEqual(await ids(page), ['a1', 'a2', 'm10', 'm11']);
  assert.deepEqual(await lists(page), ['Text a1|Text a2|One', 'Text a1|Text a2|One|Two']);
});

test('one that waited in a box that was closed still goes before what the next box sends', async (t) => {
  const page = await open(t);
  await send(page, 'One');
  await press(page, 'Two');
  await backAgain(page);
  await sending(page).nth(1).waitFor();
  await press(page, 'Three');
  await quiet(page);
  assert.deepEqual([await texts(page), await posted(page)], [['Text a1', 'Text a2', 'One', 'Two', 'Three'], ['s1 One']]);
  await watchList(page);
  await accept(page, 0, 'm10');
  await posts(page, 2);
  await quiet(page);
  assert.deepEqual(await posted(page), ['s1 One', 's1 Two']);
  assert.deepEqual(await texts(page), ['Text a1', 'Text a2', 'One', 'Two', 'Three']);
  await accept(page, 1, 'm11');
  await posts(page, 3);
  await accept(page, 2, 'm12');
  await row(page, 'm12').waitFor();
  assert.deepEqual(await posted(page), ['s1 One', 's1 Two', 's1 Three']);
  assert.deepEqual(await ids(page), ['a1', 'a2', 'm10', 'm11', 'm12']);
  assert.deepEqual(await lists(page), ['Text a1|Text a2|One|Two|Three'], 'nothing moved');
});

test('not sent, with another waiting in the same box: both leave the list and come back, in order, and neither goes', async (t) => {
  const page = await open(t);
  await press(page, 'One');
  await quoteRow(page, 'a1');
  await press(page, 'Two');
  await page.keyboard.type('Newer');
  await sending(page).nth(1).waitFor();
  await fail(page, 0);
  await page.getByRole('alert').filter({ hasText: 'Too many requests' }).waitFor();
  await quiet(page);
  assert.deepEqual([await ids(page), await lines(page), await posted(page)], [['a1', 'a2'], ['One', 'Two', 'Newer'], ['s1 One']]);
  assert.match(await boxQuote(page).innerText(), /Text a1/);
});

/** Attaches a file that the server names `id`. */
const attachNamed = async (page: any, id: string) => {
  await page.evaluate((next: string) => { (window as any).__nextFile = next; }, id);
  await attachFile(page);
  await page.getByText(`${id}.txt`).waitFor();
};
/** The files beside the box, in order. */
const boxFiles = (page: any): Promise<string[]> => page.getByRole('button', { name: /^Remove .*\.txt/ }).evaluateAll((all: Element[]) => all.map((el) => /Remove (?:file |attachment )?(\w+)\.txt/.exec(el.getAttribute('aria-label') ?? '')?.[1]));
const postedWith = (page: any) => page.evaluate(() => (window as any).__posts.map((post: any) => [new DOMParser().parseFromString(post.body.content, 'text/html').body.textContent, post.body.file_ids, post.body.document_ids ?? []]));
const failure = (page: any, words = 'Too many requests') => page.getByRole('alert').filter({ hasText: words }).waitFor();

test('a waiting message has what was beside the box when Send was pressed: what is added after it is the next one\'s', async (t) => {
  const page = await open(t);
  await press(page, 'One');
  await attachNamed(page, 'f2');
  await press(page, 'Two');
  assert.deepEqual(await boxFiles(page), [], 'it left the box at once');
  assert.equal(await sending(page).nth(1).getByText('f2.txt').count(), 1, 'and is in the row that waits');
  await attachNamed(page, 'f3');
  await attachDocument(page);
  await quoteRow(page, 'a1');
  await accept(page, 0, 'm10');
  await posts(page, 2);
  assert.deepEqual((await postedWith(page))[1], ['Two', ['f2'], []]);
  assert.deepEqual(await boxFiles(page), ['f3']);
  assert.match(await boxQuote(page).innerText(), /Text a1/);
  assert.equal(await page.getByText('Launch spec').count(), 1);
});

test('a quote sent with a waiting message is out of the box, also after the room was left and opened again', async (t) => {
  const page = await open(t);
  await press(page, 'One');
  await quoteRow(page, 'a1');
  await press(page, 'Two');
  await backAgain(page);
  await sending(page).nth(1).waitFor();
  await emptyBox(page);
  await quoteRow(page, 'a2');
  await page.getByRole('button', { name: 'Remove quote' }).click();
  await accept(page, 0, 'm10');
  await posts(page, 2);
  const content = await page.evaluate(() => (window as any).__posts[1].body.content);
  assert.match(content, /Text a1/);
  assert.doesNotMatch(content, /Text a2/);
});

test('not sent: what went with it and with those that waited is back in the order it was sent, before what is newer', async (t) => {
  const page = await open(t);
  await quoteRow(page, 'a1');
  await attachNamed(page, 'f2');
  await press(page, 'One');
  await quoteRow(page, 'a2');
  await attachNamed(page, 'f3');
  await press(page, 'Two');
  await attachNamed(page, 'f4');
  await box(page).click();
  await page.keyboard.type('Newer');
  await fail(page, 0);
  await failure(page);
  await quiet(page);
  assert.deepEqual([await lines(page), await boxFiles(page), await ids(page)], [['One', 'Two', 'Newer'], ['f2', 'f3', 'f4'], ['a1', 'a2']]);
  assert.match(await boxQuote(page).innerText(), /Text a1/);
});

test('a waiting message goes to its room with its own file after the room was left, and a file added later stays in the box', async (t) => {
  const page = await open(t);
  await send(page, 'One');
  await attachNamed(page, 'f2');
  await press(page, 'Two');
  await attachNamed(page, 'f3');
  await leaveAndChange(page);
  await accept(page, 0, 'm10');
  await posts(page, 2);
  assert.deepEqual([await posted(page), (await postedWith(page))[1]], [['s1 One', 's1 Two'], ['Two', ['f2'], []]]);
  assert.deepEqual([await ids(page), await boxFiles(page)], [['b1'], []]);
  await select(page, 's1');
  await row(page, 'a1').waitFor();
  assert.deepEqual([await lines(page), await boxFiles(page)], [[''], ['f3']]);
});

for (const [name, words, refuse] of [['over the limit of a kept draft', 'x'.repeat(40_000), false], ['with a storage that refuses', '', true]] as const) test(`not sent while its box was closed, ${name}: the text and the kept draft are both there, on every visit`, async (t) => {
  const page = await open(t);
  if (refuse) await page.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException('Full', 'QuotaExceededError'); }; });
  const write = (text: string) => box(page).evaluate((el: any, all: string) => { el.editor.commands.insertContent(all); }, text + words);
  await write('One');
  await box(page).press('Enter');
  await posts(page, 1);
  await write('Newer');
  await leaveAndChange(page);
  await fail(page, 0);
  await quiet(page);
  for (const visit of [1, 2]) {
    await select(page, 's1');
    await row(page, 'a1').waitFor();
    if (visit === 1) await failure(page);
    assert.deepEqual((await lines(page)).map((line: string) => [line.replace(/x+$/, ''), line.length]), [['One', 3 + words.length], ['Newer', 5 + words.length]]);
    await leaveAndChange(page);
  }
  await page.evaluate(() => (window as any).__signOut());
  await select(page, 's1');
  await row(page, 'a1').waitFor();
  assert.deepEqual(await lines(page), [''], 'for the session only');
});

for (const how of ['cleared', 'written over', 'sent again', 'left in a closed box'] as const) test(`one that failed was ${how}, and then the next fails: it stands before what is newer`, async (t) => {
  const page = await open(t);
  await send(page, 'One');
  await backAgain(page);
  await press(page, 'Two');
  await fail(page, 0);
  await failure(page);
  await posts(page, 2);
  if (how !== 'left in a closed box') {
    await box(page).click();
    if (how !== 'sent again') await page.keyboard.press('Control+A');
    if (how === 'cleared') await page.keyboard.press('Delete');
    if (how === 'sent again') await page.keyboard.press('Enter');
    await page.keyboard.type('Newer');
  } else {
    await box(page).click();
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.press('Shift+Enter');
    await box(page).evaluate((el: any) => { el.editor.commands.insertContentAt(el.editor.state.doc.content.size, '<p>Newer</p>'); });
    await leaveAndChange(page);
  }
  await fail(page, 1, { status: 413, body: { error: 'Message is too long', code: 'X' } });
  await quiet(page);
  if (how === 'left in a closed box') await select(page, 's1');
  await failure(page, 'Message is too long');
  assert.deepEqual(await lines(page), how === 'sent again' ? ['Two', 'One', 'Newer'] : how === 'left in a closed box' ? ['One', 'Two', 'Newer'] : ['Two', 'Newer']);
});

test('two failed: each sent again unchanged keeps its own key', async (t) => {
  const page = await open(t);
  await send(page, 'One');
  await backAgain(page);
  await press(page, 'Two');
  await fail(page, 0, 'network-error');
  await posts(page, 2);
  await fail(page, 1, 'network-error');
  await page.waitForFunction(() => document.querySelectorAll('[data-sending]').length === 0);
  await box(page).click();
  await page.keyboard.press('Control+A');
  await page.keyboard.type('One');
  await page.keyboard.press('Enter');
  await posts(page, 3);
  await accept(page, 2, 'm10');
  await row(page, 'm10').waitFor();
  await send(page, 'Two', 4);
  assert.deepEqual(await posted(page), ['s1 One', 's1 Two', 's1 One', 's1 Two']);
  const keys = await page.evaluate(() => (window as any).__posts.map((post: any) => post.key));
  assert.deepEqual(keys.slice(2), keys.slice(0, 2));
  assert.notEqual(keys[0], keys[1]);
});

test('a message that fails in the moment its room is left: its text and the reason are there on return', async (t) => {
  const page = await open(t);
  await send(page, 'One');
  await page.keyboard.type('Newer');
  await page.evaluate(() => {
    const w = window as any;
    w.__posts[0].answer({ status: 429, body: { error: 'Too many requests', code: 'X' } });
    w.__select('s2');
  });
  await row(page, 'b1').waitFor();
  await quiet(page);
  await emptyBox(page);
  await select(page, 's1');
  await failure(page);
  assert.deepEqual(await lines(page), ['One', 'Newer']);
});

for (const answered of [true, false]) test(`the same words sent twice, and the room left before the first was saved: it is not shown as the second (${answered ? 'answered meanwhile' : 'seen before its answer'})`, async (t) => {
  const page = await open(t);
  await send(page, 'Ok');
  await press(page, 'Ok');
  await leaveAndChange(page);
  await page.evaluate(() => { const w = window as any; w.__rooms.s1.push(w.__saved(0, 'm10', { created_at: new Date().toISOString() })); });
  if (answered) { await accept(page, 0, 'm10'); await posts(page, 2); }
  await select(page, 's1');
  await settled(page);
  if (!answered) { await accept(page, 0, 'm10'); await posts(page, 2); }
  await row(page, 'm10').waitFor();
  assert.deepEqual([await texts(page), await sending(page).count()], [['Text a1', 'Text a2', 'Ok', 'Ok'], 1]);
  assert.equal(await row(page, 'm10').locator('[data-sending]').count(), 0);
  assert.equal((await ids(page))[2], 'm10');
  await accept(page, 1, 'm11');
  await row(page, 'm11').waitFor();
  assert.deepEqual(await ids(page), ['a1', 'a2', 'm10', 'm11']);
});

test('a post that is never answered ends after a minute: its text is back, the room goes on, and sent again it keeps its key', async (t) => {
  const page = await open(t);
  await page.clock.install();
  await send(page, 'One');
  await backAgain(page);
  await press(page, 'Two');
  await page.clock.fastForward(55_000);
  await quiet(page);
  assert.deepEqual(await posted(page), ['s1 One']);
  await page.clock.fastForward(6_000);
  await failure(page, 'The server did not answer.');
  await posts(page, 2);
  assert.deepEqual([await lines(page), await posted(page)], [['One'], ['s1 One', 's1 Two']]);
  await accept(page, 1, 'm11');
  await row(page, 'm11').waitFor();
  await box(page).press('Enter');
  await posts(page, 3);
  assert.equal(await page.evaluate(() => (window as any).__posts[2].key === (window as any).__posts[0].key), true);
});

for (const leave of [true, false]) test(`the same person signed in again: what the last session was sending puts nothing in the box (${leave ? 'opened since' : 'open all along'})`, async (t) => {
  const page = await open(t);
  await attachNamed(page, 'f2');
  await send(page, 'One');
  if (leave) await leaveAndChange(page);
  await page.evaluate(() => { (window as any).__signOut(); (window as any).__signIn(); });
  if (leave) await select(page, 's1');
  await row(page, 'a1').waitFor();
  await fail(page, 0);
  await quiet(page);
  await emptyBox(page);
  assert.deepEqual(await boxFiles(page), []);
  await backAgain(page);
  await emptyBox(page);
});

test('the first is not sent: its text comes back before anything newer, with the reason, and the second still goes', async (t) => {
  const page = await open(t);
  await send(page, 'One');
  await backAgain(page);
  await press(page, 'Two');
  await page.keyboard.type('Newer');
  await fail(page, 0);
  await page.getByRole('alert').filter({ hasText: 'Too many requests' }).waitFor();
  assert.deepEqual(await lines(page), ['One', 'Newer']);
  await posts(page, 2);
  assert.deepEqual(await texts(page), ['Text a1', 'Text a2', 'Two']);
  await accept(page, 1, 'm11');
  await row(page, 'm11').waitFor();
  assert.deepEqual([await posted(page), await lines(page)], [['s1 One', 's1 Two'], ['One', 'Newer']]);
});

for (const open2 of [true, false]) test(`neither is sent: both come back in the order they were written (${open2 ? 'the box is open' : 'every box was closed'})`, async (t) => {
  const page = await open(t);
  await send(page, 'One');
  await backAgain(page);
  await press(page, 'Two');
  await page.keyboard.type('Newer');
  if (!open2) await leaveAndChange(page);
  await fail(page, 0);
  await posts(page, 2);
  await fail(page, 1, { status: 413, body: { error: 'Message is too long', code: 'X' } });
  await quiet(page);
  if (!open2) await select(page, 's1');
  await page.getByRole('alert').filter({ hasText: 'Message is too long' }).waitFor();
  assert.deepEqual(await lines(page), ['One', 'Two', 'Newer']);
  await page.waitForTimeout(350); // long enough to be seen
  await page.keyboard.press('Escape');
  await backAgain(page);
  assert.equal(await page.getByRole('alert').count(), 0, 'the reason is said once');
  assert.deepEqual(await lines(page), ['One', 'Two', 'Newer']);
});

test('files alone, not sent while another room was open: they are back, and so is the reason', async (t) => {
  const page = await open(t);
  await attachFile(page);
  await page.getByText('plan.txt').waitFor();
  await box(page).click();
  await page.keyboard.press('Enter');
  await posts(page, 1);
  await leaveAndChange(page);
  await fail(page, 0);
  await quiet(page);
  assert.equal(await page.getByRole('alert').count(), 0);
  await select(page, 's1');
  await page.getByRole('alert').filter({ hasText: 'Too many requests' }).waitFor();
  await page.getByText('plan.txt').waitFor();
});

test('the reason a message was not sent is gone once the session ends', async (t) => {
  const page = await open(t);
  await send(page, 'One');
  await leaveAndChange(page);
  await fail(page, 0);
  await quiet(page);
  await page.evaluate(() => (window as any).__signOut());
  await select(page, 's1');
  await row(page, 'a1').waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.deepEqual(await lines(page), ['']);
});

test('a message waiting for another box\'s is not posted once the session has ended', async (t) => {
  const page = await open(t);
  await send(page, 'One');
  await backAgain(page);
  await press(page, 'Two');
  await sending(page).nth(1).waitFor();
  await page.evaluate(() => (window as any).__signOut());
  await accept(page, 0, 'm10');
  await quiet(page);
  assert.deepEqual(await posted(page), ['s1 One']);
});

test('a message waiting for another box\'s is kept for the next page until it is answered, and never in the draft', async (t) => {
  const page = await open(t);
  const stored = (start: string): Promise<string[]> => page.evaluate((from: string) => Object.keys(sessionStorage).filter((key) => key.startsWith(from)).map((key) => sessionStorage.getItem(key)!), start);
  const onTheirWay = async () => (await stored('deft-chat-send')).map((one) => JSON.parse(one)).sort((x, y) => x.n - y.n)
    .map((one) => [one.post.content.split(/<[^>]+>/).join(''), one.failed ?? false]);
  const both = [['One', false], ['Two', false]];
  await send(page, 'One');
  await backAgain(page);
  await press(page, 'Two');
  await quiet(page);
  assert.deepEqual([await onTheirWay(), await stored('deft-chat-draft')], [both, []]);
  // Its box is closed too, and the page is left and comes back.
  await backAgain(page);
  assert.deepEqual([await lines(page), await onTheirWay(), await stored('deft-chat-draft')], [[''], both, []]);
  await leaveAndChange(page);
  await page.evaluate(() => { for (const event of ['pagehide', 'pageshow']) window.dispatchEvent(new Event(event)); });
  assert.deepEqual([await onTheirWay(), await stored('deft-chat-draft')], [both, []]);
  await accept(page, 0, 'm10');
  await posts(page, 2);
  assert.deepEqual([await posted(page), await onTheirWay()], [['s1 One', 's1 Two'], [['Two', false]]]);
  await accept(page, 1, 'm11');
  await quiet(page);
  assert.deepEqual(await onTheirWay(), []);
  await select(page, 's1');
  await row(page, 'a1').waitFor();
  assert.deepEqual(await lines(page), ['']);
});

test('a room does not wait for another room\'s message', async (t) => {
  const page = await open(t);
  await send(page, 'Here');
  await leaveAndChange(page);
  await send(page, 'There', 2);
  assert.deepEqual(await posted(page), ['s1 Here', 's2 There']);
});

test('a message that waited leaves after its room was left: it goes there, and the room on screen is not touched', async (t) => {
  const page = await open(t);
  await page.evaluate(() => {
    const w = window as any;
    // A long room, of another year: nothing of it may show in the message.
    w.__rooms.s2 = Array.from({ length: 40 }, (_, i) => w.__message(`b${i + 1}`, 's2', { created_at: new Date(Date.UTC(2031, 0, 1, 9, i)).toISOString() }));
  });
  await send(page, 'One');
  await press(page, 'Two');
  await select(page, 's2');
  await row(page, 'b40').waitFor();
  await settled(page);
  const list = () => row(page, 'b1').evaluate((el: Element) => { let at: any = el; while (at && !(at.scrollHeight > at.clientHeight + 5 && /auto|scroll/.test(getComputedStyle(at).overflowY))) at = at.parentElement; return at.scrollTop; });
  await row(page, 'b3').scrollIntoViewIfNeeded();
  await page.waitForTimeout(100);
  const at = await list();
  await box(page).click();
  await watchList(page);
  await accept(page, 0, 'm10');
  await posts(page, 2);
  await quiet(page);
  assert.deepEqual(await posted(page), ['s1 One', 's1 Two']);
  assert.equal(await list(), at, 'the list did not move');
  assert.equal((await lists(page)).length, 1);
  assert.equal(await inBox(page), true);
  await select(page, 's1');
  await sending(page).waitFor();
  assert.deepEqual((await texts(page)).at(-1), 'Two');
  assert.doesNotMatch(await page.locator('body').innerText(), /Jan 1/);
  await accept(page, 1, 'm11');
  await row(page, 'm11').waitFor();
  assert.equal((await texts(page)).filter((text) => text === 'Two').length, 1);
});

test('edit last message does nothing while a message of an earlier box is on its way', async (t) => {
  const page = await open(t);
  await send(page, 'Mine before');
  await accept(page, 0, 'm10');
  await row(page, 'm10').waitFor();
  await page.evaluate(() => { const w = window as any; w.__rooms.s1.push(w.__saved(0, 'm10')); });
  await send(page, 'Mine now', 2);
  await backAgain(page);
  await row(page, 'm10').waitFor();
  await box(page).click();
  await page.keyboard.press('ArrowUp');
  await quiet(page);
  assert.equal(await page.getByText('Editing').count(), 0);
  await accept(page, 1, 'm11');
  await row(page, 'm11').waitFor();
  await box(page).click();
  await page.keyboard.press('ArrowUp');
  await row(page, 'm11').getByText('Editing').waitFor();
});

test('sent again after its answer was lost and another went after it: the same key, one message, the same row', async (t) => {
  const page = await open(t);
  await send(page, 'Once only');
  await backAgain(page);
  await sending(page).waitFor();
  await press(page, 'Another');
  await sending(page).nth(1).waitFor();
  await echo(page, 0, 'm10');
  await mark(page, await page.locator('[data-message-id^="sending:"]').first().getAttribute('data-message-id'));
  await fail(page, 0, 'network-error');
  await page.getByRole('alert').waitFor();
  await posts(page, 2);
  await accept(page, 1, 'm11');
  await row(page, 'm11').waitFor();
  assert.deepEqual(await lines(page), ['Once only']);
  await box(page).click();
  await page.keyboard.press('Enter');
  await posts(page, 3);
  assert.deepEqual(await texts(page), ['Text a1', 'Text a2', 'Once only', 'Another']);
  await accept(page, 2, 'm10');
  await page.waitForFunction(() => document.querySelectorAll('[data-sending]').length === 0);
  assert.deepEqual(await ids(page), ['a1', 'a2', 'm10', 'm11']);
  assert.equal(await marked(page, 'm10'), true);
  const keys = await page.evaluate(() => (window as any).__posts.map((post: any) => post.key));
  assert.equal(keys[2], keys[0]);
  assert.notEqual(keys[1], keys[0]);
});

test('the same words sent twice are two messages, also when the answer to the first is lost', async (t) => {
  const page = await open(t);
  await send(page, 'Ok');
  await backAgain(page);
  await press(page, 'Ok');
  await sending(page).nth(1).waitFor();
  await fail(page, 0, 'network-error');
  await posts(page, 2);
  const keys = await page.evaluate(() => (window as any).__posts.map((post: any) => post.key));
  assert.ok(keys[0] && keys[1]);
  assert.notEqual(keys[0], keys[1]);
});

test('the quote, file and document of one that failed are back with its text while a newer one goes', async (t) => {
  const page = await open(t);
  await sendFull(page);
  await backAgain(page);
  await sending(page).waitFor();
  await press(page, 'Newer');
  await sending(page).nth(1).waitFor();
  await fail(page, 0);
  await posts(page, 2);
  const [first, newer] = await page.evaluate(() => (window as any).__posts.map(({ body, key }: any) => ({ body, key })));
  assert.deepEqual([newer.body.file_ids, newer.body.document_ids, /Text a1/.test(newer.body.content)], [[], undefined, false]);
  await accept(page, 1, 'm11');
  await row(page, 'm11').waitFor();
  assert.match(await boxQuote(page).innerText(), /Text a1/);
  assert.equal(await page.getByText('plan.txt').count(), 1);
  assert.equal(await page.getByText('Launch spec').count(), 1);
  await box(page).click();
  await page.keyboard.press('Enter');
  await posts(page, 3);
  assert.deepEqual(await page.evaluate(() => { const { body, key } = (window as any).__posts[2]; return { body, key }; }), first);
});

/** Opens s1 with its read held: what it shows is what was kept. */
const keptOf = async (page: any, room: string) => {
  await hold(page);
  await select(page, room);
  await settled(page);
  return ids(page);
};

test('Leave space forgets the room, with no word from the server', async (t) => {
  const page = await open(t);
  await page.getByTitle('View members').click();
  await page.getByRole('button', { name: 'Leave space' }).click();
  await page.getByRole('dialog', { name: /^Leave #/ }).getByRole('button', { name: 'Leave', exact: true }).click();
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((call: any) => call.method === 'DELETE' && call.path === '/api/spaces/s1/members/me'));
  await leaveAndChange(page);
  assert.deepEqual(await keptOf(page, 's1'), []);
});

test('a refused Leave space forgets nothing', async (t) => {
  const page = await open(t);
  await page.evaluate(() => { const w = window as any; const real = w.__deftApiOverride; w.__deftApiOverride = (method: string, bare: string, full: string) => (method === 'DELETE' ? { status: 409, body: { error: 'Not now' } } : real(method, bare, full)); });
  await page.getByTitle('View members').click();
  await page.getByRole('button', { name: 'Leave space' }).click();
  await page.getByRole('dialog', { name: /^Leave #/ }).getByRole('button', { name: 'Leave', exact: true }).click();
  await page.getByText('Not now').waitFor();
  await leaveAndChange(page);
  assert.deepEqual(await keptOf(page, 's1'), ['a1', 'a2']);
});

for (const [status, socket] of [[403, 'connect'], [404, 'disconnect']] as const) test(`a read refused with ${status} (${socket}ed) after the room was left forgets it too`, async (t) => {
  const page = await open(t);
  await leaveAndChange(page);
  await page.evaluate((event: string) => (window as any).__deftDeliver(event), socket);
  await page.evaluate((how: number) => {
    const w = window as any;
    const real = w.__deftApiOverride;
    w.__deftApiOverride = (method: string, bare: string, full: string) => (bare === '/api/messages/s1' && method === 'GET'
      ? new Promise((resolve) => { w.__refuseNow = () => { w.__deftApiOverride = real; resolve({ status: how, body: { error: 'Refused', code: 'X' } }); }; })
      : real(method, bare, full));
  }, status);
  await select(page, 's1');
  await page.waitForFunction(() => (window as any).__refuseNow);
  await leaveAndChange(page);
  await page.evaluate(() => (window as any).__refuseNow());
  await page.waitForTimeout(100);
  assert.deepEqual(await keptOf(page, 's1'), []);
});

test('sign-out clears the kept rooms and the message boxes', async (t) => {
  const page = await open(t);
  await attachFile(page);
  await page.getByText('plan.txt').waitFor();
  await leaveAndChange(page);
  await page.evaluate(() => (window as any).__signOut());
  assert.deepEqual(await keptOf(page, 's1'), []);
  assert.equal(await page.getByText('plan.txt').count(), 0);
});

test('another session finds no room and no message box of the last one', async (t) => {
  const page = await open(t);
  await attachFile(page);
  await page.getByText('plan.txt').waitFor();
  await leaveAndChange(page);
  await page.evaluate(() => { (window as any).__deftSessionScope = 'another-session'; });
  assert.deepEqual(await keptOf(page, 's1'), []);
  assert.equal(await page.getByText('plan.txt').count(), 0);
});

for (const how of ['refused', 'never answered'] as const) test(`a scheduled message ${how}, with one sent after it: both are back with their files, in the order of sending`, async (t) => {
  const page = await open(t);
  await attachNamed(page, 'f4');
  await box(page).click();
  await page.keyboard.type('For later');
  if (how === 'never answered') await page.clock.install();
  await page.getByTitle('Schedule send').click();
  await page.getByRole('button', { name: 'In 1 hour' }).click();
  await page.waitForFunction(() => (window as any).__scheduled);
  await page.keyboard.press('Escape');
  await attachNamed(page, 'f5');
  await press(page, 'Now');
  assert.deepEqual(await boxFiles(page), []);
  if (how === 'refused') await page.evaluate(() => (window as any).__scheduled({ status: 429, body: { error: 'Too many requests', code: 'X' } }));
  else await page.clock.fastForward(61_000);
  await failure(page, how === 'refused' ? 'Too many requests' : 'The server did not answer.');
  assert.deepEqual([await lines(page), await boxFiles(page), await posted(page)], [['For later', 'Now'], ['f4', 'f5'], []]);
});

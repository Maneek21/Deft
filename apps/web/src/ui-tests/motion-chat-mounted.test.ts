/**
 * Motion (170) on the real chat page: the screen enters once per channel the page shows (a deep link, a channel switch,
 * Back, another place and back), and a message that arrives live rises in once. History, a catch-up after a reconnect
 * and a list shown again after Docs never play. The page sits in a screen box wired as the (app) layout wires it; only
 * the network, socket and session are replaced. Every Element.animate call is recorded as it is made.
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
import { useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ChatPage from '@/app/(app)/chat/page';
import { api } from '@/lib/api';
import { ChatContext } from '@/lib/chat-context';
import { usePathname } from 'next/navigation';
import { ScreenEntranceContext, useAnnounceScreen, useScreenEntrance } from '@/lib/motion';
import { CHANNEL_MESSAGES, DESTINATION_MESSAGE, SPACES } from './test/mounted/deft-chat-fixtures';

window.__played = [];
const animate = Element.prototype.animate;
Element.prototype.animate = function (frames, options) {
  const first = Array.isArray(frames) ? frames[0] : frames;
  window.__played.push({ screen: this.hasAttribute('data-screen'), message: this.getAttribute('data-message-id'), search: location.search, props: Object.keys(first || {}).sort() });
  return animate.call(this, frames, options);
};

const message = (id, space, content) => ({ ...DESTINATION_MESSAGE, id, space_id: space, content, user_id: 'u-rahul', user_name: 'Rahul Mehta', created_at: new Date(Date.UTC(2026, 9, 22, 11, Number(id.replace(/\\D/g, '')) || 0)).toISOString() });
window.__message = message;
const history = { s1: CHANNEL_MESSAGES, s2: [message('y1', 's2', 'The van is booked')], s3: [] };
window.__extra = {};
window.__deftApiOverride = (method, bare) => {
  const read = /^\\/api\\/messages\\/(s[123])$/.exec(bare);
  if (read && method === 'GET') return { body: { messages: [...history[read[1]], ...(window.__extra[read[1]] || [])] } };
  // A link that names only a message: the page asks where it lives, and the answer comes a moment later.
  const lookup = /^\\/api\\/messages\\/(y1)\\/thread$/.exec(bare);
  if (lookup && method === 'GET') return new Promise((resolve) => setTimeout(() => resolve({ body: { parent: { ...message('y1', 's2', 'The van is booked'), parent_id: null }, replies: [] } }), 400));
  const part = /^\\/api\\/spaces\\/(s[23])\\/(members|pins|documents)$/.exec(bare);
  if (part) return { body: part[2] === 'documents' ? { linked_drive: null, can_link: false, shared: [], next_cursor: null } : [] };
  return undefined;
};

const noop = () => {};
const none = new Map();
const spaces = [...SPACES, { ...SPACES[0], id: 's2', name: 'yard', is_default: false }, { ...SPACES[0], id: 's3', name: 'quiet', is_default: false }];
function Shell() {
  const pathname = usePathname();
  const box = useRef(null);
  const entrance = useScreenEntrance(box);
  useAnnounceScreen(pathname.startsWith('/chat') ? null : pathname, entrance);
  // The layout's default channel comes first, as on a reload into another one.
  const [activeSpaceId, setActiveSpaceId] = useState('s1');
  const [threadMessage, setThreadMessage] = useState(null);
  window.__active = activeSpaceId;
  // As the side menu does: the state first, the URL a tick later.
  window.__select = (id) => { setActiveSpaceId(id); window.__deftRouter.push('/chat?space=' + id); };
  const chat = useMemo(() => ({
    spaces, activeSpaceId, setActiveSpaceId, syncActiveSpaceIdFromUrl: setActiveSpaceId, presence: none, threadMessage, setThreadMessage,
    unreadCounts: none, mentionCounts: none, markSpaceRead: noop, refreshSpaces: noop, orgMembers: [], openDmWith: async () => false,
    startHuddle: async () => {}, joinHuddleBySpace: async () => {}, huddleSpaceId: null, huddleBusy: false, huddleError: null,
    clearHuddleError: noop, activeHuddles: none }), [activeSpaceId, threadMessage]);
  return (
    <ChatContext.Provider value={chat}>
      <div className="flex h-dvh overflow-hidden">
        <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <div ref={box} data-screen="" className="min-h-0 min-w-0 flex-1 overflow-hidden">
            <ScreenEntranceContext.Provider value={entrance}>{pathname.startsWith('/chat') ? <ChatPage /> : <h1>Tasks</h1>}</ScreenEntranceContext.Provider>
          </div>
        </main>
      </div>
    </ChatContext.Provider>
  );
}
localStorage.setItem('deft-access-token', 'mounted-test-token');
const token = 'h.' + btoa(JSON.stringify({ id: 'u-priya', org_id: 'org-1', sid: 'test' })) + '.s';
api.getAccessToken = () => token;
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
  css = await appStyles(['src/components', 'src/app/(app)/chat', 'src/ui-tests/motion-chat-mounted.test.ts']);
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

async function open(t: any, at: string, reducedMotion: 'no-preference' | 'reduce' = 'no-preference') {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion });
  t.after(() => context.close());
  await context.addInitScript('globalThis.__name = (value) => value;');
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }));
  await page.goto(`http://127.0.0.1${at}`);
  await page.addScriptTag({ content: js });
  t.after(() => assert.deepEqual(errors, []));
  return page;
}

type Played = { screen: boolean; message: string | null; search: string; props: string[] };
const played = (page: any): Promise<Played[]> => page.evaluate(() => (window as any).__played);
const screens = async (page: any) => (await played(page)).filter((run) => run.screen).map((run) => run.search);
const messages = async (page: any) => (await played(page)).filter((run) => run.message).map((run) => run.message);
const deliver = (page: any, id: string, space: string) => page.evaluate(([id, space]: string[]) => (window as any).__deftDeliver('message:new', (window as any).__message(id, space, `Live ${id}`)), [id, space]);
const row = (page: any, id: string) => page.locator(`[data-message-id="${id}"]`);

test('the chat screen enters once per channel it shows: not on a deep link, once on a switch, once on Back, once from another place', async (t) => {
  const page = await open(t, '/chat?space=s2');
  await page.getByText('The van is booked').waitFor();
  await page.waitForFunction(() => (window as any).__active === 's2');
  assert.deepEqual(await screens(page), [], 'a deep link to a channel that is not the default: no entrance, and no replay when the state catches up');

  await page.evaluate(() => (window as any).__select('s1'));
  await page.getByText('Destination message from Priya').waitFor();
  await page.waitForFunction(() => location.search === '?space=s1' && (window as any).__active === 's1');
  assert.deepEqual(await screens(page), ['?space=s1'], 'one entrance, played once the new channel is on screen');

  await page.evaluate(() => history.back());
  await page.getByText('The van is booked').waitFor();
  assert.deepEqual(await screens(page), ['?space=s1', '?space=s2'], 'Back plays it once');

  await page.evaluate(() => (window as any).__deftRouter.push('/tasks'));
  await page.getByRole('heading', { name: 'Tasks' }).waitFor();
  await page.evaluate(() => (window as any).__deftRouter.push('/chat?space=s1'));
  await page.getByText('Destination message from Priya').waitFor();
  await page.waitForFunction(() => (window as any).__active === 's1');
  const all = await played(page);
  assert.deepEqual(all.filter((run) => run.screen).map((run) => run.search), ['?space=s1', '?space=s2', '', '?space=s1'], 'another place, then a channel: one each, never two');
  for (const run of all.filter((entry) => entry.screen)) assert.deepEqual(run.props, ['opacity', 'translate']);
});

test('a link that names only a message enters once, with the channel the lookup finds; on a first load, not at all', async (t) => {
  const page = await open(t, '/tasks');
  await page.getByRole('heading', { name: 'Tasks' }).waitFor();
  await page.evaluate(() => (window as any).__deftRouter.push('/chat?message=y1'));
  await page.getByText('The van is booked').waitFor();
  await page.waitForFunction(() => new URLSearchParams(location.search).get('space') === 's2');
  const from = await screens(page);
  assert.equal(from.length, 1, `one entrance, not one for the last channel and another for the found one: ${from.join(' | ')}`);
  assert.equal(new URLSearchParams(from[0]).get('space'), 's2', 'played once the found channel is in the address');

  const cold = await open(t, '/chat?message=y1');
  await cold.getByText('The van is booked').waitFor();
  await cold.waitForFunction(() => new URLSearchParams(location.search).get('space') === 's2');
  assert.deepEqual(await screens(cold), [], 'the first load does not play when the lookup answers');
});

test('a live message rises in once; behind Docs it is passed over, and showing the list again replays nothing; history and a catch-up never play', async (t) => {
  const page = await open(t, '/chat?space=s1');
  await page.getByText('Destination message from Priya').waitFor();
  await page.locator('.deft-editor').last().waitFor();
  assert.deepEqual(await messages(page), [], 'the history');

  await deliver(page, 'live1', 's1');
  await row(page, 'live1').waitFor();
  await page.waitForFunction(() => (window as any).__played.some((run: any) => run.message === 'live1'));
  const rise = (await played(page)).find((run) => run.message === 'live1')!;
  assert.deepEqual(rise.props, ['opacity', 'translate']);
  // Its own rise ends first, so whatever runs later is a replay.
  await row(page, 'live1').evaluate((el: Element) => Promise.all(el.getAnimations().map((run) => run.finished)));

  await page.getByRole('tab', { name: 'Docs' }).click();
  await deliver(page, 'live2', 's1');
  await row(page, 'live2').waitFor({ state: 'attached' });
  await page.getByRole('tab', { name: 'Chat' }).click();
  await row(page, 'live2').waitFor();
  assert.deepEqual(await messages(page), ['live1'], 'what came behind Docs never plays');
  const running = await page.locator('[data-message-id]').evaluateAll((rows: Element[]) => rows.reduce((sum, el) => sum + el.getAnimations({ subtree: true }).length, 0));
  assert.equal(running, 0, 'showing the list again replays nothing');

  await page.evaluate(() => { (window as any).__extra.s1 = [(window as any).__message('missed9', 's1', 'Sent while the socket was down')]; (window as any).__deftDeliver('disconnect'); (window as any).__deftDeliver('connect'); });
  await row(page, 'missed9').waitFor();
  assert.deepEqual(await messages(page), ['live1'], 'a catch-up after a reconnect does not play');
});

test('the first message in an empty room rises in', async (t) => {
  const page = await open(t, '/chat?space=s3');
  await page.getByText('This is the start of #quiet').waitFor();
  await deliver(page, 'first1', 's3');
  await row(page, 'first1').waitFor();
  await page.waitForFunction(() => (window as any).__played.some((run: any) => run.message === 'first1'));
});

test('reduced motion: no screen entrance and no rise', async (t) => {
  const page = await open(t, '/chat?space=s2', 'reduce');
  await page.getByText('The van is booked').waitFor();
  await page.evaluate(() => (window as any).__select('s1'));
  await page.getByText('Destination message from Priya').waitFor();
  await page.locator('.deft-editor').last().waitFor();
  await deliver(page, 'live1', 's1');
  await row(page, 'live1').waitFor();
  assert.deepEqual((await played(page)).filter((run) => run.screen || run.message), []);
});

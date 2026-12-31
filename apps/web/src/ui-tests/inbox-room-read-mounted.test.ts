import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml } from '../../test/mounted/app-styles';

// A room's one entry in an open Notifications page and in the badge, over the real page, hooks and SWR cache: it counts
// up as messages come, and when the room is read in chat (here or in another tab) it leaves the list and the number. A direct
// chat's is in Needs you, a channel's in Updates.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ORIGIN = 'http://127.0.0.1';

const STUBS: Record<string, string> = {
  'next/navigation': `const router = { push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} };
export const useRouter = () => router;
export const usePathname = () => '/inbox';
const search = new URLSearchParams(location.search);
export const useSearchParams = () => search;
export const useParams = () => ({});`,
  'next/dynamic': 'export default function dynamic() { return () => null; }',
  'next/link': "import { createElement } from 'react'; export default function Link({ prefetch, children, ...rest }) { return createElement('a', rest, children); }",
  '@/lib/api': `export const storedAccount = () => null; export const api = { get: (p) => fetch(p), post: (p, body) => fetch(p, { method: 'POST', body: JSON.stringify(body ?? {}) }) };`,
  '@/lib/socket': `const listeners = new Map();
const socket = { connected: true, on(e, f) { listeners.set(e, [...(listeners.get(e) ?? []), f]); }, off(e, f) { listeners.set(e, (listeners.get(e) ?? []).filter((one) => one !== f)); } };
window.serverSends = (event, payload) => { for (const listener of listeners.get(event) ?? []) listener(payload); };
export const getSocket = () => socket;`,
  '@/lib/auth-context': "export const useAuth = () => ({ sessionCacheScope: 'scope-1', user: { id: 'me', org_id: 'org' }, org: null });",
};
const ENTRY = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import InboxPage from './src/app/(app)/inbox/page';
import { useInboxCount } from './src/hooks/use-inbox-count';
import { setActiveSessionCacheScope } from './src/lib/session-cache';
setActiveSessionCacheScope('scope-1');
localStorage.setItem('deft-access-token', 'mounted-test-token');
function Badge() { return createElement('p', { 'data-badge': true }, String(useInboxCount().count)); }
createRoot(document.getElementById('root')).render(createElement('div', null, createElement(Badge), createElement(InboxPage)));`;

let js = '';
let browser: any;
before(async () => {
  js = (await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: ENTRY },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: {} };' }, alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN), 'process.env.NEXT_PUBLIC_WS_URL': JSON.stringify(ORIGIN) },
    plugins: [{
      name: 'room-read-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^(next\/(navigation|link|dynamic)|@\/lib\/(api|socket|auth-context))$/ }, (args: any) => ({ path: args.path, namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (args: any) => ({ contents: STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  })).outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

for (const { name, lane, title, space } of [
  { name: 'a direct chat in Needs you', lane: 'needs_you', title: 'Ada sent you a message', space: 'dm' },
  { name: 'a channel in Updates', lane: 'updates', title: 'Ada in #yard', space: 'yard' },
] as const) test(`${name}: read in chat, it leaves the open list and the number; a next message brings its entry back`, async (t) => {
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  const entry = (body: string, event_count: number) => ({
    id: 'room-entry', org_id: 'org', user_id: 'me', kind: 'message', lane, priority: 'normal', state: 'open_unseen', source_type: 'message', source_id: body,
    title, body, link: `/chat?space=${space}&message=${body}`, metadata: { space_id: space, message_id: body }, last_event_at: new Date().toISOString(),
    event_count, snoozed_until: null, created_at: new Date().toISOString(), approval: null,
  });
  let items = [entry('hello', 1)];
  await page.route('**/*', async (route: any) => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith('/api/')) return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css: '' }) });
    const answer = url.pathname === '/api/attention'
      ? { items: url.searchParams.get('lane') === lane ? items : [],
        counts: { needs_you: { count: 0, unseen: 0 }, updates: { count: 0, unseen: 0 }, [lane]: { count: items.length, unseen: items.length } }, next_cursor: null } : [];
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(answer) });
  });
  await page.goto(`${ORIGIN}/inbox?lane=${lane}`);
  await page.addScriptTag({ content: js });
  const row = page.locator('[data-notification="room-entry"]');
  const tab = page.getByRole('tab', { name: lane === 'updates' ? /^Updates/ : /^Needs you/ });
  /** The number on the tab of the entry's list; the badge has the same for Needs you, and none for Updates. */
  const number = async (value: string) => {
    await tab.filter({ hasText: value === '0' ? /^\D*$|\b0\b/ : value }).waitFor();
    await page.waitForFunction((wanted: string) => document.querySelector('[data-badge]')?.textContent === wanted, lane === 'needs_you' ? value : '0');
  };
  const sends = (event: string, payload: unknown) => page.evaluate(([name, value]: [string, unknown]) => (window as any).serverSends(name, value), [event, payload]);
  await row.getByText('hello').waitFor();
  await number('1');

  items = [entry('are you there', 2)];
  await sends('attention:new', items[0]);
  await row.getByText('are you there').waitFor();
  await row.getByText('1 more').waitFor({ state: 'attached' });
  await number('1');

  items = [];
  await sends('attention:updated', { ...entry('are you there', 2), state: 'resolved' });
  await row.waitFor({ state: 'detached' });
  await number('0');

  items = [entry('lunch?', 1)];
  await sends('attention:new', items[0]);
  await row.getByText('lunch?').waitFor();
  assert.equal(await row.getByText('more').count(), 0);
  await number('1');
  assert.deepEqual(errors, []);
});

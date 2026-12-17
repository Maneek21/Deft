import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { takes44 } from '../../test/mounted/tap-area';

// Undo on a receipt (170), pressed in a browser. action-receipt.test.tsx holds its words.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => "/chat"; export const useParams = () => ({}); export const useRouter = () => ({ push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} }); export const useSearchParams = () => new URLSearchParams();',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
  'next/dynamic': "export default function dynamic() { return () => null; }",
};
// Two places show the same action, as a chat and the bell do; one of them can be left and come back to.
const HARNESS = `
import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthContext } from './src/lib/auth-context';
import { ChatContext } from './src/lib/chat-context';
import { setActiveSessionCacheScope } from './src/lib/session-cache';
import { AgentActionCard } from './src/components/agent-action-card';
setActiveSessionCacheScope('org:u1:s:0');
function Places({ action }) {
  const [chat, setChat] = useState(true);
  window.__chat = setChat;
  const card = (place) => createElement('section', { 'aria-label': place }, createElement(AgentActionCard, { action, variant: 'compact', onApprove() {}, onReject() {} }));
  return createElement('main', { style: { padding: 12 } }, chat && card('Chat'), card('Bell'));
}
window.__mount = (action) => createRoot(document.getElementById('root')).render(
  createElement(AuthContext.Provider, { value: { user: { id: 'u1', name: 'Nadia' }, org: { id: 'org' }, sessionCacheScope: 'org:u1:s:0' } },
    createElement(ChatContext.Provider, { value: { spaces: [], orgMembers: [] } }, createElement(Places, { action }))));`;

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/components']);
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: {} };' }, alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN), 'process.env.NEXT_PUBLIC_WS_URL': JSON.stringify(ORIGIN) },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|image|dynamic)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

const TOKEN = `header.${Buffer.from(JSON.stringify({ id: 'u1', org_id: 'org', sid: 'session', jti: 'v1' })).toString('base64url')}.signature`;
const posted = (undoForMs = 4 * 60_000) => ({
  id: 'a1', action: 'post_message', approval_status: 'approved', status: 'approved', created_at: new Date().toISOString(), executed_at: new Date().toISOString(),
  params: { space_id: 'room-9', content: 'Ten.' }, result: { message_id: 'm-9', space_id: 'room-9' }, proposer: 'defty', source: 'mention',
  target: { kind: 'space', id: 'room-9', name: 'beacon-2-launch' },
  receipt: { approved_by_name: 'Nadia', ran_without_approval: false, executed_at: new Date().toISOString(), undone_at: null, undone_by_name: null,
    can_undo: true, undo_until: new Date(Date.now() + undoForMs).toISOString(), handed_to_name: null },
});

type Reply = { status: number; body: unknown };
async function open(t: any, { width = 1440, undoForMs, answer = () => ({ status: 200, body: { undone: true } }), now = () => ({ status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } }) }: {
  width?: number; undoForMs?: number; answer?: () => Reply | Promise<Reply>; /** The action, read again. */ now?: () => Reply;
} = {}) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width === 390 });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  const undos: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(e.message));
  await page.route('**/*', async (route: any) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/page') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) });
    if (url.pathname.endsWith('/undo')) {
      undos.push(`${route.request().method()} ${url.pathname}`);
      const { status, body } = await answer();
      return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    }
    if (url.pathname === '/api/agent/actions/a1') {
      const { status, body } = now();
      return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    }
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"Not found","code":"NOT_FOUND"}' });
  });
  await page.goto(`${ORIGIN}/page`);
  await page.evaluate((token: string) => {
    localStorage.setItem('deft-access-token', token);
    localStorage.setItem('deft-refresh-token', token);
  }, TOKEN);
  await page.addScriptTag({ content: js });
  await page.evaluate((action: unknown) => (window as any).__mount(action), posted(undoForMs));
  const at = (place: string) => page.getByRole('region', { name: place });
  await at('Bell').getByText(/Nadia approved/).waitFor();
  return { page, at, errors, undos, undo: (place: string) => at(place).getByRole('button', { name: 'Undo post' }) };
}

for (const width of [1440, 390]) {
  test(`${width} px: pressed twice, and in two places, Undo is one request, and every receipt says who undid it`, async (t) => {
    let finish = () => {};
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const { page, at, errors, undos, undo } = await open(t, { width, answer: async () => { await held; return { status: 200, body: { undone: true } }; } });
    const box = await undo('Chat').boundingBox();
    if (width === 390) {
      // A slim button (170): 32 px to the eye, 44 by 44 to a finger.
      assert.equal(Math.round(box.height), 32, `Undo is ${box.height}px high`);
      assert.ok(await takes44(undo('Chat')), 'Undo takes a tap over 44 by 44');
    }
    await undo('Chat').evaluate((button: HTMLElement) => { button.click(); button.click(); });
    await undo('Bell').click();
    assert.equal(await undo('Chat').isDisabled(), true, 'it says it is working');
    finish();
    for (const place of ['Chat', 'Bell']) {
      await at(place).getByText(/Undone by Nadia, /).waitFor();
      assert.equal(await undo(place).count(), 0);
      assert.equal(await at(place).getByRole('link', { name: 'Open post' }).count(), 0, 'the post is gone');
    }
    assert.match(await page.evaluate(() => (document.activeElement as HTMLElement).innerText), /Undone by Nadia/, 'Undo went, and its line has the focus');
    assert.deepEqual(undos, ['POST /api/agent/actions/a1/undo']);
    // Leaving the place and coming back does not offer it again.
    await page.evaluate(() => (window as any).__chat(false));
    await at('Chat').waitFor({ state: 'detached' });
    await page.evaluate(() => (window as any).__chat(true));
    await at('Chat').getByText(/Undone by Nadia, /).waitFor();
    assert.equal(await undo('Chat').count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page never moves sideways');
    assert.deepEqual(errors, []);
  });
}

test('a refusal shows the reason the server gave, and the receipt stays as it was; Undo stays while nothing says it is over', async (t) => {
  const { at, errors, undos, undo } = await open(t, { answer: () => ({ status: 409, body: { error: 'Someone has replied to this post.', code: 'UNDO_CONFLICT' } }), now: () => ({ status: 503, body: {} }) });
  await undo('Chat').click();
  await at('Chat').getByRole('alert').getByText('Someone has replied to this post.').waitFor();
  for (const place of ['Chat', 'Bell']) {
    assert.match(await at(place).innerText(), /Nadia approved/);
    assert.doesNotMatch(await at(place).innerText(), /Undone/);
  }
  assert.equal(undos.length, 1);
  assert.equal(await undo('Chat').isEnabled(), true);
  assert.deepEqual(errors, []);
});

test('somebody undid it first: both places say who, and Undo goes', async (t) => {
  const row = posted();
  const { at, errors, undo } = await open(t, { answer: () => ({ status: 400, body: { error: 'Already undone', code: 'ALREADY_UNDONE' } }),
    now: () => ({ status: 200, body: { ...row, receipt: { ...row.receipt, can_undo: false, undo_until: null, undone_at: new Date().toISOString(), undone_by_name: 'Ines' } } }) });
  await undo('Chat').click();
  for (const place of ['Chat', 'Bell']) {
    await at(place).getByText(/Undone by Ines, /).waitFor();
    assert.equal(await undo(place).count(), 0);
  }
  await at('Chat').getByText('Already undone.').waitFor();
  assert.deepEqual(errors, []);
});

test('Undo goes when its time is up, and the receipt stays', async (t) => {
  const { at, errors, undos, undo } = await open(t, { undoForMs: 3000 });
  await undo('Chat').waitFor({ state: 'detached' });
  await undo('Bell').waitFor({ state: 'detached' });
  assert.match(await at('Chat').innerText(), /Nadia approved/);
  assert.equal(await at('Chat').getByRole('link', { name: 'Open post' }).count(), 1);
  assert.deepEqual(undos, []);
  assert.deepEqual(errors, []);
});

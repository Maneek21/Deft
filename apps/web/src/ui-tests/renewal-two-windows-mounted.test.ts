import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Two windows of one browser, each with a half-written message, while the answer to a session renewal is lost or comes
// late: both stay signed in, go on working and keep their words. The app's own sign-in, request code and message box
// run in Chromium; the server is a stand-in that renews as apps/api/src/lib/web-sessions.ts does.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ORIGIN = 'http://127.0.0.1';

let bundle = '';
let browser: any;
before(async () => {
  const at = (file: string) => JSON.stringify(path.join(web, 'src', file));
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider, useAuth } from ${at('lib/auth-context.tsx')};
import { RichComposer } from ${at('components/rich-composer.tsx')};
import { api } from ${at('lib/api.ts')};
import { chatDraftKey } from ${at('lib/chat-drafts.ts')};
window.__look = () => api.get('/api/room').then((answer) => answer.status, (error) => error.name);
function Room() {
  const { user, org } = useAuth();
  if (!user) return createElement('p', null, 'Nobody is signed in');
  return createElement(RichComposer, {
    draftKey: chatDraftKey({ orgId: org.id, userId: user.id }, 'space-a'), placeholder: 'Message', spaceId: 'space-a',
    onSend: async (html, text) => { if (!(await api.post('/api/messages', { text })).ok) throw new Error('Could not send'); },
    pendingFiles: [], onRemovePendingFile() {}, onFileSelect() {}, onPaste() {}, uploading: false, uploadProgress: 0,
  });
}
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(Room)));`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    banner: { js: 'var process = { env: {} }; var __name = (value) => value;' },
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    plugins: [{
      name: 'next-navigation',
      setup(b: any) {
        b.onResolve({ filter: /^next\/navigation$/ }, (args: any) => ({ path: args.path, namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ loader: 'js', contents: `const go = (to) => { window.location.href = to; };
const router = { push: go, replace: go, refresh() {}, back() {}, prefetch() {} }; const params = new URLSearchParams(window.location.search);
export const usePathname = () => window.location.pathname; export const useRouter = () => router; export const useSearchParams = () => params;` }));
      },
    }],
  });
  bundle = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

/** What happens to one answer of /api/auth/refresh after the server has renewed. */
type Fate = 'lost' | { until: Promise<void> };

/** The server renews one session: the token replaced last gets the same answer again, an older one ends the session. */
function standIn() {
  let count = 0;
  const token = (kind: string) => `h.${Buffer.from(JSON.stringify({ id: 'riley', org_id: 'org', sid: 'session', jti: `${kind}-${++count}` })).toString('base64url')}.s`;
  const access = new Set<string>();
  const newAccess = () => { const value = token('access'); access.add(value); return value; };
  const state = { current: token('refresh'), before: '', ended: false, renewals: 0, fates: [] as Fate[], sent: [] as string[], pages: [] as string[] };
  const first = { access: newAccess(), refresh: state.current };
  const answer = (route: any, status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  const handle = async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: bundle });
    if (!url.pathname.startsWith('/api/')) {
      state.pages.push(url.pathname);
      return route.fulfill({ contentType: 'text/html', body: `<div id="root"></div>${url.pathname === '/chat' ? '<script src="/app.js"></script>' : ''}` });
    }
    if (url.pathname === '/api/auth/refresh') {
      state.renewals += 1;
      const asked = JSON.parse(request.postData()).refreshToken;
      if (asked === state.current) [state.before, state.current] = [asked, token('refresh')];
      else if (asked !== state.before) state.ended = true;
      if (state.ended) return answer(route, 401, { code: 'INVALID_TOKEN' });
      const body = { accessToken: newAccess(), refreshToken: state.current };
      const fate = state.fates.shift();
      if (fate === 'lost') return route.abort('connectionreset');
      await fate?.until;
      return answer(route, 200, body);
    }
    if (state.ended || !access.has(request.headers().authorization?.split(' ')[1])) return answer(route, 401, { code: 'INVALID_TOKEN' });
    if (url.pathname === '/api/auth/me') return answer(route, 200, { user: { id: 'riley', name: 'Riley', timezone: 'UTC', role: 'member' }, org: { id: 'org', name: 'Juniper' } });
    if (url.pathname === '/api/messages') state.sent.push(JSON.parse(request.postData()).text);
    return answer(route, 200, {});
  };
  return { state, first, handle, runOut: () => access.clear() };
}

const box = (page: any) => page.locator('.deft-editor');
const words = async (page: any) => (await box(page).innerText()).trim();
const look = (page: any): Promise<number | string> => page.evaluate(() => (window as any).__look());

/** Two signed-in windows with a draft each, whose access token has just run out. */
async function twoWindows(t: test.TestContext, { locks = true, query = '' } = {}) {
  const server = standIn();
  const context = await browser.newContext();
  t.after(() => context.close());
  if (!locks) await context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'locks', { value: undefined }); });
  await context.route('**/*', (route: any) => { void server.handle(route).catch(() => {}); });
  const one = await context.newPage();
  const two = await context.newPage();
  await one.goto(`${ORIGIN}/empty`);
  await one.evaluate(({ access, refresh }: { access: string; refresh: string }) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', refresh);
  }, server.first);
  for (const [page, text] of [[one, 'The lamps arrive on'], [two, 'Who has the ladder']] as const) {
    page.setDefaultTimeout(8000);
    await page.goto(`${ORIGIN}/chat${query}`);
    await box(page).click();
    await page.keyboard.type(text);
  }
  server.runOut();
  server.state.pages.length = 0;
  /** Nobody was sent to the sign-in page, each window has its words, and both send them. */
  const goOn = async () => {
    assert.equal(server.state.ended, false, 'the session goes on');
    assert.ok(!server.state.pages.includes('/login'), 'no window went to the sign-in page');
    assert.equal(await words(one), 'The lamps arrive on');
    assert.equal(await words(two), 'Who has the ladder');
    server.runOut(); // and the next renewal works too
    for (const [page, more, sent] of [[one, ' Friday.', 1], [two, '?', 2]] as const) {
      await box(page).click();
      await page.keyboard.press('End');
      await page.keyboard.type(more);
      await page.keyboard.press('Enter');
      for (let wait = 0; server.state.sent.length < sent && wait < 250; wait++) await page.waitForTimeout(20);
      assert.equal(await words(page), '', 'sent, so the box is empty');
    }
    assert.deepEqual(server.state.sent, ['The lamps arrive on Friday.', 'Who has the ladder?']);
    assert.equal(await one.evaluate(() => localStorage.getItem('deft-refresh-token')), server.state.current);
    assert.equal(server.state.ended, false);
  };
  return { ...server, one, two, goOn };
}

for (const times of [1, 2]) {
  test(`the answer to a renewal is lost ${times === 1 ? 'once' : 'twice'}: both windows stay signed in with their drafts`, async (t) => {
    const f = await twoWindows(t);
    f.state.fates = Array(times).fill('lost');
    for (let lost = 0; lost < times; lost++) assert.equal(await look(f.one), 'SessionRefreshUnavailableError');
    assert.equal(await look(f.two), 200, 'the other window asks again');
    assert.equal(await look(f.one), 200);
    assert.equal(f.state.renewals, times + 1);
    await f.goOn();
  });

  test(`the answer is lost ${times === 1 ? 'once' : 'twice'} while a window opens: it reconnects and the draft is back`, async (t) => {
    // This address names no room, so no read goes out beside the sign-in check: refused first, it would renew too and use up an answer.
    const f = await twoWindows(t, { query: '?space=' });
    f.state.fates = Array(times).fill('lost');
    await f.one.reload();
    const again = f.one.getByRole('button', { name: 'Try again' });
    await again.waitFor();
    if (times === 2) {
      await Promise.all([f.one.waitForEvent('requestfailed', (request: any) => request.url().endsWith('/api/auth/refresh')), again.click()]);
      await again.waitFor();
    }
    await again.click();
    await box(f.one).waitFor();
    assert.equal(f.state.renewals, times + 1);
    assert.equal(await look(f.two), 200);
    await f.goOn();
  });
}

test('the answer comes late while the other window waits for it: both use the same renewal', async (t) => {
  const f = await twoWindows(t);
  let arrive!: () => void;
  f.state.fates = [{ until: new Promise<void>((resolve) => { arrive = resolve; }) }];
  const looks = [look(f.one), look(f.two)];
  await f.two.waitForTimeout(1000);
  assert.equal(f.state.renewals, 1, 'the second window waits');
  arrive();
  assert.deepEqual(await Promise.all(looks), [200, 200]);
  // What one window stores can reach the other after its turn has come: then it asks once more, with the token before.
  assert.ok(f.state.renewals <= 2);
  await f.goOn();
});

test('the answer comes after the other window has renewed twice: the newest tokens stay', async (t) => {
  // Without a lock shared by the windows, each renews for itself.
  const f = await twoWindows(t, { locks: false });
  let arrive!: () => void;
  f.state.fates = [{ until: new Promise<void>((resolve) => { arrive = resolve; }) }];
  const late = look(f.one);
  while (f.state.renewals === 0) await f.one.waitForTimeout(20);
  assert.equal(await look(f.two), 200);
  f.runOut();
  assert.equal(await look(f.two), 200);
  const newest = f.state.current;
  arrive();
  assert.equal(await late, 200);
  assert.equal(await f.one.evaluate(() => localStorage.getItem('deft-refresh-token')), newest);
  await f.goOn();
});

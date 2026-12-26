import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { getSettingsNavGroups } from '../lib/settings-navigation';
import { askAgainIn, type YourData } from '../lib/your-data';

// Settings → Download your data and its switch in Settings → Workspace, mounted in Chromium with the network replaced.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const TOKEN = `header.${Buffer.from(JSON.stringify({ id: 'viewer', org_id: 'org', sid: 's', jti: 'j' })).toString('base64url')}.signature`;
const soon = new Date(Date.now() + 20 * 3_600_000).toISOString();
const file = (over: object = {}) => ({ id: 'e1', status: 'ready', message: null, deleted_reason: null, size_bytes: 5 * 1024 ** 2, expires_at: soon, ...over });
const view = (over: object = {}) => ({ enabled: true, export: null, ask_again_at: null, not_included: ['Mail.', 'Private assistant conversations, which are encrypted.'], ...over });

let browser: any;
let built: { js: string; css: string };
before(async () => {
  const at = (name: string) => JSON.stringify(path.join(web, 'src', name));
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from ${at('lib/auth-context.tsx')};
import { YourDataSwitch } from ${at('components/your-data-switch.tsx')};
import Page from ${at('app/(app)/settings/your-data/page.tsx')};
window.__deftTestParams = {};
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(location.pathname === '/switch' ? YourDataSwitch : Page)));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') }, loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    plugins: [{ name: 'next-stubs', setup(b: any) { b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: path.join(web, 'test/mounted/next-navigation.tsx') })); } }],
  });
  built = { js: result.outputFiles[0].text, css: await appStyles(['src/app/(app)/settings', 'src/components']) };
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

type Server = { view: any; status?: number; calls: string[]; forms?: string[]; answer?: (call: string) => { status: number; body?: unknown } | undefined; wait?: (call: string) => Promise<void> | undefined };
async function open(server: Server, role = 'member', page = '/page') {
  const tab = await browser.newPage({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  tab.setDefaultTimeout(8000);
  await tab.route('**/*', async (route: any) => {
    const { pathname } = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (pathname === page) return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css: built.css }) });
    if (pathname === '/api/auth/me') return json({ user: { id: 'viewer', name: 'V', email: 'v@example.test', timezone: 'UTC', role }, org: { id: 'org', name: 'Org', slug: 'org' } });
    if (!pathname.startsWith('/api/member-exports')) return route.abort();
    const call = `${route.request().method()} ${pathname.slice('/api/member-exports'.length) || '/'}`;
    server.calls.push(call);
    if (call === 'POST /download') server.forms = [...(server.forms ?? []), `${new URL(route.request().url()).search}|${route.request().postData()}|${route.request().headers().authorization ?? ''}`];
    await server.wait?.(call);
    const said = server.answer?.(call);
    if (said) return json(said.body ?? {}, said.status);
    if (call.endsWith('/pass')) return json({ pass: 'one-time-pass' });
    if (call === 'POST /download') {
      return route.fulfill({ status: 200, contentType: 'application/zip', headers: { 'Content-Disposition': 'attachment; filename="deft-data-org-2026-12-23.zip"' }, body: 'zip' });
    }
    return json(server.view, server.status ?? 200);
  });
  await tab.goto(`${ORIGIN}${page}`);
  await tab.evaluate((token: string) => { localStorage.setItem('deft-access-token', token); localStorage.setItem('deft-refresh-token', token); }, TOKEN);
  await tab.addScriptTag({ content: built.js });
  return tab;
}

test('the page is in Your account for owners, admins and members, not for guests', () => {
  for (const [role, there] of [['owner', true], ['admin', true], ['member', true], ['guest', false]] as const) {
    const account = getSettingsNavGroups(role).find((group) => group.label === 'Your account')!;
    assert.equal(account.items.some((item) => item.href === '/settings/your-data'), there, role);
  }
});

test('a guest who opens the address asks the server for nothing', async () => {
  const server: Server = { view: view(), calls: [] };
  const tab = await open(server, 'guest');
  await tab.getByText('Guests can’t download their data here.').waitFor();
  assert.equal(await tab.getByRole('button').count(), 0);
  assert.deepEqual(server.calls, []);
});

test('asking shows it being made, then ready; the keyboard stays on what is happening', async () => {
  const server: Server = { view: view(), calls: [] };
  server.answer = (call) => {
    if (call !== 'POST /') return undefined;
    server.view = view({ export: file({ status: 'working', size_bytes: null, expires_at: null }), ask_again_at: soon });
    return { status: 202, body: server.view.export };
  };
  const tab = await open(server);
  await tab.getByText('This is not a backup.', { exact: false }).waitFor();
  await tab.getByText('Private assistant conversations, which are encrypted.').waitFor();
  await tab.getByText('It holds what you could see when the file was made', { exact: false }).waitFor();
  await tab.getByRole('button', { name: 'Make my file' }).click();
  await tab.getByRole('status').filter({ hasText: 'Making your file' }).waitFor();
  assert.equal(await tab.evaluate(() => document.activeElement?.id), 'your-data-file');
  assert.equal(await tab.getByRole('button', { name: 'Make my file' }).count(), 0);
  server.view = view({ export: file(), ask_again_at: soon });
  await tab.getByRole('status').filter({ hasText: 'Your file is ready' }).waitFor();
  await tab.getByText('5 MB. It is deleted on', { exact: false }).waitFor();
});

test('download saves the file under its name; delete asks first', async () => {
  const server: Server = { view: view({ export: file(), ask_again_at: soon }), calls: [] };
  const tab = await open(server);
  const saved = tab.waitForEvent('download');
  await tab.getByRole('button', { name: 'Download' }).click();
  assert.equal((await saved).suggestedFilename(), 'deft-data-org-2026-12-23.zip');
  await tab.getByRole('status').filter({ hasText: 'The download has started.' }).waitFor();
  assert.deepEqual(server.forms, ['|pass=one-time-pass|'], 'the pass is in the form, not in an address, and nothing of the session goes with it');
  assert.equal(new URL(tab.url()).pathname, '/page');
  await tab.getByRole('button', { name: 'Delete' }).click();
  await tab.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  assert.ok(!server.calls.some((call) => call.startsWith('DELETE')));
  server.answer = (call) => {
    if (call !== 'DELETE /e1') return undefined;
    server.view = view({ export: file({ status: 'deleted', deleted_reason: 'person' }), ask_again_at: soon });
    return { status: 200, body: { success: true } };
  };
  await tab.getByRole('button', { name: 'Delete' }).click();
  await tab.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await tab.getByText('You deleted it.').waitFor();
  assert.ok(await tab.getByRole('button', { name: 'Make my file' }).isDisabled());
  await tab.getByText('You can ask once in 24 hours.', { exact: false }).waitFor();
});

test('a download does not start once another tab has signed somebody else in', async () => {
  const server: Server = { view: view({ export: file(), ask_again_at: soon }), calls: [] };
  let letGo = () => {};
  server.wait = (call) => (call === 'POST /e1/pass' ? new Promise((resolve) => { letGo = resolve; }) : undefined);
  const tab = await open(server);
  const passed = tab.waitForResponse((response: any) => response.url().endsWith('/pass'));
  await tab.getByRole('button', { name: 'Download' }).click();
  await tab.locator('button[aria-busy=true]').waitFor();
  // The storage event reaches this page later than the answer.
  await tab.evaluate((token: string) => {
    window.addEventListener('storage', (event) => event.stopImmediatePropagation(), true);
    localStorage.setItem('deft-access-token', token);
  }, `header.${Buffer.from(JSON.stringify({ id: 'other', org_id: 'org', sid: 'o', jti: 'j' })).toString('base64url')}.signature`);
  letGo();
  await passed;
  await tab.waitForTimeout(300);
  assert.equal(server.forms, undefined);
});

test('a download that is refused says so, and the page stays; the browser shows no error page', async () => {
  const server: Server = { view: view({ export: file(), ask_again_at: soon }), calls: [] };
  server.answer = (call) => (call === 'POST /e1/pass' ? { status: 409, body: { error: 'A download is already running. Wait for it to finish.', code: 'DOWNLOAD_RUNNING' } } : undefined);
  const tab = await open(server);
  await tab.getByRole('button', { name: 'Download' }).click();
  await tab.getByRole('alert').filter({ hasText: 'A download is already running.' }).waitFor();
  assert.equal(server.forms, undefined);
  server.answer = (call) => (call === 'POST /download' ? { status: 403, body: { error: 'x', code: 'PASS_NOT_VALID' } } : undefined);
  await tab.getByRole('button', { name: 'Download' }).click();
  await tab.getByRole('alert').filter({ hasText: 'The download did not start. Try again.' }).waitFor();
  assert.equal(await tab.getByText('The download has started.').count(), 0);
  assert.equal(new URL(tab.url()).pathname, '/page');
  await tab.getByRole('button', { name: 'Download' }).waitFor();
});

test('a busy button says what it does, on the button and to a screen reader', async () => {
  let go = () => undefined as void;
  const held = new Promise<void>((resolve) => { go = resolve; });
  const server: Server = { view: view({ export: file(), ask_again_at: soon }), calls: [], wait: (call) => (call === 'POST /e1/pass' ? held : undefined) };
  const tab = await open(server);
  await tab.getByRole('button', { name: 'Download' }).click();
  const busy = tab.getByRole('button', { name: 'Starting…' });
  await busy.waitFor();
  assert.deepEqual([await busy.getAttribute('aria-busy'), await busy.getAttribute('aria-disabled')], ['true', 'true']);
  await tab.getByRole('status').filter({ hasText: 'Starting…' }).waitFor();
  go();
  await tab.getByRole('button', { name: 'Download' }).waitFor();
});

test('the page asks again while a file is made and when a ready one ends', () => {
  const now = Date.parse('2026-12-23T12:00:00Z');
  const at = (over: object) => askAgainIn(view({ export: file(over) }) as YourData, now);
  assert.equal(at({ status: 'waiting' }), 3000);
  assert.equal(at({ expires_at: '2026-12-23T12:10:00Z' }), 600_500);
  assert.equal(at({ expires_at: '2026-12-23T11:00:00Z' }), 3000);
  assert.equal(at({ status: 'failed', expires_at: null }), 0);
  assert.equal(askAgainIn(undefined, now), 0);
});

test('a failed file says why and can be tried again; a refused download and a page that did not load say so', async () => {
  const server: Server = { view: view({ export: file({ status: 'failed', message: 'The server restarted while your file was being made.' }) }), calls: [] };
  const tab = await open(server);
  await tab.getByText('The server restarted while your file was being made.').waitFor();
  assert.ok(await tab.getByRole('button', { name: 'Try again' }).isEnabled());
  server.answer = (call) => (call === 'POST /' ? { status: 429, body: { error: 'You can ask once in 24 hours.', code: 'ASKED_TODAY' } } : undefined);
  await tab.getByRole('button', { name: 'Try again' }).click();
  await tab.getByRole('alert').filter({ hasText: 'You can ask once in 24 hours.' }).waitFor();

  const down: Server = { view: {}, status: 500, calls: [] };
  const broken = await open(down);
  await broken.getByRole('alert').filter({ hasText: 'Couldn’t load this page.' }).waitFor();
  down.view = view(); down.status = 200;
  await broken.getByRole('button', { name: 'Try again' }).click();
  await broken.getByRole('button', { name: 'Make my file' }).waitFor();
});

test('switched off, the page says so and offers nothing', async () => {
  const tab = await open({ view: view({ enabled: false }), calls: [] });
  await tab.getByRole('status').filter({ hasText: 'Downloads are turned off' }).waitFor();
  assert.equal(await tab.getByRole('button').count(), 0);
});

test('the workspace switch asks before it turns off, and turns on at once', async () => {
  const server: Server = { view: { enabled: true }, calls: [] };
  const tab = await open(server, 'admin', '/switch');
  const control = tab.getByRole('switch', { name: 'Download your data' });
  await control.click();
  assert.ok(!server.calls.some((call) => call.startsWith('PUT')));
  await tab.getByRole('dialog').getByRole('button', { name: 'Turn off' }).click();
  await tab.locator('[role=switch][aria-checked=false]').waitFor();
  await control.click();
  await tab.locator('[role=switch][aria-checked=true]').waitFor();
  assert.deepEqual(server.calls, ['GET /setting', 'PUT /setting', 'PUT /setting']);
});

test('the workspace switch shows that it is loading', async () => {
  let go = () => undefined as void;
  const held = new Promise<void>((resolve) => { go = resolve; });
  const tab = await open({ view: { enabled: false }, calls: [], wait: () => held }, 'owner', '/switch');
  await tab.getByRole('status', { name: 'Loading' }).waitFor();
  assert.equal(await tab.getByRole('switch').count(), 0);
  go();
  await tab.locator('[role=switch][aria-checked=false]').waitFor();
  assert.equal(await tab.getByRole('status', { name: 'Loading' }).count(), 0);
});

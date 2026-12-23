import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { getSettingsNavGroups } from '../lib/settings-navigation';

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
import { Toasts } from ${at('components/toast.tsx')};
import { YourDataSwitch } from ${at('components/your-data-switch.tsx')};
import Page from ${at('app/(app)/settings/your-data/page.tsx')};
window.__deftTestParams = {};
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(location.pathname === '/switch' ? YourDataSwitch : Page), createElement(Toasts)));`,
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

type Server = { view: any; status?: number; calls: string[]; answer?: (call: string) => { status: number; body?: unknown } | undefined };
async function open(server: Server, role = 'member', page = '/page') {
  const tab = await browser.newPage({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  tab.setDefaultTimeout(8000);
  await tab.route('**/*', (route: any) => {
    const { pathname } = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (pathname === page) return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css: built.css }) });
    if (pathname === '/api/auth/me') return json({ user: { id: 'viewer', name: 'V', email: 'v@example.test', timezone: 'UTC', role }, org: { id: 'org', name: 'Org', slug: 'org' } });
    if (!pathname.startsWith('/api/member-exports')) return route.abort();
    const call = `${route.request().method()} ${pathname.slice('/api/member-exports'.length) || '/'}`;
    server.calls.push(call);
    const said = server.answer?.(call);
    if (said) return json(said.body ?? {}, said.status);
    if (call.endsWith('/download')) {
      return route.fulfill({ status: 200, contentType: 'application/zip', headers: { 'Content-Disposition': 'attachment; filename="deft-data-org-2026-12-23.zip"', 'Access-Control-Expose-Headers': 'Content-Disposition' }, body: 'zip' });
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

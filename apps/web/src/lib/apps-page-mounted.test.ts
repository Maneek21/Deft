import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appStyles } from '../../test/mounted/app-styles';

// The one Apps page, mounted in Chromium: every kind of file goes through the
// one "Upload an app" button and reaches its existing endpoint. The server is
// a small fake that answers the way the module and App routes do.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const fixture = JSON.parse(readFileSync(path.join(web, 'test/fixtures/email-app-connect-journey.json'), 'utf8')) as {
  package: string; answers: Record<string, { status: number; body: any }>;
};
const ORIGIN = 'http://127.0.0.1';

const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => window.location.pathname; export const useSearchParams = () => new URLSearchParams(window.location.search); export const useParams = () => ({}); export const notFound = () => { throw new Error("not found"); }; export const redirect = () => {}; export const useRouter = () => ({ push(u) { window.location.assign(u); }, replace(u) { window.location.replace(u); }, refresh() {}, back() {}, prefetch() {} });',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
};

const APPS_PAGE = `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from ${JSON.stringify(path.join(web, 'src/lib/auth-context.tsx'))};
import { AppHeaderProvider } from ${JSON.stringify(path.join(web, 'src/components/app-header-context.tsx'))};
import { AppsClient } from ${JSON.stringify(path.join(web, 'src/app/(app)/settings/apps/apps-client.tsx'))};
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(AppHeaderProvider, null, createElement(AppsClient, {}))));`;

// With the app's own styles, as people see it. Without any, Chromium itself now and then
// stops answering for good when the mouse moves over what a chosen file has just brought up.
let html: Promise<string> | undefined;
const page = () => (html ??= appStyles(['src/app/(app)/settings/apps', 'src/components/apps', 'src/components/modules', 'src/components/ui', 'src/components/sidebar.tsx'])
  .then((css) => `<!doctype html><html class="dark"><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}\nbody{margin:0}</style></head><body><div id="root"></div><script src="/bundle.js"></script></body></html>`));

async function bundle(entry = APPS_PAGE): Promise<string> {
  const result = await build({
    stdin: { contents: entry, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' }, loader: { '.css': 'empty' },
    alias: { '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'), '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN), 'process.env.NEXT_PUBLIC_FEATURE_APPS': '"true"' },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  return result.outputFiles[0].text;
}

const hiring = (version: string, extra: Record<string, unknown> = {}) => ({
  schema_version: '1', id: 'workspace.hiring', slug: 'hiring', version, name: 'Hiring pipeline',
  collections: [{ key: 'candidates', name: 'Candidates', fields: [{ key: 'name', label: 'Name', type: 'text', required: true }] }], ...extra,
});
const vendors = { schema_version: '1', id: 'workspace.vendors', slug: 'vendors', version: '1.0.0', name: 'Vendor tracker', collections: [{ key: 'vendors', name: 'Vendors', fields: [{ key: 'name', label: 'Name', type: 'text' }] }] };
const installation = (manifest: any, digest: string) => ({ id: `inst-${manifest.slug}`, slug: manifest.slug, module_id: manifest.id, source: 'sideloaded', enabled: true, agent_access: 'none', active_version_id: 'v', manifest_digest: digest, owning_app_installation_id: null, manifest });
const MISFIT_LINE = 'Candidates → Name: now required, but empty in "Dana Example"';
const MISFIT = { error: MISFIT_LINE, code: 'MODULE_VALIDATION_ERROR', details: { lines: [MISFIT_LINE], record_count: 1 } };
const MISFIT_TEXT = `The file is fine, but 1 record in this app does not fit it: ${MISFIT_LINE} Nothing was saved.`;
const BUSY = { error: 'Another check is running. Try again in a few seconds.', code: 'MODULE_CHECK_BUSY' };
const file = (name: string, value: unknown) => ({ name, mimeType: 'application/json', buffer: Buffer.from(typeof value === 'string' ? value : JSON.stringify(value, null, 2)) });

// Failure-only diagnostics for a page that does not get on: what it shows and
// logged, where it went, which requests failed and which were still open. Methods and
// URLs only (every URL here is the test's own fixture origin); no headers or bodies.
// A page that gives no answer at all says which functions it is in.
async function watchPage(tab: any) {
  const consoleLines: string[] = [], failed: string[] = [], pending = new Set<any>(), went: string[] = [];
  tab.on('console', (message: any) => consoleLines.push(`${message.type()}: ${message.text()}`));
  tab.on('pageerror', (error: Error) => consoleLines.push(`pageerror: ${error.message}`));
  tab.on('framenavigated', (frame: any) => went.push(frame.url()));
  tab.on('request', (request: any) => pending.add(request));
  tab.on('requestfinished', (request: any) => pending.delete(request));
  tab.on('requestfailed', (request: any) => {
    pending.delete(request);
    failed.push(`${request.method()} ${request.url()} (${request.failure()?.errorText ?? 'unknown'})`);
  });
  // Turned on before anything hangs: a script that never ends can still be stopped by it.
  const inspector = await tab.context().newCDPSession(tab);
  await inspector.send('Debugger.enable');
  const whereItIs = async (): Promise<string> => {
    const paused = new Promise<any>((resolve) => { inspector.once('Debugger.paused', resolve); });
    void inspector.send('Debugger.pause').catch(() => undefined);
    const at = await Promise.race([paused, new Promise<null>((resolve) => { setTimeout(resolve, 3_000, null); })]);
    if (!at) return '(the page gave no answer, and no script in it could be stopped)';
    return ['(the page gave no answer; it is in)', ...at.callFrames.slice(0, 25).map((frame: any) =>
      `  ${frame.functionName || '(unnamed)'} ${frame.location.lineNumber + 1}:${frame.location.columnNumber + 1}`)].join('\n');
  };
  return (step: string) => async (error: Error) => {
    if (error?.name === 'TimeoutError') {
      const shown: string = tab.isClosed() ? '' : await tab.locator('body').innerText({ timeout: 3_000 }).catch(whereItIs);
      const last = (lines: string[]) => (lines.length ? lines.slice(-40).map((line) => `  ${line}`).join('\n') : '  (none)');
      console.log([
        `[apps-page diagnostics] ${step} timed out`,
        `url: ${tab.isClosed() ? '(page closed)' : tab.url()}`,
        `loaded (${went.length}):\n${last(went)}`,
        `shown:\n${shown.slice(0, 3_000)}`,
        `console (${consoleLines.length}, last 40):\n${last(consoleLines)}`,
        `failed requests (${failed.length}):\n${last(failed)}`,
        `pending requests (${pending.size}):\n${last([...pending].map((request) => `${request.method()} ${request.url()} [${request.resourceType()}]`))}`,
      ].join('\n'));
    }
    throw error;
  };
}

test('Apps page: one upload button routes every file kind to its existing endpoint', { timeout: 180_000 }, async () => {
  const script = await bundle();
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  const state = { modules: [installation(hiring('1.0.0'), 'sha256:active')] as any[], pairing: false, upgradeAnswer: 200, misfit: null as any, busy: false };
  const calls: Array<{ method: string; path: string; body: string | null; ifMatch?: string }> = [];
  try {
    const tab = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    tab.setDefaultTimeout(15_000);
    const diagnoseTimeout = await watchPage(tab);
    await tab.route('**/*', async (route: any) => {
      const request = route.request(), url = new URL(request.url()), method = request.method(), p = url.pathname;
      const reply = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.origin !== ORIGIN) return route.abort();
      if (p === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: script });
      if (!p.startsWith('/api/')) return route.fulfill({ contentType: 'text/html', body: await page() });
      if (method !== 'GET') calls.push({ method, path: p, body: request.postData(), ifMatch: request.headers()['if-match'] });
      if (p === '/api/auth/me') return reply(200, fixture.answers.auth_me.body);
      if (p === '/api/modules' && method === 'GET') return reply(200, { modules: state.modules });
      if (p === '/api/modules/bundled') return reply(200, { modules: [{ slug: 'contacts', module_id: 'com.deft.contacts', name: 'Contacts', description: 'People and companies.', version: '1.0.0', icon: 'users', installed: false }] });
      if (p === '/api/apps' && method === 'GET') return reply(200, { apps: [], developer_pairing: { available: state.pairing } });
      if (p === '/api/modules/sideload') { const manifest = JSON.parse(request.postData()); state.modules.push(installation(manifest, 'sha256:vendors')); return reply(201, { module: state.modules.at(-1) }); }
      if (p === '/api/modules/hiring/upgrade/check') return state.busy ? reply(429, BUSY) : state.misfit ? reply(400, state.misfit) : reply(200, { ok: true });
      if (p === '/api/modules/hiring/upgrade') {
        if (state.upgradeAnswer === 409) return reply(409, { error: 'The active module schema changed before the update started.', code: 'MODULE_CONFLICT' });
        state.modules[0] = installation(JSON.parse(request.postData()), 'sha256:next'); return reply(200, { module: state.modules[0] });
      }
      if (p === '/api/modules/bundled/contacts/install') return reply(201, { module: {} });
      if (p === '/api/apps/inspect') return reply(fixture.answers.inspect.status, { ...fixture.answers.inspect.body, inspection: { ...fixture.answers.inspect.body.inspection, package: JSON.parse(fixture.package) } });
      return reply(404, { error: 'Not found', code: 'NOT_FOUND' });
    });
    await tab.goto(`${ORIGIN}/settings/apps`);
    const owner = fixture.answers.auth_me.body as { user: { id: string }; org: { id: string } };
    const access = `header.${Buffer.from(JSON.stringify({ id: owner.user.id, org_id: owner.org.id, sid: 's', jti: 'j' })).toString('base64url')}.signature`;
    await tab.evaluate((token: string) => { localStorage.setItem('deft-access-token', token); localStorage.setItem('deft-refresh-token', token); }, access);
    await tab.reload();

    // Both lists on one page; pairing off means no Pair Codex.
    const installedList = tab.getByLabel('Installed apps');
    await installedList.getByRole('heading', { name: 'Hiring pipeline' }).waitFor();
    await tab.getByRole('button', { name: 'Install Contacts' }).waitFor();
    assert.equal(await tab.getByRole('button', { name: 'Pair Codex' }).count(), 0);
    const input = tab.getByLabel('Choose an app file');

    // A new app file, under any name, installs through sideload.
    await input.setInputFiles(file('my-vendors.json', vendors));
    await tab.getByRole('button', { name: 'Install Vendor tracker' }).click();
    await tab.getByText('Vendor tracker is installed.').waitFor();
    assert.equal(calls.at(-1)?.path, '/api/modules/sideload');
    assert.equal(JSON.parse(calls.at(-1)!.body!).id, 'workspace.vendors');

    // A stale upgrade shows the server's words and how to recover.
    state.upgradeAnswer = 409;
    await input.setInputFiles(file('hiring.json', hiring('1.1.0')));
    await tab.getByRole('button', { name: 'Update to v1.1.0' }).click();
    await tab.getByText(/schema changed before the update started\. Refresh and try again\./).waitFor();
    // The look before had said yes: the refusal takes the place of that, and of the button.
    assert.equal(await tab.getByText('everything in the app fits it', { exact: false }).count(), 0);
    assert.equal(await tab.getByRole('button', { name: 'Update to v1.1.0' }).count(), 0);
    assert.ok(await tab.getByRole('heading', { name: /Hiring pipeline v1\.0\.0/ }).evaluate((el: Element) => el === document.activeElement));

    // The same button upgrades an installed app, with its active digest.
    state.upgradeAnswer = 200;
    await input.setInputFiles(file('hiring.json', hiring('1.1.0')));
    await tab.getByRole('button', { name: 'Update to v1.1.0' }).click();
    await tab.getByText('Hiring pipeline is updated to v1.1.0. Every record was kept.').waitFor();
    assert.deepEqual({ path: calls.at(-1)?.path, ifMatch: calls.at(-1)?.ifMatch }, { path: '/api/modules/hiring/upgrade', ifMatch: 'sha256:active' });

    // A newer file that the records do not fit says so before the update, and offers none.
    state.misfit = MISFIT;
    await input.setInputFiles(file('hiring.json', hiring('1.2.0')));
    await tab.getByText(MISFIT_TEXT).waitFor();
    assert.equal(calls.at(-1)?.path, '/api/modules/hiring/upgrade/check');
    assert.equal(await tab.getByRole('button', { name: /^Update to/ }).count(), 0);
    await tab.getByRole('button', { name: 'Cancel', exact: true }).click();
    state.misfit = null;

    // Another check runs: that says nothing about the file, so it is the page's message.
    state.busy = true;
    await input.setInputFiles(file('hiring.json', hiring('1.2.0')));
    await tab.getByRole('status').getByText(BUSY.error).waitFor();
    assert.equal(await tab.getByText('Check the update').count(), 0);
    state.busy = false;

    // An App Kit package goes to inspect.
    await input.setInputFiles(file('app.deftapp.json', fixture.package));
    await tab.getByRole('button', { name: /Stage/ }).waitFor().catch(async (error: Error) => { throw new Error(`${error.message}; on screen: ${(await tab.locator('[role=alert],[role=status]').allInnerTexts()).join(' | ')}`); });
    assert.equal(calls.at(-1)?.path, '/api/apps/inspect');
    await tab.getByRole('button', { name: 'Cancel', exact: true }).click();

    // Wrong kinds never reach the server.
    const before = calls.length;
    await input.setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
    await tab.getByText('Choose a .json file.', { exact: false }).waitFor();
    await input.setInputFiles(file('broken.json', '{\n  "slug": "x",\n}'));
    await tab.getByText(/isn't valid JSON \(line 3/).waitFor();
    await input.setInputFiles(file('other.json', { hello: 'world' }));
    await tab.getByText("Deft can't tell what this file is.", { exact: false }).waitFor();
    assert.equal(calls.length, before);

    // Bundled apps install in one click.
    await tab.getByRole('button', { name: 'Install Contacts' }).click();
    await tab.getByText('Contacts is installed.').waitFor();
    assert.equal(calls.at(-1)?.path, '/api/modules/bundled/contacts/install');

    // Pairing reported as available shows Pair Codex.
    state.pairing = true;
    await tab.reload().catch(diagnoseTimeout('reload with pairing on'));
    await tab.getByRole('button', { name: 'Pair Codex' }).waitFor();
  } finally {
    await browser.close();
  }
});

test('Apps page: owners and admins are told which app cannot be read; the others stay, and a member is told nothing', { timeout: 180_000 }, async () => {
  const script = await bundle();
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  const me = fixture.answers.auth_me.body as { user: { id: string }; org: { id: string } };
  const LINE = /can't be read by this version of Deft/;
  try {
    for (const [role, unreadable, lines] of [
      ['admin', ['vendor-tracker', 'boat-register'], ['"vendor-tracker" can\'t be read by this version of Deft. Its records are kept.', '"boat-register" can\'t be read by this version of Deft. Its records are kept.']],
      ['owner', [], []],
      ['owner', undefined, []], // an older server
      ['member', ['vendor-tracker'], []],
    ] as const) {
      const tab = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      tab.setDefaultTimeout(15_000);
      await tab.route('**/*', async (route: any) => {
        const url = new URL(route.request().url()), p = url.pathname;
        const reply = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
        if (url.origin !== ORIGIN) return route.abort();
        if (p === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: script });
        if (!p.startsWith('/api/')) return route.fulfill({ contentType: 'text/html', body: await page() });
        if (p === '/api/auth/me') return reply(200, { ...me, user: { ...me.user, role } });
        if (p === '/api/modules') return reply(200, { modules: [installation(hiring('1.0.0'), 'sha256:active')],
          ...(unreadable && { unreadable_modules: unreadable.map((slug) => ({ id: `inst-${slug}`, slug, module_id: `workspace.${slug}`, source: 'sideloaded', enabled: true })) }) });
        if (p === '/api/modules/bundled') return reply(200, { modules: [] });
        if (p === '/api/apps') return reply(200, { apps: [], developer_pairing: { available: false } });
        return reply(404, { error: 'Not found', code: 'NOT_FOUND' });
      });
      await tab.goto(`${ORIGIN}/settings/apps`);
      const access = `header.${Buffer.from(JSON.stringify({ id: me.user.id, org_id: me.org.id, sid: 's', jti: 'j' })).toString('base64url')}.signature`;
      await tab.evaluate((token: string) => { localStorage.setItem('deft-access-token', token); localStorage.setItem('deft-refresh-token', token); }, access);
      await tab.reload();
      await tab.getByText('Hiring pipeline').first().waitFor();
      assert.deepEqual(await tab.getByText(LINE).allTextContents(), lines, `${role} ${unreadable}`);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('Apps page: a guest gets a plain no-access state and the page asks for no app lists', { timeout: 180_000 }, async () => {
  const script = await bundle();
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  const requested: string[] = [];
  try {
    const tab = await browser.newPage({ viewport: { width: 390, height: 844 } });
    tab.setDefaultTimeout(15_000);
    const me = JSON.parse(JSON.stringify(fixture.answers.auth_me.body));
    me.user.role = 'guest';
    await tab.route('**/*', async (route: any) => {
      const url = new URL(route.request().url()), p = url.pathname;
      if (url.origin !== ORIGIN) return route.abort();
      if (p === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: script });
      if (!p.startsWith('/api/')) return route.fulfill({ contentType: 'text/html', body: await page() });
      requested.push(p);
      if (p === '/api/auth/me') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(me) });
      return route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'Forbidden', code: 'FORBIDDEN' }) });
    });
    await tab.goto(`${ORIGIN}/settings/apps`);
    const access = `header.${Buffer.from(JSON.stringify({ id: me.user.id, org_id: me.org.id, sid: 's', jti: 'j' })).toString('base64url')}.signature`;
    await tab.evaluate((token: string) => { localStorage.setItem('deft-access-token', token); localStorage.setItem('deft-refresh-token', token); }, access);
    await tab.reload();
    await tab.getByText('Apps aren’t available to guests').waitFor();
    assert.equal(await tab.getByText(/did not load/).count(), 0);
    assert.equal(await tab.getByRole('button', { name: 'Upload an app' }).count(), 0);
    assert.ok(!requested.includes('/api/modules') && !requested.includes('/api/apps'), requested.join(', '));
  } finally {
    await browser.close();
  }
});

test('Apps page: templates install with no file, the Defty question sets access, and the editor checks, saves and refuses stale saves', { timeout: 180_000 }, async () => {
  const script = await bundle();
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  const contactsManifest = { schema_version: '1', id: 'com.deft.contacts', slug: 'contacts', version: '1.0.0', name: 'Contacts', collections: [{ key: 'people', name: 'People', fields: [{ key: 'name', label: 'Name', type: 'text' }] }] };
  const state = { modules: [installation(hiring('1.0.0'), 'sha256:active'), { ...installation(contactsManifest, 'sha256:contacts'), source: 'bundled' }] as any[], upgradeAnswer: 200, misfit: null as any, checkGate: null as Promise<void> | null, checkStatus: 400 };
  const calls: Array<{ method: string; path: string; body: string | null; ifMatch?: string }> = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
    const tab = await context.newPage();
    tab.setDefaultTimeout(15_000);
    const diagnoseTimeout = await watchPage(tab);
    await tab.route('**/*', async (route: any) => {
      const request = route.request(), url = new URL(request.url()), method = request.method(), p = url.pathname;
      const reply = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.origin !== ORIGIN) return route.abort();
      if (p === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: script });
      if (!p.startsWith('/api/')) return route.fulfill({ contentType: 'text/html', body: await page() });
      if (method !== 'GET') calls.push({ method, path: p, body: request.postData(), ifMatch: request.headers()['if-match'] });
      if (p === '/api/auth/me') return reply(200, fixture.answers.auth_me.body);
      if (p === '/api/modules' && method === 'GET') return reply(200, { modules: state.modules });
      if (p === '/api/modules/bundled') return reply(200, { modules: [] });
      if (p === '/api/apps' && method === 'GET') return reply(200, { apps: [], developer_pairing: { available: false } });
      if (p === '/api/modules/sideload') { state.modules.push(installation(JSON.parse(request.postData()), 'sha256:new')); return reply(201, { module: state.modules.at(-1) }); }
      if (method === 'PATCH' && p.startsWith('/api/modules/')) return reply(200, { module: {} });
      if (p === '/api/modules/hiring/upgrade/check') { await state.checkGate; return state.checkStatus === 0 ? route.abort() : state.misfit ? reply(400, state.misfit) : reply(200, { ok: true }); }
      if (p === '/api/modules/hiring/upgrade') {
        if (state.upgradeAnswer === 409) return reply(409, { error: 'The active module schema changed before the update started.', code: 'MODULE_CONFLICT' });
        state.modules[0] = installation(JSON.parse(request.postData()), 'sha256:next'); return reply(200, { module: state.modules[0] });
      }
      return reply(404, { error: 'Not found', code: 'NOT_FOUND' });
    });
    await tab.goto(`${ORIGIN}/settings/apps`);
    const owner = fixture.answers.auth_me.body as { user: { id: string }; org: { id: string } };
    const access = `header.${Buffer.from(JSON.stringify({ id: owner.user.id, org_id: owner.org.id, sid: 's', jti: 'j' })).toString('base64url')}.signature`;
    await tab.evaluate((token: string) => { localStorage.setItem('deft-access-token', token); localStorage.setItem('deft-refresh-token', token); }, access);
    await tab.reload();

    // A template installs under its new name, with no file anywhere.
    // Looking at it first sends nothing.
    await tab.getByRole('button', { name: 'Preview the Vendor tracker template' }).click();
    await tab.getByRole('region', { name: 'Status: Active' }).getByText('Acme Hosting', { exact: true }).waitFor();
    assert.equal(calls.length, 0);
    await tab.getByLabel('Name', { exact: true }).fill('Suppliers');
    await tab.getByRole('button', { name: 'Install Suppliers' }).click();
    await tab.getByText(/^Suppliers( is installed|: The app is installed)/).waitFor();
    const installed = JSON.parse(calls.find((call) => call.path === '/api/modules/sideload')!.body!);
    assert.deepEqual([installed.name, installed.slug, installed.id], ['Suppliers', 'suppliers', 'workspace.suppliers']);

    // Answering yes to the Defty question sets read access after install.
    await tab.getByLabel('Choose an app file').setInputFiles(file('vendors.json', vendors));
    await tab.getByRole('radio', { name: 'Yes' }).check().catch(diagnoseTimeout('the question about Defty after a file was chosen'));
    await tab.getByRole('button', { name: 'Install Vendor tracker' }).click();
    await tab.getByText('Vendor tracker is installed and Defty can read its records.').waitFor();
    assert.deepEqual(calls.filter((call) => call.method === 'PATCH').map((call) => [call.path, JSON.parse(call.body!)]), [['/api/modules/vendors', { agent_access: 'read' }]]);

    // A second one gets a number: the look before adding says so, in the name, on the button and in the questions.
    await tab.getByRole('button', { name: 'Preview the Vendor tracker template' }).click();
    assert.equal(await tab.getByLabel('Name', { exact: true }).inputValue(), 'Vendor tracker 2');
    await tab.getByRole('button', { name: 'Install Vendor tracker 2' }).waitFor();
    assert.equal(await tab.getByText('Look in the app “Vendor tracker 2”.').count(), 3);
    await tab.getByLabel('Name', { exact: true }).fill('Suppliers');
    assert.equal(await tab.getByText('Look in the app “Suppliers 2”.').count(), 3, 'also a name that is typed');
    await tab.getByRole('button', { name: 'Back to all starters' }).click();

    // Edit: Check reports the bumped version; a stale save shows the 409; a good save upgrades with If-Match.
    await tab.getByRole('button', { name: 'Edit Hiring pipeline' }).click();
    const editor = tab.getByLabel('Hiring pipeline app file');
    await editor.fill((await editor.inputValue()).replace('"label": "Name"', '"label": "Full name"'));
    await tab.getByRole('button', { name: 'Check', exact: true }).click();
    await tab.getByText('Looks good. Saving will update Hiring pipeline to v1.0.1.').waitFor();
    const checked = calls.at(-1)!;
    assert.deepEqual([checked.path, checked.ifMatch, JSON.parse(checked.body!).version], ['/api/modules/hiring/upgrade/check', 'sha256:active', '1.0.1']);
    // Check says it when the records do not fit, and that the file is fine.
    state.misfit = MISFIT;
    await tab.getByRole('button', { name: 'Check', exact: true }).click();
    await tab.getByRole('alert').getByText(MISFIT_TEXT).waitFor();
    assert.equal(await tab.getByText('Looks good.', { exact: false }).count(), 0);
    // A failure that comes after the text was changed is about the old text.
    let answer!: () => void;
    const holdCheck = () => { state.checkGate = new Promise<void>((done) => { answer = done; }); };
    const checkButton = tab.getByRole('button', { name: 'Check', exact: true });
    const checkRuns = () => tab.locator('button:has-text("Check"):disabled').waitFor();
    holdCheck(); state.checkStatus = 0;
    await checkButton.click(); await checkRuns();
    await editor.fill(`${await editor.inputValue()} `);
    answer();
    await tab.locator('button:has-text("Check"):enabled').waitFor();
    assert.equal(await tab.getByRole('alert').count(), 0);
    // Close works while a Check runs, and its late answer goes nowhere.
    state.checkStatus = 400;
    const kept = await editor.inputValue();
    holdCheck();
    await checkButton.click(); await checkRuns();
    await tab.getByRole('button', { name: 'Close the Hiring pipeline file' }).click();
    await editor.waitFor({ state: 'detached' });
    await tab.getByRole('button', { name: 'Edit Hiring pipeline' }).click();
    await editor.waitFor();
    const answered = tab.waitForResponse((response: any) => response.url().endsWith('/upgrade/check'));
    answer(); await answered;
    await editor.fill(kept.trimEnd());
    assert.equal(await tab.getByText(MISFIT_TEXT).count(), 0);
    state.checkGate = null;
    state.misfit = null;
    state.upgradeAnswer = 409;
    await tab.getByRole('button', { name: 'Save', exact: true }).click();
    await tab.getByText(/schema changed before the update started\. Refresh and try again\./).waitFor();
    state.upgradeAnswer = 200;
    await tab.getByRole('button', { name: 'Save', exact: true }).click();
    await tab.getByText('Saved. Hiring pipeline is now v1.0.1, and every record was kept.').waitFor();
    const save = calls.filter((call) => call.path === '/api/modules/hiring/upgrade').at(-1)!;
    assert.equal(save.ifMatch, 'sha256:active');
    assert.equal(JSON.parse(save.body!).version, '1.0.1');

    // Someone else updates the app while edits are open: the edits stay, the page says so,
    // and Save still checks against the version they started from, so it cannot overwrite.
    await editor.fill((await editor.inputValue()).replace('"label": "Full name"', '"label": "Legal name"'));
    state.modules[0] = installation(hiring('1.0.5'), 'sha256:elsewhere');
    await tab.evaluate(() => (window as any).__deftDeliver('module:updated', { slug: 'hiring' }));
    await tab.getByText('Someone else updated this app after you opened it', { exact: false }).waitFor();
    assert.match(await editor.inputValue(), /"label": "Legal name"/);
    state.upgradeAnswer = 409;
    await tab.getByRole('button', { name: 'Save', exact: true }).click();
    await tab.getByText(/schema changed before the update started/).waitFor();
    assert.equal(calls.filter((call) => call.path === '/api/modules/hiring/upgrade').at(-1)!.ifMatch, 'sha256:next');
    state.upgradeAnswer = 200;
    await tab.getByRole('button', { name: 'Undo changes' }).click();
    assert.match(await editor.inputValue(), /"version": "1\.0\.5"/);

    // A broken edit is caught before anything is sent.
    const before = calls.length;
    await editor.fill('{ "slug": ');
    await tab.getByRole('button', { name: 'Check', exact: true }).click();
    await tab.getByText(/isn.t valid JSON/).waitFor();
    assert.equal(calls.length, before);

    // Download saves the active file.
    const [download] = await Promise.all([tab.waitForEvent('download'), tab.getByRole('button', { name: 'Download the file of Contacts' }).click()]);
    assert.equal(download.suggestedFilename(), 'contacts.app.json');

    // A bundled app's file is read-only, with the reason.
    await tab.getByRole('button', { name: 'View the file of Contacts' }).click();
    assert.equal(await tab.getByLabel('Contacts app file').getAttribute('readonly'), '');
    await tab.getByText('This app comes with Deft and updates with Deft.', { exact: false }).waitFor();
    assert.equal(await tab.getByRole('button', { name: 'Save', exact: true }).count(), 0);
  } finally {
    await browser.close();
  }
});

// The page beside the side menu, as the app shows them. The menu draws no error of its own, so a line says what it holds;
// another line reads an address under /api/apps/ that is not one of the two lists.
const PAGE_AND_MENU = `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider, useAuth } from ${JSON.stringify(path.join(web, 'src/lib/auth-context.tsx'))};
import { AppHeaderProvider } from ${JSON.stringify(path.join(web, 'src/components/app-header-context.tsx'))};
import { AppsClient } from ${JSON.stringify(path.join(web, 'src/app/(app)/settings/apps/apps-client.tsx'))};
import { Sidebar } from ${JSON.stringify(path.join(web, 'src/components/sidebar.tsx'))};
import { useAppGrantManagement, useAppNavigation } from ${JSON.stringify(path.join(web, 'src/hooks/use-apps.ts'))};
const words = (state) => (state.isLoading ? 'loading' : state.error ? 'failed: ' + state.error.message : 'fine');
const Menu = () => {
  const navigation = useAppNavigation(), grants = useAppGrantManagement('app-1');
  return createElement('div', null, createElement(Sidebar, { spaces: [], activeSpaceId: null, onSelectSpace() {}, presence: new Map(), mobileOpen: false, setMobileOpen() {} }),
    createElement('p', { id: 'menu-state' }, words(navigation)), createElement('p', { id: 'grants-state' }, words(grants)));
};
const Screen = () => (useAuth().user ? createElement('div', null, createElement(Menu), window.location.pathname === '/settings/apps' ? createElement(AppsClient, {}) : null) : null);
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(AppHeaderProvider, null, createElement(Screen))));`;

type Answer = { status: number; body: string; type?: string } | 'offline';
const json = (status: number, body: unknown): Answer => ({ status, body: JSON.stringify(body) });
/** What the API answers a signed-in owner at both addresses when DEFT_APPS_ENABLED is false: nothing is mounted there. */
const APPS_OFF: Answer = { status: 404, type: 'text/plain; charset=UTF-8', body: '404 Not Found' };
const NO_APPS = json(200, { apps: [], developer_pairing: { available: false } });
const NO_NAVIGATION = json(200, { navigation: [] });
const BROKEN = json(500, { error: 'Internal error', code: 'INTERNAL_ERROR' });
const WARNING = /Some apps did not load/;

test('Apps page: a server with Apps off is not a failure, and every other answer still is', { timeout: 180_000 }, async (t) => {
  const script = await bundle(PAGE_AND_MENU);
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  const open = async (state: { apps: Answer; navigation: Answer; modules?: Answer }, at = '/settings/apps') => {
    const tab = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    tab.setDefaultTimeout(15_000);
    await tab.route('**/*', async (route: any) => {
      const url = new URL(route.request().url()), p = url.pathname;
      const reply = (answer: Answer) => (answer === 'offline' ? route.abort('internetdisconnected')
        : route.fulfill({ status: answer.status, contentType: answer.type ?? 'application/json', body: answer.body }));
      if (url.origin !== ORIGIN) return route.abort();
      if (p === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: script });
      if (!p.startsWith('/api/')) return route.fulfill({ contentType: 'text/html', body: await page() });
      if (p === '/api/auth/me') return reply(json(200, fixture.answers.auth_me.body));
      if (p === '/api/modules') return reply(state.modules ?? json(200, { modules: [installation(hiring('1.0.0'), 'sha256:active')] }));
      if (p === '/api/modules/bundled') return reply(json(200, { modules: [] }));
      if (p === '/api/apps') return reply(state.apps);
      if (p === '/api/apps/navigation') return reply(state.navigation);
      return reply(APPS_OFF);
    });
    const owner = fixture.answers.auth_me.body as { user: { id: string }; org: { id: string } };
    const access = `header.${Buffer.from(JSON.stringify({ id: owner.user.id, org_id: owner.org.id, sid: 's', jti: 'j' })).toString('base64url')}.signature`;
    await tab.addInitScript((token: string) => { localStorage.setItem('deft-access-token', token); localStorage.setItem('deft-refresh-token', token); }, access);
    await tab.goto(`${ORIGIN}${at}`);
    return tab;
  };
  const settled = async (tab: any, id: string): Promise<string> => {
    await tab.waitForFunction((at: string) => (document.getElementById(at)?.textContent ?? 'loading') !== 'loading', id);
    return tab.locator(`#${id}`).innerText();
  };
  const listed = (tab: any) => tab.getByLabel('Installed apps').getByRole('heading', { name: 'Hiring pipeline' });
  const inMenu = (tab: any) => tab.locator('a[href="/modules/hiring"]').filter({ hasText: 'Hiring pipeline' }).first();
  try {
    await t.test('both addresses answer 404, as the API does with Apps off', async () => {
      const state = { apps: APPS_OFF, navigation: APPS_OFF };
      const tab = await open(state);
      await listed(tab).waitFor();
      const menu = await settled(tab, 'menu-state');
      assert.equal(await tab.getByText(WARNING).count(), 0, 'no warning that apps did not load');
      assert.equal(menu, 'fine', 'the menu holds no error');
      assert.equal(await tab.getByRole('button', { name: 'Pair Codex' }).count(), 0);
      assert.match(await settled(tab, 'grants-state'), /^failed: /, 'a 404 from another address stays a failure');
      await tab.close();
      const chat = await open(state, '/inbox');
      await inMenu(chat).waitFor();
      assert.equal(await settled(chat, 'menu-state'), 'fine');
      await chat.close();
    });

    const failures: Array<[string, Answer]> = [['500', BROKEN], ['403', json(403, { error: 'Forbidden', code: 'FORBIDDEN' })],
      ['429', json(429, { error: 'Too many requests', code: 'RATE_LIMITED' })], ['an answer that is not JSON', { status: 200, body: '<html>' }], ['offline', 'offline']];
    for (const [name, answer] of failures) {
      await t.test(`/api/apps: ${name} warns, and Try again brings the list back`, async () => {
        const state = { apps: answer, navigation: NO_NAVIGATION };
        const tab = await open(state);
        await tab.getByRole('alert').getByText(WARNING).waitFor();
        await listed(tab).waitFor();
        assert.match(await settled(tab, 'menu-state'), /^failed: /);
        state.apps = NO_APPS;
        await tab.getByRole('button', { name: 'Try again' }).click();
        await tab.getByText(WARNING).waitFor({ state: 'detached' });
        await listed(tab).waitFor();
        assert.equal(await settled(tab, 'menu-state'), 'fine');
        await tab.close();
      });
    }

    await t.test('/api/apps/navigation: 500 stays an error of the menu, which still shows the apps', async () => {
      const tab = await open({ apps: NO_APPS, navigation: BROKEN }, '/inbox');
      await inMenu(tab).waitFor();
      assert.equal(await settled(tab, 'menu-state'), 'failed: Internal error');
      await tab.close();
    });

    await t.test('offline: no list loads, and Try again brings it back', async () => {
      const state: Parameters<typeof open>[0] = { apps: 'offline', navigation: 'offline', modules: 'offline' };
      const tab = await open(state);
      await tab.getByText('Apps did not load', { exact: true }).waitFor();
      assert.match(await settled(tab, 'menu-state'), /^failed: /);
      Object.assign(state, { apps: NO_APPS, navigation: NO_NAVIGATION, modules: undefined });
      await tab.getByRole('button', { name: 'Try again' }).click();
      await listed(tab).waitFor();
      assert.equal(await tab.getByText(WARNING).count(), 0);
      await tab.close();
    });
  } finally {
    await browser.close();
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { fetchOutsideFile, openOutsideFile } from '../lib/file-links';

// Download links for files in drives, mounted in Chromium with the API mocked:
// the page someone with a link sees, the file page's links and Share outside,
// the same in a file's row menu on its drive's page, and Settings → Links
// outside. Each screen is the real page component.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const TOKEN = 'T'.repeat(43);
const OTHER = 'U'.repeat(43);
const GONE = 'This link doesn’t work any more';
const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};
const session = `h.${Buffer.from(JSON.stringify({ id: 'me', org_id: 'org', sid: 's', jti: 'j' })).toString('base64url')}.s`;

let bundled: Promise<{ js: string; css: string }> | null = null;
const bundle = () => bundled ??= (async () => {
  const at = (file: string) => JSON.stringify(path.join(web, 'src', file));
  const extraNodePaths = process.env.NODE_PATH
    ? process.env.NODE_PATH.split(path.delimiter).filter(Boolean)
    : undefined;
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from ${at('lib/auth-context.tsx')};
import Outside from ${at('app/f/link/page.tsx')};
import FilePage from ${at('app/(app)/f/[fileId]/page.tsx')};
import DrivePage from ${at('app/(app)/drive/[driveId]/page.tsx')};
import Settings from ${at('app/(app)/settings/links/page.tsx')};
window.__deftTestParams = { fileId: 'file1', driveId: 'd1' };
const Page = { '/f/link': Outside, '/f/file1': FilePage, '/drive/d1': DrivePage, '/settings/links': Settings }[location.pathname];
window.__root = createRoot(document.getElementById('root'));
window.__root.render(createElement(AuthProvider, null, createElement(Page)));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    ...(extraNodePaths && extraNodePaths.length > 0 ? { nodePaths: extraNodePaths } : {}),
    alias: { '@': path.join(web, 'src') }, loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: path.join(web, 'test/mounted/next-navigation.tsx') }));
        b.onResolve({ filter: /^next\/(link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  return { js: result.outputFiles[0].text as string, css: await appStyles(['src/app', 'src/components/controls', 'src/components/drive', 'src/components/auth-screen.tsx', 'src/components/empty-state.tsx']) };
})();

type Seen = { method: string; path: string; body: any; headers: Record<string, string> };
type Answer = { status?: number; body: unknown; type?: string } | null;

async function openPage(browser: any, address: string, answer: (seen: Seen) => Answer | Promise<Answer>, options: { role?: string; phone?: boolean; timezone?: string } = {}) {
  const { js, css } = await bundle();
  const context = await browser.newContext({ viewport: options.phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, hasTouch: Boolean(options.phone), timezoneId: options.timezone });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: ORIGIN });
  const tab = await context.newPage();
  tab.setDefaultTimeout(6000);
  const seen: Seen[] = [];
  const outside: string[] = [];
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== ORIGIN) { outside.push(request.url()); return route.abort(); }
    if (url.pathname === address.split(/[#?]/)[0]) return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) });
    if (!url.pathname.startsWith('/api/')) return route.abort();
    const send = (status: number, body: unknown, type = 'application/json') =>
      route.fulfill({ status, contentType: type, body: type === 'application/json' ? JSON.stringify(body) : String(body) });
    if (url.pathname === '/api/auth/me') {
      return send(200, { user: { id: 'me', name: 'Mira Sol', email: 'mira@example.test', timezone: 'UTC', role: options.role ?? 'member' }, org: { id: 'org', name: 'Org', slug: 'org' } });
    }
    const one = { method: request.method(), path: url.pathname + url.search, body: request.postDataJSON?.() ?? null, headers: request.headers() };
    seen.push(one);
    const got = await answer(one);
    return got ? send(got.status ?? 200, got.body, got.type) : send(404, { error: 'Not found', code: 'NOT_FOUND' });
  });
  await tab.goto(`${ORIGIN}${address}`);
  if (options.role) await tab.evaluate((value: string) => { localStorage.setItem('deft-access-token', value); localStorage.setItem('deft-refresh-token', value); }, session);
  await tab.addScriptTag({ content: js });
  return { tab, seen, outside };
}

let browser: any;
test.before(async () => {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});
test.after(async () => { await browser?.close(); });

const SHARED = { workspace_name: 'Larkspur Freight', file_name: 'Depot plan.pdf', size_bytes: 2048, expires_at: inDays(7) };

test('someone with a link sees the workspace, the file, its size and its end; opening asks for no bytes and sends the token only in a body', async () => {
  for (const phone of [false, true]) {
    const { tab, seen, outside } = await openPage(browser, `/f/link#${TOKEN}`, (r) => (r.path === '/api/file-links/open' ? { body: SHARED } : null), { phone });
    await tab.getByRole('heading', { name: 'Depot plan.pdf' }).waitFor();
    const text = await tab.locator('main').innerText();
    for (const part of ['Larkspur Freight', '2 KB', 'This link ends on']) assert.ok(text.includes(part), part);
    await tab.waitForTimeout(300);
    assert.deepEqual(seen.map((r) => [r.method, r.path, r.body]), [['POST', '/api/file-links/open', { token: TOKEN }]]);
    assert.ok(!Object.values(seen[0]!.headers).some((value) => value.includes(TOKEN)), 'not in a header');
    assert.equal(seen[0]!.headers.authorization, undefined);
    assert.deepEqual(outside, [], 'nothing outside this address');
    assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'fits the width');
    await tab.context().close();
  }
});

test('Download saves the file under its name, by keyboard too, and one press asks once', async () => {
  const { tab, seen } = await openPage(browser, `/f/link#${TOKEN}`, (r) => (r.path === '/api/file-links/open' ? { body: SHARED }
    : { body: 'the bytes', type: 'application/pdf' }));
  const button = tab.getByRole('button', { name: 'Download' });
  await button.focus();
  const [saved] = await Promise.all([tab.waitForEvent('download'), tab.keyboard.press('Enter')]);
  assert.equal(saved.suggestedFilename(), 'Depot plan.pdf');
  await tab.getByRole('status').filter({ hasText: 'Downloaded' }).waitFor();
  assert.equal(seen.filter((r) => r.path === '/api/file-links/download').length, 1);
  assert.equal(new URL(tab.url()).pathname, '/f/link', 'the file never opens in the tab');
  await tab.context().close();
});

test('a link that stopped, a wrong one and none at all show the same words; so does one that stops before Download', async () => {
  const texts: string[] = [];
  for (const [address, status] of [[`/f/link#${TOKEN}`, 404], ['/f/link#x', 404], ['/f/link#%%%', 400], ['/f/link', 404]] as const) {
    const { tab } = await openPage(browser, address, () => ({ status, body: { error: 'x', code: 'x' } }));
    await tab.getByRole('heading', { name: GONE }).waitFor();
    texts.push(await tab.locator('main').innerText());
    await tab.context().close();
  }
  assert.equal(new Set(texts).size, 1);
  const { tab } = await openPage(browser, `/f/link#${TOKEN}`, (r) => (r.path === '/api/file-links/open' ? { body: SHARED } : { status: 404, body: {} }));
  await tab.getByRole('button', { name: 'Download' }).click();
  await tab.getByRole('heading', { name: GONE }).waitFor();
  assert.equal(await tab.getByText('Depot plan.pdf').count(), 0);
  await tab.context().close();
});

test('every refusal is read to its end, so its request is finished', async (t) => {
  for (const status of [400, 404, 413, 429, 503]) {
    const answers: Response[] = [];
    t.mock.method(globalThis, 'fetch', async () => { answers.push(Response.json({ error: 'x', code: 'x' }, { status })); return answers.at(-1)!; });
    assert.equal((await openOutsideFile(TOKEN)).ok, false);
    assert.equal((await fetchOutsideFile(TOKEN, new AbortController().signal)).ok, false);
    assert.deepEqual(answers.map((answer) => answer.bodyUsed), [true, true], String(status));
    t.mock.restoreAll();
  }
});

test('a busy or unreachable server offers another try, and a new link in the same tab opens that one', async () => {
  let status = 429;
  let refused = 'RATE_LIMITED';
  const { tab, seen } = await openPage(browser, `/f/link#${TOKEN}`, () => (status === 200 ? { body: SHARED } : { status, body: { error: 'x', code: refused } }));
  await tab.getByRole('alert').filter({ hasText: 'Wait a minute' }).waitFor();
  for (const [code, words] of [['BUSY', 'Too many downloads are running'], ['PAUSED', 'Downloads are paused'], ['INTERNAL_ERROR', 'Something went wrong']] as const) {
    status = 503;
    refused = code;
    await tab.getByRole('button', { name: 'Try again' }).click();
    await tab.getByRole('alert').filter({ hasText: words }).waitFor();
  }
  status = 200;
  await tab.getByRole('button', { name: 'Try again' }).click();
  await tab.getByRole('heading', { name: 'Depot plan.pdf' }).waitFor();
  await Promise.all([
    tab.waitForResponse((res: any) => {
      const req = res.request();
      const url = new URL(res.url());
      if (req.method() !== 'POST' || url.pathname !== '/api/file-links/open' || url.search !== '') {
        return false;
      }
      try {
        const body = req.postDataJSON?.();
        return (
          body !== null &&
          typeof body === 'object' &&
          !Array.isArray(body) &&
          Object.getPrototypeOf(body) === Object.prototype &&
          Object.keys(body).length === 1 &&
          Object.prototype.hasOwnProperty.call(body, 'token') &&
          body.token === OTHER
        );
      } catch {
        return false;
      }
    }),
    tab.evaluate((next: string) => { location.hash = next; }, OTHER),
  ]);
  assert.equal(seen.at(-1)!.body.token, OTHER);
  await tab.context().close();
});

test('another link opened during a download stops it, and its own Download works; leaving the page stops one too', async () => {
  let finish: (() => void) | null = null;
  const { tab, seen } = await openPage(browser, `/f/link#${TOKEN}`, async (r) => {
    if (r.path === '/api/file-links/open') return { body: { ...SHARED, file_name: r.body.token === OTHER ? 'Other.pdf' : 'Depot plan.pdf' } };
    if (r.body.token === TOKEN) await new Promise<void>((resolve) => { finish = resolve; });
    return { body: 'the bytes', type: 'application/pdf' };
  });
  const stopped: string[] = [];
  tab.on('requestfailed', (request: any) => { if (request.url().endsWith('/download')) stopped.push(request.postDataJSON().token); });
  await tab.getByRole('button', { name: 'Download' }).click();
  await tab.getByRole('button', { name: 'Downloading…' }).waitFor();
  await tab.evaluate((next: string) => { location.hash = next; }, OTHER);
  await tab.getByRole('heading', { name: 'Other.pdf' }).waitFor();
  const button = tab.getByRole('button', { name: 'Download', exact: true });
  await button.waitFor();
  assert.equal(await button.isEnabled(), true);
  assert.deepEqual(stopped, [TOKEN]);
  const [saved] = await Promise.all([tab.waitForEvent('download'), button.click()]);
  assert.equal(saved.suggestedFilename(), 'Other.pdf');
  await tab.getByRole('status').filter({ hasText: 'Downloaded' }).waitFor();
  finish!();
  await tab.evaluate((next: string) => { location.hash = next; }, TOKEN);
  await tab.getByRole('heading', { name: 'Depot plan.pdf' }).waitFor();
  await tab.getByRole('button', { name: 'Download' }).click();
  await tab.getByRole('button', { name: 'Downloading…' }).waitFor();
  await tab.evaluate(() => { (window as any).__root.unmount(); });
  await tab.waitForTimeout(200);
  assert.deepEqual(stopped, [TOKEN, TOKEN]);
  assert.equal(seen.filter((r) => r.path === '/api/file-links/download').length, 3);
  finish!();
  await tab.context().close();
});

test('the page has the default highlight whatever a person chose, and its end names the time zone', async () => {
  const { tab } = await openPage(browser, `/f/link#${TOKEN}`, () => ({ body: { ...SHARED, expires_at: '2027-01-15T12:30:00.000Z' } }), { role: 'member', timezone: 'Asia/Kolkata' });
  await tab.getByText('This link ends on January 15, 2027 at 6:00 PM GMT+5:30.').waitFor();
  const fill = () => tab.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--hl-fill').trim());
  const violet = await fill();
  await tab.evaluate(() => { localStorage.setItem('deft-accent', 'moss'); document.documentElement.setAttribute('data-accent', 'moss'); });
  assert.equal(await fill(), violet);
  await tab.context().close();
});

// ---------------------------------------------------------------------------

const FILE = {
  id: 'file1', drive_id: 'd1', folder_id: null, name: 'depot-plan.txt', size_bytes: 40, mime_type: 'text/plain', kind: 'text', version_count: 2, preview: 'none',
  download_only: false, created_by: 'me', created_at: inDays(-3), updated_by: 'me', updated_at: inDays(-1),
};
const link = (id: string, more: object = {}) => ({
  id, created_by_name: 'Omar Fenwick', created_at: inDays(-1), expires_at: inDays(6), download_count: 0, last_downloaded_at: null, works: true,
  version_number: 2, current_version: true, ...more,
});
type FileState = { enabled: boolean; links: any[]; canEdit?: boolean; history?: boolean; refuse?: { status: number; body: unknown } };
const fileApi = (state: FileState) => (r: Seen): Answer => {
  if (r.path === '/api/drive-files/capabilities') return { body: { files_enabled: true, max_file_bytes: 1e6, pdf_viewer: false, links_outside: state.enabled } };
  if (r.path === '/api/members') return { body: [{ id: 'me', name: 'Mira Sol' }] };
  if (r.path === '/api/drive-files/file1') {
    return { body: { file: FILE, drive: { id: 'd1', name: 'Depots', kind: 'open' }, folders: [], role: 'edit', can_edit: state.canEdit ?? true, can_see_versions: state.history ?? true, can_delete_forever: false } };
  }
  if (r.path === '/api/drive-files/file1/versions') return { body: { versions: [] } };
  if (r.path === '/api/drive-files/file1/links' && r.method === 'GET') return { body: { enabled: state.enabled, links: state.links } };
  if (r.path === '/api/drive-files/file1/links' && r.method === 'POST') {
    if (state.refuse) return state.refuse;
    state.links = [link('new'), ...state.links];
    return { status: 201, body: { link: { id: 'new', expires_at: inDays(r.body.days) }, path: `/f/link#${TOKEN}` } };
  }
  if (r.path.endsWith('/copy')) return { body: { path: `/f/link#${OTHER}` } };
  if (r.method === 'DELETE') { state.links = state.links.filter((l) => !r.path.endsWith(`/${l.id}`)); return { body: { success: true } }; }
  return null;
};

test('Share outside: says what the link does, ends after 7 days unless changed, and shows the link to copy', async () => {
  const { tab, seen } = await openPage(browser, '/f/file1', fileApi({ enabled: true, links: [] }), { role: 'member' });
  await tab.getByRole('button', { name: 'More actions for depot-plan.txt' }).click();
  await tab.getByRole('menuitem', { name: 'Share outside' }).click();
  const dialog = tab.getByRole('dialog', { name: 'Share “depot-plan.txt” outside' });
  await dialog.getByText('Anyone with this link can download this version of the file until it ends.').waitFor();
  await dialog.getByRole('button', { name: 'Ends after: 7 days' }).click();
  await tab.getByRole('menuitemradio', { name: '90 days' }).waitFor();
  assert.deepEqual(await tab.getByRole('menuitemradio').allInnerTexts(), ['1 day', '7 days', '30 days', '90 days']);
  await tab.getByRole('menuitemradio', { name: '30 days' }).click();
  await dialog.getByRole('button', { name: 'Make link' }).click();
  const ready = tab.getByRole('dialog', { name: 'Your link is ready' });
  assert.equal(await ready.getByRole('textbox', { name: 'Link' }).inputValue(), `${ORIGIN}/f/link#${TOKEN}`);
  assert.deepEqual(seen.find((r) => r.method === 'POST')!.body, { days: 30, version: 2 });
  await ready.getByRole('button', { name: 'Copy' }).click();
  await ready.getByText('Link copied.').waitFor();
  assert.equal(await tab.evaluate(() => navigator.clipboard.readText()), `${ORIGIN}/f/link#${TOKEN}`);
  await ready.getByRole('button', { name: 'Done' }).click();
  await tab.locator('[data-file-link]').waitFor();
  assert.equal(await tab.locator('[data-file-link]').count(), 1);
  await tab.context().close();
});

test('a refusal is shown in the dialog', async () => {
  const { tab } = await openPage(browser, '/f/file1', fileApi({ enabled: true, links: [], refuse: { status: 409, body: { error: 'A file can have 20 links at a time. Turn one off first.', code: 'TOO_MANY_LINKS' } } }), { role: 'member' });
  await tab.getByRole('button', { name: 'Share outside' }).click();
  await tab.getByRole('button', { name: 'Make link' }).click();
  await tab.getByRole('alert').filter({ hasText: '20 links at a time' }).waitFor();
  await tab.context().close();
});

test('the file’s links: who, when, how often; Copy, and Turn off after a question', async () => {
  const state: FileState = { enabled: true, links: [
    link('a', { download_count: 3, last_downloaded_at: new Date(Date.now() - 2 * 3_600_000).toISOString() }),
    link('b', { works: false, version_number: 1, current_version: false }),
  ] };
  const { tab, seen } = await openPage(browser, '/f/file1', fileApi(state), { role: 'member', phone: true });
  const rows = tab.locator('[data-file-link]');
  await rows.first().waitFor();
  const [a, b] = await rows.allInnerTexts();
  assert.match(a!, /Ends .*\n[\s\S]*Made by Omar Fenwick, 1d ago[\s\S]*Downloaded 3 times, last 2h ago/);
  assert.match(b!, /Version 1[\s\S]*Not downloaded yet[\s\S]*Doesn’t work now: Omar Fenwick can no longer share this file\./);
  assert.equal(await rows.nth(1).getByRole('button', { name: /^Copy/ }).count(), 0);
  await rows.first().getByRole('button', { name: /^Copy the link that ends/ }).click();
  await tab.getByText('Link copied.').waitFor();
  assert.equal(await tab.evaluate(() => navigator.clipboard.readText()), `${ORIGIN}/f/link#${OTHER}`);
  await rows.first().getByRole('button', { name: /^Turn off/ }).click();
  assert.equal(seen.filter((r) => r.method === 'DELETE').length, 0, 'asked first');
  await tab.getByRole('dialog', { name: 'Turn off this link?' }).getByRole('button', { name: 'Turn off' }).click();
  await tab.getByText('Link turned off.').waitFor();
  assert.deepEqual(seen.filter((r) => r.method === 'DELETE').map((r) => r.path), ['/api/drive-files/file1/links/a']);
  assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'fits the phone');
  await tab.context().close();
});

test('the link of someone who left: their name with (left), and that the file was moved when that stopped it', async () => {
  const state: FileState = { enabled: true, links: [
    link('a', { kept: true, maker_left: true, moved: false }),
    link('b', { works: false, kept: true, maker_left: true, moved: true }),
    link('c', { works: false, kept: true, maker_left: true, moved: false }),
    link('d', { kept: true, maker_left: false, moved: false }),
  ] };
  const { tab } = await openPage(browser, '/f/file1', fileApi(state), { role: 'member', phone: true });
  const rows = tab.locator('[data-file-link]');
  await rows.first().waitFor();
  const [a, b, c, d] = await rows.allInnerTexts();
  assert.match(a!, /Made by Omar Fenwick \(left\), 1d ago/);
  assert.doesNotMatch(a!, /Doesn’t work/);
  assert.equal(await rows.first().getByRole('button', { name: /^Copy the link that ends .*, made by Omar Fenwick \(left\)$/ }).count(), 1);
  assert.match(b!, /Doesn’t work now: this file was moved to another drive\./);
  assert.match(c!, /Doesn’t work now\./);
  for (const text of [b!, c!]) assert.doesNotMatch(text, /can no longer share/);
  assert.match(d!, /Made by Omar Fenwick, 1d ago/, 'they are back');
  assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'fits the phone');
  await tab.context().close();
});

test('a viewer and a guest who edits get no Share outside and ask for no links; with links off nobody gets the button', async () => {
  for (const [state, role] of [[{ canEdit: false, history: false }, 'member'], [{ canEdit: true, history: false }, 'guest']] as const) {
    const { tab, seen } = await openPage(browser, '/f/file1', fileApi({ enabled: true, links: [], ...state }), { role });
    await tab.getByRole('heading', { name: 'depot-plan.txt' }).waitFor();
    await tab.waitForTimeout(300);
    assert.equal(await tab.getByText('Links outside').count(), 0);
    if (state.canEdit) {
      await tab.getByRole('button', { name: 'More actions for depot-plan.txt' }).click();
      await tab.getByRole('menuitem', { name: 'Rename' }).waitFor();
    }
    assert.equal(await tab.getByText('Share outside').count(), 0);
    assert.deepEqual(seen.filter((r) => r.path.includes('/links')), []);
    await tab.context().close();
  }
  const { tab } = await openPage(browser, '/f/file1', fileApi({ enabled: false, links: [link('a', { works: false })] }), { role: 'member' });
  await tab.getByText('An owner or admin turned links off for this workspace.').waitFor();
  assert.equal(await tab.getByRole('button', { name: 'Share outside' }).count(), 0);
  await tab.context().close();
});

test('Copy pressed twice asks once', async () => {
  const { tab, seen } = await openPage(browser, '/f/file1', fileApi({ enabled: true, links: [link('a')] }), { role: 'member' });
  await tab.getByRole('button', { name: /^Copy the link that ends/ }).dblclick();
  await tab.getByText('Link copied.').waitFor();
  assert.equal(seen.filter((r) => r.path.endsWith('/copy')).length, 1);
  await Promise.all([
    tab.waitForResponse((res: any) => {
      const req = res.request();
      const url = new URL(res.url());
      return (
        req.method() === 'POST' &&
        url.pathname === '/api/drive-files/file1/links/a/copy' &&
        url.search === '' &&
        (req.postData() ?? '') === ''
      );
    }),
    tab.getByRole('button', { name: /^Copy the link that ends/ }).press('Enter'),
  ]);
  assert.equal(seen.filter((r) => r.path.endsWith('/copy')).length, 2, 'later it can be copied again');
  await tab.context().close();
});

/** The drive's page with one file, and one in the trash. */
const driveApi = (state: { enabled: boolean; role?: string; restored?: boolean }) => (r: Seen): Answer => {
  const drive = { id: 'd1', name: 'Depots', icon: null, kind: 'private', role: state.role ?? 'edit' };
  if (r.path === '/api/drives') return { body: { drives: [{ ...drive, system_key: null, default_role: null, frozen: false, pinned: false, admin_listed: false, is_member: true, is_mine: false, owner_name: null }] } };
  if (r.path === '/api/drives/d1') return { body: { drive } };
  if (r.path === '/api/drives/d1/tree') return { body: { folders: [], documents: [] } };
  if (r.path === '/api/drives/d1/trash') return { body: { items: [] } };
  if (r.path === '/api/spaces') return { body: [] };
  if (r.path === '/api/drive-files?drive_id=d1') return { body: { files: [FILE] } };
  if (r.path === '/api/drive-files/trash?drive_id=d1') {
    return { body: { files: state.restored ? [] : [{ id: 'gone1', name: 'old-plan.txt', size_bytes: 9, mime_type: 'text/plain', deleted_at: inDays(-1), deleted_by: 'me' }], can_delete_forever: false } };
  }
  if (r.path === '/api/drive-files/gone1/restore') { state.restored = true; return { body: { file: { ...FILE, id: 'gone1' }, links_work_again: true } }; }
  return fileApi({ enabled: state.enabled, links: [] })(r);
};

test('a file’s row menu on the drive’s page has Share outside for an editor who is no guest, while the workspace allows links', async () => {
  const { tab, seen } = await openPage(browser, '/drive/d1', driveApi({ enabled: true }), { role: 'member' });
  await tab.getByRole('button', { name: 'Actions for depot-plan.txt' }).click();
  await tab.getByRole('menuitem', { name: 'Share outside' }).click();
  await tab.getByRole('dialog', { name: 'Share “depot-plan.txt” outside' }).getByRole('button', { name: 'Make link' }).click();
  await tab.getByRole('dialog', { name: 'Your link is ready' }).waitFor();
  assert.deepEqual(seen.find((r) => r.method === 'POST')!.body, { days: 7, version: 2 });
  await tab.context().close();
  for (const [state, role] of [[{ enabled: false }, 'member'], [{ enabled: true }, 'guest'], [{ enabled: true, role: 'view' }, 'member']] as const) {
    const other = await openPage(browser, '/drive/d1', driveApi(state), { role });
    await other.tab.getByRole('button', { name: 'Actions for depot-plan.txt' }).click();
    await other.tab.getByRole('menuitem', { name: 'Download' }).waitFor();
    assert.equal(await other.tab.getByText('Share outside').count(), 0, JSON.stringify([state, role]));
    await other.tab.context().close();
  }
});

test('restoring a file whose links work again says so', async () => {
  const { tab } = await openPage(browser, '/drive/d1?tab=trash', driveApi({ enabled: true }), { role: 'member', phone: true });
  await tab.getByRole('button', { name: 'Restore old-plan.txt' }).click();
  await tab.getByRole('status').filter({ hasText: 'Its links for people outside work again.' }).waitFor();
  await tab.getByRole('button', { name: 'Restore old-plan.txt' }).waitFor({ state: 'detached' });
  await tab.context().close();
});

// ---------------------------------------------------------------------------

test('Settings → Links outside: a page that fails says so, asks for no other page, and Try again gets it', async () => {
  let down = true;
  const row = (id: string) => ({ ...link(id), file_id: `f-${id}`, file_name: `${id}.txt`, in_trash: false });
  const { tab, seen } = await openPage(browser, '/settings/links', (r) => {
    if (r.path === '/api/file-links?documents=1') return { body: { enabled: true, links: [row('one')], next: '5_2' } };
    if (r.path !== '/api/file-links?documents=1&after=5_2') return null;
    return down ? { status: 500, body: { error: 'x', code: 'INTERNAL_ERROR' } } : { body: { enabled: true, links: [row('two')], next: '7_3' } };
  }, { role: 'owner' });
  await tab.getByRole('button', { name: 'Show more' }).click();
  await tab.getByRole('alert').filter({ hasText: 'Couldn’t load more links.' }).waitFor();
  assert.equal(await tab.getByRole('button', { name: 'Show more' }).count(), 0);
  assert.equal(await tab.getByRole('link', { name: 'one.txt' }).count(), 1, 'what was loaded stays');
  const again = tab.getByRole('button', { name: 'Try again' });
  await again.click();
  await tab.getByRole('alert').filter({ hasText: 'Couldn’t load more links.' }).waitFor();
  down = false;
  await again.click();
  await tab.getByRole('link', { name: 'two.txt' }).waitFor();
  assert.equal(await tab.getByRole('alert').count(), 0);
  await tab.getByRole('button', { name: 'Show more' }).waitFor();
  assert.deepEqual([...new Set(seen.map((r) => r.path).filter((p) => p.startsWith('/api/file-links')))], ['/api/file-links?documents=1', '/api/file-links?documents=1&after=5_2'], 'no page past the one that failed');
  await tab.context().close();
});

test('Settings → Links outside: why a link doesn’t work, and a file in the trash', async () => {
  const { tab } = await openPage(browser, '/settings/links', () => ({ body: { enabled: true, next: null, links: [
    { ...link('a', { works: false }), file_id: 'f-a', file_name: 'budget.xlsx', in_trash: false },
    { ...link('b', { works: false }), file_id: null, file_name: null, in_trash: true },
    { ...link('c', { works: false }), file_id: null, file_name: null, in_trash: false },
    { ...link('d', { works: false, kept: true, maker_left: true, moved: true }), file_id: 'f-d', file_name: 'rates.xlsx', in_trash: false },
  ] } }), { role: 'admin', phone: true });
  const rows = tab.locator('[data-workspace-link]');
  await rows.first().waitFor();
  const [a, b, c, d] = await rows.allInnerTexts();
  assert.match(a!, /^budget\.xlsx[\s\S]*Doesn’t work now: Omar Fenwick can no longer share this file\./);
  assert.match(b!, /^A file in the trash[\s\S]*Doesn’t work now/);
  assert.match(c!, /^A file you can’t open[\s\S]*Doesn’t work now/);
  assert.match(d!, /^rates\.xlsx[\s\S]*Made by Omar Fenwick \(left\)[\s\S]*Doesn’t work now: this file was moved to another drive\./);
  assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'fits the phone');
  await tab.context().close();
});

test('Settings → Links outside: the link to a doc of someone who left has their name with (left), and says the doc was moved or is in the trash', async () => {
  const doc = (id: string, more: object) => ({ ...link(id, { works: false, kept: true, maker_left: true, moved: false }), kind: 'document', copied_at: inDays(-1), open_count: 0, last_opened_at: null, in_trash: false, document_id: null, document_title: null, ...more });
  const { tab } = await openPage(browser, '/settings/links', () => ({ body: { enabled: true, next: null, links: [
    doc('a', { moved: true, document_id: 'd-a', document_title: 'Depot plan' }), doc('b', { in_trash: true }),
  ] } }), { role: 'admin', phone: true });
  const rows = tab.locator('[data-workspace-link]');
  await rows.first().waitFor();
  const [moved, trashed] = await rows.allInnerTexts();
  assert.match(moved!, /^Depot plan[\s\S]*Made by Omar Fenwick \(left\)[\s\S]*Doesn’t work now: this doc was moved to another drive\./);
  assert.match(trashed!, /^A doc in the trash[\s\S]*Made by Omar Fenwick \(left\)[\s\S]*Doesn’t work now/);
  assert.equal(await rows.nth(1).getByRole('button', { name: 'Turn off the link to A doc in the trash, made by Omar Fenwick (left)' }).count(), 1);
  assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'fits the phone');
  await tab.context().close();
});

test('Settings → Links outside: every link, no name for a file that can’t be opened, the switch, Turn off and more pages', async () => {
  const state = { enabled: true, gone: new Set<string>() };
  const row = (id: string, name: string | null) => ({ ...link(id), file_id: name ? `f-${id}` : null, file_name: name });
  const { tab, seen } = await openPage(browser, '/settings/links', (r) => {
    if (r.method === 'PATCH') { state.enabled = r.body.enabled; return { body: { enabled: state.enabled } }; }
    if (r.method === 'DELETE') { state.gone.add(r.path.split('/').at(-1)!); return { body: { success: true } }; }
    if (r.path === '/api/file-links?documents=1') return { body: { enabled: state.enabled, links: [row('1', 'budget.xlsx'), row('2', null)].filter((l) => !state.gone.has(l.id)), next: '5_2' } };
    if (r.path === '/api/file-links?documents=1&after=5_2') return { body: { enabled: state.enabled, links: [row('2', null), row('3', 'older.txt')].filter((l) => !state.gone.has(l.id)), next: null } };
    return null;
  }, { role: 'admin' });
  const rows = tab.locator('[data-workspace-link]');
  await tab.getByRole('link', { name: 'budget.xlsx' }).waitFor();
  assert.match((await rows.allInnerTexts())[1]!, /^A file you can’t open/);
  assert.equal(await rows.nth(1).getByRole('link').count(), 0);
  await tab.getByRole('button', { name: 'Show more' }).click();
  await tab.getByText('older.txt').waitFor();
  assert.equal(await rows.count(), 3, 'a link on two pages is shown once');
  await rows.first().getByRole('button', { name: /^Turn off/ }).click();
  await tab.getByRole('dialog').getByRole('button', { name: 'Turn off' }).click();
  await tab.getByText('budget.xlsx').waitFor({ state: 'detached' });
  const toggle = tab.getByRole('switch', { name: 'Allow links outside' });
  assert.equal(await toggle.getAttribute('aria-checked'), 'true');
  await toggle.focus();
  await tab.keyboard.press('Space');
  await tab.getByText('No link works.', { exact: false }).waitFor();
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');
  assert.deepEqual(seen.filter((r) => r.method === 'PATCH').map((r) => r.body), [{ enabled: false }]);
  await tab.context().close();
});

test('Settings → Links outside asks nothing for a member or a guest, and says when it is empty or can’t load', async () => {
  for (const role of ['member', 'guest']) {
    const { tab, seen } = await openPage(browser, '/settings/links', () => ({ body: { enabled: true, links: [], next: null } }), { role });
    await tab.getByText('Only workspace owners and admins can see this page.').waitFor();
    await tab.waitForTimeout(200);
    assert.deepEqual(seen, []);
    await tab.context().close();
  }
  const empty = await openPage(browser, '/settings/links', () => ({ body: { enabled: true, links: [], next: null } }), { role: 'owner' });
  await empty.tab.getByText('No links.', { exact: false }).waitFor();
  await empty.tab.context().close();
  const broken = await openPage(browser, '/settings/links', () => ({ status: 500, body: { error: 'x', code: 'INTERNAL_ERROR' } }), { role: 'owner' });
  await broken.tab.getByRole('alert').filter({ hasText: 'Couldn’t load the links.' }).waitFor();
  await broken.tab.context().close();
});

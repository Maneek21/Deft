import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { formatStorage } from '../lib/storage-use';
import { getSettingsNavGroups } from '../lib/settings-navigation';

// Settings → Storage, mounted in Chromium: the real page inside the real
// AuthProvider. Owners and admins see the numbers; a member or a guest makes
// no request for them, also on a direct visit.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const GB = 1024 ** 3;
const MB = 1024 ** 2;
const TOKEN = `header.${Buffer.from(JSON.stringify({ id: 'viewer', org_id: 'org', sid: 's', jti: 'j' })).toString('base64url')}.signature`;
const KINDS = { drive_files: 3 * GB, older_versions: 512 * MB, trash: 0, attachments: 20 * MB, clips: 1.5 * MB, downloads: 7 * MB, other: 40_000 };
const hosted = (used: number, warning: string | null) => ({
  hosted: true, disk: { used_bytes: used * GB, limit_bytes: 90 * GB, remaining_bytes: Math.max(0, 90 - used) * GB, warning }, files_bytes: 4 * GB, kinds: KINDS,
});

let browser: any;
let built: { js: string; css: string };

before(async () => {
  const at = (file: string) => JSON.stringify(path.join(web, 'src', file));
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from ${at('lib/auth-context.tsx')};
import Page from ${at('app/(app)/settings/storage/page.tsx')};
window.__deftTestParams = {};
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(Page)));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: path.join(web, 'test/mounted/next-navigation.tsx') }));
        b.onResolve({ filter: /^next\/link$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, () => ({
          contents: "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
          loader: 'js', resolveDir: web,
        }));
      },
    }],
  });
  built = { js: result.outputFiles[0].text, css: await appStyles(['src/app/(app)/settings', 'src/components/controls']) };
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

/** The page as `role`; each request for the numbers gets the next answer (a number is a status), the last one again after that. */
async function open(role: string, answers: unknown[], viewport = { width: 1440, height: 900 }) {
  const tab = await browser.newPage({ viewport });
  tab.setDefaultTimeout(6000);
  const seen = { requests: 0 };
  await tab.route('**/*', (route: any) => {
    const { pathname } = new URL(route.request().url());
    const send = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (pathname === '/settings/storage') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'dark', css: built.css }) });
    if (pathname === '/api/auth/me') return send({ user: { id: 'viewer', name: 'V', email: 'v@example.test', timezone: 'UTC', role }, org: { id: 'org', name: 'Org', slug: 'org' } });
    if (pathname === '/api/storage') {
      const answer = answers[Math.min(seen.requests, answers.length - 1)];
      seen.requests += 1;
      return typeof answer === 'number' ? send({ error: 'x', code: 'X' }, answer) : send(answer);
    }
    return route.abort();
  });
  await tab.goto(`${ORIGIN}/settings/storage`);
  await tab.evaluate((token: string) => { localStorage.setItem('deft-access-token', token); localStorage.setItem('deft-refresh-token', token); }, TOKEN);
  await tab.addScriptTag({ content: built.js });
  return { tab, seen };
}
const textOf = async (tab: any): Promise<string> => (await tab.locator('#root').innerText()).replace(/\s+/g, ' ');

test('sizes are in MB or GB', () => {
  assert.deepEqual([0, 1, 1.5 * MB, 20 * MB, 1023.99 * MB, GB, 12.34 * GB, 250.4 * GB].map((bytes) => formatStorage(bytes)),
    ['0 MB', 'Under 0.1 MB', '1.5 MB', '20 MB', '1 GB', '1 GB', '12.3 GB', '250 GB']);
});

test('Storage is in Workspace after Drives, for owners and admins only', () => {
  for (const role of ['owner', 'admin'] as const) {
    const hrefs = getSettingsNavGroups(role).find((group) => group.label === 'Workspace')!.items.map((item) => item.href);
    assert.equal(hrefs[hrefs.indexOf('/settings/drives') + 1], '/settings/storage', role);
  }
  for (const role of ['member', 'guest'] as const) {
    assert.ok(!getSettingsNavGroups(role).some((group) => group.items.some((item) => item.href === '/settings/storage')), role);
  }
});

test('a member and a guest are told who can see the page, and nothing is asked for', async () => {
  for (const role of ['member', 'guest']) {
    const { tab, seen } = await open(role, [hosted(45, null)]);
    await tab.getByText('Only workspace owners and admins can see this page.').waitFor();
    await tab.waitForTimeout(200);
    assert.equal(seen.requests, 0, role);
    assert.equal(await tab.getByRole('meter').count(), 0);
    await tab.close();
  }
});

test('hosted: one bar that ends at the limit, two numbers, the kinds and the ways to make room', async () => {
  for (const role of ['owner', 'admin']) {
    const { tab } = await open(role, [hosted(45, null)]);
    const bar = tab.getByRole('meter', { name: 'File storage used' });
    await bar.waitFor();
    assert.equal(await tab.getByRole('meter').count(), 1);
    assert.equal(await bar.getAttribute('aria-valuenow'), '50');
    assert.equal(await bar.getAttribute('aria-valuetext'), '45 GB used, 45 GB can still be uploaded');
    const share = await bar.evaluate((el: HTMLElement) => el.firstElementChild!.getBoundingClientRect().width / el.getBoundingClientRect().width);
    assert.ok(Math.abs(share - 0.5) < 0.01, `half full, was ${share}`);
    const text = await textOf(tab);
    for (const part of ['45 GB used', '45 GB can still be uploaded', 'Files in drives', '3 GB', 'Older versions', '512 MB', 'Trash', '0 MB', '20 MB', 'Clips', '1.5 MB', 'Downloads of your data', '7 MB', 'Other']) {
      assert.ok(text.includes(part), `${part} in: ${text}`);
    }
    assert.equal(await tab.getByRole('link', { name: 'Open Drive' }).getAttribute('href'), '/drive');
    assert.doesNotMatch(text, /over 80%|is full/);
    await tab.close();
  }
});

test('hosted: a warning above 80 %, and another once files are refused', async () => {
  const near = await open('owner', [hosted(80, 'near')]);
  await near.tab.getByRole('status').filter({ hasText: 'More than 80% of the file storage is used.' }).waitFor();
  await near.tab.close();
  const full = await open('owner', [hosted(95, 'full')]);
  await full.tab.getByRole('status').filter({ hasText: 'File storage is full. New files are refused' }).waitFor();
  assert.equal(await full.tab.getByRole('meter').getAttribute('aria-valuenow'), '100');
  await full.tab.close();
});

test('self-hosted: what the files take and the free space, without a limit; an unmeasured disk is said', async () => {
  const self = await open('owner', [{ hosted: false, disk: { free_bytes: 50 * GB }, files_bytes: 3.5 * GB, kinds: KINDS }]);
  await self.tab.getByText('free on the disk').waitFor();
  const text = await textOf(self.tab);
  assert.match(text, /3\.5 GB taken by files.*50 GB free on the disk/);
  assert.equal(await self.tab.getByRole('meter').count(), 0);
  await self.tab.close();
  for (const isHosted of [false, true]) {
    const { tab } = await open('owner', [{ hosted: isHosted, disk: null, files_bytes: 3.5 * GB, kinds: KINDS }]);
    await tab.getByText('The disk can’t be measured right now').waitFor();
    assert.match(await textOf(tab), /3\.5 GB taken by files/);
    assert.equal(await tab.getByRole('meter').count(), 0);
    await tab.close();
  }
});

test('no files yet only when nothing takes space, and an error with a way to try again', async () => {
  const empty = await open('owner', [{ hosted: false, disk: { free_bytes: GB }, files_bytes: 0, kinds: Object.fromEntries(Object.keys(KINDS).map((kind) => [kind, 0])) }]);
  await empty.tab.getByText('No files yet.').waitFor();
  await empty.tab.close();
  // Space used by what the database does not list: the kinds show it, under Other.
  const none = Object.fromEntries(Object.keys(KINDS).map((kind) => [kind, 0]));
  const used = await open('owner', [{ ...hosted(45, null), files_bytes: 0, kinds: { ...none, other: 45 * GB } }]);
  await used.tab.getByRole('meter').waitFor();
  const text = await textOf(used.tab);
  assert.match(text, /Files in drives .* 0 MB .* Other .* 45 GB/);
  assert.doesNotMatch(text, /No files yet/);
  await used.tab.close();
  const failed = await open('owner', [500, hosted(45, null)]);
  await failed.tab.getByRole('alert').filter({ hasText: 'Couldn’t load the storage use.' }).waitFor();
  await failed.tab.getByRole('button', { name: 'Try again' }).click();
  await failed.tab.getByRole('meter').waitFor();
  await failed.tab.close();
});

test('Other names the copies of docs shared outside, on a hosted workspace and on any other', async () => {
  for (const [body, says] of [
    [hosted(45, null), 'Everything else on the disk, such as custom emoji and files not attached yet, and copies of docs shared outside.'],
    [{ hosted: false, disk: { free_bytes: GB }, files_bytes: GB, kinds: KINDS }, 'Files not attached to anything yet, and copies of docs shared outside. Custom emoji and files of apps are not counted.'],
  ] as const) {
    const { tab } = await open('owner', [body]);
    await tab.getByText(says, { exact: true }).waitFor();
    await tab.close();
  }
});

test('nothing is wider than a phone', async () => {
  const { tab } = await open('owner', [hosted(80, 'near')], { width: 390, height: 844 });
  await tab.getByRole('meter').waitFor();
  assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await tab.close();
});

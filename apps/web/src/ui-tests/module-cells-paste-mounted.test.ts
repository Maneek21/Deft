import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const AT = '/api/modules/equipment-loans';
const ENTRY = `import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { SWRConfig } from 'swr';
import { setActiveSessionCacheScope } from '@/lib/session-cache';
import { ModuleWorkspace } from '@/components/modules/module-workspace';
setActiveSessionCacheScope('mounted-paste-session');
localStorage.setItem('deft-access-token', window.__deftAccessToken);
createRoot(document.getElementById('root')).render(h(SWRConfig, { value: { dedupingInterval: 0 } }, h(ModuleWorkspace)));`;
const LINK = "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }";

const BASE_MANIFEST = JSON.parse(readFileSync(path.join(web, '../../packages/shared/test/fixtures/equipment-loans.app.json'), 'utf8'));
const NO_IMPORT_MANIFEST = {
  ...structuredClone(BASE_MANIFEST),
  navigation: { default_collection: 'loans', default_view: 'all' },
  collections: [{
    ...structuredClone(BASE_MANIFEST.collections[0]),
    search: { title_field: 'notes', subtitle_fields: [], fields: ['notes'] },
    fields: [
      { key: 'notes', label: 'Notes', type: 'long_text', required: true },
      { key: 'count', label: 'Count', type: 'number', required: false },
    ],
    views: [
      { key: 'all', name: 'All', type: 'table', fields: ['notes', 'count'] },
      { key: 'form', name: 'Add', type: 'form', fields: ['notes', 'count'] },
      { key: 'detail', name: 'Detail', type: 'detail', fields: ['notes', 'count'] },
    ],
  }],
};

const RECORDS = [
  { id: 'r1', collection_key: 'loans', revision: 1, data: { title: 'Camera', status: 'out', notes: 'Tripod', count: 1 }, members: [], relations: [] },
];

function server({ at, records, installation }: any) {
  const w = window as any;
  w.__deftApiOverride = (_method: string, bare: string) => {
    if (bare === '/api/modules') return { body: { modules: [installation] } };
    if (bare === at) return { body: { module: installation } };
    if (bare === `${at}/saved-views`) return { body: { views: [] } };
    if (bare === '/api/apps/navigation') return { body: { apps: [] } };
    if (bare === `${at}/records/query`) return { body: { records, next_cursor: null } };
    return { body: {} };
  };
}

let js = '';
let browser: any;

before(async () => {
  js = (await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    logLevel: 'silent',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, () => ({ contents: LINK, loader: 'js', resolveDir: web }));
      },
    }],
  })).outputFiles[0].text;
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});

after(async () => {
  await browser?.close();
});

async function open(t: any, opts: { role?: 'member' | 'guest'; manifest?: any } = {}) {
  const role = opts.role ?? 'member';
  const manifest = opts.manifest ?? BASE_MANIFEST;
  const session = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(6000);
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Deft</title><div id="root"></div>' })
    : route.abort());
  await page.goto(`${ORIGIN}/modules/equipment-loans/loans?view=all`);
  await page.evaluate(({ params, token, userRole }: any) => {
    const w = window as any;
    w.__deftTestUser = { role: userRole };
    w.__deftTestParams = params;
    w.__deftAccessToken = token;
  }, {
    params: { slug: 'equipment-loans', collectionKey: 'loans' },
    token: `h.${Buffer.from(JSON.stringify({ id: 'u', org_id: 'org', sid: 's' })).toString('base64url')}.s`,
    userRole: role,
  });
  await page.evaluate('window.__name = (value) => value');
  await page.evaluate(server, {
    at: AT,
    records: RECORDS,
    installation: { id: 'inst-1', slug: 'equipment-loans', module_id: manifest.id, source: 'upload', enabled: true, agent_access: 'none', manifest_digest: 'digest-1', manifest },
  });
  await page.addScriptTag({ content: js });
  await page.locator('main table').waitFor();
  return page;
}

async function dispatchPaste(page: any, text: string, targetSelector?: string): Promise<{ defaultPrevented: boolean; apiCallsDelta: number }> {
  return page.evaluate(([plain, selector]: [string, string | undefined]) => {
    const beforeCalls = ((window as any).__deftApiCalls ?? []).length;
    const data = new DataTransfer();
    data.setData('text/plain', plain);
    const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
    const target = selector ? document.querySelector(selector) : document.querySelector('main table');
    (target ?? document.body).dispatchEvent(event);
    const afterCalls = ((window as any).__deftApiCalls ?? []).length;
    return { defaultPrevented: event.defaultPrevented, apiCallsDelta: afterCalls - beforeCalls };
  }, [text, targetSelector]);
}

async function statusNotices(page: any): Promise<string[]> {
  return page.evaluate(() => Array.from(document.querySelectorAll('[role="status"]'))
    .map((el) => el.textContent?.trim() ?? '')
    .filter((text) => text.includes('Import CSV')));
}

test('pasting spreadsheet cells on a writable records page shows the CSV guidance once, does not block paste, and re-shows after clearing', async (t) => {
  const page = await open(t);

  const first = await dispatchPaste(page, 'Camera\tOut\nLens\tIn');
  assert.equal(first.defaultPrevented, false, 'paste is not prevented');
  assert.equal(first.apiCallsDelta, 0, 'no API request sent on paste');
  const notices1 = await statusNotices(page);
  assert.equal(notices1.length, 1, 'shows one CSV guidance notice for tab-separated cells');
  assert.match(notices1[0]!, /CSV/);
  assert.match(notices1[0]!, /Import CSV under Tools & saved views/);

  // Pasting again does not show the notice twice at once.
  await dispatchPaste(page, 'Row 1\nRow 2');
  const notices2 = await statusNotices(page);
  assert.equal(notices2.length, 1, 'still only one notice when pasting again');

  // Clear the notice by opening and closing the New dialog, then paste again: notice shows again.
  await page.getByRole('button', { name: /New /i }).click();
  await page.locator('[aria-modal="true"]').waitFor();
  assert.equal((await statusNotices(page)).length, 0, 'notice cleared when New dialog opened');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(50);

  await dispatchPaste(page, 'Line one\nLine two');
  const notices3 = await statusNotices(page);
  assert.equal(notices3.length, 1, 'notice shows again for multi-line cells after clearing');

  // The sentence has done its work once the import is open.
  await page.getByText('Tools & saved views', { exact: true }).click();
  await page.getByRole('button', { name: 'Import CSV' }).click();
  await page.locator('[aria-modal="true"]').waitFor();
  assert.equal((await statusNotices(page)).length, 0, 'the sentence goes when the import opens');
  await page.keyboard.press('Escape');
  await page.locator('[aria-modal="true"]').waitFor({ state: 'detached' });
  await dispatchPaste(page, 'Line one\nLine two');
  assert.equal((await statusNotices(page)).length, 1);

  // The linked tasks of the app have no Import CSV: the sentence that names it goes with the list.
  await page.evaluate(() => {
    window.history.pushState(null, '', '?view=all&workspace=follow-ups');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await page.locator('main table').waitFor({ state: 'detached' });
  assert.equal((await statusNotices(page)).length, 0, 'no word about Import CSV where it is not offered');
});

test('pasting in an input field, with a dialog open, one word, as a guest, or without Import CSV shows no notice', async (t) => {
  // 1. Focus inside a field (Search input) -> no notice.
  {
    const page = await open(t);
    const search = page.getByRole('textbox', { name: 'Search records' });
    await search.focus();
    const res = await dispatchPaste(page, 'Camera\tOut', 'input[aria-label="Search records"]');
    assert.equal(res.defaultPrevented, false);
    assert.equal((await statusNotices(page)).length, 0, 'no notice when pasting in an input');
  }

  // 2. Single word or single line without a tab -> no notice.
  {
    const page = await open(t);
    await dispatchPaste(page, 'Camera');
    await dispatchPaste(page, 'Camera lens\n');
    assert.equal((await statusNotices(page)).length, 0, 'no notice for one word or one line without a tab');
  }

  // 3. With a dialog open -> no notice even if pasting outside an input.
  {
    const page = await open(t);
    await page.getByRole('button', { name: /New /i }).click();
    await page.locator('[aria-modal="true"]').waitFor();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
    await dispatchPaste(page, 'Camera\tOut', '[aria-modal="true"]');
    assert.equal((await statusNotices(page)).length, 0, 'no notice while a dialog is open');
  }

  // 4. Guest (read-only) -> no notice.
  {
    const page = await open(t, { role: 'guest' });
    await dispatchPaste(page, 'Camera\tOut');
    assert.equal((await statusNotices(page)).length, 0, 'no notice for a read-only guest');
  }

  // 5. Collection with no matchable field (Import CSV absent) -> no notice.
  {
    const page = await open(t, { manifest: NO_IMPORT_MANIFEST });
    await page.getByText('Tools & saved views').click();
    assert.equal(await page.evaluate(() => Array.from(document.querySelectorAll('button')).filter((b) => b.textContent?.trim() === 'Import CSV').length), 0, 'Import CSV button is absent');
    await dispatchPaste(page, 'Tripod\t1\nLens\t2');
    assert.equal((await statusNotices(page)).length, 0, 'no notice when Import CSV is not on the page');
  }
});

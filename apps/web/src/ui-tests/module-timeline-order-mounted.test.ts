import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// A timeline of an app stands in date order. The real list page is mounted; the server below sorts, pages and exports
// as the API does: without a sort the last edited record is first, and a date that is missing comes last.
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
setActiveSessionCacheScope('mounted-session');
localStorage.setItem('deft-access-token', window.__deftAccessToken);
// Next hands a native change of the address to useSearchParams.
const replace = history.replaceState.bind(history);
history.replaceState = (...given) => { replace(...given); setTimeout(() => dispatchEvent(new PopStateEvent('popstate')), 0); };
createRoot(document.getElementById('root')).render(h(SWRConfig, { value: { dedupingInterval: 0 } }, h(ModuleWorkspace)));`;
const LINK = "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }";

const MANIFEST = JSON.parse(readFileSync(path.join(web, '../../packages/shared/test/fixtures/equipment-loans.app.json'), 'utf8'));
MANIFEST.collections[0].views.push({ key: 'dates', name: 'Dates', type: 'timeline', start_field: 'due_on', fields: ['title', 'status'] });

/** In the order of the last edit, the newest edit first. */
const RECORDS = [['Edited last', '2027-03-09'], ['No date', null], ['Soonest', '2027-03-01'], ['Middle', '2027-03-05'], ['Latest', '2027-03-20']]
  .map(([title, due_on], index) => ({ id: `r${index + 1}`, collection_key: 'loans', revision: 1, data: { title, status: 'out', ...(due_on && { due_on }) }, members: [], relations: [] }));
const BY_EDIT = ['Edited last', 'No date', 'Soonest', 'Middle', 'Latest'];
const BY_DATE = ['Soonest', 'Middle', 'Edited last', 'Latest', 'No date'];

/** Runs in the page. */
function server({ at, records, installation, views }: any) {
  const w = window as any;
  w.__deftApiOverride = (method: string, bare: string) => {
    if (bare === '/api/modules') return { body: { modules: [installation] } };
    if (bare === at) return { body: { module: installation } };
    if (bare === `${at}/saved-views`) return { body: { views } };
    if (bare === '/api/apps/navigation') return { body: { apps: [] } };
    const exported = bare === `${at}/records/export`;
    if (!exported && bare !== `${at}/records/query`) return { body: {} };
    const input = exported ? JSON.parse(w.__deftApiCalls.at(-1).body) : w.__deftLastPost;
    const sorted = [...records];
    if (input.sort) {
      const turn = input.sort.direction === 'asc' ? 1 : -1;
      const of = (record: any) => record.data[input.sort.field] ?? '\uffff';
      sorted.sort((a, b) => turn * (of(a) < of(b) ? -1 : of(a) > of(b) ? 1 : 0));
    }
    if (exported) return new Response(sorted.map((record) => record.data.title).join('\n'), { status: 200 });
    const from = Number(input.cursor ?? 0);
    return { body: { records: sorted.slice(from, from + 2), next_cursor: from + 2 < sorted.length ? String(from + 2) : null } };
  };
}

let js = '';
let browser: any;
before(async () => {
  js = (await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
    plugins: [{ name: 'next-stubs', setup(b: any) {
      b.onResolve({ filter: /^next\/(link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'next-stub' }, () => ({ contents: LINK, loader: 'js', resolveDir: web }));
    } }],
  })).outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function open(t: any, query: string, savedViews: object[] = []) {
  const session = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(6000);
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Deft</title><div id="root"></div>' }) : route.abort());
  await page.goto(`${ORIGIN}/modules/equipment-loans/loans${query}`);
  await page.evaluate(({ params, token }: any) => {
    const w = window as any;
    w.__deftTestUser = { role: 'member' };
    w.__deftTestParams = params;
    // The file is only for who is still signed in.
    w.__deftAccessToken = token;
  }, { params: { slug: 'equipment-loans', collectionKey: 'loans' }, token: `h.${Buffer.from(JSON.stringify({ id: 'u', org_id: 'org', sid: 's' })).toString('base64url')}.s` });
  // tsx names inner functions with a helper that the page does not have.
  await page.evaluate('window.__name = (value) => value');
  await page.evaluate(server, { at: AT, records: RECORDS, views: savedViews,
    installation: { id: 'inst-1', slug: 'equipment-loans', module_id: MANIFEST.id, source: 'upload', enabled: true, agent_access: 'none', manifest_digest: 'digest-1', manifest: MANIFEST } });
  await page.addScriptTag({ content: js });
  /** The titles, each once: a row shows its title in more than one place. */
  const shown = (): Promise<string[]> => page.evaluate((titles: string[]) => [...new Set([...document.querySelectorAll('main a')]
    .map((link) => titles.find((title) => link.textContent!.includes(title))).filter(Boolean))], BY_EDIT);
  const settles = async (wanted: string[], why: string) => {
    let now: string[] = [];
    for (let tries = 0; tries < 60; tries += 1) {
      now = await shown();
      if (JSON.stringify(now) === JSON.stringify(wanted)) return;
      await page.waitForTimeout(50);
    }
    assert.deepEqual(now, wanted, why);
  };
  const loadAll = async () => {
    await settles((await shown()).slice(0, 2), 'the first page');
    for (const count of [4, 5]) {
      await page.getByRole('button', { name: 'Load more' }).click();
      await page.getByText(new RegExp(`^${count}\\+? records`)).waitFor();
    }
  };
  return { page, settles, loadAll, order: page.getByRole('combobox', { name: 'Sort records' }) };
}

test('a timeline stands by its date over every page, and that is no order the person chose', async (t) => {
  const { page, settles, loadAll, order } = await open(t, '?view=dates');
  await settles(BY_DATE.slice(0, 2), 'the record edited last is not the first by date');
  await loadAll();
  await settles(BY_DATE, 'every page goes on in the same order, and a record without a date is last');
  assert.equal(await order.inputValue(), '');
  assert.equal(await page.getByRole('button', { name: 'Clear all' }).count(), 0);
  assert.doesNotMatch(page.url(), /sort=/);

  // Another layout has the usual order again, and the timeline its own.
  await page.getByRole('tab', { name: 'All loans' }).click();
  await settles(BY_EDIT.slice(0, 2), 'the usual order');
  await page.getByRole('tab', { name: 'Dates' }).click();
  await settles(BY_DATE, 'the timeline again, with the pages that were loaded');
});

test('an order that is chosen comes first, and clearing it brings the dates back', async (t) => {
  const { page, settles, order } = await open(t, '?view=dates');
  await settles(BY_DATE.slice(0, 2), 'by date');
  await order.selectOption('title:desc');
  await settles(['Soonest', 'No date'], 'the chosen order');
  await page.getByRole('button', { name: 'Clear all' }).click();
  await settles(BY_DATE.slice(0, 2), 'by date again');
});

test('a saved timeline keeps the order it was saved with, and one saved without an order stands by date', async (t) => {
  const saved = (id: string, extra: object) => ({ id, installation_id: 'inst-1', module_id: MANIFEST.id, collection_key: 'loans', owner_user_id: 'u', name: id,
    config: { type: 'timeline', start_field: 'due_on', fields: ['title'], filters: [], ...extra } });
  const views = [saved('chosen', { sort: { field: 'title', direction: 'desc' } }), saved('plain', {})];
  await (await open(t, '?saved=chosen', views)).settles(['Soonest', 'No date'], 'its own order');
  await (await open(t, '?saved=plain', views)).settles(BY_DATE.slice(0, 2), 'by date');
});

test('the export of a timeline has the order on screen', async (t) => {
  const { page, settles } = await open(t, '?view=dates');
  await settles(BY_DATE.slice(0, 2), 'by date');
  await page.getByText('Tools & saved views').click();
  const file = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export this list' }).click();
  assert.deepEqual(readFileSync(await (await file).path(), 'utf8').split('\n'), BY_DATE);
});

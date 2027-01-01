import assert from 'node:assert/strict';
import test, { after, before, type TestContext } from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Page } from 'playwright';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { takes44 } from '../../test/mounted/tap-area';

// The Apps screens (170) in a browser, measured as drawn: a class name does not say which rule wins. The real pages are
// mounted with the network, socket and sign-in replaced (test/mounted).
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const SLUG = 'equipment-loans';
const STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, onClick, ...rest }) { return createElement('a', { href, onClick: (e) => { onClick?.(e); e.preventDefault(); }, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ src, alt, priority, fill, ...rest }) { return createElement('img', { src: typeof src === 'string' ? src : '', alt, ...rest }); }",
};
const file = (at: string) => JSON.stringify(path.join(web, at));
const ENTRY = `import { createElement as h, Fragment } from 'react';
import { Toasts } from '@/components/toast';
import { createRoot } from 'react-dom/client';
import { SWRConfig } from 'swr';
import { setActiveSessionCacheScope } from '@/lib/session-cache';
import { normalizeModuleInstallation, normalizeModuleRecord } from '@/lib/modules';
import { ModuleWorkspace } from '@/components/modules/module-workspace';
import { ModuleRecordFormDialog } from '@/components/modules/module-record-form';
import { ModuleFollowUpForm } from '@/components/modules/module-followup-form';
import { ExperienceSettings } from '@/components/apps/experience-settings';
import { AppsClient } from ${file('src/app/(app)/settings/apps/apps-client.tsx')};
import RecordPage from ${file('src/app/(app)/modules/[slug]/[collectionKey]/[recordId]/page.tsx')};
import { renderExperienceView, EXPERIENCE_RENDERER_CSS } from '@/lib/app-experience-renderer';
setActiveSessionCacheScope('mounted-session');
localStorage.setItem('deft-access-token', 'mounted-test-token');
const data = window.__deftTestData;
const installed = () => normalizeModuleInstallation(data.installation);
const nothing = () => {};
const scenes = {
  workspace: () => h(Fragment, null, h(ModuleWorkspace), h(Toasts)),
  record: () => h(RecordPage),
  apps: () => h(AppsClient),
  app: () => h(AppsClient, { selectedId: 'app-1' }),
  experience: () => h('div', null, h('style', null, EXPERIENCE_RENDERER_CSS),
    h('div', { ref: (el) => { if (el) renderExperienceView(el, data.view, nothing); } })),
  form: () => h(ModuleRecordFormDialog, { open: true, slug: data.installation.slug, collections: installed().manifest.collections,
    collection: installed().manifest.collections[0], record: normalizeModuleRecord(data.record), onClose: nothing, onSubmit: async () => {} }),
  followup: () => h(ModuleFollowUpForm, { resourceId: 'module_record:r1', title: 'Camera for Ola', onClose: nothing, onLinked: nothing }),
  settings: () => h(ExperienceSettings, { experienceLabel: data.label, onBack: nothing,
    accounts: [{ key: 'a', label: 'ola@example.test', statusLabel: data.status }], selectedAccountKey: 'a', onSelectAccount: nothing,
    access: { state: 'active' }, onRevokeAccess: nothing,
    agentPolicy: h('section', null, h('label', null, 'Policy', h('select', { className: 'deft-input' }, h('option', null, 'Ask every time')))) }),
};
createRoot(document.getElementById('root')).render(h(SWRConfig, { value: { dedupingInterval: 0 } },
  h('div', { style: { height: '100dvh', display: 'flex', flexDirection: 'column' } }, scenes[window.__deftScene]())));`;

const MANIFEST = JSON.parse(readFileSync(path.join(web, '../../packages/shared/test/fixtures/equipment-loans.app.json'), 'utf8'));
const LONG = 'Extraordinarily Comprehensive Photographic Equipment';
/** A second list that also points at an item, so an item's page has two kinds of related work to switch between. */
const REPAIRS = { ...MANIFEST.collections[0], key: 'repairs', name: 'Repairs', singular_name: 'Repair' };

/** An App Kit package with two apps whose long names differ only at the end. */
const KIT_NAMES = [`${LONG} Lending Register North`, `${LONG} Lending Register South`] as const;
const DIGEST = `sha256:${'a1b2c3d4'.repeat(8)}`;
const KIT_MANIFEST = { schema_version: '0', compatibility: { app_protocol: '0' }, id: 'workspace.kit', version: '1.0.0', name: 'Kit', license: 'MIT',
  modules: [{ module_id: 'workspace.north', version: '1.0.0', manifest_path: 'north.json', manifest_digest: DIGEST }] };
const KIT = { id: 'app-1', version_id: 'v1', app_id: 'workspace.kit', name: 'Lending kit', version: '1.0.0', state: 'active', lifecycle_epoch: 1, grant_epoch: 1,
  active_version_id: 'v1', package_digest: DIGEST, manifest_digest: DIGEST, manifest: KIT_MANIFEST, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' };
const KIT_PARTS = KIT_NAMES.map((name, at) => ({ id: `part-${at}`, slug: `register-${at}`, module_id: `workspace.register-${at}`, source: 'uploaded', enabled: true,
  agent_access: 'write', manifest_digest: DIGEST, owning_app_installation_id: 'app-1', manifest: { ...MANIFEST, id: `workspace.register-${at}`, slug: `register-${at}`, name } }));
/** A package waiting for review, with an unbroken name and a full-length digest. */
const INSPECTION = { inspection: { manifest: { ...KIT_MANIFEST, name: 'Lendingregister'.repeat(5) }, package: { package_format: 'deft.app.package.v0' },
  manifest_digest: DIGEST, package_digest: DIGEST, canonical_package_json: '{}', permissions: [] } };
const VIEW = { root: { kind: 'stack', id: 'root', children: [
  { kind: 'input', id: 'query', label: 'Search shipments', placeholder: 'Search shipments', value: '', appearance: 'search' },
  { kind: 'grid', id: 'steps', columns: ['Step', 'Who'], rows: [{ id: 'one', cells: ['Packed', 'Jonah'] }] },
] } };

function fixture({ long = false, recordOf = 'loans' as 'loans' | 'items', kit = false, timeline = false } = {}) {
  const manifest = JSON.parse(JSON.stringify({ ...MANIFEST, collections: [...MANIFEST.collections, REPAIRS] }));
  // The fixture has no yes/no and no several-choice field: the form's two boxes.
  manifest.collections[0].fields.push({ key: 'insured', label: 'Insured', type: 'boolean', required: false },
    { key: 'parts', label: 'Parts', type: 'multi_select', required: false, options: [{ value: 'lens', label: 'Lens' }, { value: 'bag', label: 'Bag' }] });
  manifest.collections[0].views[2].fields.push('insured', 'parts');
  if (long) {
    manifest.name = `${LONG} Lending`;
    manifest.collections[0].name = `${LONG} Loans`;
    manifest.collections[0].singular_name = `${LONG} Loan`;
    manifest.collections[0].views[1].name = `Every ${LONG} loan`;
  }
  // A list whose first layout is a timeline also has the quick-add buttons on an item's page.
  if (timeline) {
    const loans = manifest.collections[0];
    loans.fields.push({ key: 'lent_on', label: 'Lent on', type: 'date', required: false });
    loans.fields.find((field: any) => field.key === 'status').options.push({ value: 'lost', label: 'Lost' });
    loans.search.subtitle_fields = ['status'];
    loans.search.fields.push('status');
    loans.views.unshift({ key: 'timeline', name: 'Timeline', type: 'timeline', start_field: 'lent_on', end_field: 'due_on', fields: ['title'] });
  }
  const record = recordOf === 'loans'
    ? { id: 'r1', collection_key: 'loans', revision: 1, data: { title: long ? `${LONG}Loan` : 'Camera for Ola', status: 'out', due_on: '2026-12-20', notes: 'Back by Friday.' } }
    : { id: 'r1', collection_key: 'items', revision: 1, data: { name: 'Camera', kind: 'camera' } };
  // One day beside half a year: the one-day loan is a very short bar.
  const loan = (id: string, title: string, lent_on: string, due_on: string) => ({ id, collection_key: 'loans', revision: 1, data: { title, status: 'out', lent_on, due_on } });
  return {
    records: timeline ? [loan('r1', 'Lens', '2026-12-01', '2026-12-01'), loan('r2', 'Tripod', '2026-12-02', '2027-06-30')] : null,
    apps: kit ? [KIT] : [],
    modules: kit ? KIT_PARTS : null,
    inspection: INSPECTION,
    view: VIEW,
    installation: { id: 'inst-1', slug: SLUG, module_id: manifest.id, source: 'upload', enabled: true, agent_access: 'none', manifest_digest: 'digest-1', manifest },
    record,
    label: long ? `${LONG} Desk` : 'Front desk',
    status: 'Connected',
  };
}

const SERVER = `(() => { const data = window.__deftTestData; const at = '/api/modules/${SLUG}'; return (method, bare) => {
  if (bare === '/api/modules') return { body: { modules: data.modules ?? [data.installation] } };
  if (bare === at) return { body: { module: data.installation } };
  if (bare === at + '/records/r1') return { body: { record: data.record } };
  if (bare === at + '/records/query' || bare === at + '/records') return { body: { records: data.records ?? [data.record], next_cursor: null } };
  if (bare === '/api/members') return { body: [{ id: 'u-priya', name: 'Priya Shah', kind: 'human', avatar_url: null }] };
  if (bare === '/api/projects') return { body: [{ id: 'p1', name: 'Front office' }, { id: 'p2', name: 'Studio' }] };
  if (bare === '/api/apps') return { body: { apps: data.apps } };
  if (bare === '/api/apps/inspect') return { body: data.inspection };
  if (bare === '/api/apps/navigation') return { body: { apps: [] } };
  if (bare.startsWith('/api/')) return { body: {} };
  return undefined; }; })()`;

let css = '';
let js = '';
/** The same pages with App Kit packages switched on, which only the package tests ask for. */
let jsApps = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/components', 'src/app/(app)/modules', 'src/app/(app)/settings/apps']);
  const bundle = async (apps: boolean): Promise<string> => (await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    define: { 'process.env.NODE_ENV': '"test"', ...(apps ? { 'process.env.NEXT_PUBLIC_FEATURE_APPS': '"true"' } : {}), 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
    plugins: [{ name: 'next-stubs', setup(b: any) {
      b.onResolve({ filter: /^next\/(link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: STUBS[args.path], loader: 'js', resolveDir: web }));
    } }],
  })).outputFiles[0].text;
  js = await bundle(false);
  jsApps = await bundle(true);
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

type Options = { width?: number; height?: number; touch?: boolean; theme?: 'light' | 'dark'; at?: string; long?: boolean; recordOf?: 'loans' | 'items'; role?: string; status?: string; kit?: boolean; timeline?: boolean; packages?: boolean; beforeMount?: (page: Page) => Promise<void> };
async function open(t: TestContext, scene: string, { width = 1440, height = 900, touch = false, theme = 'light', at, long, recordOf, role = 'member', status, kit, timeline, packages = kit, beforeMount }: Options = {}) {
  const session = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme, css: `${css}\n*{transition:none!important}` }) }) : route.abort());
  const data = fixture({ long, recordOf, kit, timeline });
  if (status) data.status = status;
  const collectionKey = recordOf ?? 'loans';
  await page.goto(`${ORIGIN}${at ?? `/modules/${SLUG}/${collectionKey}${scene === 'record' ? '/r1' : '?view=all'}`}`);
  await page.evaluate((given: any) => {
    const w = window as any;
    w.__deftTestData = given.data;
    w.__deftScene = given.scene;
    w.__deftTestUser = { role: given.role };
    w.__deftTestParams = given.params;
  }, { data, scene, role, params: { slug: SLUG, collectionKey, ...(scene === 'record' ? { recordId: 'r1' } : {}) } });
  await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
  if (beforeMount) await beforeMount(page);
  await page.addScriptTag({ content: packages ? jsApps : js });
  return { page, errors };
}

/** A colour token as the browser draws it. */
const token = (page: any, name: string): Promise<string> => page.evaluate(`(() => { const probe = document.body.appendChild(document.createElement('i')); probe.style.color = 'var(${name})'; const colour = getComputedStyle(probe).color; probe.remove(); return colour; })()`);
/** The drawn height of everything the selector finds that is on screen. */
const heights = (page: any, selector: string): Promise<number[]> => page.evaluate((wanted: string) => [...document.querySelectorAll(wanted)].filter((el) => el.getClientRects().length).map((el) => Math.round(el.getBoundingClientRect().height)), selector);
/** Edge and fill of everything the selector finds that is on screen, after focus has left. */
const paint = (page: any, selector: string): Promise<Array<{ edge: string; fill: string; width: string; shadow: string }>> => page.evaluate((wanted: string) => { (document.activeElement as HTMLElement | null)?.blur(); return [...document.querySelectorAll(wanted)].filter((el) => el.getClientRects().length).map((el) => { const s = getComputedStyle(el); return { edge: s.borderTopColor, fill: s.backgroundColor, width: s.borderTopWidth, shadow: s.boxShadow }; }); }, selector);
const visibleFilterButtons = (page: any): Promise<number> => page.evaluate(`[...document.querySelectorAll('button')].filter(el => el.getClientRects().length && /^Filter( \\d+)?$/.test(el.textContent.trim())).length`);

for (const width of [1440, 1280, 834, 390, 360]) test(`${width} px: one Filter button`, async (t) => {
  const { page, errors } = await open(t, 'workspace', { width });
  await page.getByRole('textbox', { name: 'Search records' }).waitFor();
  assert.equal(await visibleFilterButtons(page), 1);
  assert.deepEqual(errors, []);
});

for (const [name, options] of [['a phone', { width: 390, height: 844, touch: true }], ['a touch tablet', { width: 834, height: 1112, touch: true }], ['a wide touch screen', { width: 1180, height: 820, touch: true }]] as const) test(`on ${name} the search, sort and open controls are 44 px`, async (t) => {
  const { page, errors } = await open(t, 'workspace', options);
  await page.getByRole('textbox', { name: 'Search records' }).waitFor();
  assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), true, 'the screen is a touch screen');
  const controls = 'div:has(> input[aria-label="Search records"]), label:has(> select[aria-label="Sort records"]), a[aria-label^="Open "], summary:not(.deft-slim)';
  const found = await heights(page, controls);
  // A phone shows the search alone; the wider screens show the sort and the Open links with it.
  assert.ok(found.length >= 1, 'the controls are found');
  assert.deepEqual(found.filter((height) => height < 44), [], `${found}`);
  // The one rounded summary of this screen is slim (170): 32 px to the eye, 44 by 44 to a finger, and a tap opens it.
  const tools = page.locator('summary', { hasText: 'Tools & saved views' });
  assert.equal(Math.round((await tools.boundingBox()).height), 32);
  assert.ok(await takes44(tools), 'Tools & saved views takes a tap over 44 by 44');
  // The Filter pill beside the 44 px sort field stays slim: it is centred, not stretched to the row.
  const filter = page.getByRole('button', { name: /^Filter( \d+)?$/ }).filter({ visible: true });
  assert.equal(Math.round((await filter.boundingBox()).height), 32, 'Filter');
  assert.ok(await takes44(filter), 'Filter takes a tap over 44 by 44');
  await tools.tap();
  assert.equal(await tools.evaluate((el: Element) => (el.parentElement as HTMLDetailsElement).open), true);
  assert.deepEqual(errors, []);
});

for (const theme of ['light', 'dark'] as const) for (const [scene, count] of [['form', 4], ['followup', 4], ['settings', 1]] as const) test(`${scene}, ${theme}: every field is drawn with the input edge and fill`, async (t) => {
  const { page, errors } = await open(t, scene, { theme });
  await page.locator('.deft-input').first().waitFor();
  const [edge, fill] = [await token(page, '--input-border'), await token(page, '--input-bg')];
  const fields = await paint(page, '.deft-input');
  assert.ok(fields.length >= count, `the fields are found: ${fields.length}`);
  assert.deepEqual(fields.filter((field) => field.edge !== edge || field.fill !== fill || field.width !== '1px'), []);
  if (scene === 'form') {
    const boxes = await paint(page, 'label:has(> input#module-field-insured), div.grid:has(> label > input[type="checkbox"])');
    assert.equal(boxes.length, 2, 'the yes/no box and the several-choice box are found');
    assert.deepEqual(boxes.filter((box) => box.edge !== edge || box.width !== '1px'), []);
  }
  assert.deepEqual(errors, []);
});

for (const [status, pair] of [['Connected', 'done'], ['Review needed', 'blocked']] as const) test(`an account that is "${status}" wears the ${pair} colours, not the highlight`, async (t) => {
  const { page } = await open(t, 'settings', { status });
  const pill = page.getByText(status, { exact: true }).first();
  await pill.waitFor();
  const drawn = await pill.evaluate((el: Element) => { const s = getComputedStyle(el); return [s.color, s.backgroundColor]; });
  assert.deepEqual(drawn, [await token(page, `--status-${pair}-fg`), await token(page, `--status-${pair}-bg`)]);
  assert.equal(await pill.locator('svg[aria-hidden="true"]').count(), 1, 'the state has a shape too');
});

test('the table and the record page panels are white floating cards, and only the table head is a well', async (t) => {
  const list = await open(t, 'workspace');
  await list.page.locator('table').waitFor();
  const [card, well] = [await token(list.page, '--surface-container'), await token(list.page, '--surface-container-low')];
  const [table] = await paint(list.page, 'div.deft-soft-card:has(table)');
  assert.ok(table, 'the table is in a card');
  assert.equal(table.fill, card);
  assert.notEqual(table.shadow, 'none');
  assert.deepEqual((await paint(list.page, 'thead tr')).map((row) => row.fill), [well]);

  const { page, errors } = await open(t, 'record');
  await page.locator('section[aria-label="Loan fields"]').waitFor();
  await page.locator('section[aria-label="Linked tasks"]').waitFor();
  const panels = await paint(page, 'section[aria-label="Loan fields"], section[aria-label="Linked tasks"], section[aria-label="Related records"], section[aria-label="Activity"], details:has(> summary)');
  const outer = await page.evaluate((white: string) => [...document.querySelectorAll('.grid section, .grid details')].filter((el) => el.getClientRects().length && !el.parentElement!.closest('section, details')).map((el) => { const s = getComputedStyle(el); return { name: el.getAttribute('aria-label') ?? el.textContent!.slice(0, 30), white: s.backgroundColor === white, floats: s.boxShadow !== 'none' }; }), card);
  assert.ok(panels.length >= 2 && (outer as unknown[]).length >= 3, 'the panels are found');
  assert.deepEqual((outer as Array<{ white: boolean; floats: boolean }>).filter((panel) => !panel.white || !panel.floats), []);
  assert.deepEqual(errors, []);
});

test('the switch between kinds of related work is a switch of views', async (t) => {
  const { page, errors } = await open(t, 'record', { recordOf: 'items' });
  const switcher = page.getByRole('tablist', { name: 'Related work' });
  await switcher.waitFor();
  assert.equal(await switcher.getByRole('tab').count(), 2);
  await switcher.getByRole('tab', { name: 'Repairs' }).click();
  await page.locator('section[aria-label^="Repairs"]').waitFor();
  assert.deepEqual(errors, []);
});

// Nothing beside the screen, and no title or button with words cut off. A row that scrolls sideways on purpose is left out,
// and so is a record's name in a list, which is shortened there as in 169.
const SPILL = `(() => {
  const scrolls = (el) => { for (let at = el.parentElement; at; at = at.parentElement) if (/auto|scroll/.test(getComputedStyle(at).overflowX) && at.scrollWidth > at.clientWidth + 1 && at.clientWidth <= innerWidth) return true; return false; };
  const seen = [...document.querySelectorAll('h1, h2, h3, button, a, summary, p, select')].filter(el => el.getClientRects().length && !el.closest('.sr-only, table') && !scrolls(el));
  const beside = seen.filter(el => el.getBoundingClientRect().right > innerWidth + 1 || el.getBoundingClientRect().left < -1);
  const cut = seen.filter(el => el.matches('h1, h2, button, summary, a.deft-btn') && [el, ...el.querySelectorAll('*')].some(part => getComputedStyle(part).overflowX === 'hidden' && part.scrollWidth > part.clientWidth + 1));
  const wide = [...document.querySelectorAll('div, main')].filter(el => /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollWidth > el.clientWidth + 1);
  return [...beside.map(el => 'beside: ' + el.textContent.slice(0, 40)), ...cut.map(el => 'cut: ' + el.textContent.slice(0, 40)), ...wide.map(el => 'the page scrolls sideways: ' + el.className.slice(0, 60)), ...(document.documentElement.scrollWidth > innerWidth ? ['the window scrolls sideways'] : [])];
})()`;

for (const width of [390, 360]) for (const [scene, ready] of [['workspace', 'h1'], ['record', 'section[aria-label="Linked tasks"]'], ['settings', 'h1']] as const) test(`${width} px, ${scene}: a long App name cuts nothing and puts nothing beside the screen`, async (t) => {
  const { page, errors } = await open(t, scene, { width, height: 800, touch: true, long: true, role: 'owner' });
  await page.locator(ready).first().waitFor();
  await page.waitForTimeout(300);
  assert.deepEqual(await page.evaluate(SPILL), []);
  assert.deepEqual(errors, []);
});

for (const width of [1440, 390]) test(`${width} px: the Apps page title is on screen, apart from the first card, over normal buttons`, async (t) => {
  const { page, errors } = await open(t, 'apps', { width, role: 'owner', at: '/settings/apps' });
  const title = page.getByRole('heading', { level: 1, name: 'Apps' });
  await page.getByRole('button', { name: /^Download the file of/ }).waitFor();
  const head = await title.locator('xpath=ancestor::header').boundingBox();
  assert.ok(head && head.width > 100 && head.height > 40, 'the title and its line are on screen');
  const next = await page.evaluate(`(() => { const head = document.querySelector('header'); let at = head.nextElementSibling; while (at && at.getBoundingClientRect().height < 2) at = at.nextElementSibling; return at.getBoundingClientRect().top - head.getBoundingClientRect().bottom; })()`);
  assert.ok((next as number) >= 16, `space below the title: ${next}`);
  for (const name of [/^Download the file of/, /^(View the file of|Edit) /]) {
    const button = page.getByRole('button', { name }).first();
    assert.match((await button.getAttribute('class')) ?? '', /\bdeft-btn-secondary\b/);
  }
  assert.deepEqual(errors, []);
});

for (const width of [390, 360]) for (const scene of ['apps', 'app'] as const) test(`${width} px, ${scene}: two long names that differ only at the end are both read in full`, async (t) => {
  const { page, errors } = await open(t, scene, { width, height: 800, touch: true, kit: true, role: 'owner', at: scene === 'app' ? '/settings/apps/app-1' : '/settings/apps' });
  for (const name of KIT_NAMES) {
    const written = page.getByText(name, { exact: true });
    await written.waitFor();
    const drawn = await written.evaluate((el: HTMLElement) => ({ cut: el.scrollWidth > el.clientWidth + 1 || getComputedStyle(el).textOverflow === 'ellipsis', right: el.getBoundingClientRect().right, below: el.closest('label')!.querySelector('select')!.getBoundingClientRect().top - el.getBoundingClientRect().bottom }));
    assert.equal(drawn.cut, false, name);
    assert.ok(drawn.right <= width, name);
    assert.ok(drawn.below >= 0, 'the selector stands under the name');
  }
  assert.ok((await heights(page, 'label > select')).every((height) => height >= 44));
  assert.deepEqual(await page.evaluate(SPILL), []);
  assert.deepEqual(errors, []);
});

test('the package page panels are the floating card of its tile', async (t) => {
  const { page, errors } = await open(t, 'app', { kit: true, role: 'owner', at: '/settings/apps/app-1' });
  await page.locator('section[aria-labelledby="package-parts-title"]').waitFor();
  const panels = await paint(page, 'article, section[aria-labelledby="package-parts-title"]');
  const card = await token(page, '--surface-container');
  assert.equal(panels.length, 2);
  assert.deepEqual(panels.filter((panel) => panel.fill !== card || panel.shadow === 'none'), []);
  assert.deepEqual(errors, []);
});

test('390 px: a package waiting for review never scrolls sideways', async (t) => {
  const { page, errors } = await open(t, 'apps', { width: 390, height: 844, touch: true, role: 'owner', at: '/settings/apps', packages: true });
  await page.getByRole('button', { name: /^Download the file of/ }).waitFor();
  await page.locator('input[aria-label="Choose an app file"]').setInputFiles({ name: 'kit.json', mimeType: 'application/json', buffer: Buffer.from('{"package_format":"deft.app.package.v0"}') });
  await page.getByRole('heading', { name: /^Review / }).waitFor();
  await page.getByText(DIGEST, { exact: false }).first().waitFor();
  assert.deepEqual(await page.evaluate(SPILL), []);
  assert.deepEqual(errors, []);
});

test('a list says which app it belongs to when its title does not', async (t) => {
  for (const long of [false, true]) {
    const { page, errors } = await open(t, 'workspace', { width: 390, height: 844, touch: true, long });
    const app = page.getByText(long ? `${LONG} Lending` : MANIFEST.name, { exact: true });
    await app.waitFor();
    assert.equal(await app.isVisible(), true);
    const [line, title] = [await app.boundingBox(), await page.getByRole('heading', { level: 1 }).boundingBox()];
    assert.ok(line && title && line.y < title.y, 'the line stands above the title');
    assert.deepEqual(errors, []);
  }
});

test('with a search on, a phone has a 44 px Clear all, and the whole search box writes in the field', async (t) => {
  const { page, errors } = await open(t, 'workspace', { width: 390, height: 844, touch: true, at: `/modules/${SLUG}/loans?view=all&q=Cam` });
  const clear = page.getByRole('button', { name: 'Clear all' });
  await clear.waitFor();
  const size = await clear.boundingBox();
  assert.ok(size && size.height >= 44 && size.width >= 44, JSON.stringify(size));
  const search = page.getByRole('textbox', { name: 'Search records' });
  await page.getByRole('button', { name: 'Clear search' }).click();
  await search.evaluate((el: HTMLElement) => el.blur());
  const box = await search.locator('xpath=..').boundingBox();
  for (const at of [{ x: box!.x + 4, y: box!.y + 3 }, { x: box!.x + 18, y: box!.y + box!.height - 2 }]) {
    await search.evaluate((el: HTMLElement) => el.blur());
    await page.mouse.click(at.x, at.y);
    assert.equal(await search.evaluate((el: Element) => el === document.activeElement), true, JSON.stringify(at));
  }
  assert.deepEqual(errors, []);
});

test('on a touch tablet the first column of a table is 44 px', async (t) => {
  const { page, errors } = await open(t, 'workspace', { width: 834, height: 1112, touch: true });
  await page.locator('tbody a').first().waitFor();
  assert.ok((await heights(page, 'tbody td:first-child a')).every((height) => height >= 44));
  assert.deepEqual(errors, []);
});

test('a short bar in the timeline is 44 px to touch and drawn no longer', async (t) => {
  const { page, errors } = await open(t, 'workspace', { width: 1180, height: 820, touch: true, timeline: true, at: `/modules/${SLUG}/loans?view=timeline` });
  const bar = page.getByTitle(/^Lens ·/);
  await bar.waitFor();
  await bar.scrollIntoViewIfNeeded();
  const drawn = await bar.evaluate((el: HTMLElement) => {
    const box = el.getBoundingClientRect();
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    // Above, below, left and right of the middle: a named helper here would not survive the test's compiler.
    const touched = [[0, -21], [0, 21], [-21, 0], [21, 0]].map(([dx, dy]) => document.elementFromPoint(x + dx!, y + dy!)?.closest('a') === el);
    return { height: box.height, width: box.width, track: el.parentElement!.clientWidth, touched };
  });
  assert.equal(drawn.height, 24);
  assert.ok(drawn.width < 44 && drawn.width <= Math.max(28, drawn.track * 0.03), JSON.stringify(drawn));
  assert.deepEqual(drawn.touched, [true, true, true, true]);
  assert.deepEqual(errors, []);
});

test('on a phone the quick actions of a record share the width', async (t) => {
  const { page, errors } = await open(t, 'record', { width: 390, height: 844, touch: true, timeline: true, recordOf: 'items' });
  const row = page.locator('[aria-label="Quick add loan"]').first();
  await row.waitFor();
  const boxes: Array<{ y: number; width: number }> = await row.locator('button').evaluateAll((buttons: Element[]) => buttons.map((button) => { const box = button.getBoundingClientRect(); return { y: Math.round(box.y), width: Math.round(box.width) }; }));
  assert.equal(boxes.length, 4);
  assert.equal(new Set(boxes.map((box) => box.width)).size, 1, JSON.stringify(boxes));
  assert.equal(new Set(boxes.map((box) => box.y)).size, 2, JSON.stringify(boxes));
  assert.deepEqual(errors, []);
});

for (const width of [1440, 390]) test(`${width} px, an open App: the search words clear the icon, and table cells are quiet until used`, async (t) => {
  const { page, errors } = await open(t, 'experience', { width, touch: width < 700 });
  const search = page.getByPlaceholder('Search shipments');
  await search.waitFor();
  const room = await search.evaluate((el: HTMLElement) => el.getBoundingClientRect().left + parseFloat(getComputedStyle(el).paddingLeft) - el.closest('label')!.querySelector('svg')!.getBoundingClientRect().right);
  assert.ok(room >= 4, `the words start after the icon: ${room}`);
  const cell = page.getByRole('textbox', { name: 'Step, row 1' });
  const edge = () => cell.evaluate((el: Element) => getComputedStyle(el).borderTopColor);
  assert.equal(await edge(), 'rgba(0, 0, 0, 0)');
  if (width >= 700) {
    await cell.hover();
    assert.equal(await edge(), await token(page, '--input-border'));
  }
  await cell.focus();
  assert.equal(await edge(), await token(page, '--primary-container'));
  assert.deepEqual(errors, []);
});

const listCalls = (page: any): Promise<string[]> => page.evaluate(() => (window as any).__deftApiCalls.map((call: any) => call.path).filter((path: string) => path.endsWith('/records/query')));
for (const width of [1440, 390]) test(`${width} px: a date can be narrowed to the next 30 days, and the page says that they count today`, async (t) => {
  const { page, errors } = await open(t, 'workspace', { width, touch: width < 700 });
  await page.locator('button:visible', { hasText: /^\s*Filter\s*$/ }).click();
  await page.getByRole('combobox', { name: 'Filter field' }).selectOption('due_on');
  const value = page.getByRole('combobox', { name: 'Filter value' });
  assert.deepEqual(await value.locator('option').allTextContents(), ['Any value', 'Is empty', 'Has a value', 'Past', 'Today', 'Next 7 days', 'Next 30 days']);
  const before = (await listCalls(page)).length;
  await value.selectOption('next_30_days');
  // Next follows history.replaceState by itself; the stand-in for its router hears of it this way.
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')));
  await page.getByText('Next 7 days and next 30 days include today.').waitFor();
  assert.deepEqual(JSON.parse(new URL(page.url()).searchParams.get('filters')!), [{ field: 'due_on', operator: 'date_relative', value: 'next_30_days' }]);
  assert.equal(await value.inputValue(), 'next_30_days', 'the choice stays shown');
  assert.ok((await listCalls(page)).length > before, 'and the list is asked again');
  assert.deepEqual(errors, []);
});

/** Answers the export of a list with a file, or with `refusal`; keeps it back until `__letGo`, and keeps what was sent. */
const answerListExport = (page: any, refusal?: { status: number; body: unknown }) => page.evaluate((no: any) => {
  const w = window as any;
  const rest = w.__deftApiOverride;
  const held = new Promise((resolve) => { w.__letGo = resolve; });
  w.__deftApiOverride = (method: string, bare: string, full: string) => !bare.endsWith('/records/export') ? rest(method, bare, full) : held.then(() => no
    ?? new Response('\uFEFFTitle\r\nCamera for Ola\r\n', { headers: { 'Content-Disposition': 'attachment; filename="loans-2026-12-27.csv"' } }));
}, refusal ?? null);

for (const [width, theme] of [[1440, 'light'], [390, 'dark']] as const) test(`${width} px, ${theme}: Export this list asks for the search, filters and order on screen, by keyboard, and saves one file`, async (t) => {
  const filters = [{ field: 'status', operator: 'eq', value: 'out' }];
  const { page, errors } = await open(t, 'workspace', { width, theme, touch: width < 700,
    at: `/modules/${SLUG}/loans?view=all&q=Cam&sort=due_on&direction=desc&filters=${encodeURIComponent(JSON.stringify(filters))}` });
  await answerListExport(page);
  // A file is saved only for the person who asked: here somebody is signed in.
  await page.evaluate((token: string) => { (window as any).__deftAccessToken = token; localStorage.setItem('deft-access-token', token); },
    `x.${Buffer.from(JSON.stringify({ id: 'u-priya', org_id: 'org-1', sid: 'one' })).toString('base64url')}.x`);
  await page.locator('summary', { hasText: 'Tools & saved views' }).click();
  const button = page.getByRole('button', { name: 'Export this list' });
  await button.focus();
  await page.keyboard.press('Enter');
  const busy = page.getByRole('button', { name: 'Exporting...' });
  await busy.waitFor();
  assert.equal(await busy.getAttribute('aria-busy'), 'true');
  assert.ok(await busy.evaluate((el: Element) => el === document.activeElement), 'the keyboard stays on it');
  await page.keyboard.press('Enter');
  const sent = await page.evaluate(() => (window as any).__deftApiCalls.filter((call: any) => call.path.endsWith('/records/export')));
  assert.equal(sent.length, 1, 'a second press starts nothing');
  const { today, ...asked } = JSON.parse(sent[0].body);
  assert.match(today, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(asked, { collection_key: 'loans', search: 'Cam', filters, sort: { field: 'due_on', direction: 'desc' } });
  const download = page.waitForEvent('download');
  await page.evaluate(() => (window as any).__letGo());
  assert.equal((await download).suggestedFilename(), 'loans-2026-12-27.csv');
  await page.getByRole('region', { name: 'Messages' }).getByText('List exported to loans-2026-12-27.csv').waitFor();
  const box = await button.boundingBox();
  assert.ok(box!.x >= 0 && box!.x + box!.width <= width, 'the button is on the screen');
  if (width < 700) assert.ok(await takes44(button), 'a finger gets 44 by 44');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'nothing scrolls sideways');
  assert.deepEqual(errors, []);
});

type ListQuestion = { what: 'list' | 'export'; body: Record<string, unknown> };
type ListTestWindow = {
  __deftApiOverride: (method: string, bare: string, full: string) => unknown;
  __deftApiCalls: Array<{ body: string }>;
  __deftLastPost: Record<string, unknown>;
  __asked: ListQuestion[];
  __savedViewsCalls: number;
  __releaseSavedViews?: () => void;
};

/** Notes what each list and each export asks for: `[{ what, body }]`. */
const noteListQuestions = (
  page: Page,
  views: unknown[] = [],
  { holdSavedViews = false }: { holdSavedViews?: boolean } = {},
) => page.evaluate(({ saved, hold }: { saved: unknown[]; hold: boolean }) => {
  const w = window as unknown as ListTestWindow;
  const rest = w.__deftApiOverride;
  w.__asked = [];
  w.__savedViewsCalls = 0;
  const savedViewsGate = hold ? new Promise<void>((resolve) => { w.__releaseSavedViews = resolve; }) : null;
  w.__deftApiOverride = (method: string, bare: string, full: string) => {
    if (bare.endsWith('/saved-views')) {
      w.__savedViewsCalls += 1;
      if (savedViewsGate) return savedViewsGate.then(() => ({ body: { views: saved } }));
      return { body: { views: saved } };
    }
    if (bare.endsWith('/records/query')) w.__asked.push({ what: 'list', body: w.__deftLastPost });
    if (bare.endsWith('/records/export')) { w.__asked.push({ what: 'export', body: JSON.parse(w.__deftApiCalls.at(-1)!.body) }); return { status: 422, body: { error: 'No records match.', code: 'NOTHING_TO_EXPORT' } }; }
    return rest(method, bare, full);
  };
}, { saved: views, hold: holdSavedViews });

test('Export this list asks for the rows that are shown, not for a search that is typed but not shown yet', async (t) => {
  const { page, errors } = await open(t, 'workspace', { at: `/modules/${SLUG}/loans?view=all&q=Cam` });
  await page.getByRole('button', { name: 'Open Camera for Ola' }).or(page.getByText('Camera for Ola')).first().waitFor();
  await noteListQuestions(page);
  await page.locator('summary', { hasText: 'Tools & saved views' }).click();
  const asked = await page.evaluate(async () => {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Search records"]')!;
    const button = [...document.querySelectorAll('button')].find((one) => one.textContent === 'Export this list')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Camera');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    // The box shows the new text; the rows for it are drawn in a later task of the browser.
    await Promise.resolve();
    const shown = { box: input.value, lists: (window as any).__asked.length };
    button.click();
    return { ...shown, exported: (window as any).__asked.find((one: any) => one.what === 'export')?.body };
  });
  assert.equal(asked.box, 'Camera');
  assert.equal(asked.lists, 0, 'no list was asked for the new text yet');
  assert.equal(asked.exported.search, 'Cam');
  // Once its rows are there, the new text is what is exported.
  await page.waitForFunction(() => (window as any).__asked.some((one: any) => one.what === 'list' && one.body.search === 'Camera'));
  await page.getByRole('button', { name: 'Export this list' }).click();
  await page.waitForFunction(() => (window as any).__asked.filter((one: any) => one.what === 'export').length === 2);
  assert.equal(await page.evaluate(() => (window as any).__asked.filter((one: any) => one.what === 'export')[1].body.search), 'Camera');
  assert.deepEqual(errors, []);
});

test('Export this list asks what the list asks, also for a saved view from an older version of the app', async (t) => {
  // Its order is by a field that the app no longer has: the list leaves that out.
  const filters = [{ field: 'status', operator: 'eq', value: 'out' }];
  const oldView = {
    id: 'view-1',
    installation_id: 'inst-1',
    module_id: MANIFEST.id,
    collection_key: 'loans',
    owner_user_id: 'u-priya',
    name: 'Old one',
    config: { type: 'table', fields: ['title', 'gone_on'], filters, sort: { field: 'gone_on', direction: 'asc' } },
  };
  const { page, errors } = await open(t, 'workspace', {
    at: `/modules/${SLUG}/loans?saved=view-1`,
    beforeMount: (p) => noteListQuestions(p, [oldView], { holdSavedViews: true }),
  });
  try {
    await page.getByRole('heading', { level: 1 }).waitFor();
    await page.waitForFunction(() => (window as unknown as ListTestWindow).__savedViewsCalls >= 1);
    assert.equal(await page.evaluate(() => new URLSearchParams(location.search).get('saved')), 'view-1');
    assert.equal(await page.locator('summary', { hasText: 'Old one' }).count(), 0);
    await page.evaluate(() => (window as unknown as ListTestWindow).__releaseSavedViews!());
    await page.locator('summary', { hasText: 'Old one' }).click();
    await page.getByRole('button', { name: 'Export this list' }).click();
    await page.waitForFunction(() => (window as unknown as ListTestWindow).__asked.some((one) => one.what === 'export'));
    const asked = await page.evaluate(() => (window as unknown as ListTestWindow).__asked) as ListQuestion[];
    const { limit, ...list } = asked.findLast((one) => one.what === 'list')!.body;
    assert.equal(limit, 50);
    assert.deepEqual(list.filters, filters);
    assert.equal('sort' in list, false);
    assert.deepEqual(asked.at(-1)!.body, list);
    assert.deepEqual(errors, []);
  } finally {
    await page.evaluate(() => (window as unknown as ListTestWindow).__releaseSavedViews?.()).catch(() => {});
  }
});

test('a list too long to export says so on screen, and nothing is saved', async (t) => {
  const { page, errors } = await open(t, 'workspace');
  const said = 'This list has more than 10,000 records. Add a search or a filter, then export again.';
  await answerListExport(page, { status: 422, body: { error: said, code: 'EXPORT_TOO_LARGE' } });
  await page.locator('summary', { hasText: 'Tools & saved views' }).click();
  await page.getByRole('button', { name: 'Export this list' }).click();
  await page.evaluate(() => (window as any).__letGo());
  await page.getByRole('region', { name: 'Messages' }).getByText(said).waitFor();
  await page.getByRole('button', { name: 'Export this list' }).waitFor();
  assert.deepEqual(errors, []);
});

test('Import CSV says how much of an exported file it reads back', async (t) => {
  const { page, errors } = await open(t, 'workspace');
  await page.locator('summary', { hasText: 'Tools & saved views' }).click();
  await page.getByRole('button', { name: 'Import CSV' }).click();
  const said = await page.getByRole('dialog').innerText();
  assert.match(said, /reads up to 100 rows at a time, so split a bigger exported file first/);
  assert.match(said, /People and links are in an exported file but are not read back/);
  assert.deepEqual(errors, []);
});

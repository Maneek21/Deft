import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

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
const ENTRY = `import { createElement as h } from 'react';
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
import NotFound from ${file('src/app/not-found.tsx')};
setActiveSessionCacheScope('mounted-session');
localStorage.setItem('deft-access-token', 'mounted-test-token');
const data = window.__deftTestData;
const installed = () => normalizeModuleInstallation(data.installation);
const nothing = () => {};
const scenes = {
  workspace: () => h(ModuleWorkspace),
  record: () => h(RecordPage),
  apps: () => h(AppsClient),
  missing: () => h(NotFound),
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

function fixture({ long = false, recordOf = 'loans' as 'loans' | 'items' } = {}) {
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
  const record = recordOf === 'loans'
    ? { id: 'r1', collection_key: 'loans', revision: 1, data: { title: long ? `${LONG}Loan` : 'Camera for Ola', status: 'out', due_on: '2026-12-20', notes: 'Back by Friday.' } }
    : { id: 'r1', collection_key: 'items', revision: 1, data: { name: 'Camera', kind: 'camera' } };
  return {
    installation: { id: 'inst-1', slug: SLUG, module_id: manifest.id, source: 'upload', enabled: true, agent_access: 'none', manifest_digest: 'digest-1', manifest },
    record,
    label: long ? `${LONG} Mailbox` : 'Mailbox',
    status: 'Connected',
  };
}

const SERVER = `(() => { const data = window.__deftTestData; const at = '/api/modules/${SLUG}'; return (method, bare) => {
  if (bare === '/api/modules') return { body: { modules: [data.installation] } };
  if (bare === at) return { body: { module: data.installation } };
  if (bare === at + '/records/r1') return { body: { record: data.record } };
  if (bare === at + '/records/query' || bare === at + '/records') return { body: { records: [data.record], next_cursor: null } };
  if (bare === '/api/members') return { body: [{ id: 'u-priya', name: 'Priya Shah', kind: 'human', avatar_url: null }] };
  if (bare === '/api/projects') return { body: [{ id: 'p1', name: 'Front office' }, { id: 'p2', name: 'Studio' }] };
  if (bare === '/api/apps') return { body: { apps: [] } };
  if (bare === '/api/apps/navigation') return { body: { apps: [] } };
  if (bare.startsWith('/api/')) return { body: {} };
  return undefined; }; })()`;

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/components', 'src/app/(app)/modules', 'src/app/(app)/settings/apps', 'src/app/not-found.tsx']);
  const result = await build({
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
      b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: STUBS[args.path], loader: 'js', resolveDir: web }));
    } }],
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

type Options = { width?: number; height?: number; touch?: boolean; theme?: 'light' | 'dark'; at?: string; long?: boolean; recordOf?: 'loans' | 'items'; role?: string; status?: string };
async function open(t: any, scene: string, { width = 1440, height = 900, touch = false, theme = 'light', at, long, recordOf, role = 'member', status }: Options = {}) {
  const session = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme, css: `${css}\n*{transition:none!important}` }) }) : route.abort());
  const data = fixture({ long, recordOf });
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
  await page.addScriptTag({ content: js });
  return { page, errors };
}

/** A colour token as the browser draws it. */
const token = (page: any, name: string): Promise<string> => page.evaluate(`(() => { const probe = document.body.appendChild(document.createElement('i')); probe.style.color = 'var(${name})'; const colour = getComputedStyle(probe).color; probe.remove(); return colour; })()`);
/** The drawn height of everything the selector finds that is on screen. */
const heights = (page: any, selector: string): Promise<number[]> => page.evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].filter(el => el.getClientRects().length).map(el => Math.round(el.getBoundingClientRect().height))`);
/** Edge and fill of everything the selector finds that is on screen, after focus has left. */
const paint = (page: any, selector: string): Promise<Array<{ edge: string; fill: string; width: string; shadow: string }>> => page.evaluate(`(() => { document.activeElement?.blur(); return [...document.querySelectorAll(${JSON.stringify(selector)})].filter(el => el.getClientRects().length).map(el => { const s = getComputedStyle(el); return { edge: s.borderTopColor, fill: s.backgroundColor, width: s.borderTopWidth, shadow: s.boxShadow }; }); })()`);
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
  const controls = 'div:has(> input[aria-label="Search records"]), label:has(> select[aria-label="Sort records"]), a[aria-label^="Open "], summary';
  const found = await heights(page, controls);
  assert.ok(found.length >= 2, 'the controls are found');
  assert.deepEqual(found.filter((height) => height < 44), [], `${found}`);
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
  const outer = await page.evaluate(`[...document.querySelectorAll('.grid section, .grid details')].filter(el => el.getClientRects().length && !el.parentElement.closest('section, details')).map(el => { const s = getComputedStyle(el); return { name: el.getAttribute('aria-label') ?? el.textContent.slice(0, 30), white: s.backgroundColor === ${JSON.stringify(card)}, floats: s.boxShadow !== 'none' }; })`);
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

test('the missing page has a page title and the main button', async (t) => {
  const { page, errors } = await open(t, 'missing', { at: '/nowhere' });
  const title = page.getByRole('heading', { level: 1, name: 'Page not found' });
  await title.waitFor();
  assert.equal(await title.evaluate((el: Element) => Math.round(parseFloat(getComputedStyle(el).fontSize))), 29);
  const button = page.getByRole('link', { name: 'Go to Dashboard' });
  const fill = await button.evaluate((el: Element) => getComputedStyle(el).backgroundColor);
  assert.equal(fill, await token(page, '--accent-fill'));
  assert.ok((await button.evaluate((el: Element) => parseFloat(getComputedStyle(el).borderTopLeftRadius))) > 100, 'it is the round button');
  assert.deepEqual(errors, []);
});

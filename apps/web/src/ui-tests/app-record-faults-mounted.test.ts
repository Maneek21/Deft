import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// What a person reads when a record of an app is refused, was changed by somebody else, or belongs to an app that is
// off. The real pages are mounted; the server below answers as the API does.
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
const ENTRY = `import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { SWRConfig } from 'swr';
import { setActiveSessionCacheScope } from '@/lib/session-cache';
import { ModuleWorkspace } from '@/components/modules/module-workspace';
import RecordPage from ${JSON.stringify(path.join(web, 'src/app/(app)/modules/[slug]/[collectionKey]/[recordId]/page.tsx'))};
setActiveSessionCacheScope('mounted-session');
localStorage.setItem('deft-access-token', 'mounted-test-token');
createRoot(document.getElementById('root')).render(h(SWRConfig, { value: { dedupingInterval: 0 } },
  h('div', { style: { height: '100dvh', display: 'flex', flexDirection: 'column' } }, h(window.__deftScene === 'record' ? RecordPage : ModuleWorkspace))));`;

const MANIFEST = JSON.parse(readFileSync(path.join(web, '../../packages/shared/test/fixtures/equipment-loans.app.json'), 'utf8'));
MANIFEST.collections[0].fields.push(
  { key: 'contact', label: 'Contact email', type: 'email', required: false },
  { key: 'labels', label: 'Labels', type: 'tags', required: false },
  { key: 'returned_at', label: 'Returned at', type: 'datetime', required: false },
);
MANIFEST.collections[0].views[2].fields.push('labels', 'returned_at', 'contact');

/** The server, as the page sees it: `on` answers one request at a time before the usual answers. */
const SERVER = `(() => { const s = window.__server; const at = '/api/modules/${SLUG}'; return (method, bare, full) => {
  const special = s.on?.(method, bare, full);
  if (special) return special;
  if (method === 'PATCH' && bare === at + '/records/r1') {
    const sent = window.__deftLastPatch; s.patches.push(sent);
    if (sent.expected_revision !== s.record.revision) return { status: 409, body: { error: 'The record changed since it was read', code: 'MODULE_REVISION_CONFLICT', details: { current_revision: s.record.revision } } };
    const data = { ...s.record.data, ...sent.patch }; for (const key of sent.unset_fields) delete data[key];
    s.record = { ...s.record, data, revision: s.record.revision + 1,
      relations: (s.record.relations ?? []).map((group) => sent.relations[group.field_key] ? { ...group, records: sent.relations[group.field_key].map((id) => ({ id, collection_key: 'items', label: s.items[id] })) } : group) };
    return { body: { record: s.record } };
  }
  if (bare === '/api/modules') return { body: { modules: [s.installation] } };
  if (bare === at) return { body: { module: s.installation } };
  if (bare === at + '/records/r1') return { body: { record: s.record } };
  if (bare === at + '/records/r1/relations') return { body: { relations: s.record.relations ?? [] } };
  if (bare === at + '/records/r1/tasks') return { body: { links: [], next_offset: null } };
  if (bare === at + '/records/query' || bare === at + '/records') return window.__deftLastPost?.collection_key === 'items' || full.includes('collection_key=items')
    ? { body: { records: Object.entries(s.items).map(([id, name]) => ({ id, collection_key: 'items', revision: 1, data: { name } })), next_cursor: null } }
    : { body: { records: [s.record], next_cursor: null } };
  if (bare === '/api/members') return { body: [{ id: 'u-priya', name: 'Priya Shah', kind: 'human' }, { id: 'u-jonah', name: 'Jonah Reed', kind: 'human' }] };
  if (bare === '/api/tasks/search') return { body: [{ id: 't1', title: 'Collect the camera', project_prefix: 'OPS', number: 4, status: 'todo' }] };
  if (bare === '/api/apps/navigation') return { body: { apps: [] } };
  if (bare.startsWith('/api/')) return { body: {} };
  return undefined; }; })()`;

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/components', 'src/app/(app)/modules']);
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
      b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: STUBS[args.path], loader: 'js', resolveDir: web }));
    } }],
  })).outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

type Options = { width?: number; theme?: 'light' | 'dark'; role?: string; on?: string };
/** `on` is the source of a function `(method, path, full) => answer | undefined` that runs in the page. */
async function open(t: any, scene: 'record' | 'workspace', { width = 1280, theme = 'light', role = 'member', on }: Options = {}) {
  const session = await browser.newContext({ viewport: { width, height: 900 }, timezoneId: 'Europe/Berlin' });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme, css: `${css}\n*{transition:none!important}` }) }) : route.abort());
  await page.goto(`${ORIGIN}/modules/${SLUG}/loans${scene === 'record' ? '/r1' : '?view=all'}`);
  await page.evaluate((given: any) => {
    const w = window as any;
    w.__server = { patches: [], installation: given.installation, record: given.record, items: { i1: 'Camera', i2: 'Tripod', i3: 'Lamp' } };
    w.__deftScene = given.scene;
    w.__deftTestUser = { role: given.role };
    w.__deftTestParams = given.params;
  }, {
    scene, role,
    params: { slug: SLUG, collectionKey: 'loans', ...(scene === 'record' ? { recordId: 'r1' } : {}) },
    installation: { id: 'inst-1', slug: SLUG, module_id: MANIFEST.id, source: 'upload', enabled: true, agent_access: 'none', manifest_digest: 'digest-1', manifest: MANIFEST },
    record: { id: 'r1', collection_key: 'loans', revision: 1, data: { title: 'Camera for Ola', status: 'requested', notes: 'Back by Friday.', labels: ['studio'] },
      relations: [{ field_key: 'item_id', records: [{ id: 'i1', collection_key: 'items', label: 'Camera' }] }], members: [] },
  });
  if (on) await page.evaluate(`window.__server.on = ${on}`);
  await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
  await page.addScriptTag({ content: js });
  return { page, errors };
}
/** What the field's help or error says, found as a screen reader does. */
const describedBy = (field: any): Promise<string> => field.evaluate((el: Element) => document.getElementById(el.getAttribute('aria-describedby') ?? '')?.textContent ?? '');
const noSidewaysScroll = async (page: any) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth
  && [...document.querySelectorAll('[role=dialog], [role=dialog] *')].every((el) => el.getBoundingClientRect().right <= window.innerWidth + 1)), 'nothing runs off the side');

const REFUSED = (method: string, at: string) => `(method, path) => method === '${method}' && path === '${at}' ? { status: 400, body: { error: 'The record data is invalid', code: 'MODULE_VALIDATION_ERROR', details: { issues: [
  { field: 'contact', code: 'invalid_value', message: 'Must be a valid email address' }, { field: 'status', code: 'invalid_value', message: 'Must match a declared option value' }] } } } : undefined`;

for (const [scene, width, theme] of [['record', 1280, 'light'], ['workspace', 390, 'dark']] as const) {
  test(`a refused value is named by its field, above the form and beside the field, and stays typed (${scene}, ${width} px)`, async (t) => {
    const at = `/api/modules/${SLUG}/records${scene === 'record' ? '/r1' : ''}`;
    const { page, errors } = await open(t, scene, { width, theme, on: REFUSED(scene === 'record' ? 'PATCH' : 'POST', at) });
    await page.getByRole('button', { name: scene === 'record' ? 'Edit' : 'New loan' }).first().click();
    const dialog = page.getByRole('dialog');
    if (scene === 'workspace') await dialog.getByText('More details').click();
    await dialog.getByLabel('Title').fill('Lens for Mia');
    await dialog.getByLabel('Contact email').fill('mia@example.test');
    // Folded away again: a refused field in there is brought back into view.
    if (scene === 'workspace') { await dialog.getByText('More details').click(); assert.equal(await dialog.getByLabel('Contact email').isVisible(), false); }
    await dialog.getByRole('button', { name: scene === 'record' ? 'Save changes' : 'Create loan' }).click();
    const alert = dialog.getByRole('alert');
    await alert.waitFor();
    const said = await alert.innerText();
    assert.match(said, /Contact email must be a full email address/);
    assert.match(said, /Status can’t be "requested"\. Choose from: Requested, Out and Returned\./);
    assert.doesNotMatch(said, /record data is invalid|declared/);
    assert.ok(await alert.evaluate((el: Element) => el === document.activeElement), 'the reasons are read out');
    const contact = dialog.getByLabel('Contact email');
    assert.ok(await contact.isVisible());
    assert.equal(await contact.getAttribute('aria-invalid'), 'true');
    assert.match(await describedBy(contact), /Contact email must be a full email address/);
    assert.match(await describedBy(dialog.getByLabel('Status')), /Status can’t be/);
    assert.equal(await contact.inputValue(), 'mia@example.test');
    assert.equal(await dialog.getByLabel('Title').inputValue(), 'Lens for Mia');
    await noSidewaysScroll(page);
    assert.deepEqual(errors, []);
  });
}

/** Somebody else saves the record: what the server holds from now on. */
const elsewhere = (page: any, data: Record<string, unknown>, item?: string) => page.evaluate(({ data, item }: any) => {
  const s = (window as any).__server;
  s.record = { ...s.record, revision: s.record.revision + 1, data: { ...s.record.data, ...data }, ...(item ? { relations: [{ field_key: 'item_id', records: [{ id: item, collection_key: 'items', label: s.items[item] }] }] } : {}) };
}, { data, item });
const patches = (page: any) => page.evaluate(() => (window as any).__server.patches);
const saved = (page: any) => page.evaluate(() => (window as any).__server.record);

test('two people edit one record: the form stays, other fields are taken over, and a field both changed is a choice', async (t) => {
  const { page, errors } = await open(t, 'record');
  await page.getByRole('button', { name: 'Edit' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Title').fill('My title');
  await dialog.getByLabel('Labels').fill('studio, mine');
  await elsewhere(page, { title: 'Their title', notes: 'Their notes', due_on: '2026-12-30' }, 'i2');
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  const notice = dialog.getByRole('alert');
  await notice.waitFor();
  const said = await notice.innerText();
  assert.match(said, /Someone else changed this record while you were editing\. What you typed is still here\./);
  assert.match(said, /New values from them: Item, Due on, Notes\./);
  assert.match(said, /You both changed: Title\. Choose which value to keep, then save\./);
  assert.ok(await notice.evaluate((el: Element) => el === document.activeElement), 'the notice is read out');
  assert.equal(await dialog.getByLabel('Title', { exact: false }).first().inputValue(), 'My title');
  assert.equal(await dialog.getByLabel('Labels').inputValue(), 'studio, mine');
  assert.equal(await dialog.getByLabel('Notes').inputValue(), 'Their notes');
  assert.equal(await dialog.getByLabel('Due on').inputValue(), '2026-12-30');
  assert.ok(await dialog.getByRole('list', { name: 'Selected item' }).getByText('Tripod').isVisible());

  // No choice, no save.
  const choice = dialog.getByRole('group', { name: 'Which value of Title should stay?' });
  assert.match(await choice.innerText(), /Yours\s+My title\s+Theirs\s+Their title/);
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  assert.equal((await patches(page)).length, 1, 'nothing is sent before the choice');
  assert.ok(await choice.getByRole('radio').first().evaluate((el: Element) => el === document.activeElement));

  // By keyboard: theirs, and back to one's own.
  await page.keyboard.press('ArrowDown');
  assert.equal(await choice.getByRole('radio', { name: /^Theirs/ }).isChecked(), true);
  assert.equal(await dialog.locator('#module-field-title').inputValue(), 'Their title');
  await page.keyboard.press('ArrowUp');
  assert.equal(await dialog.locator('#module-field-title').inputValue(), 'My title');

  // A further change in between starts the same again.
  await elsewhere(page, { title: 'Third title', labels: ['theirs'] });
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await dialog.getByRole('group', { name: 'Which value of Labels should stay?' }).waitFor();
  await dialog.getByRole('group', { name: /Title/ }).getByRole('radio', { name: /^Theirs Third title/ }).check();
  await dialog.getByRole('group', { name: /Labels/ }).getByRole('radio', { name: /^Yours studio, mine/ }).check();
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await dialog.waitFor({ state: 'detached' });
  const sent = await patches(page);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent.map((patch: any) => patch.expected_revision), [1, 2, 3]);
  assert.equal(new Set(sent.map((patch: any) => patch.idempotency_key)).size, 3);
  assert.deepEqual(sent[2].patch, { labels: ['studio', 'mine'] });
  assert.deepEqual((await saved(page)).data, { title: 'Third title', status: 'requested', notes: 'Their notes', due_on: '2026-12-30', labels: ['studio', 'mine'] });
  await page.getByText('Changes saved.').waitFor();
  assert.deepEqual(errors, []);
});

test('typing on settles a field both changed, and what is typed while the newest version loads is kept (390 px, dark)', async (t) => {
  const { page, errors } = await open(t, 'record', { width: 390, theme: 'dark' });
  // The newest version waits at a gate.
  await page.evaluate(`(() => { const usual = window.__deftApiOverride; window.__deftApiOverride = async (method, bare, full) => { if (window.__gate && method === 'GET' && bare.endsWith('/records/r1')) await window.__gate; return usual(method, bare, full); }; })()`);
  await page.getByRole('button', { name: 'Edit' }).first().click();
  const dialog = page.getByRole('dialog');
  const notes = dialog.locator('#module-field-notes');
  await notes.fill('Mine');
  await elsewhere(page, { notes: `Theirs ${'verylongword'.repeat(20)}` });
  await page.evaluate(() => { const w = window as any; w.__gate = new Promise((done) => { w.__openGate = done; }); });
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await notes.fill('Mine, and more');
  await page.evaluate(() => (window as any).__openGate());
  const choice = dialog.getByRole('group', { name: /Which value of Notes/ });
  await choice.waitFor();
  assert.equal(await notes.inputValue(), 'Mine, and more');
  await noSidewaysScroll(page);
  await notes.fill('Both, joined');
  assert.equal(await choice.getByRole('radio', { name: /^Yours Both, joined/ }).isChecked(), true);
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal((await saved(page)).data.notes, 'Both, joined');
  assert.deepEqual(errors, []);
});

test('the newest version cannot be loaded: that is said, and the typed values stay', async (t) => {
  const { page } = await open(t, 'record');
  await page.getByRole('button', { name: 'Edit' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('#module-field-title').fill('My title');
  await elsewhere(page, { title: 'Their title' });
  await page.evaluate(() => { (window as any).__server.on = (method: string, at: string) => method === 'GET' && at.endsWith('/records/r1') ? { status: 500, body: { error: 'App request failed' } } : undefined; });
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  assert.match(await dialog.getByRole('alert').innerText(), /newest version could not be loaded\. What you typed is still here/);
  assert.equal(await dialog.locator('#module-field-title').inputValue(), 'My title');
  await page.evaluate(() => { (window as any).__server.on = undefined; });
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await dialog.getByRole('group', { name: /Which value of Title/ }).waitFor();
  assert.equal((await saved(page)).data.title, 'Their title');
});

const STALE = "{ status: 409, body: { error: 'The record changed since it was read', code: 'MODULE_REVISION_CONFLICT' } }";
const SAID = 'The record changed since it was read. Refresh and try again.';
/** Presses Refresh and waits until the page shows what somebody else saved. */
async function refreshes(page: any, scope: any) {
  await scope.getByRole('alert').getByText(SAID, { exact: true }).waitFor();
  await elsewhere(page, { title: 'Newest title' });
  await scope.getByRole('alert').getByRole('button', { name: 'Refresh' }).click();
  await page.locator('h1', { hasText: 'Newest title' }).waitFor();
  assert.equal(await scope.getByText(SAID).count(), 0);
}

test('archiving a record that changed says so in a full sentence, with a button that loads it again', async (t) => {
  const { page, errors } = await open(t, 'record', { width: 390, on: `(method) => method === 'DELETE' ? ${STALE} : undefined` });
  await page.getByRole('button', { name: 'More record actions' }).click();
  await page.getByRole('menuitem', { name: 'Archive' }).click();
  await page.getByRole('button', { name: 'Archive', exact: true }).click();
  await refreshes(page, page);
  await noSidewaysScroll(page);
  assert.deepEqual(errors, []);
});

test('so do changing its links and linking a task', async (t) => {
  const { page, errors } = await open(t, 'record', { on: `(method, path) => method === 'PUT' || (method === 'POST' && path.endsWith('/module-records')) ? ${STALE} : undefined` });
  const related = page.getByRole('region', { name: 'Related records' });
  await related.getByRole('button', { name: 'Edit' }).click();
  await related.getByRole('button', { name: /Tripod/ }).click();
  await related.getByRole('button', { name: 'Save' }).click();
  await refreshes(page, related);
  await elsewhere(page, { title: 'Older again' });
  await page.getByRole('button', { name: 'Link task' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Search existing tasks').fill('camera');
  await dialog.getByRole('button', { name: /Collect the camera/ }).click();
  await refreshes(page, dialog);
  assert.deepEqual(errors, []);
});

const PEOPLE = `members: [{ id: 'u-mia', label: 'Mia Holt' }, { id: 'u-jonah', label: 'Jonah Reed' }]`;
const LOAN = (id: string, borrower: string) => `{ id: '${id}', label: 'Camera', subtitle: null, revision: 1, archived_at: null, data: { title: 'Camera', borrower: '${borrower}' } }`;

test('comparing duplicates, the merge preview and the archive show people by name', async (t) => {
  const { page, errors } = await open(t, 'workspace', { on: `(method, path) => {
    if (path.endsWith('/duplicates')) return { body: { groups: [{ value: 'camera', count: 2, record_offset: 0, next_record_offset: null, records: [${LOAN('a1', 'u-mia')}, ${LOAN('a2', 'u-gone')}] }], ${PEOPLE}, next_offset: null } };
    if (path.endsWith('/merge/preview')) return { body: { source: ${LOAN('a2', 'u-jonah')}, target: ${LOAN('a1', 'u-mia')}, preview_digest: 'd', ready: true, merged_data: { borrower: 'u-mia' }, related_records: [], relations: [],
      conflicts: [{ kind: 'field', key: 'borrower', source: 'u-jonah', target: 'u-mia', choice: 'target' }], incoming_record_count: 0, task_count: 0, ${PEOPLE} } };
    if (path.endsWith('/archive')) return { body: { records: [${LOAN('a3', 'u-mia')}], ${PEOPLE}, next_offset: null } };
  }` });
  await page.getByText('Tools & saved views').click();
  await page.getByRole('button', { name: 'Review duplicates' }).click();
  const dialog = page.getByRole('dialog');
  for (const summary of await dialog.getByText('Compare field values').all()) await summary.click();
  await dialog.getByText('Mia Holt', { exact: true }).waitFor();
  assert.ok(await dialog.getByText('Former member', { exact: true }).isVisible());
  assert.doesNotMatch(await dialog.innerText(), /u-mia|u-gone/);
  await dialog.getByRole('button', { name: 'Keep as primary' }).first().click();
  await dialog.getByRole('button', { name: 'Review merge into primary' }).click();
  await dialog.getByRole('radio', { name: 'Primary: Mia Holt' }).waitFor();
  assert.ok(await dialog.getByRole('radio', { name: 'Absorbed: Jonah Reed' }).isVisible());
  await dialog.getByText('Review resulting field values').click();
  assert.doesNotMatch(await dialog.innerText(), /u-mia|u-jonah/);
  await dialog.getByRole('button', { name: 'Close duplicate review' }).click();
  await page.getByRole('button', { name: 'Archived records' }).click();
  await dialog.getByText('Review retained data').click();
  assert.ok(await dialog.getByText('Mia Holt', { exact: true }).isVisible());
  assert.deepEqual(errors, []);
});

test('the merge history of a record shows people by name', async (t) => {
  const { page, errors } = await open(t, 'record', { on: `(method, path) => path.endsWith('/merge-history')
    ? { body: { merges: [{ id: 'm1', source_record_id: 'a2', target_record_id: 'a1', created_at: '2026-12-20T10:00:00Z', source_data: { borrower: 'u-gone' }, target_data: { borrower: 'u-mia' } }], ${PEOPLE}, next_offset: null } } : undefined` });
  await page.getByText('Record history and receipts').click();
  await page.getByRole('button', { name: 'Merge history' }).click();
  await page.getByText(/^Merge on/).click();
  assert.ok(await page.getByText('Mia Holt', { exact: true }).isVisible());
  assert.ok(await page.getByText('Former member', { exact: true }).isVisible());
  assert.equal(await page.getByText(/u-mia|u-gone/).count(), 0);
  assert.deepEqual(errors, []);
});

const OFF = `(method, path) => path.startsWith('/api/modules/${SLUG}') ? { status: 409, body: { error: 'This app is turned off', code: 'MODULE_DISABLED' } } : undefined`;
/** An owner or admin still gets the app itself, marked as off. */
const OFF_FOR_ADMIN = `(method, path) => path === '/api/modules/${SLUG}' ? { body: { module: { ...window.__server.installation, enabled: false } } } : (${OFF})(method, path)`;
for (const scene of ['workspace', 'record'] as const) {
  test(`an app that is off says so to a member, at the address of its ${scene === 'record' ? 'record' : 'list'} (390 px)`, async (t) => {
    const { page, errors } = await open(t, scene, { width: 390, theme: 'dark', on: OFF });
    await page.getByRole('heading', { name: 'This app is off' }).waitFor();
    assert.ok(await page.getByText(/Its records are kept\. A workspace owner or admin can turn it back on/).isVisible());
    assert.equal(await page.getByRole('link', { name: 'Open app settings' }).count(), 0);
    assert.equal(await page.getByRole('alert').count(), 0);
    assert.doesNotMatch(await page.locator('body').innerText(), /Equipment loans|Camera/);
    // Turned on again: the page is there without a reload of the browser.
    await page.evaluate(() => { (window as any).__server.on = undefined; });
    await page.evaluate(() => { window.dispatchEvent(new Event('offline')); window.dispatchEvent(new Event('online')); });
    await page.getByRole('heading', { name: scene === 'record' ? 'Camera for Ola' : 'Loans' }).first().waitFor();
    assert.deepEqual(errors, []);
  });

  test(`an owner is shown the way to the settings, at the address of the ${scene === 'record' ? 'record' : 'list'}`, async (t) => {
    const { page } = await open(t, scene, { role: 'owner', on: OFF_FOR_ADMIN });
    await page.getByRole('heading', { name: 'This app is off' }).waitFor();
    assert.ok(await page.getByRole('link', { name: 'Open app settings' }).isVisible());
  });
}

test('a guest reads what a guest has always read', async (t) => {
  for (const scene of ['workspace', 'record'] as const) {
    const { page } = await open(t, scene, { role: 'guest', on: `(method, path) => path.startsWith('/api/modules/') ? { status: 404, body: { error: 'App not found', code: 'MODULE_NOT_FOUND' } } : undefined` });
    await page.getByText('Guests can’t open workspace apps').waitFor();
    assert.equal(await page.getByText('This app is off').count(), 0);
  }
});

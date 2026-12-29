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
  { key: 'extras', label: 'Extras', type: 'relation', target_collection: 'items', required: false, multiple: true },
);
MANIFEST.collections[0].views[2].fields.push('labels', 'returned_at', 'contact');
/** The same app with fields that link to another app: many links, and one. */
const LINKING = structuredClone(MANIFEST);
delete LINKING.$schema;
LINKING.schema_version = '2';
const other = { type: 'resource_ref', target: { module_id: 'workspace.stock', resource_type: 'shelves' }, required: false };
LINKING.collections[0].fields.push({ key: 'shelves', label: 'Shelves', ...other, multiple: true }, { key: 'home_shelf', label: 'Home shelf', ...other, multiple: false });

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
  const linked = method === 'PUT' && /\\/relations\\/(\\w+)$/.exec(bare);
  if (linked) {
    const sent = window.__deftLastPut; s.puts.push(sent);
    if (sent.expected_revision !== s.record.revision) return { status: 409, body: { error: 'The record changed since it was read', code: 'MODULE_REVISION_CONFLICT' } };
    s.record = { ...s.record, revision: s.record.revision + 1, relations: s.record.relations.map((group) => group.field_key === linked[1] ? { ...group, records: sent.record_ids.map((id) => ({ id, collection_key: 'items', label: s.items[id] })) } : group) };
    return { body: { relation: {} } };
  }
  const shelf = /\\/resource-relations\\/(\\w+)(\\/options)?$/.exec(bare);
  if (shelf) {
    const ref = (id) => ({ schema_version: 'deft.resource_ref.v1', provider: { kind: 'module', provider_instance_id: 'stock' }, resource_type: 'shelves', resource_id: id });
    const resource = (id) => ({ ref: ref(id), label: 'Shelf ' + id, href: null });
    const set = s.shelves[shelf[1]];
    if (shelf[2]) return { body: { options: ['A', 'B', 'C', 'D'].map(resource) } };
    if (method === 'PUT') {
      const sent = window.__deftLastPut; s.puts.push(sent);
      if (sent.expected_revision !== set.revision) return { status: 409, body: { error: 'Resource relation changed since it was read', code: 'RESOURCE_RELATION_REVISION_CONFLICT' } };
      s.shelves[shelf[1]] = { revision: set.revision + 1, ids: sent.refs.map((item) => item.resource_id) };
    }
    const now = s.shelves[shelf[1]];
    return { body: { relation: { revision: now.revision, items: now.ids.map((id) => ({ state: 'available', ref: ref(id), resource: resource(id) })) } } };
  }
  if (bare === '/api/modules') return { body: { modules: [s.installation] } };
  if (bare === at) return { body: { module: s.installation } };
  if (bare === at + '/records/r1') return { body: { record: s.record } };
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

type Options = { width?: number; theme?: 'light' | 'dark'; role?: string; on?: string; manifest?: object; view?: string };
/** `on` is the source of a function `(method, path, full) => answer | undefined` that runs in the page. */
async function open(t: any, scene: 'record' | 'workspace', { width = 1280, theme = 'light', role = 'member', on, manifest = MANIFEST, view = 'all' }: Options = {}) {
  const session = await browser.newContext({ viewport: { width, height: 900 }, timezoneId: 'Europe/Berlin' });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme, css: `${css}\n*{transition:none!important}` }) }) : route.abort());
  await page.goto(`${ORIGIN}/modules/${SLUG}/loans${scene === 'record' ? '/r1' : `?view=${view}`}`);
  await page.evaluate((given: any) => {
    const w = window as any;
    w.__server = { patches: [], puts: [], shelves: { shelves: { revision: 1, ids: ['A', 'B'] }, home_shelf: { revision: 1, ids: ['A'] } }, installation: given.installation, record: given.record, items: { i1: 'Camera', i2: 'Tripod', i3: 'Lamp' } };
    w.__deftScene = given.scene;
    w.__deftTestUser = { role: given.role };
    w.__deftTestParams = given.params;
  }, {
    scene, role,
    params: { slug: SLUG, collectionKey: 'loans', ...(scene === 'record' ? { recordId: 'r1' } : {}) },
    installation: { id: 'inst-1', slug: SLUG, module_id: MANIFEST.id, source: 'upload', enabled: true, agent_access: 'none', manifest_digest: 'digest-1', manifest },
    record: { id: 'r1', collection_key: 'loans', revision: 1, data: { title: 'Camera for Ola', status: 'requested', notes: 'Back by Friday.', labels: ['studio'] },
      relations: [{ field_key: 'item_id', records: [{ id: 'i1', collection_key: 'items', label: 'Camera' }] }, { field_key: 'extras', records: [{ id: 'i1', collection_key: 'items', label: 'Camera' }] }], members: [] },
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
  s.record = { ...s.record, revision: s.record.revision + 1, data: { ...s.record.data, ...data }, ...(item ? { relations: s.record.relations.map((group: any) => group.field_key === 'item_id' ? { ...group, records: [{ id: item, collection_key: 'items', label: s.items[item] }] } : group) } : {}) };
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

test('so does changing its links', async (t) => {
  const { page, errors } = await open(t, 'record', { on: `(method) => method === 'PUT' ? ${STALE} : undefined` });
  const related = page.getByRole('region', { name: 'Related records' });
  await related.getByRole('button', { name: 'Edit' }).first().click();
  await related.getByRole('button', { name: /Tripod/ }).click();
  await related.getByRole('button', { name: 'Save' }).click();
  await refreshes(page, related);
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

/** What the browser does by itself when somebody comes back to the tab, or after somebody else's change. */
const reload = (page: any) => page.evaluate(() => { window.dispatchEvent(new Event('offline')); window.dispatchEvent(new Event('online')); });
const answers = (page: any, on?: string) => page.evaluate(`window.__server.on = ${on ?? 'undefined'}`);

test('a guest reads the guest’s message first, also when the app is off', async (t) => {
  for (const scene of ['workspace', 'record'] as const) {
    const { page } = await open(t, scene, { role: 'guest', on: OFF });
    await page.getByText('Guests can’t open workspace apps').waitFor();
    assert.equal(await page.getByText('This app is off').count(), 0);
  }
});

const NO_RECORD = `(method, path) => path.endsWith('/records/r1') ? { status: 404, body: { error: 'Record not found', code: 'MODULE_RECORD_NOT_FOUND' } } : undefined`;
const FAILS = `(method, path) => method === 'GET' && (path === '/api/modules/${SLUG}' || path.endsWith('/records/r1')) ? { status: 500, body: { error: 'App request failed' } } : undefined`;
const TURNED_OFF = 'This app was turned off. Nothing can be saved until a workspace owner or admin turns it on again. What you typed is still here.';
for (const [what, on, role, said, after] of [
  ['the record is archived', NO_RECORD, 'member', 'This record is no longer available. Someone may have archived it. What you typed is still here.', 'Record not found'],
  ['the app is turned off', OFF, 'member', TURNED_OFF, 'This app is off'],
  ['the app is turned off, for an owner', OFF_FOR_ADMIN, 'owner', TURNED_OFF, 'This app is off'],
  ['one reload fails', FAILS, 'member', 'The newest version could not be loaded. What you typed is still here.', 'App request failed'],
] as const) {
  test(`${what} while somebody edits a record: the form stays with what was typed, and closed it shows the page’s own state`, async (t) => {
    const { page, errors } = await open(t, 'record', { width: 390, role });
    await page.getByRole('button', { name: 'Edit' }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.locator('#module-field-title').fill('My title');
    await dialog.locator('#module-field-notes').fill('A long text');
    await answers(page, on);
    await reload(page);
    await dialog.getByRole('alert').getByText(said, { exact: true }).waitFor();
    assert.equal(await dialog.locator('#module-field-title').inputValue(), 'My title');
    // The server refuses; the text stays then too.
    if (on !== FAILS) {
      await dialog.getByRole('button', { name: 'Save changes' }).click();
      await dialog.getByRole('alert').nth(1).waitFor();
    }
    assert.equal(await dialog.locator('#module-field-notes').inputValue(), 'A long text');
    await noSidewaysScroll(page);
    // All is well again: no word of it any more, and still the same text.
    await answers(page);
    await reload(page);
    await dialog.getByText(said).waitFor({ state: 'detached' });
    assert.equal(await dialog.locator('#module-field-notes').inputValue(), 'A long text');
    await answers(page, on);
    await reload(page);
    await dialog.getByText(said).waitFor();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Leave' }).click();
    await page.getByText(after).first().waitFor();
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.equal(await page.getByRole('heading', { name: 'Camera for Ola' }).count(), 0);
    assert.deepEqual(errors, []);
  });
}

for (const [what, on, role, said, after] of [
  ['the app is turned off', OFF, 'member', TURNED_OFF, 'This app is off'],
  ['the app is turned off, for an owner', OFF_FOR_ADMIN, 'owner', TURNED_OFF, 'This app is off'],
  ['one reload fails', FAILS, 'member', 'The newest version could not be loaded. What you typed is still here.', 'App request failed'],
] as const) {
  test(`${what} while somebody types a new record on the list page: the form stays`, async (t) => {
    const { page, errors } = await open(t, 'workspace', { role });
    await page.getByRole('button', { name: 'New loan' }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.locator('#module-field-title').fill('Lens for Mia');
    await answers(page, on);
    await reload(page);
    await dialog.getByRole('alert').getByText(said, { exact: true }).waitFor();
    assert.equal(await dialog.locator('#module-field-title').inputValue(), 'Lens for Mia');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Leave' }).click();
    await page.getByText(after).first().waitFor();
    assert.deepEqual(errors, []);
  });
}

test('taking theirs clears the error of one’s own value, and a refusal quotes what was sent, not an older version', async (t) => {
  const { page, errors } = await open(t, 'record');
  await elsewhere(page, { contact: 'old@example.test' });
  await reload(page);
  await page.getByText('Revision 2').waitFor();
  await page.getByRole('button', { name: 'Edit' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('#module-field-title').fill('My title');
  await elsewhere(page, { title: 'Their title', contact: 'new@example.test' });
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  const choice = dialog.getByRole('group', { name: /Which value of Title/ });
  await choice.getByRole('radio', { name: /^Yours/ }).check();
  await answers(page, `(method) => method === 'PATCH' ? { status: 400, body: { error: 'The record data is invalid', code: 'MODULE_VALIDATION_ERROR', details: { issues: [
    { field: 'title', code: 'invalid_value', message: 'Must be at most 5 characters' }, { field: 'contact', code: 'invalid_value', message: 'Must be a valid email address' }] } } } : undefined`);
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  const title = dialog.locator('#module-field-title');
  await dialog.locator('#module-field-title[aria-invalid=true]').waitFor();
  assert.match(await dialog.getByRole('alert').innerText(), /Contact email .* Found "new@example\.test"\./);
  assert.match(await dialog.getByRole('alert').innerText(), /Title/);
  await choice.getByRole('radio', { name: /^Theirs/ }).check();
  assert.equal(await title.inputValue(), 'Their title');
  const said = await dialog.getByRole('alert').innerText();
  assert.doesNotMatch(said, /Title/, 'the line above the form goes too');
  assert.match(said, /^Contact email .*$/, 'the line about the other field stays');
  assert.ok(await choice.getByRole('radio', { name: /^Theirs/ }).evaluate((el: Element) => el === document.activeElement), 'the choice keeps the focus');
  assert.equal(await title.getAttribute('aria-invalid'), 'false');
  assert.equal(await dialog.locator('#module-field-contact').getAttribute('aria-invalid'), 'true', 'the other field keeps its error');
  assert.deepEqual(errors, []);
});

test('only the seconds of a time differ: both values are shown in full, and theirs is kept to the second', async (t) => {
  const { page } = await open(t, 'record');
  await elsewhere(page, { returned_at: '2026-12-27T10:00:10.000Z' });
  await reload(page);
  await page.getByText('Revision 2').waitFor();
  await page.getByRole('button', { name: 'Edit' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('#module-field-returned_at').fill('2026-12-27T12:00');
  await elsewhere(page, { returned_at: '2026-12-27T10:00:45.000Z' });
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  const choice = dialog.getByRole('group', { name: /Which value of Returned at/ });
  assert.match(await choice.innerText(), /Theirs\s+12\/27\/2026, 11:00:45/);
  await choice.getByRole('radio', { name: /^Theirs/ }).check();
  await dialog.locator('#module-field-title').fill('My title');
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal((await saved(page)).data.returned_at, '2026-12-27T10:00:45.000Z');
});

test('the red line goes when it was about the one field a version was chosen for', async (t) => {
  const { page } = await open(t, 'record');
  await page.getByRole('button', { name: 'Edit' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('#module-field-title').fill('My title');
  await elsewhere(page, { title: 'Their title' });
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  const choice = dialog.getByRole('group', { name: /Which value of Title/ });
  await choice.getByRole('radio', { name: /^Yours/ }).check();
  await answers(page, `(method) => method === 'PATCH' ? { status: 400, body: { error: 'The record data is invalid', code: 'MODULE_VALIDATION_ERROR', details: { issues: [{ field: 'title', code: 'invalid_value', message: 'Must be at most 5 characters' }] } } } : undefined`);
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await dialog.locator('#module-field-title[aria-invalid=true]').waitFor();
  assert.equal(await dialog.getByRole('alert').count(), 1);
  await choice.getByRole('radio', { name: /^Theirs/ }).check();
  assert.equal(await dialog.getByRole('alert').count(), 0);
});

test('Yours for a time that differs only in its seconds is still chosen after a third save, and is sent', async (t) => {
  const { page, errors } = await open(t, 'record');
  await page.getByRole('button', { name: 'Edit' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('#module-field-returned_at').fill('2026-12-27T11:00');
  await elsewhere(page, { returned_at: '2026-12-27T10:00:45.000Z' });
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  const yours = dialog.getByRole('group', { name: /Which value of Returned at/ }).getByRole('radio', { name: /^Yours/ });
  await yours.check();
  await elsewhere(page, { notes: 'Their notes' });
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await dialog.getByRole('alert').getByText(/New values from them: Notes\.\s+Look it over, then save again\./).waitFor();
  assert.equal(await yours.isChecked(), true);
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal((await saved(page)).data.returned_at, '2026-12-27T10:00:00.000Z');
  assert.equal((await saved(page)).data.notes, 'Their notes');
  assert.deepEqual(errors, []);
});

test('a card that cannot be moved says which field was refused', async (t) => {
  const { page, errors } = await open(t, 'workspace', { view: 'board', on: REFUSED('PATCH', `/api/modules/${SLUG}/records/r1`) });
  await page.getByRole('button', { name: /^Change status/i }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox').selectOption('out');
  await dialog.getByRole('button', { name: 'Save change' }).click();
  const said = await dialog.getByRole('alert').innerText();
  assert.match(said, /Status can’t be "out"\. Choose from: Requested, Out and Returned\./);
  assert.doesNotMatch(said, /record data is invalid/);
  assert.deepEqual(errors, []);
});

/** Somebody else saves other links on the record. */
const linksElsewhere = (page: any, field: string, ids: string[]) => page.evaluate(({ field, ids }: any) => {
  const s = (window as any).__server;
  s.record = { ...s.record, revision: s.record.revision + 1, relations: s.record.relations.map((group: any) => group.field_key === field ? { ...group, records: ids.map((id: string) => ({ id, collection_key: 'items', label: s.items[id] })) } : group) };
}, { field, ids });
const linkIds = async (page: any, field: string) => (await saved(page)).relations.find((group: any) => group.field_key === field).records.map((row: any) => row.id);
const puts = (page: any) => page.evaluate(() => (window as any).__server.puts);
const ticked = (scope: any, name: string) => scope.getByRole('button', { name: new RegExp(`^${name}`) }).evaluate((el: Element) => Boolean(el.querySelector('svg')));

test('links: Refresh keeps what was added and taken away, on top of what somebody else saved', async (t) => {
  const { page, errors } = await open(t, 'record');
  await page.getByRole('region', { name: 'Related records' }).getByRole('button', { name: 'Edit' }).nth(1).click();
  const related = page.getByRole('region', { name: 'Related records' });
  await related.getByRole('button', { name: /^Camera/ }).click();
  await related.getByRole('button', { name: /^Lamp/ }).click();
  await linksElsewhere(page, 'extras', ['i1', 'i2']);
  await related.getByRole('button', { name: 'Save' }).click();
  await related.getByRole('alert').getByRole('button', { name: 'Refresh' }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('section[aria-labelledby=module-relations-heading] button')].some((el) => el.textContent?.startsWith('Tripod') && el.querySelector('svg')));
  assert.equal(await ticked(related, 'Camera'), false);
  assert.equal(await ticked(related, 'Lamp'), true);
  await related.getByRole('button', { name: 'Save' }).click();
  await related.getByRole('button', { name: 'Save' }).waitFor({ state: 'detached' });
  assert.deepEqual((await puts(page)).map((put: any) => [put.expected_revision, put.record_ids]), [[1, ['i3']], [2, ['i2', 'i3']]]);
  assert.deepEqual(await linkIds(page, 'extras'), ['i2', 'i3']);
  assert.deepEqual(errors, []);
});

test('links: shown and edited from the record itself, and the revision sent is that of the links the choice is based on', async (t) => {
  const { page } = await open(t, 'record');
  // The links alone would come as they were: an answer from an earlier moment than the record's.
  await answers(page, `((old) => (method, path) => method === 'GET' && path.endsWith('/records/r1/relations') ? { body: { relations: old } } : undefined)(window.__server.record.relations)`);
  const related = page.getByRole('region', { name: 'Related records' });
  await related.getByRole('button', { name: 'Edit' }).nth(1).click();
  await related.getByRole('button', { name: /^Lamp/ }).click();
  await linksElsewhere(page, 'extras', ['i1', 'i2']);
  await reload(page);
  await page.getByText('Revision 2').waitFor();
  assert.equal(await ticked(related, 'Lamp'), true, 'a reload in the background keeps the choice');
  await related.getByRole('button', { name: 'Save' }).click();
  await page.getByText('Revision 3').waitFor();
  assert.deepEqual(await linkIds(page, 'extras'), ['i1', 'i2', 'i3']);
  await related.getByRole('button', { name: 'Save' }).waitFor({ state: 'detached' });
  assert.deepEqual(await related.getByRole('link').allInnerTexts(), ['Camera', 'Camera', 'Tripod', 'Lamp']);
});

test('one link: the own choice stays, and somebody else’s is named before it is replaced', async (t) => {
  const { page } = await open(t, 'record');
  const related = page.getByRole('region', { name: 'Related records' });
  await related.getByRole('button', { name: 'Edit' }).first().click();
  await linksElsewhere(page, 'item_id', ['i2']);
  await reload(page);
  await page.getByText('Revision 2').waitFor();
  assert.equal(await ticked(related, 'Tripod'), true, 'no own choice yet: theirs is taken over');
  await related.getByRole('button', { name: /^Lamp/ }).click();
  assert.equal(await related.getByRole('alert').count(), 0);
  await linksElsewhere(page, 'item_id', ['i1']);
  await reload(page);
  const replaced = related.getByText(/Saving puts your choice in its place/);
  await related.getByText('Someone else chose Camera meanwhile. Saving puts your choice in its place.').waitFor();
  // They chose the same as this person: nothing would be replaced.
  await linksElsewhere(page, 'item_id', ['i3']);
  await reload(page);
  await page.getByText('Revision 4').waitFor();
  assert.equal(await replaced.count(), 0);
  await linksElsewhere(page, 'item_id', ['i1']);
  await reload(page);
  await replaced.waitFor();
  assert.equal(await ticked(related, 'Lamp'), true);
  assert.equal(await ticked(related, 'Camera'), false);
  await related.getByRole('button', { name: 'Save' }).click();
  await page.getByText('Revision 6').waitFor();
  assert.deepEqual(await linkIds(page, 'item_id'), ['i3']);
});

test('an open link editor keeps its choice when a reload fails or the app is turned off', async (t) => {
  const { page, errors } = await open(t, 'record');
  const related = page.getByRole('region', { name: 'Related records' });
  await related.getByRole('button', { name: 'Edit' }).nth(1).click();
  await related.getByRole('button', { name: /^Lamp/ }).click();
  await answers(page, `(method, path) => method === 'GET' && /records\\/r1(\\/relations)?$/.test(path) ? { status: 500, body: { error: 'App request failed' } } : undefined`);
  await reload(page);
  await related.getByText('The newest version could not be loaded. Your choice is still here.').waitFor();
  assert.equal(await ticked(related, 'Lamp'), true);
  await answers(page, OFF);
  await reload(page);
  await related.getByText(/^This app was turned off\./).waitFor();
  await answers(page);
  await reload(page);
  await related.getByText(/Your choice is still here/).waitFor({ state: 'detached' });
  assert.equal(await ticked(related, 'Lamp'), true);
  assert.deepEqual(errors, []);
});

test('links to another app: the same, for many links and for one', async (t) => {
  const { page, errors } = await open(t, 'record', { manifest: LINKING });
  const region = page.getByRole('region', { name: 'Connected resources' });
  await region.getByRole('button', { name: 'Edit' }).first().click();
  await region.getByRole('button', { name: 'Shelf A', exact: true }).click();
  await region.getByRole('button', { name: 'Shelf D', exact: true }).click();
  const elsewhereShelves = (field: string, ids: string[]) => page.evaluate(({ field, ids }: any) => { const s = (window as any).__server; s.shelves[field] = { revision: s.shelves[field].revision + 1, ids }; }, { field, ids });
  await elsewhereShelves('shelves', ['A', 'B', 'C']);
  await region.getByRole('button', { name: 'Save' }).click();
  await region.getByRole('alert').getByRole('button', { name: 'Refresh' }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some((el) => el.textContent === 'Shelf C' && el.querySelector('svg')));
  assert.equal(await ticked(region, 'Shelf A'), false);
  assert.equal(await ticked(region, 'Shelf D'), true);
  // The links of this field alone cannot be read again: the choice waits.
  await answers(page, `(method, path) => method === 'GET' && path.endsWith('/shelves') ? { status: 500, body: { error: 'App request failed' } } : undefined`);
  await reload(page);
  await region.getByText('The newest links could not be loaded. Your choice is still here.').waitFor();
  assert.equal(await ticked(region, 'Shelf D'), true);
  await answers(page);
  await region.getByRole('button', { name: 'Save' }).click();
  await region.getByRole('button', { name: 'Save' }).waitFor({ state: 'detached' });
  assert.deepEqual((await page.evaluate(() => (window as any).__server.shelves.shelves)).ids, ['B', 'C', 'D']);

  await region.getByRole('button', { name: 'Edit' }).nth(1).click();
  await region.getByRole('button', { name: 'Shelf B', exact: true }).click();
  await elsewhereShelves('home_shelf', ['C']);
  await reload(page);
  const replaced = region.getByText('Someone else chose Shelf C meanwhile. Saving puts your choice in its place.');
  await replaced.waitFor();
  assert.equal(await ticked(region, 'Shelf B'), true);
  assert.equal(await ticked(region, 'Shelf C'), false);
  await elsewhereShelves('home_shelf', ['B']);
  await reload(page);
  await replaced.waitFor({ state: 'detached' });
  assert.equal(await region.getByText(/Saving puts your choice/).count(), 0, 'they chose the same');
  assert.deepEqual(errors, []);
});

test('links to another app can be edited only once they are loaded', async (t) => {
  const { page } = await open(t, 'record', { manifest: LINKING, on: `(method, path) => method === 'GET' && path.endsWith('/shelves') ? { status: 500, body: { error: 'App request failed' } } : undefined` });
  const region = page.getByRole('region', { name: 'Connected resources' });
  await region.getByText('Connected resources could not be loaded.').waitFor();
  const [shelves, home] = [region.getByRole('button', { name: 'Edit' }).first(), region.getByRole('button', { name: 'Edit' }).nth(1)];
  assert.equal(await shelves.isDisabled(), true);
  assert.equal(await home.isEnabled(), true);
  await answers(page);
  await reload(page);
  await region.getByRole('link', { name: 'Shelf B' }).waitFor();
  assert.equal(await shelves.isEnabled(), true);
});

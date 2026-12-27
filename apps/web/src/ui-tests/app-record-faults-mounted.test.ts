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

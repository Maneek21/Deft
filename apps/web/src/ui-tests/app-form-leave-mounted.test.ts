import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// The form of an app record asks before it drops what a person typed, on every way out, and never without a reason.
// The real pages in a browser, beside a link and Quick Find, with the API replaced.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const SLUG = 'equipment-loans';
// A link goes where it leads, unless a listener stopped the press before.
const STUBS: Record<string, string> = {
  'next/link': `import { createElement } from 'react'; import { navigateClient } from ${JSON.stringify(path.join(web, 'test/mounted/next-navigation.tsx'))};
export default function Link({ href, children, prefetch, onClick, ...rest }) { return createElement('a', { href, onClick: (e) => { onClick?.(e); if (e.defaultPrevented) return; e.preventDefault(); navigateClient(href, 'push'); }, ...rest }, children); }`,
  'next/image': "import { createElement } from 'react'; export default function Image({ src, alt, priority, fill, ...rest }) { return createElement('img', { src: typeof src === 'string' ? src : '', alt, ...rest }); }",
  'simple-peer': 'export default class Peer {}',
};
const ENTRY = `import { createElement as h, Fragment, StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SWRConfig } from 'swr';
import Link from 'next/link';
import { setActiveSessionCacheScope } from '@/lib/session-cache';
import { unsavedNow, unsavedText } from '@/lib/unsaved-changes';
import { CommandPalette } from '@/components/command-palette';
import { AppDialog } from '@/components/overlay-primitives';
import { ModuleWorkspace } from '@/components/modules/module-workspace';
import RecordPage from ${JSON.stringify(path.join(web, 'src/app/(app)/modules/[slug]/[collectionKey]/[recordId]/page.tsx'))};
setActiveSessionCacheScope('mounted-session');
localStorage.setItem('deft-access-token', 'mounted-test-token');
window.__unsaved = () => unsavedText(unsavedNow());
// Two plain windows, open as \`__windows(names)\` says.
function Windows() {
  const [names, setNames] = useState([]);
  window.__windows = setNames;
  return ['One', 'Two'].map((name) => h(AppDialog, { key: name, open: names.includes(name), onClose: () => {}, title: name }, name));
}
const root = createRoot(document.getElementById('root'));
window.__leavePage = () => root.unmount();
root.render(h(window.__strict ? StrictMode : Fragment, null, h(SWRConfig, { value: { dedupingInterval: 0 } },
  h('div', { style: { height: '100dvh', display: 'flex', flexDirection: 'column' } },
    h(Link, { href: '/tasks' }, 'To the tasks'), h(window.__deftTestParams.recordId ? RecordPage : ModuleWorkspace), h(CommandPalette), h(Windows)))));`;

const MANIFEST = JSON.parse(readFileSync(path.join(web, '../../packages/shared/test/fixtures/equipment-loans.app.json'), 'utf8'));
MANIFEST.collections[0].fields.push(
  { key: 'extras', label: 'Extras', type: 'relation', target_collection: 'items', required: false, multiple: true },
  { key: 'insured', label: 'Insured', type: 'boolean', required: false },
  { key: 'parts', label: 'Parts', type: 'multi_select', required: false, options: [{ value: 'lens', label: 'Lens' }, { value: 'bag', label: 'Bag' }] },
  { key: 'labels', label: 'Labels', type: 'tags', required: false },
  { key: 'returned_at', label: 'Returned at', type: 'datetime', required: false },
  { key: 'price', label: 'Price', type: 'number', required: false },
);
MANIFEST.collections[0].views[2].fields.push('extras', 'insured', 'parts', 'labels', 'returned_at', 'price');

/** A save waits for \`__answer(answer)\`, which gives what the server says or lets the usual answer through. */
const SERVER = `(() => { const s = window.__server; const at = '/api/modules/${SLUG}'; return async (method, bare, full) => {
  const items = Object.entries(s.items).map(([id, name]) => ({ id, collection_key: 'items', revision: 1, data: { name } }));
  if (method === 'PATCH' && bare === at + '/records/r1' || method === 'POST' && bare === at + '/records') {
    const special = await new Promise((done) => { s.waiting.push(done); });
    if (special) return special;
    if (method === 'POST') return { status: 201, body: { record: { ...s.record, id: 'r2' } } };
    s.record = { ...s.record, revision: s.record.revision + 1, data: { ...s.record.data, ...window.__deftLastPatch.patch } };
    return { body: { record: s.record } };
  }
  if (bare === '/api/modules') return { body: { modules: [s.installation] } };
  if (bare === at) return { body: { module: s.installation } };
  if (bare === at + '/records/r1') return { body: { record: s.record } };
  if (bare === at + '/records/i1') return { body: { record: items[0] } };
  if (bare === at + '/records/r1/tasks' || bare === at + '/records/i1/tasks') return { body: { links: [], next_offset: null } };
  if (bare.startsWith(at + '/records')) return window.__deftLastPost?.collection_key === 'items' || full.includes('collection_key=items')
    ? { body: { records: items, next_cursor: null } } : { body: { records: [s.record], next_cursor: null } };
  if (bare === '/api/members') return { body: [{ id: 'u-priya', name: 'Priya Shah', kind: 'human' }] };
  if (bare === '/api/apps/navigation') return { body: { apps: [] } };
  // What Quick Find reads.
  if (['/api/projects', '/api/spaces', '/api/groups', '/api/people'].includes(bare)) return { body: [] };
  if (bare.startsWith('/api/')) return { body: {} };
  return undefined; }; })()`;

let css = '', js = '', browser: any;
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
      b.onResolve({ filter: /^(next\/(link|image)|simple-peer)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: STUBS[args.path], loader: 'js', resolveDir: web }));
    } }],
  })).outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

/** The list of a collection, or the page of one record, after a page that Back leads to. */
async function open(t: any, collectionKey: 'loans' | 'items', recordId = '', { strict = false, titled = false } = {}) {
  const manifest = structuredClone(MANIFEST);
  // A loan that can be saved with nothing typed.
  if (titled) manifest.collections[0].fields[0].default = 'New loan';
  const session = await browser.newContext({ viewport: { width: 1280, height: 900 }, timezoneId: 'Europe/Berlin' });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css: `${css}\n*{transition:none!important;animation:none!important}` }) }) : route.abort());
  await page.goto(`${ORIGIN}/inbox`);
  await page.evaluate((given: any) => {
    const w = window as any;
    history.pushState(null, '', given.at);
    w.__server = { waiting: [], installation: given.installation, record: given.record, items: { i1: 'Camera', i2: 'Tripod', i3: 'Lamp' } };
    w.__deftTestUser = { role: 'member' };
    w.__deftTestParams = given.params;
    w.__strict = given.strict;
  }, {
    strict,
    at: `/modules/${SLUG}/${collectionKey}${recordId ? `/${recordId}` : '?view=all'}`,
    params: { slug: SLUG, collectionKey, ...(recordId ? { recordId } : {}) },
    installation: { id: 'inst-1', slug: SLUG, module_id: MANIFEST.id, source: 'upload', enabled: true, agent_access: 'none', manifest_digest: 'digest-1', manifest },
    record: { id: 'r1', collection_key: 'loans', revision: 1, data: { title: 'Camera for Ola', status: 'requested', notes: 'Back by Friday.', parts: ['lens', 'bag'], labels: ['studio', 'summer'], returned_at: '2026-12-20T10:00:30.000Z' },
      relations: [{ field_key: 'item_id', records: [{ id: 'i1', collection_key: 'items', label: 'Camera' }] }, { field_key: 'extras', records: [{ id: 'i1', collection_key: 'items', label: 'Camera' }, { id: 'i2', collection_key: 'items', label: 'Tripod' }] }], members: [] },
  });
  await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
  await page.addScriptTag({ content: js });
  const question = page.getByRole('dialog', { name: 'Leave without saving?' });
  const form = page.getByRole('dialog', { name: /^(New|Edit) (Loan|Item)$/ });
  return {
    page, question, form,
    start: async (button: string) => { await page.getByRole('button', { name: button, exact: true }).first().click(); await form.waitFor(); },
    closed: async (why = 'nothing is asked') => { await form.waitFor({ state: 'detached' }); assert.equal(await question.count(), 0, why); },
    keep: async () => { await question.getByRole('button', { name: 'Keep editing' }).click(); await question.waitFor({ state: 'detached' }); },
    leave: () => question.getByRole('button', { name: 'Leave' }).click(),
    at: (): Promise<string> => page.evaluate(() => location.pathname),
    writes: (): Promise<number> => page.evaluate(() => (window as any).__deftApiCalls.filter((call: any) => /\/records(\/r1)?$/.test(call.path) && call.method !== 'GET').length),
    /** The save that waits longest is answered. */
    answer: async (said: object | null = null) => {
      await page.waitForFunction(() => (window as any).__server.waiting.length > 0);
      await page.evaluate((given: object | null) => (window as any).__server.waiting.shift()(given), said);
    },
    unsaved: (): Promise<string> => page.evaluate(() => (window as any).__unsaved()),
    /** Whether the browser asks before the tab is closed or loaded again. */
    tabAsks: (): Promise<boolean> => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))),
  };
}
type Opened = Awaited<ReturnType<typeof open>>;
const CLOSES: Array<[string, (on: Opened) => Promise<void>]> = [
  ['Escape', ({ page }) => page.keyboard.press('Escape')],
  ['Cancel', ({ form }) => form.getByRole('button', { name: 'Cancel' }).click()],
  ['a click beside the window', ({ page }) => page.mouse.click(8, 450)],
];
const WAYS_OUT: Array<[string, string, (on: Opened) => Promise<void>]> = [
  // The window covers the page, but a notice above it can hold a link as well.
  ['a link', '/tasks', async ({ page }) => { await page.getByRole('link', { name: 'To the tasks' }).evaluate((link: HTMLElement) => link.click()); }],
  ['Back', '/inbox', async ({ page }) => { await page.evaluate(() => window.history.back()); }],
  ['Quick Find', '/calendar', async ({ page }) => {
    await page.evaluate(() => document.dispatchEvent(new Event('deft:open-command-palette')));
    await page.getByPlaceholder('Search anything...').fill('/calendar');
    await page.getByText('Go to Calendar', { exact: true }).waitFor();
    // By the keyboard: the window of the form lies over it.
    await page.keyboard.press('Enter');
  }],
];

for (const [kind, collection, record, button] of [['new', 'loans', undefined, 'New loan'], ['edit', 'loans', 'r1', 'Edit']] as const) {
  test(`${kind}: with nothing typed the form closes at once`, async (t) => {
    const on = await open(t, collection, record);
    for (const [name, close] of CLOSES) {
      await on.start(button);
      assert.equal(await on.tabAsks(), false);
      assert.equal(await on.unsaved(), '');
      await close(on);
      await on.closed(name);
    }
  });

  test(`${kind}: with something typed every way to close it asks, and Keep editing keeps it all`, async (t) => {
    const on = await open(t, collection, record);
    const { form, question, page } = on;
    await on.start(button);
    const [title, choose] = [form.getByLabel('Title'), form.getByRole('button', { name: /^(Choose|Change) item$/ })];
    await choose.click();
    await form.getByRole('button', { name: /^Lamp/ }).click();
    await title.fill('Lens for Mia');
    assert.equal(await on.tabAsks(), true);
    assert.equal(await on.unsaved(), 'A record of an app is not saved yet.');
    for (const [name, close] of CLOSES) {
      await title.focus();
      await close(on);
      await question.getByText(record ? 'Your changes to this loan will be lost.' : 'What you filled in for this loan will be lost.').waitFor();
      await on.keep();
      assert.equal(await title.inputValue(), 'Lens for Mia', name);
      assert.equal(await form.getByRole('button', { name: 'Remove Lamp' }).count(), 1, name);
      assert.equal(await title.evaluate((el: Element) => el === document.activeElement), true, `${name}: the cursor is back`);
    }
    // Escape in the question goes back to the form, not out of both.
    await page.keyboard.press('Escape');
    await question.waitFor();
    await page.waitForFunction(() => document.activeElement?.textContent === 'Keep editing');
    await page.keyboard.press('Escape');
    await question.waitFor({ state: 'detached' });
    assert.equal(await title.inputValue(), 'Lens for Mia');

    await page.keyboard.press('Escape');
    await on.leave();
    await on.closed();
    assert.equal(await on.tabAsks(), false);
    assert.equal(await on.unsaved(), '');
    assert.equal(await on.writes(), 0);
    assert.ok((await on.at()).startsWith(`/modules/${SLUG}/loans`));
    // The next form starts afresh, and asks again for its own.
    await on.start(button);
    assert.equal(await title.inputValue(), record ? 'Camera for Ola' : '');
    await page.keyboard.press('Escape');
    await on.closed('the next one, untouched');
    await on.start(button);
    await title.fill('Lamp for Jonah');
    await page.keyboard.press('Escape');
    await question.waitFor();
  });

  for (const [name, to, go] of WAYS_OUT) test(`${kind}: ${name} asks, and goes on after Leave`, async (t) => {
    const on = await open(t, collection, record);
    await on.start(button);
    const from = await on.at();
    const title = on.form.getByLabel('Title');
    await title.fill('Lens for Mia');
    await go(on);
    await on.question.waitFor();
    await on.keep();
    assert.equal(await on.at(), from);
    assert.equal(await title.inputValue(), 'Lens for Mia');
    assert.equal(await title.evaluate((el: Element) => el === document.activeElement), true, 'the cursor is back');
    await go(on);
    await on.leave();
    await on.page.waitForFunction((path: string) => location.pathname === path, to);
    await on.closed();
  });
}

test('a form that opens again never shows what was thrown away', async (t) => {
  for (const [button, record, saved] of [['Edit', 'r1', ['Camera for Ola', 'Back by Friday.']], ['New loan', '', ['', '']]] as const) {
    const on = await open(t, 'loans', record);
    const { form, page } = on;
    await on.start(button);
    await form.locator('#module-field-title').fill('Lens for Mia');
    // On a new loan the notes are under the optional fields, which are closed.
    await form.locator('#module-field-notes').evaluate((el: HTMLElement) => { el.closest('details')?.setAttribute('open', ''); });
    await form.locator('#module-field-notes').fill('Thrown away.');
    await page.keyboard.press('Escape');
    await on.leave();
    await on.closed();
    // Reads the fields right after the change that put the form in the page, before the browser can draw it or take a key.
    await page.evaluate(() => {
      new MutationObserver((_, observer) => {
        if (!document.querySelector('#module-field-title')) return;
        observer.disconnect();
        (window as any).__firstShown = ['title', 'notes'].map((key) => document.querySelector<HTMLInputElement>(`#module-field-${key}`)?.value);
      }).observe(document.body, { childList: true, subtree: true });
    });
    await on.start(button);
    assert.deepEqual(await page.evaluate(() => (window as any).__firstShown), saved, button);
  }
});

test('a value put back to what it was is no change', async (t) => {
  const on = await open(t, 'loans', 'r1');
  const { form, page } = on;
  await on.start('Edit');
  const changed = async (is: boolean, what: string) => assert.equal(await on.tabAsks(), is, what);
  const parts = form.getByRole('checkbox', { name: 'Lens' });
  await form.getByLabel('Title').fill('Lens'); await changed(true, 'title');
  await form.getByLabel('Title').fill('Camera for Ola'); await changed(false, 'title');
  await form.getByLabel('Due on').fill('2026-12-24'); await changed(true, 'date');
  await form.getByLabel('Due on').fill(''); await changed(false, 'date');
  await form.getByLabel('Status').selectOption('out'); await changed(true, 'choice');
  await form.getByLabel('Status').selectOption('requested'); await changed(false, 'choice');
  await parts.click(); await changed(true, 'several choices');
  await parts.click(); await changed(false, 'several choices, ticked in another order');
  await form.locator('#module-field-insured').click(); await changed(true, 'yes or no');
  await form.locator('#module-field-insured').click(); await changed(false, 'yes or no');
  await form.getByLabel('Labels').fill('studio'); await changed(true, 'labels');
  await form.getByLabel('Labels').fill('studio, summer'); await changed(false, 'labels');
  await form.getByRole('button', { name: 'Remove Camera' }).nth(1).click(); await changed(true, 'links');
  await form.getByRole('button', { name: 'Change extras' }).click();
  await form.getByRole('button', { name: /^Camera/ }).click(); await changed(true, 'links in another order: the server keeps their order');
  await form.getByRole('button', { name: 'Remove Tripod' }).click();
  await form.getByRole('button', { name: /^Tripod/ }).click(); await changed(false, 'links in the order they had');
  // A year that is still being typed is no date, and must not take the form down.
  const time = form.getByLabel('Returned at');
  const before = await time.inputValue();
  await time.fill('20261-12-20T10:00'); await changed(true, 'time');
  await time.fill(before); await changed(false, 'time');
  await page.keyboard.press('Escape');
  await on.closed();
});

test('values a form opened with are no change: from a selection, and from the record it links to', async (t) => {
  const list = await open(t, 'items');
  await list.page.locator('summary', { hasText: 'Tools & saved views' }).click();
  const prepare = async () => {
    await list.page.getByRole('button', { name: 'Prepare Loan' }).click();
    await list.page.getByRole('button', { name: 'Select loaded' }).click();
    await list.page.getByRole('button', { name: 'Continue with 3 selected' }).click();
    await list.form.getByRole('button', { name: 'Remove Tripod' }).waitFor();
  };
  await prepare();
  await list.page.keyboard.press('Escape');
  await list.closed();
  await prepare();
  await list.form.getByRole('button', { name: 'Remove Tripod' }).click();
  await list.page.keyboard.press('Escape');
  await list.question.getByText('What you filled in for this loan will be lost.').waitFor();

  const item = await open(t, 'items', 'i1');
  await item.start('Add loan');
  await item.form.getByRole('button', { name: 'Remove Camera' }).waitFor();
  await item.page.keyboard.press('Escape');
  await item.closed();
  await item.start('Add loan');
  await item.form.getByLabel('Title').fill('Camera for Ola');
  await item.page.keyboard.press('Escape');
  await item.question.waitFor();
  await item.leave();
  await item.closed();
});

test('while it is being saved Escape and Cancel do nothing, a link asks, and a save that fails keeps the question', async (t) => {
  const on = await open(t, 'loans', 'r1');
  const { form, question, page } = on;
  await on.start('Edit');
  const [title, save, link] = [form.getByLabel('Title'), form.getByRole('button', { name: 'Save changes' }), WAYS_OUT[0]![2]] as const;
  await title.fill('Lens for Mia');
  await save.click();
  await page.waitForFunction(() => (window as any).__server.waiting.length === 1);
  assert.equal(await form.getByRole('button', { name: 'Cancel' }).isDisabled(), true);
  await page.keyboard.press('Escape');
  await page.mouse.click(8, 450);
  assert.equal(await question.count(), 0);
  assert.equal(await form.count(), 1);
  await link(on);
  await question.getByText('This loan is still being saved. If that fails after you leave, what you filled in is lost.').waitFor();
  assert.equal(await on.tabAsks(), true);
  await on.answer({ status: 503, body: { error: 'Try again in a moment', code: 'UNAVAILABLE' } });
  await question.getByText('Your changes to this loan will be lost.').waitFor();
  assert.equal(await question.evaluate((el: Element) => el.contains(document.activeElement)), true, 'the focus stays in the question');
  await on.keep();
  await form.getByRole('alert').getByText('Try again in a moment').waitFor();
  assert.equal(await title.inputValue(), 'Lens for Mia');
  await page.keyboard.press('Escape');
  await question.waitFor();
  await on.keep();

  // Saved, it closes, and nothing asks any more.
  await save.click();
  await on.answer();
  await on.closed();
  assert.equal(await on.tabAsks(), false);
  await link(on);
  await page.waitForFunction(() => location.pathname === '/tasks');
  assert.equal(await question.count(), 0);
});

test('saved while the question is open: the form and the question go, and nobody leaves', async (t) => {
  const on = await open(t, 'loans', 'r1');
  await on.start('Edit');
  await on.form.getByLabel('Title').fill('Lens for Mia');
  await on.form.getByRole('button', { name: 'Save changes' }).click();
  await WAYS_OUT[0]![2](on);
  await on.question.waitFor();
  await on.answer();
  await on.closed();
  assert.equal(await on.at(), `/modules/${SLUG}/loans/r1`);
  await on.start('Edit');
  await on.page.waitForTimeout(100);
  assert.equal(await on.question.count(), 0, 'the old question does not come back');
});

for (const [name, collection, record, button] of [['the list', 'loans', undefined, 'New loan'], ['a linked record', 'items', 'i1', 'Add loan']] as const) {
  test(`${name}: the answer to a form that was left does not touch the one opened since`, async (t) => {
    const on = await open(t, collection, record);
    const { form, page } = on;
    await on.start(button);
    await form.getByLabel('Title').fill('First');
    await form.getByRole('button', { name: 'Create loan' }).click();
    await page.waitForFunction(() => (window as any).__server.waiting.length === 1);
    await WAYS_OUT[0]![2](on);
    await on.leave();
    await on.closed();
    await on.start(button);
    await form.getByLabel('Title').fill('Second');
    assert.equal(await form.getByRole('button', { name: 'Create loan' }).isEnabled(), true);
    await on.answer();
    await page.getByText(/^Loan created/).waitFor({ state: 'attached' });
    assert.equal(await form.getByLabel('Title').inputValue(), 'Second');
    await page.keyboard.press('Escape');
    await on.question.waitFor();
  });
}

for (const strict of [false, true]) test(`a save from a selection opens the new record, but not for whoever left the page meanwhile${strict ? ' (strict mode)' : ''}`, async (t) => {
  for (const leaves of [false, true]) {
    const on = await open(t, 'items', '', { strict, titled: true });
    const { form, page } = on;
    await page.locator('summary', { hasText: 'Tools & saved views' }).click();
    await page.getByRole('button', { name: 'Prepare Loan' }).click();
    await page.getByRole('button', { name: 'Select loaded' }).click();
    await page.getByRole('button', { name: 'Continue with 3 selected' }).click();
    // Nothing has to be typed here, so nothing asks on the way out.
    await form.getByRole('button', { name: 'Create loan' }).click();
    await page.waitForFunction(() => (window as any).__server.waiting.length === 1);
    if (leaves) {
      await WAYS_OUT[0]![2](on);
      await page.waitForFunction(() => location.pathname === '/tasks');
      await page.evaluate(() => (window as any).__leavePage());
    }
    await on.answer();
    if (leaves) await page.waitForTimeout(400);
    else await page.waitForFunction((path: string) => location.pathname === path, `/modules/${SLUG}/loans/r2`);
    assert.equal(await on.at(), leaves ? '/tasks' : `/modules/${SLUG}/loans/r2`);
  }
});

test('a record made from a selection does not call a person back who left while it was being saved', async (t) => {
  const on = await open(t, 'items');
  const { form, page } = on;
  await page.locator('summary', { hasText: 'Tools & saved views' }).click();
  await page.getByRole('button', { name: 'Prepare Loan' }).click();
  await page.getByRole('button', { name: 'Select loaded' }).click();
  await page.getByRole('button', { name: 'Continue with 3 selected' }).click();
  await form.getByLabel('Title').fill('Three things');
  await form.getByRole('button', { name: 'Create loan' }).click();
  await page.waitForFunction(() => (window as any).__server.waiting.length === 1);
  await WAYS_OUT[0]![2](on);
  await on.leave();
  await page.waitForFunction(() => location.pathname === '/tasks');
  await on.answer();
  await page.waitForTimeout(400);
  assert.equal(await on.at(), '/tasks');
});

test('somebody else changed the record: taking all of theirs leaves nothing to ask about', async (t) => {
  const on = await open(t, 'loans', 'r1');
  const { form, page } = on;
  await on.start('Edit');
  await form.getByLabel('Title').fill('Mine');
  await page.evaluate(() => { const s = (window as any).__server; s.record = { ...s.record, revision: 2, data: { ...s.record.data, title: 'Theirs', notes: 'Back by Monday.' } }; });
  await form.getByRole('button', { name: 'Save changes' }).click();
  await on.answer({ status: 409, body: { error: 'The record changed since it was read', code: 'MODULE_REVISION_CONFLICT' } });
  await form.getByText('Which value of Title should stay?').waitFor();
  assert.equal(await on.tabAsks(), true, 'not chosen yet');
  await form.getByRole('radio', { name: /^Yours/ }).click();
  assert.equal(await on.tabAsks(), true, 'yours');
  await form.getByRole('radio', { name: /^Theirs/ }).click();
  assert.equal(await on.tabAsks(), false, 'theirs');
  await page.keyboard.press('Escape');
  await on.closed();
});

test('left while the newest version loads: it does not come into the form opened since', async (t) => {
  const on = await open(t, 'loans', 'r1');
  const { form, page } = on;
  await on.start('Edit');
  await form.getByLabel('Title').fill('First');
  await form.getByRole('button', { name: 'Save changes' }).click();
  await page.waitForFunction(() => (window as any).__server.waiting.length === 1);
  // The next read of the record is the one of the form.
  await page.evaluate(() => {
    const w = window as any, before = w.__deftApiOverride;
    w.__deftApiOverride = async (method: string, bare: string, full: string) => {
      if (method === 'GET' && bare.endsWith('/records/r1') && !w.__letGo) await new Promise((done) => { w.__letGo = done; });
      return before(method, bare, full);
    };
  });
  await on.answer({ status: 409, body: { error: 'The record changed since it was read', code: 'MODULE_REVISION_CONFLICT' } });
  await page.waitForFunction(() => (window as any).__letGo);
  await WAYS_OUT[0]![2](on);
  await on.leave();
  await on.closed();
  await on.start('Edit');
  await form.getByLabel('Title').fill('Second');
  await page.evaluate(() => (window as any).__letGo());
  await page.waitForTimeout(300);
  assert.equal(await form.getByText('Someone else changed this record').count(), 0);
  assert.equal(await form.getByLabel('Title').inputValue(), 'Second');
});

test('a number, a date or a time that is only half typed is a change, until it is deleted', async (t) => {
  const on = await open(t, 'loans', 'r1');
  const { form, page, question } = on;
  await on.start('Edit');
  const halves: Array<[string, string[], string[]]> = [
    ['Price', ['-'], ['Backspace']],
    ['Price', ['1', 'e'], ['Backspace', 'Backspace']],
    // Month, then day: only the day is typed.
    ['Due on', ['ArrowRight', '1', '5'], ['Backspace']],
  ];
  for (const [label, typed, deleted] of halves) {
    const input = form.getByLabel(label);
    await input.focus();
    for (const key of typed) await page.keyboard.press(key);
    assert.equal(await input.inputValue(), '', `${label}: the browser has no value for it`);
    assert.equal(await on.tabAsks(), true, `${label} ${typed}`);
    await page.keyboard.press('Escape');
    await question.waitFor();
    await on.keep();
    assert.equal(await input.evaluate((el: HTMLInputElement) => el.validity.badInput), true, `${label}: still there`);
    await input.focus();
    if (label === 'Due on') await page.keyboard.press('ArrowRight');
    for (const key of deleted) await page.keyboard.press(key);
    assert.equal(await on.tabAsks(), false, `${label} deleted`);
  }
  // Left with a half value, the next form does not ask about it.
  await form.getByLabel('Price').focus();
  await page.keyboard.press('-');
  await page.keyboard.press('Escape');
  await on.leave();
  await on.closed();
  await on.start('Edit');
  assert.equal(await on.tabAsks(), false, 'opened again');
  // A time that was there and is only half there now.
  await form.getByLabel('Returned at').focus();
  await page.keyboard.press('Backspace');
  assert.equal(await on.tabAsks(), true, 'time');
});

test('Yours for a time that differs only in its seconds is still to be saved, so the form asks', async (t) => {
  const on = await open(t, 'loans', 'r1');
  const { form, page, question } = on;
  await on.start('Edit');
  await form.getByLabel('Returned at').fill('2026-12-27T11:00');
  await page.evaluate(() => { const s = (window as any).__server; s.record = { ...s.record, revision: 2, data: { ...s.record.data, returned_at: '2026-12-27T10:00:45.000Z' } }; });
  await form.getByRole('button', { name: 'Save changes' }).click();
  await on.answer({ status: 409, body: { error: 'The record changed since it was read', code: 'MODULE_REVISION_CONFLICT' } });
  await form.getByText('Which value of Returned at should stay?').waitFor();
  assert.equal(await on.tabAsks(), true, 'not chosen yet');
  await form.getByRole('radio', { name: /^Yours/ }).click();
  assert.equal(await on.tabAsks(), true, 'yours');
  await page.keyboard.press('Escape');
  await question.waitFor();
  await on.keep();
  await form.getByRole('radio', { name: /^Theirs/ }).click();
  assert.equal(await on.tabAsks(), false, 'theirs');
  await page.keyboard.press('Escape');
  await on.closed();
});

test('the newest version holds what was typed: the question goes, the form stays and says what happened', async (t) => {
  const on = await open(t, 'loans', 'r1');
  const { form, page, question } = on;
  await on.start('Edit');
  await form.getByLabel('Title').fill('Lens for Mia');
  await form.getByRole('button', { name: 'Save changes' }).click();
  await WAYS_OUT[0]![2](on);
  await question.waitFor();
  await page.evaluate(() => { const s = (window as any).__server; s.record = { ...s.record, revision: 2, data: { ...s.record.data, title: 'Lens for Mia' } }; });
  await on.answer({ status: 409, body: { error: 'The record changed since it was read', code: 'MODULE_REVISION_CONFLICT' } });
  await question.waitFor({ state: 'detached' });
  await form.getByRole('alert').getByText('Someone else changed this record').waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'alert');
  assert.ok((await on.at()).endsWith('/loans/r1'));
  assert.equal(await on.tabAsks(), false);
  await page.keyboard.press('Escape');
  await on.closed();
});

test('Keep editing after the last control is gone goes to the first one of the form, not to the page behind', async (t) => {
  const on = await open(t, 'loans', 'r1');
  await on.start('Edit');
  await on.form.getByRole('button', { name: 'Remove Tripod' }).click();
  await on.page.keyboard.press('Escape');
  await on.question.waitFor();
  await on.keep();
  // After the frame in which a closing window gives the focus back.
  await on.page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(await on.form.getByLabel('Title').evaluate((el: Element) => el === document.activeElement), true);
});

test('a form that goes away together with its question leaves the page scrolling', async (t) => {
  // This form is taken out of the page as a whole; the one of Edit only closes.
  for (const [collection, record, button] of [['items', 'i1', 'Add loan'], ['loans', 'r1', 'Edit']] as const) {
    const on = await open(t, collection, record);
    await on.start(button);
    await on.form.getByLabel('Title').fill('Lens for Mia');
    await on.page.keyboard.press('Escape');
    await on.leave();
    await on.closed();
    assert.equal(await on.page.evaluate(() => document.body.style.overflow), '', button);
  }
});

test('the page scrolls again once both windows are gone, in whatever order they go', async (t) => {
  const on = await open(t, 'loans', 'r1');
  const { page } = on;
  const overflow = (): Promise<string> => page.evaluate(() => document.body.style.overflow);
  const windows = async (...names: string[]) => {
    await page.evaluate((given: string[]) => (window as any).__windows(given), names);
    for (const name of ['One', 'Two']) await page.getByRole('dialog', { name, exact: true }).waitFor({ state: names.includes(name) ? 'visible' : 'detached' });
  };
  for (const own of ['', 'clip']) {
    await page.evaluate((value: string) => { document.body.style.overflow = value; }, own);
    for (const order of [['One'], ['Two'], []]) {
      await windows('One');
      await windows('One', 'Two');
      assert.equal(await overflow(), 'hidden');
      await windows(...order);
      if (order.length) assert.equal(await overflow(), 'hidden', 'one is still open');
      await windows();
      assert.equal(await overflow(), own, `left open last: ${order[0] ?? 'both'}`);
    }
  }
});

import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { takes44 } from '../../test/mounted/tap-area';

// Small things that a finger has to reach, on a phone and, unchanged, with a mouse: the real screens in a browser, with
// the server's answers replaced.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ORIGIN = 'http://127.0.0.1';

const ENTRY = `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import Connections from './src/app/(app)/settings/mcp-access/page';
import Profile from './src/app/(app)/settings/profile/page';
import Rules from './src/app/(app)/settings/workflows/page';
import Usage from './src/app/(app)/settings/usage/page';
import { AppHeaderProvider } from './src/components/app-header-context';
import { DocumentImportDialog } from './src/components/documents/document-import-dialog';
import { PersonalAgentsCard } from './src/components/personal-agents-card';
import { TaskImportDialog } from './src/components/task-import-dialog';
import { TemplateEditorDialog } from './src/components/template-editor-dialog';
const nothing = () => {};
const VIEWS = {
  agents: () => createElement(PersonalAgentsCard),
  // As in the app: the page is as tall as the screen and scrolls inside.
  connections: () => createElement(AppHeaderProvider, null, createElement('main', { style: { height: '100dvh' } }, createElement(Connections))),
  documents: () => createElement(DocumentImportDialog, { open: true, defaultDriveId: 'd1', scope: 'phone', onClose: nothing, onImported: nothing }),
  profile: () => createElement(Profile),
  rules: () => createElement(Rules),
  tasks: () => createElement(TaskImportDialog, { projects: [{ id: 'p1', name: 'Fair', prefix: 'FAIR' }], projectId: 'p1', canCreateProject: true, onClose: nothing, onChanged: nothing, onShow: nothing }),
  template: () => createElement(TemplateEditorDialog, { template: window.__data.template, onClose: nothing, onSaved: nothing }),
  usage: () => createElement(Usage),
};
createRoot(document.getElementById('root')).render(VIEWS[window.__view]());`;

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/app/(app)/settings', 'src/components']);
  const result = await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty', '.module.css': 'local-css' }, outdir: 'out',
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' }, define: { 'process.env.NODE_ENV': '"test"' },
    alias: { 'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'), '@': path.join(web, 'src') },
    plugins: [{ name: 'boundaries', setup(b: any) {
      b.onResolve({ filter: /^next\/link$/ }, () => ({ path: 'link', namespace: 'link' }));
      b.onLoad({ filter: /.*/, namespace: 'link' }, () => ({ loader: 'js', resolveDir: web, contents:
        "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }" }));
      b.onResolve({ filter: /^@\/lib\/auth-context$/ }, () => ({ path: 'session', namespace: 'session' }));
      b.onLoad({ filter: /.*/, namespace: 'session' }, () => ({ loader: 'js', contents: `
        const session = { user: { id: 'u-me', name: 'Ines Okafor', email: 'ines@example.test', role: 'owner', avatar_url: null, timezone: 'UTC' },
          org: { id: 'o1', name: 'Northwind', slug: 'northwind', defty_user_id: 'u-defty' }, paused: null, loading: false, sessionCacheScope: 'phone',
          replaceUser() {}, refreshUser: async () => {}, logout: async () => {}, sessionTicket: () => ({ generation: 0, identity: null }), adoptSession: () => true };
        export const useAuth = () => session;` }));
      b.onResolve({ filter: /^@\/lib\/api$/ }, () => ({ path: 'api', namespace: 'api' }));
      b.onLoad({ filter: /.*/, namespace: 'api' }, () => ({ loader: 'js', resolveDir: web, contents: `
        export * from ${JSON.stringify(path.join(web, 'src/lib/api.ts'))};
        const answer = (method) => async (path) => {
          const at = path.split('?')[0];
          const body = window.__data[method + ' ' + at] ?? window.__data[at] ?? [];
          return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
        };
        export const api = { get: answer('GET'), post: answer('POST'), patch: answer('PATCH'), put: answer('PUT'), delete: answer('DELETE'), upload: answer('POST'),
          fetch: (path, options) => answer(options?.method ?? 'GET')(path), getAccessToken: () => null };` }));
    } }],
  });
  js = result.outputFiles.find((file: { path: string }) => file.path.endsWith('.js')).text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const LAPTOP = { viewport: { width: 1280, height: 800 } };
/** Nothing moves, so a size is the size at rest. */
const STILL = { reducedMotion: 'reduce' };
async function open(t: any, view: string, data: object, screen: object = PHONE) {
  const context = await browser.newContext({ ...STILL, ...screen });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }));
  await page.goto(`${ORIGIN}/settings`);
  await page.evaluate(([name, answers]: [string, object]) => Object.assign(window, { __view: name, __data: answers }), [view, data]);
  await page.addScriptTag({ content: js });
  return page;
}
const height = async (locator: any) => Math.round((await locator.boundingBox())!.height);

const TEMPLATE = { id: 't1', name: 'Open day', description: null, category: null, updated_at: '2026-12-01T00:00:00.000Z',
  tasks: [{ title: 'Write the invitation', priority: 'p1', labels: ['Press'], due_offset_days: 2, subtasks: [] }] };

test('the template editor: the tap area of a label’s × is around the ×, and a press on the priority opens its menu', async (t) => {
  const page = await open(t, 'template', { template: TEMPLATE });
  const remove = page.getByRole('button', { name: 'Remove label Press from Write the invitation' });
  const priority = page.getByRole('button', { name: /^Priority of Write the invitation/ });
  await remove.waitFor();
  assert.ok(await takes44(remove), 'the × takes a tap over the 44 by 44 around it');
  const box = (await priority.boundingBox())!;
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height - 6);
  await page.getByRole('menuitemradio', { name: 'P3' }).waitFor();
  assert.equal(await page.getByText('Press', { exact: true }).count(), 1, 'the label is still there');
});

test('a × in a label chip of the template editor is as small as before with a mouse', async (t) => {
  const page = await open(t, 'template', { template: TEMPLATE }, LAPTOP);
  assert.equal(await height(page.getByRole('button', { name: 'Remove label Press from Write the invitation' })), 20);
});

const RULES = {
  '/api/workflows': [], 'POST /api/workflows': { id: 'r1', web_address_secret: 'a-signing-secret-for-the-test' },
  '/api/projects': [{ id: 'p1', name: 'Fair', prefix: 'FAIR' }], '/api/members': [{ id: 'u-me', name: 'Ines Okafor' }], '/api/tasks/labels': [{ id: 'l1', name: 'Print', color: '#0f766e' }],
};

test('task rules: each action has a line of 44 px to press on a phone, and the line it had with a mouse', async (t) => {
  for (const [screen, least, most] of [[PHONE, 44, 44], [LAPTOP, 16, 20]] as const) {
    const page = await open(t, 'rules', RULES, screen);
    await page.getByRole('button', { name: 'New task rule' }).click();
    for (const name of ['Add a comment', 'Assign to user', 'Add label', 'Notify user', 'Send to a web address']) {
      const line = await height(page.locator('label').filter({ hasText: name }));
      assert.ok(line >= least && line <= most, `${name}: ${line} px`);
    }
  }
});

test('task rules: Copy beside the signing secret is 44 px high on a phone, and as it was with a mouse', async (t) => {
  for (const [screen, least, most] of [[PHONE, 44, 44], [LAPTOP, 32, 36]] as const) {
    const page = await open(t, 'rules', RULES, screen);
    await page.getByRole('button', { name: 'New task rule' }).click();
    await page.getByLabel('Name', { exact: true }).fill('Tell the printer');
    await page.getByLabel('Send to a web address').check();
    await page.getByLabel('Web address', { exact: true }).fill('https://orders.example.test/deft');
    await page.getByRole('button', { name: 'Create task rule' }).click();
    const copy = await height(page.getByRole('region', { name: 'Signing secret for Tell the printer' }).getByRole('button', { name: 'Copy' }));
    assert.ok(copy >= least && copy <= most, `${copy} px`);
  }
});

const CHECK = {
  own_export: false, columns: [{ name: 'Summary', field: 'title', example: 'A' }, { name: 'Colour', field: null, example: 'red' }], statuses: [], priorities: [], people: [], members: [],
  dates: { order: null, ask: null }, missing: [], counts: { rows: 1, tasks: 1, subtasks: 0, assigned: 0, existing: 0, left_out: 0, new_labels: 0 }, preview: [], existing: [], problems: [], digest: 'd'.repeat(64),
};
const DAYS = Array.from({ length: 30 }, (_, i) => ({ date: new Date(Date.UTC(2026, 10, 24 + i)).toISOString().slice(0, 10), answers: 1, tokens_in: 100, tokens_out: 10 }));
const AGENT = { id: 'a1', user_id: 'u1', program: 'claude', name: 'Claude (Ines)', slug: 'claude-ines', is_active: true, paused_by_admin: false, status: { state: 'setup_required', title: 'Not connected', detail: '' }, daily_action_count: 0, max_daily_actions: 50 };
const PERSONAL = { enabled: true, can_connect: true, can_change_setting: false, programs: [{ id: 'claude', name: 'Claude' }], agents: [AGENT], mcp_url: `${ORIGIN}/mcp`, channel_url: `${ORIGIN}/channel` };
const FOLDS: Array<[string, string, object, string | RegExp]> = [
  ['the ignored columns of a CSV', 'tasks', { 'POST /api/task-imports/check': CHECK, '/api/task-imports': { imports: [] } }, /^Ignored: Colour/],
  ['how to get a zip of docs', 'documents', { '/api/drives': { drives: [] } }, 'How to get a zip of your docs'],
  ['each day of Usage', 'usage', { '/api/usage': { resets_at: '2026-12-24T00:00:00Z', agents: [], defty: { timezone: 'UTC', days: DAYS, models: [{ model: 'm', answers: 30, tokens_in: 3000, tokens_out: 300 }] } } }, 'Each day as a table'],
  ['starting your own agent', 'agents', { '/api/personal-agents': PERSONAL }, /^(Setup steps|Start it again)/],
];
for (const [what, view, data, words] of FOLDS) {
  test(`a line that folds out, ${what}: 44 px on a phone, 28 with a mouse`, async (t) => {
    for (const [screen, tall] of [[PHONE, 44], [LAPTOP, 28]] as const) {
      const page = await open(t, view, data, screen);
      if (view === 'tasks') {
        await page.locator('input[type=file]').setInputFiles({ name: 'tasks.csv', mimeType: 'text/csv', buffer: Buffer.from('Summary,Colour\nA,red') });
        await page.getByRole('button', { name: 'Continue' }).click();
      }
      const line = page.locator('summary').filter({ hasText: words });
      await line.waitFor();
      assert.equal(await height(line), tall);
    }
  });
}

test('Profile: a password manager is told which password is the old one and which the new one', async (t) => {
  const page = await open(t, 'profile', { '/api/auth/sign-ins': { sign_ins: [] } });
  await page.getByRole('tab', { name: 'Security' }).click();
  assert.deepEqual(await Promise.all(['Current password', 'New password'].map((name) => page.getByPlaceholder(name).getAttribute('autocomplete'))), ['current-password', 'new-password']);
});

test('fields have 16 px text on a phone held upright or sideways, so that an iPhone does not zoom in; nowhere else', async (t) => {
  const touch = { isMobile: true, hasTouch: true };
  for (const [screen, size] of [
    [PHONE, '16px'], [{ ...touch, viewport: { width: 844, height: 390 } }, '16px'], [{ ...touch, viewport: { width: 932, height: 430 } }, '16px'],
    [{ ...touch, viewport: { width: 1280, height: 400 } }, '14px'], [LAPTOP, '14px'], [{ viewport: { width: 844, height: 390 } }, '14px'],
  ] as const) {
    const page = await open(t, 'rules', RULES, screen);
    await page.getByRole('button', { name: 'New task rule' }).click();
    for (const field of [page.getByLabel('Name', { exact: true }), page.getByLabel('Project')]) {
      assert.equal(await field.evaluate((el: Element) => getComputedStyle(el).fontSize), size, JSON.stringify(screen));
    }
  }
});

test('the title of a document stays a title on a phone turned sideways', async (t) => {
  const page = await open(t, 'rules', RULES, { viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true });
  await page.evaluate(() => { document.body.insertAdjacentHTML('beforeend', '<textarea class="deft-doc-title" aria-label="Title"></textarea>'); });
  assert.equal(await page.getByLabel('Title').evaluate((el: Element) => getComputedStyle(el).fontSize), '32px');
});

test('a field that is larger on purpose keeps its size on a phone, and every other one has 16 px there', async (t) => {
  const FIELDS = `<div id="fields" style="font-size:14px"><input class="deft-input"><textarea class="deft-input"></textarea><select class="deft-input"></select>
    <div class="ProseMirror" contenteditable="true"></div><textarea class="deft-doc-title"></textarea><input class="deft-place-title"><input class="deft-input text-[18px]"></div>`;
  const sizes = (root: any) => root.locator('#fields > *').evaluateAll((all: Element[]) => all.map((el) => Number.parseFloat(getComputedStyle(el).fontSize)));
  const small = (px: number) => [px, px, px, px];
  // The name of a document, the name of a channel while it is renamed, the emoji of a status.
  const [upright, wide] = [[26, 20, 18], [32, 23, 18]];
  for (const [width, height, touch, expected] of [
    [390, 844, true, [...small(16), ...upright]], [667, 375, true, [...small(16), ...upright]],
    [844, 390, true, [...small(16), ...wide]], [956, 440, true, [...small(16), ...wide]],
    [1024, 768, true, [...small(14), ...wide]], [768, 1024, true, [...small(14), ...wide]],
    [844, 390, false, [...small(14), ...wide]], [1440, 900, false, [...small(14), ...wide]],
  ] as const) {
    const page = await open(t, 'rules', RULES, { viewport: { width, height }, ...(touch ? { isMobile: true, hasTouch: true } : {}) });
    await page.evaluate((html: string) => document.body.insertAdjacentHTML('beforeend', html), FIELDS);
    assert.deepEqual(await sizes(page), expected, `${width}x${height}, ${touch ? 'touch' : 'mouse'}`);
    if (width !== 844 || !touch) continue;
    // A screen may be a part of a pixel wider than 767 px.
    await page.evaluate(([html, styles]: [string, string]) => {
      const frame = Object.assign(document.createElement('iframe'), { srcdoc: `<!doctype html><style>${styles}</style>${html}` });
      frame.style.cssText = 'width:767.5px;height:375px;border:0';
      return new Promise((done) => { frame.onload = () => done(null); document.body.append(frame); });
    }, [FIELDS, css]);
    assert.deepEqual(await sizes(page.frameLocator('iframe')), expected, '767.5 px wide');
  }
});

test('Personal AI connections: only the page scrolls, never the app with its bar', async (t) => {
  const token = { id: 't1', name: 'My laptop', token_prefix: 'deft_abc', scopes: ['read:workspace'], last_used_at: null, created_at: '2026-12-01T00:00:00Z', recent_actions: [] };
  // Low, so that the search field is under the edge, as it is below an open list of setup steps.
  for (const screen of [{ ...PHONE, viewport: { width: 390, height: 300 } }, { viewport: { width: 1280, height: 300 } }]) {
    const page = await open(t, 'connections', { '/api/mcp-access/tokens': { is_guest: false, tokens: [token] }, '/api/oauth/readiness': { https_ready: false }, '/api/personal-agents': PERSONAL }, screen);
    const search = page.getByRole('searchbox', { name: 'Search connections' });
    await search.waitFor();
    assert.ok((await search.boundingBox())!.y > 300);
    assert.equal(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight), 0);
  }
});

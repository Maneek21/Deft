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
import Profile from './src/app/(app)/settings/profile/page';
import Rules from './src/app/(app)/settings/workflows/page';
import Usage from './src/app/(app)/settings/usage/page';
import { DocumentImportDialog } from './src/components/documents/document-import-dialog';
import { PersonalAgentsCard } from './src/components/personal-agents-card';
import { TaskImportDialog } from './src/components/task-import-dialog';
import { TemplateEditorDialog } from './src/components/template-editor-dialog';
const nothing = () => {};
const VIEWS = {
  agents: () => createElement(PersonalAgentsCard),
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
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty' },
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
  js = result.outputFiles[0].text;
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

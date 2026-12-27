import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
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
import Agents from './src/app/(app)/settings/agent-employees/page';
import Access from './src/app/(app)/settings/agent-employees/[id]/access/page';
import Ai from './src/app/(app)/settings/ai/page';
import { AppsClient } from './src/app/(app)/settings/apps/apps-client';
import Connections from './src/app/(app)/settings/mcp-access/page';
import Profile from './src/app/(app)/settings/profile/page';
import Rules from './src/app/(app)/settings/workflows/page';
import Usage from './src/app/(app)/settings/usage/page';
import { AppHeaderProvider } from './src/components/app-header-context';
import { HoursPage } from './src/components/hours-page';
import { ModuleWorkspace } from './src/components/modules/module-workspace';
import { DocumentImportDialog } from './src/components/documents/document-import-dialog';
import { OutsideDocument } from './src/components/documents/outside-document';
import { PersonalAgentsCard } from './src/components/personal-agents-card';
import { TaskImportDialog } from './src/components/task-import-dialog';
import { TemplateEditorDialog } from './src/components/template-editor-dialog';
const nothing = () => {};
// As in the app: the page is as tall as the screen and scrolls inside.
const inApp = (page) => () => createElement(AppHeaderProvider, null, createElement('main', { style: { height: '100dvh' } }, createElement(page)));
const VIEWS = {
  agents: () => createElement(PersonalAgentsCard),
  access: inApp(Access),
  ai: inApp(Ai),
  apps: inApp(AppsClient),
  connections: inApp(Connections),
  employees: inApp(Agents),
  hours: inApp(HoursPage),
  records: inApp(ModuleWorkspace),
  documents: () => createElement(DocumentImportDialog, { open: true, defaultDriveId: 'd1', scope: 'phone', onClose: nothing, onImported: nothing }),
  outside: () => createElement(OutsideDocument, { page: window.__data.page, load: async () => null }),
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
          (window.__calls ??= []).push(method + ' ' + at);
          if (method !== 'GET') await new Promise((done) => setTimeout(done, 100));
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
async function open(t: any, view: string, data: object, screen: object = PHONE, at = '/settings') {
  const context = await browser.newContext({ ...STILL, ...screen });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }));
  await page.goto(`${ORIGIN}${at}`);
  await page.evaluate(([name, answers]: [string, object]) => Object.assign(window, { __view: name, __data: answers, __deftTestParams: { id: 'e1', slug: 'contacts', collectionKey: 'contacts' } }), [view, data]);
  await page.addScriptTag({ content: js });
  return page;
}
/** As drawn, not rounded: 43.5 px is not 44. */
const height = async (locator: any): Promise<number> => locator.evaluate((el: Element) => el.getBoundingClientRect().height);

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
const FOLDS: Array<[string, string, object, string | RegExp, number]> = [
  ['the ignored columns of a CSV', 'tasks', { 'POST /api/task-imports/check': CHECK, '/api/task-imports': { imports: [] } }, /^Ignored: Colour/, 28],
  ['how to get a zip of docs', 'documents', { '/api/drives': { drives: [] } }, 'How to get a zip of your docs', 28],
  ['each day of Usage', 'usage', { '/api/usage': { resets_at: '2026-12-24T00:00:00Z', agents: [], defty: { timezone: 'UTC', days: DAYS, models: [{ model: 'm', answers: 30, tokens_in: 3000, tokens_out: 300 }] } } }, 'Each day as a table', 27.5],
  ['starting your own agent', 'agents', { '/api/personal-agents': PERSONAL }, /^(Setup steps|Start it again)/, 28],
];
for (const [what, view, data, words, flat] of FOLDS) {
  test(`a line that folds out, ${what}: 44 px on a phone, ${flat} with a mouse`, async (t) => {
    for (const [screen, tall] of [[PHONE, 44], [LAPTOP, flat]] as const) {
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

test('Personal AI connections: the lines that fold out are 44 px on a phone, 20 with a mouse', async (t) => {
  const grant = { ...TOKEN, id: 'g1', app_name: 'Claude', connector_profile: 'Claude' };
  for (const [screen, tall] of [[PHONE, 44], [LAPTOP, 20]] as const) {
    const page = await open(t, 'connections', { '/api/mcp-access/tokens': { is_guest: false, tokens: [TOKEN] }, '/api/oauth/grants': { grants: [grant] }, '/api/oauth/readiness': { https_ready: true, scopes: ['read:workspace'] }, '/api/personal-agents': PERSONAL }, screen);
    const line = async (words: string | RegExp) => assert.equal(await height(page.locator('summary').filter({ hasText: words, visible: true }).first()), tall, String(words));
    await page.locator('summary').filter({ hasText: 'My laptop' }).click();
    await line(/^View 1 permissions/);
    await page.getByRole('button', { name: /^Details/ }).click();
    await line('Memory context');
    await page.getByRole('button', { name: 'Add connection' }).click();
    await page.getByRole('button', { name: /^ChatGPT web/ }).click();
    for (const next of ['Review access', 'Continue to connect', 'Check connection']) await page.getByRole('button', { name: next }).click();
    await line('Still not connecting?');
  }
});

test('a toggle block in a doc is 44 px to press on a phone, for a stranger and in the editor, and as it was with a mouse', async (t) => {
  const words = (text: string) => ({ type: 'text', text });
  const toggle = { type: 'details', content: [{ type: 'detailsSummary', content: [words('Opening hours')] }, { type: 'detailsContent', content: [{ type: 'paragraph', content: [words('From ten to six')] }] }] };
  const doc = { workspace_name: 'Northwind', title: 'For our visitors', expires_at: '2026-12-31T00:00:00.000Z', content: { type: 'doc', content: [toggle] } };
  // The editor draws the same line inside boxes of its own.
  const editor = '<div class="deft-toggle" data-type="details"><button type="button"></button><div><summary class="deft-toggle-summary">In the editor</summary></div></div>';
  for (const [screen, tall] of [[PHONE, 44], [{ ...PHONE, viewport: { width: 844, height: 390 } }, 44], [LAPTOP, null]] as const) {
    const page = await open(t, 'outside', { page: doc }, screen);
    const line = page.locator('summary').filter({ hasText: 'Opening hours' });
    await line.waitFor();
    await page.locator('.deft-toggle').evaluate((el: Element, html: string) => el.insertAdjacentHTML('afterend', html), editor);
    for (const one of [line, page.locator('summary').filter({ hasText: 'In the editor' })]) {
      const [box, text] = await one.evaluate((el: Element) => [el.getBoundingClientRect().height, Number.parseFloat(getComputedStyle(el).lineHeight)]);
      // Four pixels above and below the words.
      assert.equal(box, tall ?? text + 8);
    }
    if (tall === null) continue;
    const box = (await line.boundingBox())!;
    await page.touchscreen.tap(box.x + box.width / 2, box.y + 2);
    await page.getByText('From ten to six').waitFor();
  }
});

test('Profile: a password manager is told which password is the old one and which the new one', async (t) => {
  const page = await open(t, 'profile', { '/api/auth/sign-ins': { sign_ins: [] } });
  await page.getByRole('tab', { name: 'Security' }).click();
  assert.deepEqual(await Promise.all(['Current password', 'New password'].map((name) => page.getByPlaceholder(name).getAttribute('autocomplete'))), ['current-password', 'new-password']);
});

test('Profile: the Go key of a phone changes the password, once, and only when both are filled in', async (t) => {
  const page = await open(t, 'profile', { '/api/auth/sign-ins': { sign_ins: [] } });
  await page.getByRole('tab', { name: 'Security' }).click();
  const [current, next, button] = [page.getByPlaceholder('Current password'), page.getByPlaceholder('New password'), page.getByRole('button', { name: 'Change password' })];
  const sent = () => page.evaluate(() => (window as any).__calls.filter((call: string) => call === 'PATCH /api/auth/password').length);
  await current.fill('the-old-one');
  await next.fill('short');
  await next.press('Enter');
  assert.equal(await button.isDisabled(), true);
  assert.equal(await sent(), 0, 'too short');
  await next.fill('long-enough-2026');
  await next.press('Enter');
  await next.press('Enter');
  await page.getByText('Password changed. Sign in again with your new password.').waitFor();
  assert.equal(await sent(), 1, 'the key sends once');
  await current.fill('the-old-one');
  await next.fill('long-enough-2027');
  await button.dblclick();
  await page.waitForFunction(() => (window as any).__calls.filter((call: string) => call === 'PATCH /api/auth/password').length > 1);
  await page.waitForTimeout(200);
  assert.equal(await sent(), 2, 'a press sends once');
  assert.equal(new URL(page.url()).search, '', 'nothing of it is in the address');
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

// Text for screen readers alone is placed by the nearest positioned box around it. Below the edge of the screen, outside the
// part that scrolls, it makes the app itself taller than the screen.
const TOKEN = { id: 't1', name: 'My laptop', token_prefix: 'deft_abc', scopes: ['read:workspace'], last_used_at: null, created_at: '2026-12-01T00:00:00Z', recent_actions: [] };
const PROFILE = { preset: 'private', owner_user_id: 'u-me', allowed_user_ids: [], allowed_team_ids: [], pickup_mode: 'manual_pickup', legacy_broad_project_access: false, last_verified_at: null, invoke_summary: 'Only the owner', resource_summary: '1 chat', owner_name: 'Ines Okafor' };
const EMPLOYEE = { id: 'e1', user_id: 'u-e1', name: 'Atlas', slug: 'atlas', role: 'custom', job_title: 'Keeps the board tidy', system_prompt: '', space_ids: ['s1'], project_ids: null, disabled_tools: null, trust_level: 'conservative', max_daily_actions: 50, daily_action_count: 0,
  heartbeat_enabled: false, heartbeat_interval_min: 30, unhealthy: true, unhealthy_reason: 'The same post again', is_active: true, is_deleted: false, is_byoa: true, runtime_kind: 'custom', wake_mode: 'manual', certification_status: 'token_issued', created_by: 'u-me', created_at: '2026-12-01T00:00:00Z',
  personal_agent: null, management: { owner_only: false, can_manage: true }, owner_left: false, access_profile: PROFILE };
const none = { configured: false, mask: null };
const AI = { chat_sorting: null, api_keys: { anthropic: none, openai: none, openrouter: none, ollama: none }, ai_models: {}, ollama_url: null, env_fallback: {}, refused_keys: [], can_manage: true, has_provider: false, has_reason_provider: false,
  reason_provider: { ready: false, provider: 'anthropic', model: 'm', source: 'none', reason: '' }, embed: { provider: 'openai', base_url: '', model: 'm', has_key: false }, transcription: { provider: 'local', effective: 'local' }, hosted: false };
const FAIR = { id: 'p1', name: 'Fair' }, INES = { id: 'u-me', name: 'Ines Okafor' };
const HOURS = { total_minutes: 1200, total_entries: 20, page_size: 50, by_project: { rows: [{ ...FAIR, minutes: 1200 }], rest: null }, by_person: { rows: [{ ...INES, minutes: 1200 }], rest: null }, by_task: { rows: [{ state: 'open', key: 'FAIR-1', title: 'Print', minutes: 1200 }], rest: null },
  entries: Array.from({ length: 20 }, (_, n) => ({ id: `h${n}`, day: '2026-12-01', minutes: 60, note: null, mine: true, person: INES, project: FAIR, task: { state: 'open', key: 'FAIR-1', title: 'Print' } })) };
const MANIFEST = readFileSync(path.join(web, '../../modules/bundled/contacts/deft.module.json'), 'utf8');
const DIGEST = `sha256:${'a'.repeat(64)}`;
const CONTACTS = { id: 'm1', slug: 'contacts', module_id: 'com.deft.contacts', owning_app_installation_id: null, source: 'bundled', enabled: true, agent_access: 'none', active_version_id: 'v1', manifest_digest: DIGEST, manifest: JSON.parse(MANIFEST), created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' };
const RECORDS = Array.from({ length: 12 }, (_, n) => ({ resource_id: `module_record:r${n}`, id: `r${n}`, installation_id: 'm1', module_id: 'com.deft.contacts', collection_key: 'contacts', manifest_digest: DIGEST, data: { name: `Contact ${n}`, status: 'active' }, relations: [], members: [], revision: 1, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', archived_at: null }));
const PAGES: Array<[string, string, object, string, (page: any) => Promise<unknown>]> = [
  ['Personal AI connections', 'connections', { '/api/mcp-access/tokens': { is_guest: false, tokens: [TOKEN] }, '/api/oauth/readiness': { https_ready: false }, '/api/personal-agents': PERSONAL }, '/settings/mcp-access',
    (page) => page.getByRole('searchbox', { name: 'Search connections' }).waitFor()],
  ['Agent employees', 'employees', { '/api/agent-employees': Array.from({ length: 6 }, (_, n) => ({ ...EMPLOYEE, id: `e${n}`, name: `Atlas ${n}` })), '/api/personal-agents': { ...PERSONAL, agents: [] } }, '/settings/agent-employees',
    (page) => page.getByText('Atlas 5').first().waitFor()],
  ['what an agent has access to', 'access', { '/api/agent-employees/e1': EMPLOYEE, '/api/teams': [{ id: 'team1', name: 'Print' }], '/api/spaces/browse': { spaces: [{ id: 's1', name: 'design', is_member: true }] }, '/api/members': [{ ...INES, kind: 'human', role: 'owner' }] }, '/settings/agent-employees/e1/access',
    (page) => page.getByRole('group', { name: 'What this agent can do' }).waitFor()],
  ['Web search', 'ai', { '/api/org/ai-config': AI, '/api/web-search': { enabled: false, has_key: false, searches_today: 0, searches_per_day: 100 } }, '/settings/ai',
    async (page) => { await page.getByText('Web search', { exact: true }).filter({ visible: true }).first().click(); await page.getByLabel('Tavily API key').waitFor(); }],
  ['Writing for connected apps', 'ai', { '/api/org/ai-config': AI, '/api/connected-writing': { enabled: false, questions_30_days: 0, tokens_30_days: 0, per_person_a_day: 40, per_workspace_a_day: 200 } }, '/settings/ai',
    async (page) => { await page.getByText('Connected apps', { exact: true }).filter({ visible: true }).first().click(); await page.getByRole('switch', { name: 'Defty can write for connected apps' }).waitFor(); }],
  ['Hours', 'hours', { '/api/time': HOURS, '/api/time/filters': { see_everyone: true, my_projects: [FAIR], projects: [FAIR], people: [INES] } }, '/tasks/hours',
    (page) => page.getByText('FAIR-1').first().waitFor()],
  ['the records of an app', 'records', { '/api/modules': { modules: [CONTACTS] }, '/api/modules/contacts': { module: CONTACTS }, '/api/modules/contacts/saved-views': { views: [] }, 'POST /api/modules/contacts/records/query': { records: RECORDS, next_cursor: null } }, '/modules/contacts/contacts',
    async (page) => { await page.getByText('Contact 3').filter({ visible: true }).first().waitFor(); await page.locator('summary').filter({ hasText: 'Tools & saved views' }).click(); }],
  ['Apps, with a file to look at', 'apps', { '/api/modules': { modules: [] }, '/api/modules/bundled': { modules: [] } }, '/settings/apps', async (page) => {
    await page.getByRole('heading', { name: 'Build your own app' }).waitFor();
    await page.getByLabel('Choose an app file').setInputFiles({ name: 'rooms.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ ...JSON.parse(MANIFEST), id: 'example.rooms', slug: 'rooms', name: 'Rooms' })) });
    await page.getByRole('heading', { name: 'Rooms' }).first().waitFor();
  }],
];
for (const [what, view, data, at, ready] of PAGES) {
  test(`${what}: only the page scrolls, never the app with its bar`, async (t) => {
    // Low, so that the hidden text is under the edge, as it is below a longer page.
    for (const screen of [{ ...PHONE, viewport: { width: 390, height: 250 } }, { ...PHONE, viewport: { width: 844, height: 250 } }, { viewport: { width: 1280, height: 250 } }]) {
      const page = await open(t, view, data, screen, at);
      await ready(page);
      await page.evaluate(() => document.querySelectorAll('main *').forEach((el) => { el.scrollTop = 0; }));
      const [over, below] = await page.evaluate(() => [document.documentElement.scrollHeight - innerHeight,
        [...document.querySelectorAll('.sr-only')].filter((el) => el.getClientRects().length > 0 && el.getBoundingClientRect().top > innerHeight).length]);
      // On a phone Hours is a list without the hidden heading.
      if (view !== 'hours' || screen.viewport.width > 390) assert.ok(below > 0, `hidden text is under the edge at ${screen.viewport.width}`);
      assert.equal(over, 0, `${screen.viewport.width} px wide`);
    }
  });
}

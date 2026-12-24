import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { frameScript, ORIGIN, PEOPLE, SERVER, SPACES } from '../../test/mounted/frame-harness';

// The settings of a project and of a drive, and pasting tasks, in a browser: the real app layout with the real page in it,
// the network, socket and sign-in replaced (test/mounted). The server below keeps what is sent to it.
const web = fileURLToPath(new URL('../..', import.meta.url));
const { chromium } = createRequire(path.join(web, 'package.json'))('playwright');

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const TOKEN = `${part({ alg: 'none' })}.${part({ id: 'u-priya', org_id: 'org-1', sid: 'mounted-session' })}.x`;
const project = (id: string, name: string, more = {}) => ({
  id, name, prefix: name.slice(0, 3).toUpperCase(), description: null, icon: null, color: null, lead_id: 'u-lead', can_add_tasks: true, task_counter: 0, total_tasks: 0, done_tasks: 0,
  is_archived: false, is_deleted: false, created_at: '2026-12-01T09:00:00.000Z', ...more,
});
const PROJECTS = [project('p1', 'Harbor Fest'), project('p2', 'Print shop'), project('p3', 'Old site', { is_archived: true })];
const drive = (id: string, name: string, more = {}) => ({
  id, name, icon: null, kind: 'private', system_key: null, role: 'full', default_role: null, frozen: false, pinned: false, admin_listed: false, is_member: true, is_mine: false, owner_name: null, ...more,
});
const DRIVES = [
  drive('d-mine', 'My drive', { kind: 'personal', is_mine: true, owner_name: 'Priya Shah' }), drive('d1', 'Plans'),
  drive('d-org', 'Company', { kind: 'open', system_key: 'workspace', default_role: 'edit' }), drive('d-read', 'Read only', { role: 'edit' }),
];

const PLACES = `(() => { const frame = ${SERVER}; const answer = (method, bare, full) => {
  const data = window.__deftTestData; const log = window.__deftWrites = window.__deftWrites || [];
  const body = method === 'POST' ? window.__deftLastPost : method === 'PATCH' ? window.__deftLastPatch : undefined;
  if (method !== 'GET') log.push({ method, bare, body, key: method === 'POST' ? window.__deftLastPostKey : undefined });
  const refused = data.refused && data.refused[method + ' ' + bare];
  if (refused) return refused;
  if (bare === '/api/projects') return { body: data.projects.filter((p) => !p.is_deleted && (!p.is_archived || full.includes('include_archived=true'))) };
  if (bare === '/api/projects/recently-deleted') return { body: data.projects.filter((p) => p.is_deleted) };
  const task = /^\\/api\\/projects\\/([^/]+)\\/tasks$/.exec(bare);
  if (task && method === 'POST') {
    const answer = data.failTitles && data.failTitles.includes(body.title) ? { status: 500, body: { error: 'Failed to create task', code: 'INTERNAL_ERROR' } } : { status: 201, body: { id: 't' + log.length } };
    return data.slow ? new Promise((resolve) => setTimeout(() => resolve(answer), data.slow)) : answer;
  }
  const one = /^\\/api\\/projects\\/([^/]+?)(\\/restore)?$/.exec(bare);
  const row = one && data.projects.find((p) => p.id === one[1]);
  if (row && method === 'PATCH') { Object.assign(row, body); return { body: { ...row } }; }
  if (row && method === 'DELETE') { Object.assign(row, { is_deleted: true, deleted_at: new Date().toISOString() }); return { status: 204, body: null }; }
  if (row && one[2]) { row.is_deleted = false; return { body: { ...row } }; }
  if (bare === '/api/drives') return { body: { drives: data.drives, notes_move_pending: false } };
  if (bare === '/api/drive-files/capabilities') return { body: { files_enabled: false, max_file_bytes: 1 } };
  const place = /^\\/api\\/drives\\/([^/]+)(\\/[a-z]+)?$/.exec(bare);
  if (place) {
    const it = data.drives.find((d) => d.id === place[1]);
    if (!it) return { status: 404, body: { error: 'Drive not found', code: 'NOT_FOUND' } };
    if (method === 'PATCH') { Object.assign(it, body); return { body: { drive: it } }; }
    if (method === 'DELETE') { data.drives = data.drives.filter((d) => d !== it); return { body: { success: true } }; }
    if (place[2] === '/tree') return { body: { folders: [], documents: [] } };
    if (place[2] === '/trash') return { body: { items: [] } };
    return { body: { drive: it } };
  }
  return frame(method, bare, full); };
  // An answer is a copy: what the server changes later does not change what the page holds.
  return async (method, bare, full) => { const found = await answer(method, bare, full); return found && typeof found === 'object' ? structuredClone(found) : found; }; })()`;

let css = '';
const scripts: Record<string, string> = {};
let browser: any;
before(async () => {
  css = await appStyles(['src/app/(app)/layout.tsx', 'src/app/(app)/tasks', 'src/app/(app)/drive', 'src/app/(app)/settings/projects', 'src/components']);
  [scripts.tasks, scripts.drive, scripts.recovery] = await Promise.all(['(app)/tasks/page.tsx', '(app)/drive/[driveId]/page.tsx', '(app)/settings/projects/page.tsx'].map((page) => frameScript(page)));
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

type Options = { role?: string; phone?: boolean; dark?: boolean; data?: Record<string, unknown> };
async function open(t: any, screen: 'tasks' | 'drive' | 'recovery', at: string, { role = 'admin', phone = false, dark = false, data = {} }: Options = {}) {
  const session = await browser.newContext({ reducedMotion: 'reduce', viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, hasTouch: phone, isMobile: phone });
  t.after(() => session.close());
  await session.addInitScript('globalThis.__name = (value) => value;');
  const page = await session.newPage();
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: dark ? 'dark' : 'light', css }) }) : route.abort());
  await page.goto(`${ORIGIN}${at}`);
  await page.evaluate((given: any) => {
    const w = window as any;
    w.__deftTestData = given;
    w.__deftAccessToken = given.token;
    w.__deftTestUser = { role: given.role };
    w.__deftTestParams = { driveId: location.pathname.split('/')[2] };
  }, { spaces: SPACES, people: [...PEOPLE, { id: 'u-lead', name: 'Lea Lead', kind: 'human', avatar_url: null }], projects: PROJECTS, drives: DRIVES, role, token: TOKEN, ...data });
  await page.evaluate(`window.__deftApiOverride = ${PLACES}`);
  await page.addScriptTag({ content: scripts[screen] });
  return { page, errors };
}
const writes = (page: any): Promise<any[]> => page.evaluate(() => ((window as any).__deftWrites ?? []).filter((w: any) => /^\/api\/(projects|drives)/.test(w.bare)));
const dialog = (page: any, name: string | RegExp) => page.getByRole('dialog', { name });
const gone = (locator: any) => locator.waitFor({ state: 'detached' });
const side = (page: any) => page.getByRole('button', { name: 'More for Harbor Fest' });
const lines = (count: number) => Array.from({ length: count }, (_, i) => `Line ${i + 1}`);

// ── Pasting tasks ───────────────────────────────────────────────
async function paste(page: any, text: string) {
  await page.getByRole('button', { name: 'Paste tasks' }).click();
  await page.getByLabel('Task titles, one on each line').fill(text);
}
test('sixty pasted lines are sixty tasks in the order of the list, and the window says so first', async (t) => {
  const { page, errors } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { slow: 5 } });
  await paste(page, lines(60).join('\n'));
  await dialog(page, 'Paste task titles').getByText('60 tasks', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Create 60' }).click();
  await page.getByRole('progressbar', { name: 'Creating tasks' }).waitFor();
  await page.getByText('60 tasks created').waitFor();
  assert.deepEqual((await writes(page)).map((w) => w.body.title), lines(60));
  await gone(dialog(page, 'Paste task titles'));
  assert.deepEqual(errors, []);
});
test('more than 200 lines: the window says how many are too many and creates nothing until they fit', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board');
  await paste(page, lines(212).join('\n'));
  await page.getByText('212 lines are 12 too many. You can create up to 200 tasks at once.').waitFor();
  const create = dialog(page, 'Paste task titles').getByRole('button', { name: /^Create/ });
  assert.equal(await create.isDisabled(), true);
  await page.getByLabel('Task titles, one on each line').fill(lines(200).join('\n'));
  assert.equal(await create.isDisabled(), false);
  assert.equal(await create.innerText(), 'Create 200');
  assert.deepEqual(await writes(page), []);
});
test('lines that fail stay in the box, and a second press makes only those', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { failTitles: ['Line 2', 'Line 4'] } });
  await paste(page, lines(5).join('\n'));
  await page.getByRole('button', { name: 'Create 5' }).click();
  await page.getByText('3 of 5 tasks created. The lines still in the box were not: press Create to try them again.').waitFor();
  const text = page.getByLabel('Task titles, one on each line');
  assert.equal(await text.inputValue(), 'Line 2\nLine 4');
  await page.evaluate(() => { (window as any).__deftTestData.failTitles = []; });
  await page.getByRole('button', { name: 'Create 2' }).click();
  await gone(dialog(page, 'Paste task titles'));
  const sent = await writes(page);
  assert.deepEqual(sent.map((w) => w.body.title), [...lines(5), 'Line 2', 'Line 4']);
  assert.deepEqual([sent[5].key, sent[6].key], [sent[1].key, sent[3].key]);
});

// ── A project ───────────────────────────────────────────────────
test('a project is renamed from the menu at its name; the page and the side menu follow', async (t) => {
  const { page, errors } = await open(t, 'tasks', '/tasks?project=p1&view=board');
  await page.locator('h1').getByRole('button', { name: 'Harbor Fest' }).click();
  await page.getByRole('button', { name: 'Project settings' }).click();
  const settings = dialog(page, 'Project settings');
  await settings.getByLabel('Name').fill('Harbor Festival');
  await settings.getByRole('button', { name: 'Save changes' }).click();
  await gone(settings);
  await page.locator('h1').getByRole('button', { name: 'Harbor Festival' }).waitFor();
  await page.getByRole('button', { name: 'More for Harbor Festival' }).waitFor();
  assert.deepEqual((await writes(page)).map((w) => [w.method, w.bare, w.body]), [['PATCH', '/api/projects/p1', { name: 'Harbor Festival' }]], 'only what was changed is sent');
  assert.deepEqual(errors, []);
});
test('the side menu opens the settings; archiving asks first, says what happens, and the open project leaves', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board');
  await side(page).click();
  await page.getByRole('menuitem', { name: 'Project settings' }).click();
  await dialog(page, 'Project settings').getByRole('button', { name: /^Archive project/ }).click();
  const question = dialog(page, 'Archive “Harbor Fest”?');
  assert.match(await question.innerText(), /tasks are kept.*any time/s);
  assert.deepEqual(await writes(page), []);
  await question.getByRole('button', { name: 'Archive project' }).click();
  await page.locator('h1').getByRole('button', { name: 'Print shop' }).waitFor();
  assert.equal(await side(page).count(), 0);
  assert.deepEqual((await writes(page)).map((w) => [w.method, w.body]), [['PATCH', { is_archived: true }]]);
});
test('with the only project archived, the empty page still leads to it', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { projects: [PROJECTS[0]] } });
  await side(page).click();
  await page.getByRole('menuitem', { name: 'Project settings' }).click();
  await dialog(page, 'Project settings').getByRole('button', { name: /^Archive project/ }).click();
  await dialog(page, 'Archive “Harbor Fest”?').getByRole('button', { name: 'Archive project' }).click();
  await page.getByText('Create a project to start tracking work').waitFor();
  await page.getByRole('button', { name: 'Archived and deleted projects' }).click();
  await page.waitForURL((url: URL) => url.pathname === '/settings/projects');
});
test('deleting a project says that its tasks go with it and for how long it can be restored', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p2&view=board');
  await side(page).click();
  await page.getByRole('menuitem', { name: 'Project settings' }).click();
  await dialog(page, 'Project settings').getByRole('button', { name: /^Delete project/ }).click();
  const question = dialog(page, 'Delete “Harbor Fest”?');
  assert.match(await question.innerText(), /tasks.*7 days/s);
  await question.getByRole('button', { name: 'Delete project' }).dblclick();
  await gone(side(page));
  await page.locator('h1').getByRole('button', { name: 'Print shop' }).waitFor();
  assert.deepEqual((await writes(page)).map((w) => [w.method, w.bare]), [['DELETE', '/api/projects/p1']], 'once');
});
test('a member who does not lead it changes the details only; a guest has no settings', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { role: 'member' });
  await side(page).click();
  await page.getByRole('menuitem', { name: 'Project settings' }).click();
  const settings = dialog(page, 'Project settings');
  await settings.getByText('Lea Lead').waitFor();
  assert.equal(await settings.getByRole('combobox').count(), 0, 'the lead is shown, not offered');
  assert.equal(await settings.getByRole('button', { name: /^(Archive|Delete) project/ }).count(), 0);
  const guest = await open(t, 'tasks', '/tasks?project=p1&view=board', { role: 'guest' });
  await guest.page.locator('h1').getByRole('button', { name: 'Harbor Fest' }).click();
  await guest.page.getByRole('dialog', { name: 'Choose a project' }).waitFor();
  assert.equal(await guest.page.getByRole('button', { name: 'Project settings' }).count(), 0);
  assert.equal(await side(guest.page).count(), 0);
});
test('a refusal is shown in the window and nothing is lost', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { refused: { 'PATCH /api/projects/p1': { status: 409, body: { error: 'The project lead changed meanwhile; reload and try again', code: 'CONFLICT' } } } } });
  await side(page).click();
  await page.getByRole('menuitem', { name: 'Project settings' }).click();
  const settings = dialog(page, 'Project settings');
  await settings.getByRole('combobox').selectOption({ label: 'Priya Shah' });
  await settings.getByRole('button', { name: 'Save changes' }).click();
  await settings.getByRole('alert').getByText('The project lead changed meanwhile').waitFor();
});
test('archived and deleted projects are found and restored in one place', async (t) => {
  const deleted = project('p4', 'Shop front', { is_deleted: true, deleted_at: new Date(Date.now() - 2 * 86_400_000).toISOString() });
  const { page } = await open(t, 'recovery', '/settings/projects', { data: { projects: [...PROJECTS, deleted] } });
  await page.getByRole('button', { name: 'Restore Old site' }).click();
  await gone(page.getByRole('button', { name: 'Restore Old site' }));
  await page.getByText(/5 days left/).waitFor();
  await page.getByRole('button', { name: 'Restore Shop front' }).click();
  await gone(page.getByRole('button', { name: 'Restore Shop front' }));
  assert.deepEqual((await writes(page)).map((w) => [w.method, w.bare, w.body]), [['PATCH', '/api/projects/p3', { is_archived: false }], ['POST', '/api/projects/p4/restore', {}]]);
  const member = await open(t, 'recovery', '/settings/projects', { role: 'member', data: { projects: [...PROJECTS, deleted] } });
  await member.page.getByText('Shop front').waitFor();
  assert.equal(await member.page.getByRole('button', { name: /^Restore/ }).count(), 0, 'only who may restore is offered it');
  const guest = await open(t, 'recovery', '/settings/projects', { role: 'guest', data: { projects: [...PROJECTS, deleted] } });
  await guest.page.getByText('Guests can’t restore projects').waitFor();
  assert.equal(await guest.page.getByText('Shop front').count(), 0);
});

// ── A drive ─────────────────────────────────────────────────────
test('a drive is renamed from its page; the page and the side menu follow', async (t) => {
  const { page, errors } = await open(t, 'drive', '/drive/d1');
  await page.getByRole('button', { name: 'Drive settings' }).click();
  const settings = dialog(page, 'Drive settings');
  await settings.getByLabel('Name').fill('Festival plans');
  await settings.getByRole('button', { name: 'Save changes' }).click();
  await gone(settings);
  await page.locator('h1', { hasText: 'Festival plans' }).waitFor();
  await page.getByRole('button', { name: 'More for Festival plans' }).waitFor();
  assert.deepEqual((await writes(page)).map((w) => [w.method, w.bare, w.body]), [['PATCH', '/api/drives/d1', { name: 'Festival plans' }]]);
  assert.deepEqual(errors, []);
});
test('deleting a drive from the side menu says it cannot be taken back, asks once, and leaves its page', async (t) => {
  const { page } = await open(t, 'drive', '/drive/d1');
  await page.getByRole('button', { name: 'More for Plans' }).click();
  await page.getByRole('menuitem', { name: 'Drive settings' }).click();
  await dialog(page, 'Drive settings').getByRole('button', { name: /^Delete drive/ }).click();
  const question = dialog(page, 'Delete “Plans”?');
  assert.match(await question.innerText(), /everything in it.*cannot be taken back/s);
  assert.deepEqual(await writes(page), []);
  await question.getByRole('button', { name: 'Delete drive' }).dblclick();
  await page.waitForURL((url: URL) => url.pathname === '/drive');
  await gone(page.getByRole('button', { name: 'More for Plans' }));
  assert.deepEqual((await writes(page)).map((w) => [w.method, w.bare]), [['DELETE', '/api/drives/d1']]);
});
test('My drive and the company drive say what they do not allow; who does not manage a drive has no settings', async (t) => {
  const { page } = await open(t, 'drive', '/drive/d-org');
  await page.getByRole('button', { name: 'More for My drive' }).click();
  await page.getByRole('menuitem', { name: 'Drive settings' }).click();
  await dialog(page, 'Drive settings').getByText('My drive holds your own documents. It keeps its name and can’t be deleted.').waitFor();
  assert.equal(await dialog(page, 'Drive settings').getByRole('textbox').count(), 0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Drive settings' }).click();
  await dialog(page, 'Drive settings').getByText('This drive belongs to the whole workspace, so it can’t be deleted.').waitFor();
  assert.equal(await dialog(page, 'Drive settings').getByLabel('Name').inputValue(), 'Company');
  assert.equal(await dialog(page, 'Drive settings').getByRole('button', { name: /^Delete drive/ }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'More for Read only' }).count(), 0);
  const reader = await open(t, 'drive', '/drive/d-read');
  await reader.page.locator('h1', { hasText: 'Read only' }).waitFor();
  assert.equal(await reader.page.getByRole('button', { name: 'Drive settings' }).count(), 0);
});
test('on a phone the windows fit, in light and dark, and the keyboard goes back where it was', async (t) => {
  for (const dark of [false, true]) {
    const { page } = await open(t, 'drive', '/drive/d1', { phone: true, dark });
    const opener = page.getByRole('button', { name: 'Drive settings' });
    const at = await opener.boundingBox();
    assert.ok(at.width >= 44 && at.height >= 44, `${at.width} by ${at.height}`);
    await opener.click();
    const box = await dialog(page, 'Drive settings').boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 390 && box.y + box.height <= 844);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.keyboard.press('Escape');
    await gone(dialog(page, 'Drive settings'));
    assert.equal(await opener.evaluate((el: Element) => el === document.activeElement), true);
  }
});

import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// How a project is doing, in a browser: the real line, form and list, with the server's answers replaced (test/mounted).
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ORIGIN = 'http://127.0.0.1';
const ENTRY = `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { ProjectHealthPill, ProjectUpdateLine, useProjectHealth } from '@/components/project-updates';
import { AuthContext } from '@/lib/auth-context';
import { setActiveSessionCacheScope } from '@/lib/session-cache';
setActiveSessionCacheScope('s1');
function List() { return createElement('ul', { 'aria-label': 'Projects' }, [...useProjectHealth('s1').values()].map((mark) =>
  createElement('li', { key: mark.project_id }, createElement(ProjectHealthPill, { health: mark.health, since: mark.created_at, short: true })))); }
createRoot(document.getElementById('root')).render(createElement(AuthContext.Provider, { value: { user: { id: 'u1' }, org: null, sessionCacheScope: 's1' } }, createElement(List), createElement(ProjectUpdateLine, { sessionScope: 's1', projectId: 'p1', openList: window.__open })));`;

const ago = (days: number) => new Date(Date.now() - days * 86_400_000 - 60_000).toISOString();
const update = (id: string, over: Record<string, unknown> = {}) => ({
  id, health: 'on_track', note: '', author_id: 'u1', author_name: 'Dana Lee', author_avatar: null, edited: false, created_at: ago(0), can_edit: false, can_delete: false, ...over,
});

let css = '', js = '', browser: any;
before(async () => {
  css = await appStyles(['src/components/project-updates.tsx', 'src/components']);
  const result = await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' }, bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' }, define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    alias: { '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'), '@': path.join(web, 'src') },
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function open(t: any, state: { listed?: boolean; updates?: unknown[]; can_post?: boolean; pages?: Record<string, unknown>; answers?: Record<string, unknown>; list?: boolean } = {}, width = 1190) {
  const session = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: width < 500 });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(5000);
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`) ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }) : route.abort());
  await page.goto(`${ORIGIN}/tasks`);
  await page.evaluate((data: any) => { Object.assign(window as any, data); }, {
    __open: state.list === true, __listed: state.listed === true, __updates: state.updates ?? [], __canPost: state.can_post === true, __pages: state.pages ?? {}, __answers: state.answers ?? {}, __asked: [],
  });
  await page.evaluate(`window.__deftApiOverride = (method, bare, full) => {
    window.__asked.push(method + ' ' + bare);
    const answer = window.__answers[method + ' ' + bare]; if (answer) return answer;
    // A server that gives the newest update with the projects; without it the page reads the old addresses.
    if (bare === '/api/projects') { const [u] = window.__updates; return { body: [{ id: 'p1', name: 'Book fair', prefix: 'FAIR', ...window.__listed && { can_post_update: window.__canPost,
      newest_update: u ? { id: u.id, health: u.health, note: u.note, created_at: u.created_at, edited_at: u.edited ? u.created_at : null, author_id: u.author_id, author_name: u.author_name } : null } }] }; }
    const cursor = new URLSearchParams(full.split('?')[1] ?? '').get('cursor');
    if (cursor) return { body: window.__pages[cursor] };
    if (bare === '/api/projects/p1/updates' && method === 'GET') return { body: { updates: window.__updates, next_cursor: window.__pages.next ?? null, can_post: window.__canPost } };
    if (bare === '/api/project-health') return { body: { projects: window.__updates.slice(0, 1).map((u) => ({ project_id: 'p1', health: u.health, created_at: u.created_at, edited_at: u.edited ? u.created_at : null })) } };
    return { body: {} };
  }`);
  page.on('pageerror', (error: Error) => console.error(error));
  await page.addScriptTag({ content: js });
  await page.getByLabel('Loading updates').waitFor({ state: 'detached' });
  if (state.updates?.length) await page.getByRole('list', { name: 'Projects' }).getByRole('listitem').first().waitFor();
  return page;
}
const line = (page: any) => page.getByRole('region', { name: 'How this project is doing' });
const press = (page: any, name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' }).click();
const asked = (page: any): Promise<string[]> => page.evaluate(() => (window as any).__asked);

test('no update yet: quiet for a reader, with a way to add one for those who may post', async (t) => {
  const reader = await open(t);
  await reader.getByText('No update yet').waitFor();
  assert.equal(await reader.getByRole('button').count(), 0);
  const lead = await open(t, { can_post: true });
  await lead.getByRole('button', { name: 'Add an update' }).waitFor();
});

test('the newest update shows its word, note, name and date, and is grey with its age after 14 days', async (t) => {
  const fresh = await open(t, { updates: [update('a', { health: 'at_risk', note: '<p>Legal is <strong>late</strong></p>', created_at: ago(13), edited: true })] });
  const text = await line(fresh).innerText();
  for (const part of ['At risk', 'Legal is late', 'Dana Lee', 'edited']) assert.ok(text.includes(part), text);
  assert.equal(await fresh.locator('[data-old]').count(), 0);
  const old = await open(t, { updates: [update('a', { created_at: ago(14) })] });
  await line(old).getByText('On track, 14 days old').waitFor();
  assert.equal(await old.locator('[data-old]').count(), 2, 'the line and the list');
  assert.equal(await old.getByRole('list', { name: 'Projects' }).textContent(), 'On track 14d, 14 days old');
});

test('the form says who reads it, needs one of the three words and posts once', async (t) => {
  const page = await open(t, { can_post: true, answers: { 'POST /api/projects/p1/updates': { status: 201, body: { update: update('n') } } } });
  await press(page, 'Add an update');
  await page.getByText('Members can read this. A guest can when they lead this project or are in a chat linked to it.').waitFor();
  const send = page.getByRole('button', { name: 'Post update' });
  assert.ok(await send.isDisabled());
  // The keyboard alone chooses: the first choice has the focus.
  await page.getByRole('radio', { name: 'On track' }).press('ArrowDown');
  assert.ok(await page.getByRole('radio', { name: 'At risk' }).isChecked());
  await page.getByRole('textbox', { name: 'Note (optional)' }).click();
  await page.keyboard.insertText('Legal is late');
  await page.evaluate(`window.__updates = [${JSON.stringify(update('n', { health: 'at_risk', note: '<p>Legal is late</p>' }))}]`);
  await send.click();
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  await line(page).getByText('Legal is late').waitFor();
  await page.getByRole('list', { name: 'Projects' }).getByText('At risk').waitFor();
  assert.equal((await asked(page)).filter((call) => call.startsWith('POST')).length, 1);
});

test('a refused or too long note keeps what was written, and closing asks first', async (t) => {
  const page = await open(t, { can_post: true, answers: { 'POST /api/projects/p1/updates': { status: 403, body: { error: 'Only the project lead, an owner or an admin can post an update', code: 'FORBIDDEN' } } } });
  await press(page, 'Add an update');
  await page.getByText('Off track', { exact: true }).click();
  const box = page.getByRole('textbox', { name: 'Note (optional)' });
  await box.click();
  await page.keyboard.insertText('Kept');
  await press(page, 'Post update');
  await page.getByRole('alert').getByText('Only the project lead').waitFor();
  assert.equal((await box.innerText()).trim(), 'Kept');
  await box.click();
  await page.keyboard.insertText('a'.repeat(2000));
  await page.getByText('Note is too long (2,000 characters max).').waitFor();
  assert.ok(await page.getByRole('button', { name: 'Post update' }).isDisabled());
  await page.keyboard.press('Escape');
  await press(page, 'Keep writing');
  assert.match(await box.innerText(), /Kept/);
  await page.keyboard.press('Escape');
  await press(page, 'Discard');
  await page.getByRole('dialog').waitFor({ state: 'detached' });
});

test('earlier updates come in pages, and each offers only what this person may do', async (t) => {
  const page = await open(t, {
    updates: [update('a', { can_edit: true, can_delete: true, created_at: ago(1) }), update('b', { note: '<p><a href="javascript:alert(1)">bad</a></p>', can_delete: true, created_at: ago(2) })],
    pages: { next: 'b', b: { updates: [update('c', { note: '<p>The <a href="https://example.com/plan">first</a></p>', created_at: ago(3) })], next_cursor: null } },
    answers: { 'DELETE /api/projects/p1/updates/a': { body: { success: true } } },
  });
  await press(page, 'Earlier updates');
  const rows = page.getByRole('dialog').getByRole('listitem');
  await rows.nth(1).waitFor();
  assert.equal(await rows.count(), 2);
  await press(page, 'Show more');
  await rows.nth(2).getByRole('link', { name: 'first' }).waitFor();
  assert.equal(await page.locator('[href^="javascript"]').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Show more' }).count(), 0);
  assert.equal(await rows.nth(2).getByRole('button').count(), 0);
  await rows.nth(1).getByRole('button').click();
  await page.getByRole('menuitem', { name: 'Delete' }).waitFor();
  assert.deepEqual(await page.getByRole('menuitem').allInnerTexts(), ['Delete']);
  await page.keyboard.press('Escape');
  await rows.nth(0).getByRole('button').click();
  await page.getByRole('menuitem', { name: 'Edit' }).waitFor();
  assert.deepEqual(await page.getByRole('menuitem').allInnerTexts(), ['Edit', 'Delete']);
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.evaluate('window.__updates = window.__updates.slice(1)');
  await press(page, 'Delete');
  await page.waitForFunction(() => document.querySelectorAll('[role=dialog] li').length === 2);
  assert.ok((await asked(page)).includes('DELETE /api/projects/p1/updates/a'));
});

test('an address that asks for the list opens it, and a failed read can be tried again', async (t) => {
  const listed = await open(t, { list: true, updates: [update('a')] });
  await listed.getByRole('dialog', { name: 'Updates' }).waitFor();
  const failed = await open(t, { answers: { 'GET /api/projects/p1/updates': { status: 500, body: {} } } });
  await failed.getByText('Updates could not load.').waitFor();
  await failed.evaluate('window.__answers = {}');
  await press(failed, 'Retry');
  await failed.getByText('No update yet').waitFor();
});

test('on a phone nothing is wider than the screen and every button can be pressed by a finger', async (t) => {
  const page = await open(t, { can_post: true, updates: [update('a', { note: `<p>${'long'.repeat(60)}</p>`, created_at: ago(40) })] }, 390);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 390));
  await press(page, 'Add an update');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 390));
  for (const box of await page.locator('[role=dialog] label').all()) assert.ok(await box.evaluate((label: HTMLElement) => label.offsetHeight) >= 44);
});

test('the note has no "/" menu: a slash is text, and Escape asks before the window closes', async (t) => {
  const page = await open(t, { can_post: true });
  await press(page, 'Add an update');
  const box = page.getByRole('textbox', { name: 'Note (optional)' });
  await box.click();
  await page.keyboard.type('/');
  await page.waitForTimeout(150);
  assert.equal(await page.locator('[data-tippy-root]').count(), 0);
  for (const name of ['Code block', 'Task list', 'Bullet list']) assert.equal(await page.getByText(name, { exact: true }).count(), 0, name);
  await page.keyboard.type('code');
  await page.keyboard.press('Enter');
  assert.match(await box.innerText(), /^\/code/);
  await page.keyboard.press('Escape');
  await page.getByText('Discard what you wrote?').waitFor();
  await press(page, 'Discard');
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  // With nothing written, Escape closes it at once.
  await press(page, 'Add an update');
  await page.getByRole('dialog').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'detached' });
});

test('correcting: the focus is on the chosen word, what was written is there, and the saved one says edited', async (t) => {
  const before = update('a', { health: 'at_risk', note: '<p>Legal is late</p>', can_edit: true, can_delete: true });
  const page = await open(t, { updates: [before], answers: { 'PATCH /api/projects/p1/updates/a': { body: { update: before } } } });
  await press(page, 'Earlier updates');
  await page.getByRole('dialog').getByRole('listitem').getByRole('button').click();
  await page.getByRole('menuitem', { name: 'Edit' }).click();
  const form = page.getByRole('dialog', { name: 'Edit update' });
  await form.waitFor();
  await page.waitForFunction(() => document.activeElement instanceof HTMLInputElement);
  assert.deepEqual(await page.evaluate(() => { const at = document.activeElement as HTMLInputElement; return [at.value, at.checked]; }), ['at_risk', true]);
  const box = form.getByRole('textbox', { name: 'Note (optional)' });
  assert.equal((await box.innerText()).trim(), 'Legal is late');
  const save = form.getByRole('button', { name: 'Save' });
  assert.ok(await save.isDisabled(), 'nothing has changed');
  // From the chosen word the keyboard goes on to the next one.
  await page.keyboard.press('ArrowDown');
  assert.ok(await form.getByRole('radio', { name: 'Off track' }).isChecked());
  await box.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' by a week');
  // A refusal keeps the text.
  await page.evaluate(`window.__answers['PATCH /api/projects/p1/updates/a'] = { status: 409, body: { error: 'This project is archived and its updates can no longer be changed', code: 'PROJECT_ARCHIVED' } }`);
  await save.click();
  await form.getByRole('alert').getByText('This project is archived').waitFor();
  assert.equal((await box.innerText()).trim(), 'Legal is late by a week');
  const after = { ...before, health: 'off_track', note: '<p>Legal is late by a week</p>', edited: true };
  await page.evaluate(`window.__answers['PATCH /api/projects/p1/updates/a'] = { body: {} }; window.__updates = [${JSON.stringify(after)}]`);
  await save.click();
  await form.waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => (window as any).__deftLastPatch), { health: 'off_track', note: '<p>Legal is late by a week</p>' });
  const row = page.getByRole('dialog', { name: 'Updates' }).getByRole('listitem');
  await row.getByText('Legal is late by a week').waitFor();
  assert.match(await row.innerText(), /Off track[\s\S]*, edited/);
  await press(page, 'Close');
  assert.match(await line(page).innerText(), /Off track[\s\S]*Legal is late by a week[\s\S]*, edited/);
  await page.getByRole('list', { name: 'Projects' }).getByText('Off track').waitFor();
});

test('a link in the newest note opens from the line, by the rules of the list', async (t) => {
  const note = '<p>See <a href="https://example.com/plan?a=1&amp;b=2">the <strong>plan</strong></a></p><ul><li><p>and <a href="/tasks?project=p2">ours</a></p></li></ul><p><a href="javascript:alert(1)">bad</a> 1 &lt; 2 <img src="x" onerror="alert(1)"></p>';
  const page = await open(t, { updates: [update('a', { note })] });
  const links = async (place: any) => place.getByRole('link').evaluateAll((all: HTMLAnchorElement[]) => all.map((a) => [a.textContent, a.getAttribute('href'), a.target, a.rel]));
  const inLine = await links(line(page));
  assert.deepEqual(inLine, [['the plan', 'https://example.com/plan?a=1&b=2', '_blank', 'noopener noreferrer'], ['ours', '/tasks?project=p2', '', '']]);
  assert.match(await line(page).innerText(), /See the plan and ours .*bad.* 1 < 2/);
  assert.equal(await line(page).locator('img, ul, strong').count(), 0);
  for (const name of ['the plan', 'ours']) assert.equal(await line(page).getByRole('link', { name }).evaluate((a: Element) => getComputedStyle(a).textDecorationLine), 'underline', name);
  await press(page, 'Earlier updates');
  await page.getByRole('dialog').getByRole('listitem').first().waitFor();
  assert.deepEqual(await links(page.getByRole('dialog')), inLine);
});

test('a long name without spaces wraps on a phone, in the line and in the list', async (t) => {
  const page = await open(t, { updates: [update('a', { author_name: 'Donaudampfschifffahrt'.repeat(6), note: '<p>Fine</p>' })] }, 390);
  const fits = () => page.evaluate(() => {
    const wide = [...document.querySelectorAll('section *, [role=dialog] *')].filter((el) => el.getBoundingClientRect().right > 390.5 || el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display === 'block');
    return { page: document.documentElement.scrollWidth, wide: wide.map((el) => el.className) };
  });
  assert.deepEqual(await fits(), { page: 390, wide: [] });
  await press(page, 'Earlier updates');
  await page.getByRole('dialog').getByRole('listitem').waitFor();
  assert.deepEqual(await fits(), { page: 390, wide: [] });
});

test('the line and the marks come with the list of projects; the earlier updates are read when they are opened', async (t) => {
  const page = await open(t, { listed: true, can_post: true, updates: [update('a', { health: 'at_risk', note: '<p>Legal is late</p>', edited: true, can_delete: true }), update('b', { created_at: ago(2) })],
    answers: { 'POST /api/projects/p1/updates': { status: 201, body: {} }, 'DELETE /api/projects/p1/updates/n': { body: { success: true } } } });
  await line(page).getByText('Legal is late').waitFor();
  assert.match(await line(page).innerText(), /At risk[\s\S]*Dana Lee[\s\S]*, edited/);
  await page.getByRole('list', { name: 'Projects' }).getByText('At risk').waitFor();
  assert.deepEqual(await asked(page), ['GET /api/projects']);
  await press(page, 'Earlier updates');
  await page.getByRole('dialog').getByRole('listitem').nth(1).waitFor();
  assert.deepEqual(await asked(page), ['GET /api/projects', 'GET /api/projects/p1/updates']);
  await press(page, 'Close');
  // A new one shows in both places, and in the list when it is opened again.
  await press(page, 'Add an update');
  await page.getByText('Off track', { exact: true }).click();
  await page.evaluate(`window.__updates = [${JSON.stringify(update('n', { health: 'off_track', note: '<p>Stopped</p>', can_delete: true }))}, ...window.__updates]`);
  await press(page, 'Post update');
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  await line(page).getByText('Stopped').waitFor();
  await page.getByRole('list', { name: 'Projects' }).getByText('Off track').waitFor();
  assert.deepEqual((await asked(page)).slice(2), ['POST /api/projects/p1/updates', 'GET /api/projects']);
  await press(page, 'Earlier updates');
  const rows = page.getByRole('dialog').getByRole('listitem');
  await rows.nth(2).waitFor();
  assert.equal(await rows.count(), 3);
  // Deleted: the one before it is the mark again, everywhere.
  await rows.first().getByRole('button').click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.evaluate('window.__updates = window.__updates.slice(1)');
  await press(page, 'Delete');
  await line(page).getByText('Legal is late').waitFor();
  await page.getByRole('list', { name: 'Projects' }).getByText('At risk').waitFor();
  await page.waitForFunction(() => document.querySelectorAll('[role=dialog] li').length === 2);
  assert.equal((await asked(page)).includes('GET /api/project-health'), false);
});

test('back at the window only the marks are read, and the projects again when one is another', async (t) => {
  const page = await open(t, { listed: true, updates: [update('a', { health: 'at_risk' })] });
  await page.evaluate(() => { (window as any).__now = Date.now; });
  const back = async () => { await page.evaluate(() => { const at = (window as any).__at = ((window as any).__at ?? 0) + 60_000; Date.now = () => (window as any).__now() + at; window.dispatchEvent(new Event('focus')); }); await page.waitForTimeout(150); };
  await back();
  assert.deepEqual(await asked(page), ['GET /api/projects', 'GET /api/project-health']);
  await page.evaluate('window.__updates = [{ ...window.__updates[0], edited: true, note: "<p>Corrected</p>" }]');
  await back();
  await line(page).getByText('Corrected').waitFor();
  assert.deepEqual((await asked(page)).slice(2), ['GET /api/project-health', 'GET /api/projects']);
});

test('an address that asks for the list reads the updates at once', async (t) => {
  const page = await open(t, { listed: true, list: true, updates: [update('a')] });
  await page.getByRole('dialog', { name: 'Updates' }).getByRole('listitem').waitFor();
  assert.deepEqual((await asked(page)).sort(), ['GET /api/projects', 'GET /api/projects/p1/updates']);
});

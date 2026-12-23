import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { frameScript, ORIGIN, PEOPLE, SERVER } from '../../test/mounted/frame-harness';
import { partSpaces, withChannelIn, withSectionMoved, type SpaceSection } from '@/lib/space-sections';

// A person's own sections for their channels, in the real side menu with the network replaced: what a closed section
// keeps in sight, and moving a channel by mouse, keyboard and touch.
const web = fileURLToPath(new URL('../..', import.meta.url));
const { chromium } = createRequire(path.join(web, 'package.json'))('playwright');

const channel = (id: string, more = {}) => ({ id, name: id, type: 'public', description: null, topic: null, is_default: false, is_archived: false, ...more });
const CHANNELS = [channel('general'), channel('design', { type: 'private' }), channel('launch'), channel('random', { is_muted: true }), channel('dm-0', { name: 'Person 00', type: 'dm', member_ids: ['u-priya', 'u-0'] })];
const section = (id: string, name: string, space_ids: string[] = [], is_open = true): SpaceSection => ({ id, name, is_open, space_ids });

/** The section routes, on window.__sections; `__refuse` answers the next change with it, `__asked` holds what was sent. */
const SECTIONS = `(() => { const rest = ${SERVER}; window.__asked = []; return (method, bare, full) => {
  if (!bare.startsWith('/api/space-sections')) return rest(method, bare, full);
  if (method === 'GET') { if (window.__sectionsDown) return { status: 500, body: { error: 'No', code: 'NO' } }; return { body: { sections: JSON.parse(JSON.stringify(window.__sections)) } }; }
  const body = { POST: window.__deftLastPost, PATCH: window.__deftLastPatch, PUT: window.__deftLastPut }[method]; window.__asked.push([method, bare.replace('/api/space-sections', ''), body]);
  if (window.__refuse) { const answer = window.__refuse; window.__refuse = null; return answer; }
  const id = bare.split('/').pop();
  const put = (space, to) => { for (const one of window.__sections) one.space_ids = one.space_ids.filter((x) => x !== space).concat(one.id === to ? [space] : []); };
  if (method === 'POST') { const made = { id: 'new-' + window.__sections.length, name: body.name, is_open: true, space_ids: [] }; window.__sections.push(made); if (body.space_id) put(body.space_id, made.id); return { status: 201, body: { section: made } }; }
  if (method === 'DELETE') window.__sections = window.__sections.filter((one) => one.id !== id);
  else if (bare.endsWith('/order')) window.__sections = body.ids.map((one) => window.__sections.find((held) => held.id === one));
  else if (method === 'PUT') put(id, body.section_id);
  else Object.assign(window.__sections.find((one) => one.id === id), body);
  return { body: { ok: true } };
}; })()`;

let css = ''; let js = ''; let browser: any;
before(async () => {
  [css, js] = await Promise.all([appStyles(['src/app/(app)/layout.tsx', 'src/components']), frameScript()]);
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

type Options = { sections?: SpaceSection[]; unread?: Record<string, number>; phone?: boolean; down?: boolean; at?: string; role?: string };
async function open(t: any, { sections = [], unread = {}, phone = false, down = false, at = 'general', role = 'member' }: Options = {}) {
  const session = await browser.newContext({ reducedMotion: 'reduce', viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 900 }, hasTouch: phone, isMobile: phone });
  t.after(() => session.close());
  await session.addInitScript('globalThis.__name = (value) => value;');
  const page = await session.newPage();
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`) ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }) : route.abort());
  await page.goto(`${ORIGIN}/chat?space=${at}`);
  await page.evaluate((data: any) => {
    const w = window as any;
    w.__deftTestData = data; w.__sections = data.sections; w.__sectionsDown = data.down; w.__deftTestUser = { timezone: 'Europe/Paris', role: data.role };
    localStorage.setItem('deft-sidebar-collapsed', 'false');
  }, { spaces: CHANNELS, people: PEOPLE, sections, down, role, unread: Object.entries(unread).map(([space_id, count]) => ({ space_id, unread: count })) });
  await page.evaluate(`window.__deftApiOverride = ${SECTIONS}`);
  await page.addScriptTag({ content: js });
  await page.locator('#page').waitFor();
  if (phone) await page.getByRole('button', { name: /navigation|menu/i }).first().click();
  const menu = page.locator('aside');
  await menu.getByText('Direct messages').waitFor();
  /** Each list with the channels it shows, "Spaces" last. */
  const lists = () => menu.evaluate((aside: HTMLElement) => {
    const names = (root: Element) => [...root.querySelectorAll('a[href^="/chat?space="]')].map((a) => a.getAttribute('href')!.split('=')[1]);
    const groups = [...aside.querySelectorAll('[role="group"]')];
    const all = groups.map((group) => [group.querySelector('.deft-label')!.textContent, names(group)]);
    const spaces = [...aside.querySelectorAll('.deft-label')].find((label) => label.textContent === 'Spaces')!.parentElement!.parentElement!;
    return [...all, ['Spaces', names(spaces)]];
  });
  const shows = async (wanted: unknown) => {
    for (const start = Date.now(); ; await page.waitForTimeout(20)) {
      const now = await lists();
      if (JSON.stringify(now) === JSON.stringify(wanted)) return;
      if (Date.now() - start > 4000) assert.deepEqual(now, wanted);
    }
  };
  return { page, menu, shows, asked: () => page.evaluate(() => (window as any).__asked), options: (name: string) => menu.getByRole('button', { name: `Options for ${name}` }) };
}

test('channels are parted in the order they came, and a change moves one of them', () => {
  const sections = [section('s1', 'Work', ['launch', 'design', 'gone']), section('s2', 'Later')];
  const parted = partSpaces(CHANNELS.slice(0, 4), sections);
  assert.deepEqual(parted.sections.map((one) => one.spaces.map((space) => space.id)), [['design', 'launch'], []]);
  assert.deepEqual(parted.rest.map((space) => space.id), ['general', 'random']);
  assert.deepEqual(withChannelIn(sections, 'design', 's2').map((one) => one.space_ids), [['launch', 'gone'], ['design']]);
  assert.deepEqual(withChannelIn(sections, 'design', null).map((one) => one.space_ids), [['launch', 'gone'], []]);
  assert.deepEqual(withSectionMoved(sections, 's2', -1).map((one) => one.id), ['s2', 's1']);
  assert.deepEqual(withSectionMoved(sections, 's2', 1).map((one) => one.id), ['s1', 's2']);
});

test('without sections every channel is in Spaces, as before', async (t) => {
  const app = await open(t);
  await app.shows([['Spaces', ['general', 'design', 'launch', 'random']]]);
});

test('a closed section counts what is unread and keeps those channels, and the open one, in sight until they are read', async (t) => {
  const app = await open(t, { sections: [section('s1', 'Work', ['general', 'design', 'launch', 'random'], false)], unread: { design: 3, random: 2, 'dm-0': 4 } });
  await app.shows([['Work', ['general', 'design', 'random']], ['Spaces', []]]);
  const toggle = app.menu.getByRole('button', { name: /^Work/ });
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal((await toggle.textContent()).trim(), 'Work5unread messages');
  await app.page.evaluate(() => (window as any).__deftDeliver('message:new', { id: 'm-1', space_id: 'launch', user_id: 'u-1', has_mention: true }));
  await app.shows([['Work', ['general', 'design', 'launch', 'random']], ['Spaces', []]]);
  await app.menu.getByRole('link', { name: /launch/ }).click();
  await app.shows([['Work', ['design', 'launch', 'random']], ['Spaces', []]]);
  await toggle.click();
  await app.shows([['Work', ['general', 'design', 'launch', 'random']], ['Spaces', []]]);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  await app.page.waitForFunction(() => (window as any).__sections[0].is_open === true);
});

test('a channel is dragged into a section and back', async (t) => {
  const app = await open(t, { sections: [section('s1', 'Work'), section('s2', 'Later', [], false)] });
  await app.shows([['Work', []], ['Later', []], ['Spaces', ['general', 'design', 'launch', 'random']]]);
  const link = (name: string) => app.menu.getByRole('link', { name });
  await link('launch').dragTo(app.menu.getByRole('group', { name: 'Work' }));
  await app.shows([['Work', ['launch']], ['Later', []], ['Spaces', ['general', 'design', 'random']]]);
  await link('design').dragTo(app.menu.getByRole('group', { name: 'Later' }));
  await app.shows([['Work', ['launch']], ['Later', []], ['Spaces', ['general', 'random']]]);
  await link('launch').dragTo(app.menu.getByText('Spaces', { exact: true }));
  await app.shows([['Work', []], ['Later', []], ['Spaces', ['general', 'launch', 'random']]]);
  assert.deepEqual((await app.asked()).map((one: unknown[]) => one[1]), ['/channels/launch', '/channels/design', '/channels/launch']);
  assert.ok(app.page.url().endsWith('space=general'), 'dragging opens nothing');
});

test('by keyboard: a channel into a new section, on to another, and the focus goes with it', async (t) => {
  const app = await open(t, { sections: [section('s1', 'Work', ['general'])] });
  const focused = () => app.page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName);
  const focusIs = (name: string) => app.page.waitForFunction((wanted: string) => document.activeElement?.getAttribute('aria-label') === wanted, name).catch(async () => assert.equal(await focused(), name));
  await app.menu.getByRole('link', { name: 'launch' }).focus();
  await app.page.keyboard.press('Tab');
  await focusIs('Options for launch');
  await app.page.keyboard.press('Enter');
  await app.page.getByRole('menuitemradio', { name: 'No section', checked: true }).waitFor();
  await app.page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menuitemradio');
  await app.page.keyboard.press('End');
  await app.page.keyboard.press('Enter');
  await app.page.getByRole('dialog', { name: 'New section' }).getByLabel('Name').fill('Clients');
  await app.page.keyboard.press('Enter');
  await app.shows([['Work', ['general']], ['Clients', ['launch']], ['Spaces', ['design', 'random']]]);
  await focusIs('Options for launch');
  await app.page.keyboard.press('Enter');
  await app.page.getByRole('menuitemradio', { name: 'Work' }).focus();
  await app.page.keyboard.press('Enter');
  await app.shows([['Work', ['general', 'launch']], ['Clients', []], ['Spaces', ['design', 'random']]]);
  await focusIs('Options for launch');
  assert.equal(await app.menu.getByRole('status').filter({ hasText: 'launch' }).textContent(), 'launch moved to Work');
});

test('a section is renamed, ordered and deleted from its own options', async (t) => {
  const app = await open(t, { sections: [section('s1', 'Work', ['launch']), section('s2', 'Later', ['design'])] });
  const choose = async (name: string, item: string) => { await app.menu.getByRole('button', { name: `Options for section ${name}` }).focus(); await app.page.keyboard.press('Enter'); await app.page.getByRole('menuitem', { name: item }).click(); };
  await choose('Later', 'Move up');
  await app.shows([['Later', ['design']], ['Work', ['launch']], ['Spaces', ['general', 'random']]]);
  await app.page.evaluate(() => { (window as any).__refuse = { status: 409, body: { error: 'There is already a section with this name.', code: 'NAME_TAKEN' } }; });
  await choose('Later', 'Rename');
  const dialog = app.page.getByRole('dialog', { name: 'Rename section' });
  await dialog.getByLabel('Name').fill('Work');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await dialog.getByRole('alert').getByText('There is already a section with this name.').waitFor();
  await dialog.getByLabel('Name').fill('Someday');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await app.shows([['Someday', ['design']], ['Work', ['launch']], ['Spaces', ['general', 'random']]]);
  await choose('Someday', 'Delete');
  await app.page.getByRole('button', { name: 'Delete section' }).click();
  await app.shows([['Work', ['launch']], ['Spaces', ['general', 'design', 'random']]]);
});

test('a refused move goes back and says so; a list that does not load leaves every channel in Spaces', async (t) => {
  const app = await open(t, { sections: [section('s1', 'Work')] });
  await app.page.evaluate(() => { (window as any).__refuse = { status: 404, body: { error: 'Channel not found', code: 'NOT_FOUND' } }; });
  await app.options('launch').click({ force: true });
  await app.page.getByRole('menuitemradio', { name: 'Work' }).click();
  await app.page.getByText('Channel not found').first().waitFor();
  await app.shows([['Work', []], ['Spaces', ['general', 'design', 'launch', 'random']]]);

  const down = await open(t, { sections: [section('s1', 'Work', ['launch'])], down: true });
  await down.menu.getByText('Could not load your sections.').waitFor();
  await down.shows([['Spaces', ['general', 'design', 'launch', 'random']]]);
  await down.page.evaluate(() => { (window as any).__sectionsDown = false; });
  await down.menu.getByRole('button', { name: 'Try again' }).click();
  await down.shows([['Work', ['launch']], ['Spaces', ['general', 'design', 'random']]]);
});

test('on a phone a guest moves a channel through its options, which are in sight and big enough', async (t) => {
  const app = await open(t, { phone: true, role: 'guest', sections: [section('s1', 'Work')], unread: { launch: 120 } });
  const button = app.options('launch');
  const at = await button.boundingBox();
  assert.ok(at.width >= 44 && at.height >= 44, JSON.stringify(at));
  const count = await app.menu.getByRole('link', { name: /launch/ }).locator('.deft-count').boundingBox();
  assert.ok(count.x + count.width <= at.x + 0.5, 'the count stands beside it');
  await button.tap();
  await app.page.getByRole('menuitemradio', { name: 'Work' }).tap();
  await app.shows([['Work', ['launch']], ['Spaces', ['general', 'design', 'random']]]);
});

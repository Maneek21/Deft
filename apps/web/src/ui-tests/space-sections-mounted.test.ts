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

/** The section routes, on window.__sections; `__refuse` answers the next change with it, `__late` holds each answer to a change that many ms, `__asked` holds what was sent. */
const SECTIONS = `(() => { const rest = ${SERVER}; window.__asked = []; const answer = (method, bare, full) => {
  if (!bare.startsWith('/api/space-sections')) return rest(method, bare, full);
  if (method === 'GET') { if (window.__sectionsDown) return { status: 500, body: { error: 'No', code: 'NO' } }; return { body: { sections: JSON.parse(JSON.stringify(window.__sections)), ...!window.__olderServer && { live: true } } }; }
  const body = { POST: window.__deftLastPost, PATCH: window.__deftLastPatch, PUT: window.__deftLastPut }[method]; window.__asked.push([method, bare.replace('/api/space-sections', ''), body]);
  if (window.__refuse) { const answer = window.__refuse; window.__refuse = null; return answer; }
  const id = bare.split('/').pop();
  const missing = { status: 404, body: { error: 'Section not found', code: 'NOT_FOUND' } }; const has = (one) => window.__sections.some((held) => held.id === one);
  if (method === 'PUT' ? body.section_id && !has(body.section_id) : method !== 'POST' && !has(id)) return missing;
  if (bare.endsWith('/order') && !(body.ids.length === window.__sections.length && body.ids.every(has))) return { status: 409, body: { error: 'Your sections changed in the meantime. Try again.', code: 'SECTIONS_CHANGED' } };
  const put = (space, to) => { for (const one of window.__sections) one.space_ids = one.space_ids.filter((x) => x !== space).concat(one.id === to ? [space] : []); };
  if (method === 'POST') { const made = { id: 'new-' + window.__sections.length, name: body.name, is_open: true, space_ids: [] }; window.__sections.push(made); if (body.space_id) put(body.space_id, made.id); return { status: 201, body: { section: made } }; }
  if (method === 'DELETE') window.__sections = window.__sections.filter((one) => one.id !== id);
  else if (bare.endsWith('/order')) window.__sections = body.ids.map((one) => window.__sections.find((held) => held.id === one));
  else if (method === 'PUT') put(id, body.section_id);
  else Object.assign(window.__sections.find((one) => one.id === id), body);
  return { body: { ok: true } };
}; return (method, bare, full) => { const now = answer(method, bare, full); return window.__late && method !== 'GET' ? new Promise((go) => setTimeout(() => go(now), window.__late)) : now; }; })()`;

let css = ''; let js = ''; let browser: any;
before(async () => {
  [css, js] = await Promise.all([appStyles(['src/app/(app)/layout.tsx', 'src/components']), frameScript()]);
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

type Options = { sections?: SpaceSection[]; unread?: Record<string, number>; phone?: boolean; down?: boolean; at?: string; role?: string; channels?: typeof CHANNELS; calls?: string[]; olderServer?: boolean };
async function open(t: any, { sections = [], unread = {}, phone = false, down = false, at = 'general', role = 'member', channels = CHANNELS, calls = [], olderServer = false }: Options = {}) {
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
    w.__deftTestData = data; w.__sections = data.sections; w.__sectionsDown = data.down; w.__olderServer = data.olderServer; w.__deftTestUser = { timezone: 'Europe/Paris', role: data.role };
    localStorage.setItem('deft-sidebar-collapsed', 'false');
  }, { spaces: channels, people: PEOPLE, sections, down, olderServer, role, unread: Object.entries(unread).map(([space_id, count]) => ({ space_id, unread: count })) });
  await page.evaluate(`window.__deftApiOverride = ${SECTIONS}`);
  await page.addScriptTag({ content: calls.length ? js.replace('NODE_ENV: "test" }', 'NODE_ENV: "test", NEXT_PUBLIC_FEATURE_HUDDLES: "true" }') : js });
  await page.locator('#page').waitFor();
  if (phone) await page.getByRole('button', { name: /navigation|menu/i }).first().click();
  const menu = page.locator('aside');
  await menu.getByText('Direct messages').waitFor();
  if (calls.length) await page.evaluate((ids: string[]) => (window as any).__deftDeliver('huddle:snapshot', { huddles: ids.map((id) => ({ huddle_id: `call-${id}`, space_id: id, participants: [{ user_id: 'u-1', name: 'Person 01' }] })) }), calls);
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
  const named = app.menu.getByRole('button', { name: 'Work 5 unread messages', exact: true });
  await named.waitFor();
  assert.match(await toggle.textContent(), / 5 unread messages$/, 'the name, the number and the words are read apart');
  await toggle.hover();
  assert.equal(await named.count(), 1, 'also while the options stand in place of the number');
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

/** The channel is taken from this person, or given back to them, as the server does and says it. */
const access = (page: any, event: string, id: string, kept: typeof CHANNELS, sections: SpaceSection[]) => page.evaluate((now: any) => {
  const w = window as any;
  w.__deftTestData.spaces = now.kept; w.__sections = now.sections;
  w.__deftDeliver(now.event, { space_id: now.id, id: now.id, user_id: 'u-priya' });
}, { event, id, kept, sections });

test('a channel left and joined again starts in Spaces and can go into its old section; one put in a section elsewhere shows there', async (t) => {
  const app = await open(t, { sections: [section('s1', 'Work', ['launch']), section('s2', 'Later', ['design'])] });
  await app.shows([['Work', ['launch']], ['Later', ['design']], ['Spaces', ['general', 'random']]]);
  const empty = [section('s1', 'Work'), section('s2', 'Later')];
  await access(app.page, 'space:access_lost', 'launch', CHANNELS.filter((one) => one.id !== 'launch'), [empty[0]!, section('s2', 'Later', ['design'])]);
  await app.shows([['Work', []], ['Later', ['design']], ['Spaces', ['general', 'random']]]);
  await access(app.page, 'space:member_joined', 'launch', CHANNELS, [empty[0]!, section('s2', 'Later', ['design'])]);
  await app.shows([['Work', []], ['Later', ['design']], ['Spaces', ['general', 'launch', 'random']]]);
  await app.options('launch').click({ force: true });
  await app.page.getByRole('menuitemradio', { name: 'Work' }).click();
  await app.shows([['Work', ['launch']], ['Later', ['design']], ['Spaces', ['general', 'random']]]);
  assert.deepEqual(await app.asked(), [['PUT', '/channels/launch', { section_id: 's1' }]]);

  await access(app.page, 'space:deleted', 'design', CHANNELS.filter((one) => one.id !== 'design'), empty);
  await app.shows([['Work', []], ['Later', []], ['Spaces', ['general', 'launch', 'random']]]);
  await access(app.page, 'space:member_joined', 'design', CHANNELS, [section('s1', 'Work', ['design']), empty[1]!]);
  await app.shows([['Work', ['design']], ['Later', []], ['Spaces', ['general', 'launch', 'random']]]);
});

test('after a refused change the sections of the server show: an order, a deleted section', async (t) => {
  const app = await open(t, { sections: [section('s1', 'Work', ['launch']), section('s2', 'Later')] });
  const moveUp = async () => { await app.menu.getByRole('button', { name: 'Options for section Later' }).focus(); await app.page.keyboard.press('Enter'); await app.page.getByRole('menuitem', { name: 'Move up' }).click(); };
  await app.page.evaluate(() => { (window as any).__sections.push({ id: 's3', name: 'Third', is_open: true, space_ids: [] }); });
  await moveUp();
  await app.page.getByText('Your sections changed in the meantime. Try again.').first().waitFor();
  await app.shows([['Work', ['launch']], ['Later', []], ['Third', []], ['Spaces', ['general', 'design', 'random']]]);
  await moveUp();
  await app.shows([['Later', []], ['Work', ['launch']], ['Third', []], ['Spaces', ['general', 'design', 'random']]]);

  await app.page.evaluate(() => { (window as any).__sections = (window as any).__sections.filter((one: any) => one.id !== 's1'); });
  await app.options('general').click({ force: true });
  await app.page.getByRole('menuitemradio', { name: 'Work' }).click();
  await app.page.getByText('Section not found').first().waitFor();
  await app.shows([['Later', []], ['Third', []], ['Spaces', ['general', 'design', 'launch', 'random']]]);

  // A refused name too: the section made elsewhere shows beside the message.
  await app.page.evaluate(() => { const w = window as any; w.__sections.push({ id: 's4', name: 'Fourth', is_open: true, space_ids: [] }); w.__refuse = { status: 409, body: { error: 'There is already a section with this name.', code: 'NAME_TAKEN' } }; });
  await app.menu.getByRole('button', { name: 'New section' }).click();
  await app.page.getByRole('dialog').getByLabel('Name').fill('fourth');
  await app.page.keyboard.press('Enter');
  await app.page.getByRole('dialog').getByRole('alert').waitFor();
  await app.shows([['Later', []], ['Third', []], ['Fourth', []], ['Spaces', ['general', 'design', 'launch', 'random']]]);
});

test('that a move was not saved is said until that move is saved, whatever else is', async (t) => {
  const app = await open(t, { sections: [section('s1', 'Work'), section('s2', 'Later')] });
  const move = async (to: string) => {
    await app.options('launch').click({ force: true });
    await app.page.getByRole('menuitemradio', { name: to }).click();
  };
  await app.page.evaluate(() => { (window as any).__refuse = { status: 500, body: {} }; });
  await move('Work');
  const said = app.page.getByText('Your sections could not be saved. Try again.');
  await said.waitFor();
  const before = (await app.asked()).length;
  await app.menu.getByRole('button', { name: 'Later', exact: true }).click();
  for (let i = 0; i < 100 && (await app.asked()).length === before; i += 1) await app.page.waitForTimeout(20);
  await app.page.waitForTimeout(200);
  assert.equal(await said.count(), 1, 'folding another section saves something else');
  await move('Work');
  await said.waitFor({ state: 'detached' });
});

test('which section could not be closed is said, and no longer once that section is deleted', async (t) => {
  const app = await open(t, { sections: [section('s1', 'Work'), section('s2', 'Later')] });
  await app.page.evaluate(() => { (window as any).__refuse = { status: 500, body: {} }; });
  await app.menu.getByRole('button', { name: 'Work', exact: true }).click();
  await app.page.getByText('The section “Work” could not be closed. Try again.').waitFor();
  await app.page.evaluate(() => { (window as any).__refuse = { status: 500, body: {} }; });
  await app.menu.getByRole('button', { name: 'Later', exact: true }).click();
  await app.page.getByText('The section “Later” could not be closed. Try again.').waitFor();
  assert.equal(await app.page.getByText('The section “Work” could not be closed. Try again.').count(), 1, 'the other one was not saved either');
  await app.menu.getByRole('button', { name: 'Options for section Work' }).focus();
  await app.page.keyboard.press('Enter');
  await app.page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await app.page.getByRole('button', { name: 'Delete section' }).click();
  await app.page.getByText('The section “Work” could not be closed. Try again.').waitFor({ state: 'detached' });
  assert.equal(await app.page.getByText('The section “Later” could not be closed. Try again.').count(), 1, 'the section that is still there');
});

test('a saved move stays where it is when the next one is refused', async (t) => {
  const app = await open(t, { sections: [section('s1', 'Work'), section('s2', 'Later')] });
  await app.page.evaluate(() => {
    const w = window as any;
    w.__late = 150; w.__back = 0;
    w.__sections = w.__sections.filter((one: any) => one.id !== 's2');
    // How often launch is outside its section again once it was in it.
    new MutationObserver(() => {
      const link = document.querySelector('aside a[href="/chat?space=launch"]');
      const inside = link?.closest('[role="group"]');
      if (inside) w.__in = true; else if (w.__in) w.__back += 1;
    }).observe(document.querySelector('aside')!, { childList: true, subtree: true });
  });
  for (const [name, to] of [['launch', 'Work'], ['design', 'Later']] as const) {
    await app.options(name).click({ force: true });
    await app.page.getByRole('menuitemradio', { name: to }).click();
  }
  await app.page.getByText('Section not found').first().waitFor();
  await app.shows([['Work', ['launch']], ['Spaces', ['general', 'design', 'random']]]);
  assert.equal(await app.page.evaluate(() => (window as any).__back), 0);
});

test('a change that still waits when somebody else signs in is not sent for them', async (t) => {
  const app = await open(t, { sections: [section('s1', 'Work'), section('s2', 'Later')] });
  await app.page.evaluate(() => { (window as any).__late = 1500; });
  for (const [name, to] of [['launch', 'Work'], ['design', 'Later']] as const) {
    await app.options(name).click({ force: true });
    await app.page.getByRole('menuitemradio', { name: to }).click();
  }
  assert.deepEqual((await app.asked()).map(([, where]: string[]) => where), ['/channels/launch'], 'one at a time');
  const before = await reads(app.page);
  // Another tab: this one has not heard of it yet.
  await app.page.evaluate(() => { for (const key of ['deft-access-token', 'deft-refresh-token']) localStorage.setItem(key, 'somebody-else'); });
  await app.page.getByText('Your sections could not be saved. Try again.').first().waitFor();
  await app.page.waitForTimeout(200);
  assert.deepEqual([(await app.asked()).length, await reads(app.page)], [1, before], 'nor are their sections read into this list');
});

for (const phone of [false, true]) test(`with a running call the options stand beside what the row shows (${phone ? 'phone' : 'desktop'})`, async (t) => {
  const app = await open(t, { phone, sections: [section('s1', 'Work')], unread: { launch: 120 }, calls: ['launch'] });
  const link = app.menu.getByRole('link', { name: /launch/ });
  await app.menu.getByRole('button', { name: /^Join huddle in launch/ }).waitFor();
  await link.hover();
  const button = await app.options('launch').boundingBox();
  const end = await link.evaluate((row: HTMLElement) => row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).paddingRight));
  assert.ok(end <= button.x + 0.5, `the row's content ends at ${end}, the options start at ${button.x}`);
  if (!phone) return;
  const count = await link.locator('.deft-count').boundingBox();
  assert.ok(count.x + count.width <= button.x + 0.5, 'the count stands beside it');
});

test('a channel with a running call stays in sight under a closed section', async (t) => {
  const app = await open(t, { sections: [section('s1', 'Work', ['design', 'launch'], false)], calls: ['launch'] });
  await app.shows([['Work', ['launch']], ['Spaces', ['general', 'random']]]);
  await app.page.evaluate(() => (window as any).__deftDeliver('huddle:snapshot', { huddles: [] }));
  await app.shows([['Work', []], ['Spaces', ['general', 'random']]]);
});

for (const phone of [false, true]) test(`an open menu closes with its channel or section, and another row's opens in its place (${phone ? 'phone' : 'desktop'})`, async (t) => {
  const app = await open(t, { phone, sections: [section('s1', 'Work', ['launch']), section('s2', 'Later')] });
  const menus = app.page.locator('[role="menu"]');
  const isGone = async () => { await app.page.waitForFunction(() => !document.querySelector('[role="menu"], [role="dialog"]')).catch(async () => assert.equal(await menus.count(), 0)); };
  const press = (target: any) => (phone ? target.tap() : target.click({ force: true }));
  await press(app.options('launch'));
  await app.page.getByRole('menu', { name: 'Options for launch' }).waitFor();
  await access(app.page, 'space:access_lost', 'launch', CHANNELS.filter((one) => one.id !== 'launch'), [section('s1', 'Work'), section('s2', 'Later')]);
  await isGone();
  await app.page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'New section');

  await press(app.menu.getByRole('button', { name: 'Options for section Later' }));
  await app.page.getByRole('menuitem', { name: 'Rename' }).waitFor();
  await access(app.page, 'space:member_joined', 'launch', CHANNELS, [section('s1', 'Work')]);
  await app.shows([['Work', []], ['Spaces', ['general', 'design', 'launch', 'random']]]);
  await isGone();

  if (phone) return;
  await press(app.options('launch'));
  await app.page.getByRole('menu', { name: 'Options for launch' }).waitFor();
  await press(app.options('design'));
  await app.page.getByRole('menu', { name: 'Options for design' }).waitFor();
  await app.page.waitForTimeout(200);
  assert.equal(await menus.count(), 1);
});

test('the menu of another row never stands where the last one was, not even before it is painted', async (t) => {
  const app = await open(t, { sections: [section('s1', 'Work', ['launch']), section('s2', 'Later')] });
  // Each place a menu has on the page, after every change to the page: too short for a person, not for a press.
  const seen = await app.page.evaluate(async () => {
    const button = (name: string) => document.querySelector<HTMLElement>(`aside [aria-label="Options for ${name}"]`)!;
    const until = async (there: boolean) => { for (let n = 0; n < 300 && !!document.querySelector('[role="menu"]') !== there; n++) await new Promise(requestAnimationFrame); };
    const places: Array<{ menu: string; below: boolean }> = [];
    let from = button('section Later');
    new MutationObserver(() => {
      const menu = document.querySelector('[role="menu"]');
      if (menu) places.push({ menu: menu.getAttribute('aria-label')!, below: Math.abs(menu.getBoundingClientRect().top - from.getBoundingClientRect().bottom) < 20 });
    }).observe(document.body, { childList: true, subtree: true, attributes: true });
    for (const name of ['section Later', 'random', 'section Work']) {
      from = button(name);
      for (const there of [true, false]) {
        from.click();
        await until(there);
      }
    }
    return places;
  });
  assert.deepEqual([...new Set(seen.map((one: { menu: string }) => one.menu))], ['Options for Later', 'Options for random', 'Options for Work']);
  assert.deepEqual(seen.filter((one: { below: boolean }) => !one.below), [], 'always under its own button');
});

test('the name field takes 40 characters as the server counts them, and says so past that', async (t) => {
  const app = await open(t);
  await app.menu.getByRole('button', { name: 'New section' }).click();
  const dialog = app.page.getByRole('dialog', { name: 'New section' });
  const save = dialog.getByRole('button', { name: 'Create section' });
  for (const [name, fits] of [['🌊'.repeat(40), true], ['🌊'.repeat(41), false], [`  ${'x'.repeat(20)}   ${'e\u0301'.repeat(19)} `, true], ['x'.repeat(41), false]] as const) {
    await dialog.getByLabel('Name').fill(name);
    assert.equal(await dialog.getByLabel('Name').inputValue(), name);
    assert.equal(await save.isEnabled(), fits, name);
    assert.equal(await dialog.getByText('A name can have up to 40 characters.').count(), fits ? 0 : 1, name);
  }
  await dialog.getByLabel('Name').fill('🌊'.repeat(40));
  await save.click();
  await app.shows([['🌊'.repeat(40), []], ['Spaces', ['general', 'design', 'launch', 'random']]]);
});

test('300 channels in 20 sections: sorted in one pass over the list, and all in the menu', async (t) => {
  const many = Array.from({ length: 300 }, (_, i) => channel(`c-${String(i).padStart(3, '0')}`));
  const sections = Array.from({ length: 20 }, (_, i) => section(`s${i}`, `Section ${i}`, many.filter((__, at) => at % 21 === i).map((one) => one.id)));
  let reads = 0;
  const counted = many.map((one) => ({ ...one, get id() { reads += 1; return one.id; } }));
  const parted = partSpaces(counted, sections);
  assert.ok(reads <= 600, `${reads} reads for 300 channels`);
  const wanted = [...sections.map((one) => [one.name, one.space_ids]), ['Spaces', many.filter((_, at) => at % 21 === 20).map((one) => one.id)]];
  assert.deepEqual([...parted.sections.map((one) => [one.name, one.spaces.map((space) => space.id)]), ['Spaces', parted.rest.map((space) => space.id)]], wanted);
  const app = await open(t, { channels: many, sections, at: 'c-000' });
  await app.shows(wanted);
});

const reads = (page: any): Promise<number> => page.evaluate(() => (window as any).__deftApiCalls.filter((call: any) => call.method === 'GET' && call.path === '/api/space-sections').length);
const tell = (page: any, event: string, payload?: unknown) => page.evaluate(([name, data]: [string, unknown]) => (window as any).__deftDeliver(name, data), [event, payload]);
/** Back at the window a while later: a list that is read at every return is read now. */
const look = (page: any) => page.evaluate(() => { const at = (window as any).__at = ((window as any).__at ?? 0) + 60_000, now = (window as any).__now ??= Date.now; Date.now = () => now() + at; window.dispatchEvent(new Event('focus')); });

test('the sections are read again when the server tells of a change and after a lost connection, not at every return', async (t) => {
  const app = await open(t, { sections: [section('s1', 'Work')] });
  await app.shows([['Work', []], ['Spaces', ['general', 'design', 'launch', 'random']]]);
  // The first connection after loading.
  await tell(app.page, 'connect');
  await tell(app.page, 'presence:init', []);
  await app.page.waitForTimeout(5100);
  await look(app.page);
  await app.page.waitForTimeout(150);
  assert.equal(await reads(app.page), 1);
  // Another device.
  await app.page.evaluate(() => { (window as any).__sections[0].space_ids = ['launch']; });
  await tell(app.page, 'space_sections:changed', { org_id: 'o1' });
  await app.shows([['Work', ['launch']], ['Spaces', ['general', 'design', 'random']]]);
  assert.equal(await reads(app.page), 2);
  await tell(app.page, 'disconnect', 'transport close');
  await app.page.evaluate(() => { (window as any).__sections[0].space_ids = ['launch', 'design']; });
  await tell(app.page, 'connect');
  await tell(app.page, 'presence:init', []);
  await app.shows([['Work', ['design', 'launch']], ['Spaces', ['general', 'random']]]);
  // Without a connection nobody tells: a return reads.
  await tell(app.page, 'disconnect', 'transport close');
  const before = await reads(app.page);
  await look(app.page);
  await app.page.waitForFunction((count: number) => (window as any).__deftApiCalls.filter((call: any) => call.method === 'GET' && call.path === '/api/space-sections').length > count, before);
});

test('a change made here is read once, though the server tells this page of it too', async (t) => {
  const app = await open(t, { sections: [section('s1', 'Work')] });
  await app.shows([['Work', []], ['Spaces', ['general', 'design', 'launch', 'random']]]);
  const before = await reads(app.page);
  await app.page.evaluate(() => { (window as any).__late = 200; });
  await app.menu.getByRole('link', { name: 'launch' }).dragTo(app.menu.getByRole('group', { name: 'Work' }));
  await app.page.waitForFunction(() => (window as any).__asked.length === 1);
  await tell(app.page, 'space_sections:changed', { org_id: 'o1' });
  await app.page.waitForTimeout(500);
  assert.equal(await reads(app.page), before + 1);
  await app.shows([['Work', ['launch']], ['Spaces', ['general', 'design', 'random']]]);
});

test('with a server that does not tell of changes, a return to the window reads the sections', async (t) => {
  const app = await open(t, { sections: [section('s1', 'Work')], olderServer: true });
  await app.shows([['Work', []], ['Spaces', ['general', 'design', 'launch', 'random']]]);
  await app.page.waitForTimeout(5100);
  const before = await reads(app.page);
  await app.page.evaluate(() => { (window as any).__sections[0].space_ids = ['launch']; });
  await look(app.page);
  await app.shows([['Work', ['launch']], ['Spaces', ['general', 'design', 'random']]]);
  assert.equal(await reads(app.page), before + 1);
});

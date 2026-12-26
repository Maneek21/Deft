import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { frameScript, ORIGIN, PEOPLE, SERVER, SPACES } from '../../test/mounted/frame-harness';

// What changes elsewhere shows without a reload: the real chat page and its thread inside the real app layout, with the
// network, socket and sign-in replaced (test/mounted). The events are those apps/api/test/live-changes-db.test.ts reads.
const web = fileURLToPath(new URL('../..', import.meta.url));
const { chromium } = createRequire(path.join(web, 'package.json'))('playwright');

let css = '';
let chat = '';
let tasks = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/app/(app)/layout.tsx', 'src/components']);
  [chat, tasks] = await Promise.all([frameScript('(app)/chat/page.tsx'), frameScript('(app)/tasks/page.tsx')]);
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

const ROOT = {
  id: 'root-1', space_id: 'space-a', content: 'Launch is Friday', user_id: 'u-0', user_name: 'Person 00', user_avatar: null, is_deleted: false, parent_id: null,
  edited_at: null, created_at: '2026-12-14T10:00:00.000Z', reactions: [], reply_count: 1, latest_reply_at: '2026-12-14T10:05:00.000Z', has_unread_thread_replies: false, file_ids: [],
};

async function open(t: any, { at = '/chat?space=space-a', data = {} as Record<string, unknown>, offline = false } = {}) {
  const session = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }) : route.abort());
  await page.goto(`${ORIGIN}${at}`);
  await page.evaluate((given: any) => {
    (window as any).__deftTestData = given;
    (window as any).__deftTestUser = { timezone: 'Europe/Paris' };
    (window as any).__deftOffline = given.offline;
  }, { offline, spaces: SPACES, people: PEOPLE, saved: [], ...data });
  await page.evaluate(`{ const server = ${SERVER}; const root = ${JSON.stringify(ROOT)};
    window.__deftApiOverride = (method, bare) => {
      const data = window.__deftTestData;
      if (data.fail && data.fail[bare]) return server(method, bare);
      if (method === 'GET' && bare === '/api/bookmarks') return { body: data.saved };
      if (method === 'GET' && bare === '/api/projects') return { body: data.projects || [] };
      if (method === 'POST' && bare === '/api/messages/space-a') return { status: 201, body: { ...root, id: 'sent-1', content: window.__deftLastPost.content, user_id: 'u-priya', reply_count: 0 } };
      if (bare === '/api/messages/space-a') return { body: { messages: [root] } };
      if (bare === '/api/messages/space-b') return { body: { messages: [] } };
      if (bare === '/api/messages/root-1/thread') return { body: { parent: root, replies: [] } };
      return server(method, bare);
    }; }`);
  // The Tasks page drops an answer that is not for the session that asked, so the token names one; the frame stores it too, before the page reads.
  await page.evaluate((token: string) => { (window as any).__deftAccessToken = token; }, `x.${Buffer.from(JSON.stringify({ id: 'u-priya', org_id: 'org-1', sid: 's' })).toString('base64url')}.x`);
  await page.addScriptTag({ content: at.startsWith('/tasks') ? tasks : chat });
  const deliver = (event: string, payload?: unknown) => page.evaluate(([name, value]: [string, unknown]) => (window as any).__deftDeliver(name, value), [event, payload]);
  const reads = (address: string): Promise<number> => page.evaluate((p: string) => (window as any).__deftApiCalls.filter((c: any) => c.method === 'GET' && c.path.split('?')[0] === p).length, address);
  const change = (next: Record<string, unknown>) => page.evaluate((more: any) => { Object.assign((window as any).__deftTestData, more); }, next);
  const row = (name: string) => page.locator('aside .deft-nav-row').filter({ has: page.getByText(name, { exact: true }) });
  return { page, deliver, reads, change, row, composer: page.locator('.deft-composer-editor').first() };
}
/** Longer than the reads after a lost connection are spread over. */
const SPREAD = 3_600;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('a room read in another window loses its number here, with one read for many rooms', async (t) => {
  const unread = [{ space_id: 'space-b', unread: 3 }, { space_id: 'dm-u-1', unread: 2 }];
  const { row, deliver, change, reads } = await open(t, { data: { unread } });
  await row('design').locator('.deft-count').waitFor();
  await pause(700);
  const before = await reads('/api/spaces/unread');
  // The window it was read in counts nothing any more, so it reads nothing.
  await deliver('space:read', { space_id: 'space-a' });
  await pause(500);
  assert.equal(await reads('/api/spaces/unread'), before);
  await change({ unread: [] });
  await deliver('space:read', { space_id: 'space-b' });
  await deliver('space:read', { space_id: 'dm-u-1' });
  await row('design').locator('.deft-count').waitFor({ state: 'detached' });
  assert.equal(await row('Person 01').locator('.deft-count').count(), 0);
  await pause(500);
  assert.equal(await reads('/api/spaces/unread'), before + 1);
});

test('a room renamed by somebody else has its new name in the menu, the header and the empty message box', async (t) => {
  const { page, row, deliver, change, composer } = await open(t);
  await composer.waitFor();
  const placeholder = () => composer.locator('p.is-empty').getAttribute('data-placeholder');
  assert.equal(await placeholder(), 'Message #general');
  await change({ spaces: SPACES.map((space) => (space.id === 'space-a' ? { ...space, name: 'harbor-fair' } : space)) });
  await deliver('space:updated', { id: 'space-a' });
  await row('harbor-fair').waitFor();
  await page.waitForFunction(() => document.querySelector('.deft-composer-editor p.is-empty')?.getAttribute('data-placeholder') === 'Message #harbor-fair');
  assert.equal(await composer.getAttribute('aria-label'), 'Message #harbor-fair');
  assert.equal(await page.getByText('general', { exact: true }).count(), 0);
});

test('a new group chat is in the menu of the people in it', async (t) => {
  const { row, deliver, change, composer } = await open(t);
  await composer.waitFor();
  await change({ spaces: [...SPACES, { id: 'group-1', name: 'Set-up crew', type: 'group_dm', member_ids: ['u-priya', 'u-0', 'u-1'], description: null, topic: null, is_default: false, is_archived: false }] });
  await deliver('space:created', { id: 'group-1' });
  // A group is listed by the first names of the others.
  await row('Person, Person').waitFor();
});

test('typing in a room is told while it goes on, and ends with a pause, an empty box or a sent message', async (t) => {
  const { page, composer } = await open(t);
  await composer.waitFor();
  await page.evaluate(() => {
    const w = window as any;
    w.typed = [];
    const emit = w.__deftSocket.emit;
    w.__deftSocket.emit = (event: string, ...args: any[]) => { if (event.startsWith('typing:')) w.typed.push([event, args[0]]); return emit(event, ...args); };
  });
  const typed = (): Promise<Array<[string, unknown]>> => page.evaluate(() => (window as any).typed);
  await composer.click();
  await page.keyboard.type('On my way');
  assert.deepEqual(await typed(), [['typing:start', { space_id: 'space-a' }]], 'once, not for each letter');
  await page.waitForFunction(() => (window as any).typed.length === 2);
  assert.deepEqual((await typed())[1], ['typing:stop', { space_id: 'space-a' }]);
  await page.keyboard.type('!');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => (window as any).typed.length === 4, undefined, { timeout: 1500 });
  assert.deepEqual((await typed()).slice(2).map(([event]) => event), ['typing:start', 'typing:stop']);
  await page.keyboard.type('x');
  await page.keyboard.press('Backspace');
  await page.waitForFunction(() => (window as any).typed.length === 6, undefined, { timeout: 1500 });
  assert.equal((await typed())[5]![0], 'typing:stop');
  // Leaving the room ends it too.
  await page.keyboard.type('y');
  await page.evaluate(() => (window as any).__deftRouter.push('/chat?space=space-b'));
  await page.waitForFunction(() => (window as any).typed.length === 8, undefined, { timeout: 1500 });
  assert.deepEqual((await typed())[7], ['typing:stop', { space_id: 'space-a' }]);
});

for (const [name, text, finish] of [
  ['a command', '/dnd', (page: any) => page.keyboard.press('Enter')],
  ['a message for later', 'See you then', async (page: any) => { await page.getByTitle('Schedule send').click(); await page.getByRole('button', { name: 'In 1 hour' }).click(); }],
] as const) {
  test(`${name} ends typing too`, async (t) => {
    const { page, composer } = await open(t);
    await composer.click();
    await page.keyboard.type(text);
    // The menu of commands takes the first Enter.
    if (text.startsWith('/')) await page.keyboard.type(' ');
    // Goes on typing, so that no pause ends it.
    const typing = () => page.evaluate(() => (window as any).__deftEmitted().filter((event: string) => event.startsWith('typing:')).at(-1));
    await page.keyboard.press('Shift');
    assert.equal(await typing(), 'typing:start');
    const from = Date.now();
    await finish(page);
    await page.waitForFunction(() => (window as any).__deftEmitted().filter((event: string) => event.startsWith('typing:')).at(-1) === 'typing:stop');
    assert.ok(Date.now() - from < 2_000, 'at once, not after a pause');
  });
}

test('who types in one room never shows in the next one', async (t) => {
  const { page, deliver, composer } = await open(t);
  await composer.waitFor();
  await deliver('typing:start', { user_id: 'u-1', user_name: 'Person 01', space_id: 'space-a' });
  await page.getByText('is typing...').waitFor();
  await page.evaluate(() => {
    const w = window as any;
    w.wrong = 0;
    new MutationObserver(() => {
      if (document.querySelector('.deft-composer-editor')?.getAttribute('aria-label') === 'Message #design' && document.body.textContent!.includes('is typing...')) w.wrong += 1;
    }).observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    w.__deftRouter.push('/chat?space=space-b');
  });
  await page.waitForFunction(() => document.querySelector('.deft-composer-editor')?.getAttribute('aria-label') === 'Message #design');
  await pause(300);
  assert.equal(await page.evaluate(() => (window as any).wrong), 0);
});

test('who is typing shows until they stop, send, or are not heard of any more', async (t) => {
  const { page, deliver, composer } = await open(t);
  await composer.waitFor();
  const line = page.getByText('is typing...');
  const from = { user_id: 'u-1', user_name: 'Person 01', space_id: 'space-a' };
  await deliver('typing:start', { ...from, space_id: 'space-b' });
  await deliver('typing:start', { ...from, user_id: 'u-priya' });
  await pause(200);
  assert.equal(await line.count(), 0, 'not from another room, nor their own from another window');
  const top = async () => (await composer.boundingBox()).y;
  const at = await top();
  await deliver('typing:start', from);
  await line.waitFor();
  assert.equal(await top(), at, 'the box does not move');
  await deliver('typing:stop', { user_id: 'u-1', space_id: 'space-a' });
  await line.waitFor({ state: 'detached' });
  await deliver('typing:start', from);
  await line.waitFor();
  await deliver('message:new', { ...ROOT, id: 'm-2', user_id: 'u-1', user_name: 'Person 01', content: 'Here now', reply_count: 0, created_at: '2026-12-14T11:00:00.000Z' });
  await line.waitFor({ state: 'detached' });
  await deliver('typing:start', from);
  await line.waitFor();
  await line.waitFor({ state: 'detached', timeout: 9000 });
});

test('the dot at a thread comes with a reply and goes when the thread was read', async (t) => {
  const { page, deliver, composer } = await open(t);
  await composer.waitFor();
  const thread = page.getByRole('button', { name: /thread repl/ });
  await thread.waitFor();
  const dot = page.locator('[data-thread-unread]');
  const reply = (id: string, user_id: string, more = {}) => deliver('message:new', { ...ROOT, id, parent_id: 'root-1', user_id, user_name: 'Person 01', content: 'Yes', reply_count: 0, created_at: '2026-12-14T11:00:00.000Z', ...more });
  await reply('own', 'u-priya');
  await reply('note', 'u-1', { metadata: { kind: 'system_note' } });
  await pause(200);
  assert.equal(await dot.count(), 0, 'not for their own reply, nor for a note');
  await reply('r-2', 'u-1');
  await dot.waitFor();
  await page.getByRole('button', { name: /New replies/ }).waitFor();
  await deliver('thread:read', { parent_id: 'root-1', space_id: 'space-a', unread: true });
  await pause(200);
  assert.equal(await dot.count(), 1, 'a later reply is still unread');
  await deliver('thread:read', { parent_id: 'root-1', space_id: 'space-a', unread: false });
  await dot.waitFor({ state: 'detached' });
  // Beside the open thread there is no dot; closed with something unread, it is there.
  await thread.click();
  await page.locator('.deft-composer-editor').nth(1).waitFor();
  await reply('r-3', 'u-1');
  await pause(200);
  assert.equal(await dot.count(), 0);
  await page.keyboard.press('Escape');
  await dot.waitFor();
});

test('the flag on a message follows Saved, whichever window changed it', async (t) => {
  const { page, deliver, composer } = await open(t, { data: { saved: [{ message_id: 'root-1' }] } });
  await composer.waitFor();
  await page.getByText('Launch is Friday').hover();
  await page.getByRole('button', { name: 'Remove from saved' }).first().waitFor();
  await deliver('bookmark:changed', { message_id: 'root-1', saved: false });
  await page.getByRole('button', { name: 'Save for later' }).first().waitFor();
  await deliver('bookmark:changed', { message_id: 'root-1', saved: true });
  await page.getByRole('button', { name: 'Remove from saved' }).first().waitFor();
});

test('the open list of saved messages follows, and after a lost connection it and the flags are read again', async (t) => {
  const item = (id: string, message_content: string) => ({ id: `b-${id}`, message_id: id, space_id: 'space-a', parent_id: null, message_content, message_created_at: '2026-12-14T10:00:00.000Z', author_name: 'Person 00', space_name: 'general', files: [], created_at: '2026-12-14T10:00:00.000Z' });
  const first = item('root-1', 'Launch is Friday');
  const second = item('m-9', 'Bring the banners');
  const { page, deliver, change, composer } = await open(t, { data: { saved: [first] } });
  await composer.waitFor();
  await page.getByRole('button', { name: 'More options' }).first().click();
  await page.getByText('Saved messages').click();
  const list = page.getByRole('dialog', { name: 'Saved messages' });
  await list.getByText('Launch is Friday').waitFor();
  await change({ saved: [second, first] });
  await deliver('bookmark:changed', { message_id: 'm-9', saved: true });
  await list.getByText('Bring the banners').waitFor();
  assert.equal(await list.getByText('Loading').count(), 0);
  await change({ saved: [second] });
  await deliver('bookmark:changed', { message_id: 'root-1', saved: false });
  await list.getByText('Launch is Friday').waitFor({ state: 'detached' });
  // It cannot be read: what is shown stays.
  await change({ fail: { '/api/bookmarks': 500 } });
  await deliver('bookmark:changed', { message_id: 'm-10', saved: true });
  await pause(200);
  assert.equal(await list.getByText('Bring the banners').count(), 1);
  await deliver('disconnect', 'transport close');
  await change({ fail: {}, saved: [first] });
  await deliver('connect');
  await deliver('presence:init', []);
  await list.getByText('Launch is Friday').waitFor();
  await list.getByText('Bring the banners').waitFor({ state: 'detached' });
  await page.keyboard.press('Escape');
  await pause(SPREAD);
  await page.getByText('Launch is Friday').hover();
  await page.getByRole('button', { name: 'Remove from saved' }).first().waitFor();
});

test('projects of a page that opened without a connection are there once it is back', async (t) => {
  const project = { id: 'p1', name: 'Harbor fair', prefix: 'FAIR', color: '#336699', description: null, lead_id: null, task_counter: 0, total_tasks: 0, done_tasks: 0, newest_update: null, can_post_update: true };
  const { page, deliver, change } = await open(t, { at: '/tasks', offline: true, data: { projects: [project], fail: { '/api/projects': 'network-error', '/api/spaces': 'network-error' } } });
  await page.getByText('Projects could not load').waitFor();
  await page.evaluate(() => (window as any).__deftDeliver('connect_error', new Error('websocket error')));
  await change({ fail: {} });
  await deliver('connect');
  await deliver('presence:init', []);
  await page.getByText('Harbor fair').first().waitFor();
});

// Which list each page shows: the Tasks page the projects, every page the rooms and the members.
for (const [at, paths] of [['/tasks', ['/api/spaces', '/api/projects']], ['/chat', ['/api/spaces', '/api/members']]] as const) {
  test(`after a lost connection ${paths.join(' and ')} that could not load are there, each read once`, async (t) => {
    const project = { id: 'p1', name: 'Harbor fair', prefix: 'FAIR', color: '#336699', description: null, lead_id: null, task_counter: 0, total_tasks: 0, done_tasks: 0, newest_update: null, can_post_update: true };
    const { page, deliver, change, reads, row } = await open(t, { at, data: { projects: [project], fail: Object.fromEntries(paths.map((one) => [one, 'network-error'])) } });
    if (at === '/tasks') await page.getByText('Projects could not load').waitFor();
    else await page.waitForFunction(() => (window as any).__deftApiCalls.some((call: any) => call.path === '/api/members'));
    await deliver('disconnect', 'transport close');
    await change({ fail: {} });
    const count = () => Promise.all(paths.map((one) => reads(one)));
    const before = await count();
    // The first of the windows that read at different moments.
    await page.evaluate(() => { Math.random = () => 0; });
    await deliver('connect');
    await deliver('presence:init', []);
    await (at === '/tasks' ? page.getByText('Harbor fair').first() : row('Person 01')).waitFor();
    await pause(600);
    assert.deepEqual((await count()).map((now, i) => now - before[i]!), [1, 1]);
    // Said again without a loss in between: nothing was missed.
    const again = await reads(paths[1]);
    await deliver('presence:init', []);
    await pause(400);
    assert.equal(await reads(paths[1]), again);
  });
}

test('the browser being online again is no second way to read the people', async (t) => {
  const { page, deliver, reads, row } = await open(t);
  await row('Person 01').waitFor();
  const before = await reads('/api/members');
  await page.evaluate(() => { Math.random = () => 0; });
  await deliver('disconnect', 'transport close');
  await deliver('connect');
  await deliver('presence:init', []);
  // Reads this close together are one anyway.
  await pause(2_300);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await pause(300);
  assert.equal(await reads('/api/members'), before + 1);
});

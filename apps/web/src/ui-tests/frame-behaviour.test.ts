import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bellItems, frameScript, ORIGIN, PEOPLE, SERVER, SPACES } from '../../test/mounted/frame-harness';

// What the frame (170) does, in the real app layout, in a page without a browser: the Do Not Disturb sign and the
// menu say what is saved, also when a save fails or another tab made it, and the bell's list keeps the keyboard, lies
// under the windows its cards open, and makes room for search. What it looks like is in frame-layout-mounted.test.ts.
const web = fileURLToPath(new URL('../..', import.meta.url));
const { Window } = createRequire(path.join(web, '../../packages/doc-schema/package.json'))('happy-dom');

let code = '';
before(async () => { code = await frameScript(); });

type Data = { width?: number; items?: unknown[]; unseen?: number; people?: any[]; spaces?: unknown[]; unread?: Array<{ space_id: string; unread: number }>; folded?: boolean; agents?: unknown[]; user?: Record<string, unknown>; fail?: Record<string, number | 'network-error'>; before?: (window: any) => void };
async function open(t: any, { user = {}, folded = false, width = 1280, before, ...data }: Data = {}) {
  const window = new Window({ url: `${ORIGIN}/chat?space=space-a`, width, height: 800, settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  t.after(() => window.happyDOM.close());
  const document = window.document;
  document.body.innerHTML = '<div id="root"></div>';
  window.console.timeStamp = () => {};
  // No layout here: what is in the page counts as shown.
  window.Element.prototype.getClientRects = function (this: any) { return this.isConnected ? [{}] : []; };
  window.HTMLElement.prototype.getClientRects = window.Element.prototype.getClientRects;
  window.__deftTestUser = { timezone: 'Europe/Paris', ...user };
  window.localStorage.setItem('deft-sidebar-collapsed', String(folded));
  window.__deftTestData = { spaces: SPACES, people: PEOPLE, ...data };
  window.eval(`window.__deftApiOverride = ${SERVER}`);
  before?.(window);
  window.eval(code);
  const until = async (what: string, check: () => unknown) => {
    for (const start = Date.now(); !check();) {
      assert.ok(Date.now() - start < 8000, what);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const named = (name: string, scope: any = document) => [...scope.querySelectorAll('button, a')].find((el: any) => (el.getAttribute('aria-label') ?? el.textContent).trim() === name) as any;
  const press = (key: string, more = {}) => {
    const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...more });
    (document.activeElement ?? document.body).dispatchEvent(event);
    return event;
  };
  const click = (el: any) => {
    assert.ok(el, 'there is something to press');
    el.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true }));
    el.focus();
    el.click();
  };
  const aside = () => document.querySelector('aside');
  const moons = () => aside().querySelectorAll('[data-dnd-sign]').length;
  const menuItem = (name: string) => [...document.querySelectorAll('[role="menuitem"]')].find((el: any) => el.textContent.trim() === name) as any;
  const userMenu = async () => { click(named('More options')); await until('the menu', () => menuItem('Log out')); };
  const list = () => document.querySelector('[role="dialog"][aria-label="Notifications"]');
  const bell = () => [...document.querySelectorAll('aside button')].find((el: any) => /^Notifications/.test(el.getAttribute('aria-label') ?? '')) as any;
  const openBell = async () => { bell().focus(); bell().click(); await until('the list', () => list()?.querySelector('a[href^="/tasks"], [data-approval]')); };
  await until('the frame', () => aside() && bell());
  if (!folded) await until('the spaces', () => aside().textContent.includes('general'));
  return { window, document, until, named, press, click, aside, moons, menuItem, userMenu, list, bell, openBell, data: window.__deftTestData, active: () => document.activeElement as any };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

for (const known of [true, false]) test(`in the phone app the shell looks after the subscription only for a known workspace (${known ? 'known' : 'not known'})`, async (t) => {
  const calls: string[] = [];
  await open(t, { before(window) {
    window.__deftTestNoOrg = !known;
    window.localStorage.setItem('deft-app-push', JSON.stringify({ account: 'u-priya:', id: 'd1', endpoint: 'https://relay.example.test/v1/push/1', hash: 'h' }));
    window.deftApp = { version: 1, platform: 'ios', call: async (method: string) => { calls.push(method); return { permission: 'granted', subscription: null }; } };
  } });
  await settle();
  assert.equal(calls.length > 0, known, calls.join(', '));
});

test('while the workspace is paused, the sidebar omits Online while keeping Do Not Disturb', async (t) => {
  const app = await open(t, { before(window) { window.__deftTestPaused = { reason: 'restore_review' }; } });
  await settle();
  assert.equal(app.aside().textContent.includes('Online'), false, 'sidebar must not say Online while paused');
  assert.equal(app.aside().querySelectorAll('[style*="--status-green"]').length, 0, 'sidebar must not show the green online dot while paused');

  const dndApp = await open(t, {
    user: { status_text: 'Do Not Disturb', status_emoji: '🌙' },
    before(window) { window.__deftTestPaused = { reason: 'emergency_stop' }; },
  });
  await settle();
  assert.equal(dndApp.aside().textContent.includes('Online'), false);
  assert.equal(dndApp.aside().textContent.includes('Do Not Disturb'), true);
});

test('Do Not Disturb shows one moon and the words once, and Clear in the menu ends it everywhere', async (t) => {
  const app = await open(t);
  assert.equal(app.moons(), 0);
  await app.userMenu();
  app.click(app.menuItem('Do Not Disturb'));
  await app.until('the words', () => app.aside().textContent.includes('Do Not Disturb'));
  await settle();
  assert.equal(app.moons(), 1);
  assert.equal(app.aside().textContent.split('Do Not Disturb').length - 1, 1, 'the words once');
  assert.ok(!app.aside().textContent.includes('🌙'), 'and no second moon');
  assert.equal(app.document.querySelectorAll('main [data-dnd-sign]').length, 1, "the phone's bar has it too");

  await app.userMenu();
  assert.ok(app.menuItem('Disable Do Not Disturb'));
  app.click(app.named('Clear'));
  await app.until('the sign goes', () => app.moons() === 0);
  await settle();
  assert.ok(app.aside().textContent.includes('Online'));
  assert.equal(app.document.querySelectorAll('[data-dnd-sign]').length, 0);
  await app.userMenu();
  assert.ok(app.menuItem('Do Not Disturb'), 'the menu offers to turn it on again');
});

test('a status set in another tab, or with a command in a chat, shows here at once', async (t) => {
  const app = await open(t);
  const said = (status_emoji: string | null, status_text: string | null, user_id = 'u-priya') => app.window.__deftDeliver('user:status_changed', { user_id, status_emoji, status_text });
  said('🌙', 'Do Not Disturb', 'u-1');
  await settle();
  assert.equal(app.moons(), 0, "somebody else's is not mine");
  said('🌙', 'Do Not Disturb');
  await app.until('the sign', () => app.moons() === 1);
  said('🍕', 'Lunch');
  await app.until('the sign goes', () => app.moons() === 0);
  assert.ok(app.aside().textContent.includes('🍕'), "a person's own emoji stays beside the name");
  said(null, null);
  await app.until('it goes too', () => !app.aside().textContent.includes('🍕'));
});

test('turning a phone keeps the window that was opened from its menu, with what was typed, also where the menu is folded', async (t) => {
  const app = await open(t, { width: 390, folded: true });
  app.click(app.named('Open navigation'));
  await app.until('the menu', () => app.document.querySelector('aside[aria-modal="true"]'));
  app.click(app.named('Priya ShahOnline'));
  const text = () => app.document.querySelector('[role="dialog"] input[aria-label="Status"]') as any;
  await app.until('the window', text);
  const field = text();
  Object.getOwnPropertyDescriptor(app.window.HTMLInputElement.prototype, 'value')!.set!.call(field, 'At the dentist');
  field.dispatchEvent(new app.window.Event('input', { bubbles: true }));
  app.window.happyDOM.setViewport({ width: 844, height: 390 });
  await app.until('the menu folds', () => app.named('Expand sidebar'));
  await settle();
  assert.ok(text() === field && field.value === 'At the dentist', 'the same window, with the text');
  app.click(app.named('Close', field.closest('[role="dialog"]')));
  await app.until('its corner closes it', () => !text());
});

for (const from of ['the menu', 'search'] as const) test(`a late answer to ${from} never undoes a newer status`, async (t) => {
  const app = await open(t);
  const said = (on: boolean) => app.window.__deftDeliver('user:status_changed', { user_id: 'u-priya', status_emoji: on ? '🌙' : null, status_text: on ? 'Do Not Disturb' : null });
  const type = (text: string) => {
    const field = app.document.querySelector('input[placeholder="Search anything..."]') as any;
    Object.getOwnPropertyDescriptor(app.window.HTMLInputElement.prototype, 'value')!.set!.call(field, text);
    field.dispatchEvent(new app.window.Event('input', { bubbles: true }));
  };
  /** Turns it on, with the server's answer held back until `answer` is called. */
  const turnOn = async () => {
    let answer = () => {};
    app.data.hold = { '/api/users/dnd': new Promise<void>((resolve) => { answer = resolve; }) };
    if (from === 'the menu') {
      await app.userMenu();
      app.click(app.menuItem('Do Not Disturb'));
    } else {
      app.press('k', { ctrlKey: true });
      await app.until('search', () => app.document.querySelector('input[placeholder="Search anything..."]'));
      type('/toggle do');
      await app.until('the command', () => app.named('Toggle Do Not Disturb'));
      app.click(app.named('Toggle Do Not Disturb'));
    }
    await app.until('it is asked', () => !app.data.hold['/api/users/dnd']);
    return answer;
  };

  let answer = await turnOn();
  said(true);
  said(false); // cleared in another tab
  await settle();
  answer();
  await settle();
  assert.equal(app.moons(), 0, 'on, cleared elsewhere, then the answer: it stays cleared');

  answer = await turnOn();
  answer();
  await app.until('the answer alone is enough', () => app.moons() === 1);
  said(true);
  await settle();
  assert.equal(app.moons(), 1);
  said(false);
  await app.until('the answer, then cleared elsewhere', () => app.moons() === 0);

  answer = await turnOn();
  said(false); // an older change of another tab comes in first
  answer();
  said(true);
  await app.until('its own event brings it', () => app.moons() === 1);
});

test('a phone turned sideways with the menu open closes it, and the bell works as on a laptop', async (t) => {
  const app = await open(t, { width: 390, items: bellItems(3), unseen: 3 });
  const drawer = () => app.document.querySelector('aside[aria-modal="true"]');
  app.click(app.named('Open navigation'));
  await app.until('the menu', drawer);
  app.window.happyDOM.setViewport({ width: 700, height: 360 });
  await settle();
  assert.ok(drawer(), 'still a phone: it stays');
  app.window.happyDOM.setViewport({ width: 844, height: 390 });
  await app.until('it closes', () => !drawer());
  await app.openBell();
  app.press('Tab', { shiftKey: true });
  assert.ok(app.list().contains(app.active()) && app.active() !== app.list(), 'Tab goes round in the list');
  app.press('Escape');
  await app.until('Escape closes it', () => !app.list());
  await app.openBell();
  app.document.body.dispatchEvent(new app.window.PointerEvent('pointerdown', { bubbles: true }));
  await app.until('and so does a press on the page', () => !app.list());
});

for (const from of ['the menu', 'the status window'] as const) test(`an answer to ${from} that comes after signing out brings nobody back`, async (t) => {
  const app = await open(t);
  let answer = () => {};
  const held = new Promise<void>((resolve) => { answer = resolve; });
  app.data.hold = { '/api/users/dnd': held, '/api/users/status': held };
  if (from === 'the menu') {
    await app.userMenu();
    app.click(app.menuItem('Do Not Disturb'));
    await app.until('it is asked', () => !app.data.hold['/api/users/dnd']);
  } else {
    app.click(app.named('Priya ShahOnline'));
    await app.until('the window', () => app.named('🤒 Out sick'));
    app.click(app.named('🤒 Out sick'));
    await app.until('the preset fills it', () => (app.document.querySelector('[role="dialog"] input[aria-label="Status"]') as any).value === 'Out sick');
    app.click(app.named('Save'));
    await app.until('it is asked', () => !app.data.hold['/api/users/status']);
  }
  app.window.__deftSignOut();
  await app.until('the page goes', () => !app.document.querySelector('aside'));
  answer();
  await settle();
  assert.equal(app.document.querySelector('aside'), null, 'nobody is signed in');
  assert.ok(!app.document.body.textContent.includes('Priya Shah'));
});

test('a slow save of a status window that was closed leaves the one opened since alone, and its status shows', async (t) => {
  const app = await open(t);
  let answer = () => {};
  app.data.hold = { '/api/users/status': new Promise<void>((resolve) => { answer = resolve; }) };
  const field = () => app.document.querySelector('[role="dialog"] input[aria-label="Status"]') as any;
  const openWindow = async () => { app.click(app.named('Priya ShahOnline')); await app.until('the window', field); };
  await openWindow();
  app.click(app.named('🤒 Out sick'));
  await app.until('the preset fills it', () => field().value === 'Out sick');
  app.click(app.named('Save'));
  await app.until('it is asked', () => !app.data.hold['/api/users/status']);
  app.click(app.named('Close', field().closest('[role="dialog"]')));
  await app.until('it closes', () => !field());

  await openWindow();
  const second = field();
  assert.equal(second.value, '');
  Object.getOwnPropertyDescriptor(app.window.HTMLInputElement.prototype, 'value')!.set!.call(second, 'At the dentist');
  second.dispatchEvent(new app.window.Event('input', { bubbles: true }));
  answer();
  await app.until('the saved status shows', () => app.aside().textContent.includes('🤒'));
  await settle();
  assert.ok(field() === second && second.value === 'At the dentist', 'the new window stays, with its text');
});

test('while Do Not Disturb is being switched off, no moon stands beside Online', async (t) => {
  const app = await open(t, { user: { status_emoji: '🌙', status_text: 'Do Not Disturb' } });
  assert.equal(app.moons(), 1);
  let answer = () => {};
  app.data.hold = { '/api/users/dnd': new Promise<void>((resolve) => { answer = resolve; }) };
  await app.userMenu();
  app.click(app.menuItem('Disable Do Not Disturb'));
  await app.until('it shows at once', () => app.aside().textContent.includes('Online'));
  assert.equal(app.moons(), 0);
  assert.ok(!app.aside().textContent.includes('🌙'));
  answer();
  await settle();
  assert.ok(app.aside().textContent.includes('Online') && !app.aside().textContent.includes('🌙'));
});

for (const [what, answer] of [['refuses', 500], ['cannot be reached', 'network-error']] as const) test(`when the server ${what}, Do Not Disturb goes back and says so`, async (t) => {
  const app = await open(t, { fail: { '/api/users/dnd': answer, '/api/users/status': answer } });
  await app.userMenu();
  app.click(app.menuItem('Do Not Disturb'));
  await app.until('it says so', () => app.document.body.textContent.includes('Do Not Disturb could not be turned on. Try again.'));
  await settle();
  assert.equal(app.moons(), 0);
  assert.equal(app.menuItem('Log out'), undefined, 'the menu has closed');

  app.window.__deftDeliver('user:status_changed', { user_id: 'u-priya', status_emoji: '🌙', status_text: 'Do Not Disturb' });
  await app.until('on from another tab', () => app.moons() === 1);
  assert.ok(!app.document.body.textContent.includes('could not be turned on'), 'and says no longer that it could not be');
  await app.userMenu();
  app.click(app.menuItem('Disable Do Not Disturb'));
  await app.until('it says so', () => app.document.body.textContent.includes('Do Not Disturb could not be turned off. Try again.'));
  await settle();
  assert.equal(app.moons(), 1, 'still on');
  await app.userMenu();
  app.click(app.named('Clear'));
  await app.until('it says so', () => app.document.body.textContent.includes('Your status could not be cleared. Try again.'));
  assert.equal(app.moons(), 1, 'still on');
  app.data.fail = {};
  await app.until('the menu has closed', () => !app.menuItem('Log out'));
  await app.userMenu();
  app.click(app.named('Clear'));
  await app.until('it is cleared', () => app.moons() === 0);
  await app.until('and says no longer that it could not be', () => !app.document.body.textContent.includes('could not be cleared'));
});

test('Set your status is a window with named fields; it stays with what was typed when a save fails, and then shows the status', async (t) => {
  const app = await open(t, { fail: { '/api/users/status': 500 } });
  app.click(app.named('Priya ShahOnline'));
  const dialog = () => app.document.querySelector('[role="dialog"][aria-modal="true"]');
  await app.until('the window', dialog);
  assert.ok(dialog().textContent.includes('Set your status'));
  const [emoji, text] = ['Status emoji', 'Status'].map((name) => dialog().querySelector(`input[aria-label="${name}"]`));
  await app.until('the keyboard is in the text', () => app.active() === text);
  app.click([...dialog().querySelectorAll('button')].find((el: any) => el.textContent.includes('Out sick')));
  await app.until('the preset fills both', () => text.value === 'Out sick' && emoji.value === '🤒');
  app.click(app.named('Save', dialog()));
  await app.until('it says so', () => dialog()?.querySelector('[role="alert"]')?.textContent === 'Your status could not be saved. Try again.');
  assert.equal(text.value, 'Out sick');
  assert.ok(!app.aside().textContent.includes('🤒'));
  app.data.fail = {};
  app.click(app.named('Save', dialog()));
  await app.until('it closes', () => !dialog());
  assert.ok(app.aside().textContent.includes('🤒'), 'the emoji is beside the name, without a reload');
  assert.deepEqual({ ...app.window.__deftLastPatch }, { emoji: '🤒', text: 'Out sick', expires_at: null });
});

const statusWindow = async (app: Awaited<ReturnType<typeof open>>) => {
  await app.userMenu();
  app.click(app.menuItem('Set status'));
  const dialog = () => app.document.querySelector('[role="dialog"][aria-modal="true"]') as any;
  await app.until('the window', dialog);
  const field = (name: string) => dialog().querySelector(`input[aria-label="${name}"]`) as any;
  const type = (name: string, value: string) => {
    Object.getOwnPropertyDescriptor(app.window.HTMLInputElement.prototype, 'value')!.set!.call(field(name), value);
    field(name).dispatchEvent(new app.window.Event('input', { bubbles: true }));
  };
  const ends = () => dialog().querySelector('select') as any;
  const saved = async () => { app.click(app.named('Save', dialog())); await app.until('it closes', () => !dialog()); return { ...app.window.__deftLastPatch }; };
  return { dialog, field, type, ends, saved, said: () => ends().options[ends().selectedIndex].textContent };
};

/** Searches for `words`, which the server answers with `search`; the rows as they read. */
const searched = async (app: Awaited<ReturnType<typeof open>>, words: string, search: Record<string, unknown[]>) => {
  app.data.search = search;
  app.press('k', { ctrlKey: true });
  const field = () => app.document.querySelector('input[placeholder="Search anything..."]') as any;
  await app.until('search', field);
  Object.getOwnPropertyDescriptor(app.window.HTMLInputElement.prototype, 'value')!.set!.call(field(), words);
  field().dispatchEvent(new app.window.Event('input', { bubbles: true }));
  const rows = () => [...app.document.querySelectorAll('[data-index]')] as any[];
  await app.until('the results', () => rows().length > 0);
  return rows;
};
const DIRECT = { id: 'dm-2', name: 'Person 01, Priya Shah', type: 'dm', member_ids: ['u-priya', 'u-1'] };
const GROUP = { id: 'dm-3', name: 'Priya Shah, Person 01, Person 02', type: 'group_dm', member_ids: ['u-priya', 'u-1', 'u-2'] };
const ROOM = { id: 'space-a', name: 'general', type: 'public' };

test('search shows a direct message under the other people, with the sign of a conversation, and a channel with #', async (t) => {
  const app = await open(t, { spaces: [ROOM, DIRECT, GROUP] });
  const message = { id: 'm1', content: 'Bread at nine', user_name: 'Person 01' };
  const rows = await searched(app, 'person', {
    spaces: [{ ...DIRECT, label: 'Person 01' }, { ...GROUP, label: 'Person 01, Person 02' }, { ...ROOM, label: null }].map(({ id, name, type, label }) => ({ id, name, type, label })),
    messages: [{ ...message, space_id: 'dm-2', space_name: DIRECT.name, space_type: 'dm', space_label: 'Person 01' }, { ...message, id: 'm2', space_id: 'space-a', space_name: 'general', space_type: 'public', space_label: null }],
  });
  assert.deepEqual(rows().map((row) => row.textContent), ['Person 01', 'Person 01, Person 02', '# general', 'Bread at ninePerson 01', 'Bread at nine#general']);
  assert.deepEqual(rows().slice(0, 3).map((row) => Boolean(row.querySelector('[role="img"][aria-label="Direct message"]'))), [true, true, false]);
});

test('search names a direct message this screen does not list as the server does, never with my own name', async (t) => {
  const app = await open(t, { spaces: [ROOM] });
  const rows = await searched(app, 'lena', {
    spaces: [{ id: 'dm-9', name: 'Priya Shah, Lena Gone', type: 'dm', label: 'Lena Gone' }],
    messages: [{ id: 'm9', content: 'Bread at nine', user_name: 'Lena Gone', space_id: 'dm-8', space_name: 'Priya Shah, Tom Hale', space_type: 'dm', space_label: 'Tom Hale' }],
  });
  assert.deepEqual(rows().map((row) => row.textContent), ['Lena Gone', 'Bread at nineTom Hale']);
  assert.ok(rows()[0].querySelector('[role="img"][aria-label="Direct message"]'));
});

test('search says who is active or idle, and nothing of anybody else', async (t) => {
  const app = await open(t);
  app.window.__deftDeliver('presence:init', [{ user_id: 'u-0', status: 'online' }, { user_id: 'u-1', status: 'idle' }]);
  const people = [0, 1, 2].map((n) => ({ id: `u-${n}`, name: `Person 0${n}`, email: null }));
  const rows = await searched(app, 'person', { people });
  assert.deepEqual(rows().map((row) => row.textContent), ['Person 00Active', 'Person 01Idle', 'Person 02']);
  app.window.__deftDeliver('presence:update', { user_id: 'u-0', status: 'offline' });
  await app.until('it follows', () => rows()[0].textContent === 'Person 00');
});

test('Set your status opens with the present status and its end, and keeps what is not changed', async (t) => {
  const end = new Date(Date.now() + 20 * 60_000).toISOString();
  const app = await open(t, { user: { status_emoji: '🏠', status_text: 'Working remotely', status_expires_at: end } });
  const box = await statusWindow(app);
  assert.deepEqual([box.field('Status emoji').value, box.field('Status').value, box.ends().value], ['🏠', 'Working remotely', 'present']);
  box.type('Status', 'Working from the train');
  assert.deepEqual(await box.saved(), { emoji: '🏠', text: 'Working from the train', expires_at: end });
  await settle();
  const again = await statusWindow(app);
  assert.deepEqual([again.field('Status').value, again.ends().value], ['Working from the train', 'present'], 'the end is known without a reload');
});

test('lunch says that it ends after 30 minutes, and no other status does', async (t) => {
  const app = await open(t);
  const box = await statusWindow(app);
  assert.equal(box.said(), 'Does not end');
  const preset = (words: string) => [...box.dialog().querySelectorAll('button')].find((el: any) => el.textContent.includes(words)) as any;
  assert.match(preset('On lunch').textContent, /30 minutes$/);
  app.click(preset('On lunch'));
  await app.until('it says when', () => box.said() === '30 minutes after you save');
  app.click(preset('On vacation'));
  await app.until('and that others do not', () => box.said() === 'Does not end');
  app.click(preset('On lunch'));
  await app.until('lunch', () => box.said() === '30 minutes after you save');
  const minutes = (new Date((await box.saved()).expires_at).getTime() - Date.now()) / 60_000;
  assert.ok(minutes > 29 && minutes <= 30, `${minutes} minutes`);
});

test('a status goes from the side menu when it ends, without a reload', async (t) => {
  const app = await open(t, { user: { status_emoji: '🍜', status_text: 'Lunch', status_expires_at: new Date(Date.now() + 1500).toISOString() } });
  assert.ok(app.aside().textContent.includes('🍜'));
  await app.until('it ends', () => !app.aside().textContent.includes('🍜'));
  // One set in another tab brings its end with it.
  app.window.__deftDeliver('user:status_changed', { user_id: 'u-priya', status_emoji: '🍕', status_text: 'Pizza', status_expires_at: new Date(Date.now() + 600).toISOString() });
  await app.until('it shows', () => app.aside().textContent.includes('🍕'));
  await app.until('it ends too', () => !app.aside().textContent.includes('🍕'));
});

test('a status that ends by itself leaves the notice that a change of it failed', async (t) => {
  const app = await open(t, { user: { status_emoji: '🍜', status_text: 'Lunch', status_expires_at: new Date(Date.now() + 3000).toISOString() }, fail: { '/api/users/dnd': 'network-error' } });
  const said = () => app.document.body.textContent.includes('Do Not Disturb could not be turned on. Try again.');
  await app.userMenu();
  app.click(app.menuItem('Do Not Disturb'));
  await app.until('it says so', said);
  assert.ok(app.aside().textContent.includes('🍜'), 'the status has not ended yet');
  await app.until('it ends', () => !app.aside().textContent.includes('🍜'));
  await settle();
  assert.ok(said(), 'it is still not on');
});

test('my own row in the list of people loses the status when it ends, and nobody else does', async (t) => {
  const people = PEOPLE.map((person, at) => (at < 2 ? { ...person, status_emoji: '🍜', status_text: 'Lunch' } : person));
  const app = await open(t, { people, user: { status_emoji: '🍜', status_text: 'Lunch', status_expires_at: new Date(Date.now() + 1500).toISOString() } });
  const shown = () => (app.window.__deftKnownPeople ?? []).slice(0, 2).map((person: any) => person.status_text);
  await app.until('the people', () => shown().length === 2);
  assert.deepEqual([...shown()], ['Lunch', 'Lunch']);
  await app.until('it ends', () => !app.aside().textContent.includes('🍜'));
  await app.until('in the list too', () => shown()[0] === null);
  assert.equal(shown()[1], 'Lunch');
});

test('an end that cannot be read starts no timer, and the status stays', async (t) => {
  const app = await open(t, { user: { status_emoji: '🍜', status_text: 'Lunch', status_expires_at: 'soon' } });
  const start = app.window.setTimeout;
  const waits: unknown[] = [];
  app.window.setTimeout = (run: unknown, wait: unknown, ...more: unknown[]) => { waits.push(wait); return start.call(app.window, run, wait, ...more); };
  await settle();
  assert.deepEqual(waits.filter((wait) => Number.isNaN(wait)), []);
  assert.ok(app.aside().textContent.includes('🍜'));
});

test('a picture and words are shown and saved without the spaces around them', async (t) => {
  const app = await open(t);
  const box = await statusWindow(app);
  box.type('Status emoji', ' 🍜');
  box.type('Status', '  Back at three ');
  await settle();
  assert.deepEqual(await box.saved(), { emoji: '🍜', text: 'Back at three', expires_at: null });
  const again = await statusWindow(app);
  assert.deepEqual([again.field('Status emoji').value, again.field('Status').value], ['🍜', 'Back at three']);
  again.type('Status emoji', ' ');
  again.type('Status', '  ');
  await settle();
  assert.deepEqual(await again.saved(), { emoji: null, text: null, expires_at: null });
  await settle();
  await app.userMenu();
  assert.ok(!app.named('Clear'), 'only spaces are no status');
});

test('a status without a picture is in the menu, with Clear', async (t) => {
  const app = await open(t, { user: { status_emoji: null, status_text: 'Back at three' } });
  await app.userMenu();
  const words = () => [...app.document.querySelectorAll('span')].some((el: any) => el.textContent === 'Back at three');
  assert.ok(words());
  app.click(app.named('Clear'));
  await app.until('it is cleared', () => !words());
  await app.userMenu();
  assert.ok(!words() && !app.named('Clear'));
});

test('a picture made of several parts stays whole, and no more than two are taken', async (t) => {
  const app = await open(t);
  const box = await statusWindow(app);
  for (const [typed, kept] of [['👩‍💻', '👩‍💻'], ['🇳🇴', '🇳🇴'], ['👩‍👩‍👧‍👦🇳🇴🍕', '👩‍👩‍👧‍👦🇳🇴']] as const) {
    box.type('Status emoji', typed);
    await settle();
    assert.equal(box.field('Status emoji').value, kept);
    assert.ok(!box.field('Status emoji').hasAttribute('maxlength'));
  }
  box.type('Status emoji', '👩‍💻');
  await settle();
  assert.equal((await box.saved()).emoji, '👩‍💻');
});

test('in the bell, the keyboard moves on when its control is switched off or goes away, and Tab and Escape keep working', async (t) => {
  const app = await open(t, { items: bellItems(6), unseen: 6 });
  await app.openBell();
  const stays = (what: string) => assert.ok(app.list()?.contains(app.active()), what);
  const seen = app.named('Mark seen', app.list());
  seen.focus(); seen.click();
  await app.until('all is seen', () => seen.disabled);
  await settle();
  stays('after Mark seen');
  assert.ok(app.active() !== seen, 'not on a control that is off');
  assert.equal(app.active().getAttribute('aria-label'), 'What the buttons do', 'on the next thing in the list');

  const firstRow = () => [...app.list().querySelectorAll('a[href^="/tasks"]')][0] as any;
  const clear = () => [...firstRow().closest('[data-notification]').querySelectorAll('button')].find((el: any) => el.textContent.trim() === 'Clear') as any;
  const before = firstRow();
  clear().focus(); clear().click();
  await app.until('the row goes', () => !before.isConnected);
  await settle();
  stays('after Clear');
  // What follows that row is an approval: one more Enter must not approve it.
  assert.ok(app.active() === app.list(), `on the list itself: ${app.active().outerHTML.slice(0, 80)}`);

  // Lost for any other reason, Tab finds the way back in.
  app.active().blur();
  app.press('Tab', { shiftKey: true });
  stays('Tab comes back into the list');
  app.active().blur();
  app.press('Escape');
  await app.until('Escape closes it', () => !app.list());
  assert.ok(app.active() === app.bell(), 'back on the bell');
});

test('a window opened from a card in the bell is usable: presses and Escape are its own, and the list is there when it closes', async (t) => {
  const app = await open(t, { items: bellItems(3), unseen: 3 });
  await app.openBell();
  const dialog = () => app.document.querySelector('[role="dialog"][aria-modal="true"]');
  const receipts = () => app.named('Inspect pending App Run', app.list());
  app.click(receipts());
  await app.until('the window', dialog);
  await app.until('the keyboard is in it', () => dialog().contains(app.active()));
  app.click(dialog().querySelector('h2'));
  await settle();
  assert.ok(app.list() && dialog(), 'a press in the window closes neither');
  app.press('Escape');
  await app.until('Escape closes the window', () => !dialog());
  await settle();
  assert.ok(app.list(), 'and not the list');
  assert.ok(app.list().contains(app.active()), 'the keyboard is back in it');

  // The dimmed page behind a window belongs to the window.
  app.click(receipts());
  await app.until('the window', dialog);
  app.click(dialog().parentElement.querySelector('.deft-scrim'));
  await app.until('it closes', () => !dialog());
  assert.ok(app.list());

  const layer = (el: any) => Number(/(?:^|\s)z-\[(\d+)\]/.exec(el.className)?.[1]);
  app.click(receipts());
  await app.until('the window', dialog);
  assert.ok(layer(app.list()) < layer(dialog().parentElement), `the list (${layer(app.list())}) lies under the window (${layer(dialog().parentElement)})`);
  app.press('Escape');
  await app.until('it closes', () => !dialog());
  app.document.body.dispatchEvent(new app.window.PointerEvent('pointerdown', { bubbles: true }));
  await app.until('a press on the page closes the list', () => !app.list());
});

test('a window that is on the page but hidden (the phone sheet of an open call, on a laptop) does not hold the list open', async (t) => {
  const app = await open(t, { items: bellItems(3), unseen: 3 });
  const sheet = app.document.createElement('div');
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.getClientRects = () => [];
  app.document.body.append(sheet);
  await app.openBell();
  app.active().blur();
  app.press('Tab', { shiftKey: true });
  assert.ok(app.list().contains(app.active()), 'Tab comes back into the list');
  app.press('Escape');
  await app.until('Escape closes it', () => !app.list());
  assert.ok(app.active() === app.bell(), 'back on the bell');
  await app.openBell();
  app.document.body.dispatchEvent(new app.window.PointerEvent('pointerdown', { bubbles: true }));
  await app.until('a press on the page closes it', () => !app.list());
  await app.openBell();
  const clear = app.named('Clear', app.list());
  clear.focus();
  clear.click();
  await app.until('the row goes', () => !clear.isConnected);
  await settle();
  assert.ok(app.list().contains(app.active()), 'the keyboard stays in the list');
});

test('an approval given in the bell sends one request, and the keyboard stays in the list', async (t) => {
  const app = await open(t, { items: bellItems(3), unseen: 3 });
  await app.openBell();
  const card = app.list().querySelector('[data-approval] [data-approval-card]');
  const yes = [...card.querySelectorAll('button')].find((el: any) => /^(Approve|Run|Yes|Allow)/.test(el.textContent.trim())) as any;
  const sent = () => app.window.__deftApiCalls.filter((call: any) => call.method === 'POST' && call.path === '/api/agent/actions/action-1/approve').length;
  app.click(yes);
  await app.until('the card goes', () => !card.isConnected);
  await settle();
  assert.equal(sent(), 1);
  assert.ok(app.list() && app.list().contains(app.active()), 'the list is there, with the keyboard');
});

test('opening search by keyboard closes the bell, and the keyboard stays in search', async (t) => {
  const app = await open(t, { items: bellItems(3), unseen: 3 });
  await app.openBell();
  app.press('k', { ctrlKey: true });
  const field = () => app.document.querySelector('input[placeholder="Search anything..."]');
  await app.until('search', field);
  await app.until('the list closes', () => !app.list());
  await settle();
  assert.ok(app.active() === field(), 'the keyboard is in search, not on the bell');
});

test('an Escape that something in the list has used does not close the list too', async (t) => {
  const app = await open(t, { items: bellItems(3), unseen: 3 });
  await app.openBell();
  const used = (event: any) => event.preventDefault();
  app.list().addEventListener('keydown', used);
  app.press('Escape');
  await settle();
  assert.ok(app.list());
  app.list().removeEventListener('keydown', used);
  app.press('Escape');
  await app.until('it closes', () => !app.list());
  assert.ok(app.active() === app.bell());
});

test('counts are whole where they always were, 99+ where they were cut, and a direct message is for you', async (t) => {
  const [general, design, dm] = SPACES as Array<{ id: string; name: string }>;
  const agents = [{ id: 'agent-1', user_id: 'u-agent', name: 'Scout', role: 'agent', avatar_url: null, is_active: true, pending_action_count: 133 }];
  const app = await open(t, { agents, unseen: 127, spaces: [...SPACES, { ...SPACES[0], id: 'space-c', name: 'support' }], unread: [{ space_id: design!.id, unread: 340 }, { space_id: dm!.id, unread: 5 }] });
  const row = (name: string) => [...app.aside().querySelectorAll('.deft-nav-row')].find((el: any) => [...el.querySelectorAll('span')].some((part: any) => part.textContent === name)) as any;
  const count = (name: string) => row(name)?.querySelector('.deft-count');
  await app.until('the counts', () => count('Scout') && count('Notifications') && count('design') && row('support'));
  for (let i = 0; i < 120; i += 1) app.window.__deftDeliver('message:new', { id: `m-${i}`, space_id: 'space-c', user_id: 'u-1', has_mention: true });
  await app.until('the mentions', () => count('support'));
  assert.equal(count('support').textContent, '120', 'what names you is counted whole');
  assert.equal(count('Scout').textContent, '133', "and an agent's waiting actions");
  const asked = app.window.__deftApiCalls.map((call: { path: string }) => call.path).filter((path: string) => path.startsWith('/api/agent-employees'));
  assert.deepEqual([...new Set(asked)], ['/api/agent-employees?expand=sidebar']);
  assert.equal(count('Notifications').textContent, '99+');
  assert.equal(count('Notifications').title, '127 unread items');
  assert.equal(count('Chat').textContent, '99+');
  assert.equal(count('design').textContent, '99+');
  assert.ok(!count('design').classList.contains('text-white'), 'a busy channel stays quiet');
  assert.equal(count(dm!.name).textContent, '5');
  assert.ok(count(dm!.name).classList.contains('text-white'), 'a message to you alone has the highlight');
  assert.equal(count(general!.name), null);
});

test('the folded menu says its counts', async (t) => {
  const app = await open(t, { folded: true, unseen: 27, unread: [{ space_id: 'space-b', unread: 22 }] });
  await app.until('both', () => app.named('Chat, 22 unread') && [...app.document.querySelectorAll('aside a')].some((el: any) => el.getAttribute('aria-label') === 'Notifications, 27 unread'));
  assert.ok(app.named('Tasks'), 'nothing to say, no number');
});

/** Goes to `address`, as a link does, and waits until the page is there. */
const goTo = async (app: any, address: string) => {
  app.window.__deftRouter.push(address);
  await app.until(address, () => app.window.location.href === `${ORIGIN}${address}`);
  await settle();
};

test('activity resets the five-minute timer at most once a second and wakes the page immediately', async (t) => {
  const { window, until } = await open(t);
  let now = window.performance.now() + 1000;
  t.mock.method(window.performance, 'now', () => now);
  const start = window.setTimeout;
  const cancel = window.clearTimeout;
  const timers = new Map<number, { at: number; run: () => void }>();
  let starts = 0;
  window.setTimeout = (run: () => void, delay: number, ...args: unknown[]) => {
    if (delay !== 300_000) return start.call(window, run, delay, ...args);
    const id = -(++starts);
    timers.set(id, { at: now + delay, run });
    return id;
  };
  window.clearTimeout = (id: number) => {
    if (!timers.delete(id)) cancel.call(window, id);
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, timer] of timers) if (timer.at <= now) {
      timers.delete(id);
      timer.run();
    }
  };
  const move = () => window.dispatchEvent(new window.MouseEvent('mousemove'));
  const signals = () => Array.from<string>(window.__deftEmitted()).filter((event) => event.startsWith('presence:'));
  for (let i = 0; i < 200; i++) { move(); advance(5); }
  assert.equal(starts, 1);
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'a' }));
  assert.equal(starts, 2);
  advance(1000);
  window.dispatchEvent(new window.MouseEvent('click'));
  assert.equal(starts, 3);
  assert.equal(timers.size, 1);
  advance(299_999);
  assert.deepEqual(signals(), []);
  advance(1);
  assert.deepEqual(signals(), ['presence:idle']);
  move();
  assert.deepEqual(signals(), ['presence:idle', 'presence:active']);
  move();
  assert.equal(starts, 4);
  assert.deepEqual(signals(), ['presence:idle', 'presence:active']);
  window.localStorage.removeItem('deft-access-token');
  window.__deftSignOut();
  await until('signing out clears the timer', () => timers.size === 0);
  advance(1000);
  move();
  assert.equal(starts, 4);
});

test('page changes leave the listeners up: none is added, dropped or put back', async (t) => {
  const app = await open(t);
  // A page that goes before its fade ends cancels it, which this page without a browser reports as an error.
  app.window.Element.prototype.animate = () => ({ cancel() {}, finished: Promise.resolve(), addEventListener() {}, removeEventListener() {} });
  await settle();
  const socket = app.window.__deftSocket;
  const changed: string[] = [];
  for (const [target, names] of [[socket, ['on', 'off']], [app.window, ['addEventListener', 'removeEventListener']]] as const) {
    for (const name of names) {
      const real = target[name];
      target[name] = function (this: unknown, event: string, ...rest: unknown[]) { changed.push(`${name} ${event}`); return real.call(this, event, ...rest); };
    }
  }
  // Someone else's listener for the same event is not the frame's to take down.
  let heard = 0;
  socket.on('user:status_changed', () => { heard += 1; });
  changed.length = 0;
  for (let i = 0; i < 20; i += 1) await goTo(app, ['/tasks', '/chat?space=space-a', '/calendar', '/chat?space=space-a'][i % 4]!);
  const own = ['presence:init', 'presence:update', 'notification:new', 'message:new', 'user:status_changed', 'mousemove', 'keydown', 'click'];
  assert.deepEqual(changed.filter((entry) => own.includes(entry.split(' ')[1]!)), []);
  app.window.__deftDeliver('user:status_changed', { user_id: 'u-priya', status_emoji: '🌙', status_text: 'Do Not Disturb' });
  await app.until('the sign', () => app.moons() === 1);
  assert.equal(heard, 1);
});

test('a page change gives the connection the sign-in as it is now', async (t) => {
  const app = await open(t);
  app.window.localStorage.setItem('deft-access-token', 'renewed-token');
  await goTo(app, '/tasks');
  assert.equal(app.window.__deftSocketToken, 'renewed-token');
});

/** What the menu says is unread in all chats. */
const unreadTotal = (app: any) => Number(/^Chat, (\d+) unread$/.exec([...app.document.querySelectorAll('aside a')].map((el: any) => el.getAttribute('aria-label') ?? '').find((label) => label.startsWith('Chat')) ?? '')?.[1]
  ?? ([...app.aside().querySelectorAll('.deft-nav-row')].find((el: any) => [...el.querySelectorAll('span')].some((part: any) => part.textContent === 'Chat')) as any)?.querySelector('.deft-count')?.textContent ?? 0);

test('unread counts follow the page: in the open chat, out of it, and as the page changes', async (t) => {
  const app = await open(t);
  await settle();
  // The page reads the rooms again a second after a message close to an answer. The stand-in has nothing unread, so it does not answer.
  app.window.__deftTestData.hold = { '/api/spaces': new Promise(() => {}) };
  let id = 0;
  const arrives = (space_id = 'space-a') => app.window.__deftDeliver('message:new', { id: `m-${id += 1}`, space_id, user_id: 'u-1' });
  const says = async (count: number, why: string) => { await settle(); assert.equal(unreadTotal(app), count, why); };
  arrives();
  await says(0, 'the open chat is being read');
  arrives('space-b');
  await says(1, 'another chat is not');
  await goTo(app, '/tasks');
  arrives();
  await says(2, 'nor is the last chat, from another page');
  await goTo(app, '/calendar');
  arrives();
  await says(3, 'also after a second page');
  await goTo(app, '/chat?space=space-a');
  arrives();
  await says(3, 'back in it, it is read');

  // A message in the very moment the address changes, before the screen has followed.
  const push = app.window.history.pushState;
  app.window.history.pushState = function (this: unknown, ...args: unknown[]) { push.apply(this, args); arrives(); };
  await goTo(app, '/tasks');
  await says(4, 'the chat was just left');
  await goTo(app, '/chat?space=space-a');
  await says(5, 'the address says chat, the page is still Tasks: no chat is shown yet');
  app.window.history.pushState = push;
  arrives();
  await says(5, 'the chat is there and open: it is read');
});

test('a message that lands while the chat is still being made ready is counted: the last page is on screen', async (t) => {
  const app = await open(t);
  await goTo(app, '/tasks');
  let ready = () => {};
  const waits = new app.window.Promise((resolve: () => void) => { ready = resolve; });
  app.window.history.pushState(null, '', '/chat?space=space-a');
  app.window.__deftNextPage(waits);
  await settle();
  app.window.__deftDeliver('message:new', { id: 'm-early', space_id: 'space-a', user_id: 'u-1' });
  await app.until('the count', () => unreadTotal(app) === 1);
  ready();
  await settle();
  app.window.__deftDeliver('message:new', { id: 'm-read', space_id: 'space-a', user_id: 'u-1' });
  await settle();
  assert.equal(unreadTotal(app), 1, 'the chat is there and open: it is read');
});

for (const [event, payload] of [['space:access_lost', { space_id: 'space-b' }], ['space:deleted', { id: 'space-b' }]] as const) test(`${event}: the kept messages of a room that is not open are forgotten`, async (t) => {
  const { window } = await open(t);
  await settle();
  window.__deftKeep('space-a');
  window.__deftKeep('space-b');
  assert.equal(window.__deftKept('space-b'), 1);
  // The list still names it, so only the event can say so.
  window.__deftTestData.hold = { '/api/spaces': new Promise(() => {}) };
  window.__deftDeliver(event, payload);
  assert.equal(window.__deftKept('space-b'), 0);
  assert.equal(window.__deftKept('space-a'), 1, 'only that one');
});

for (const [what, answer, notice] of [
  ['who was just made a guest gets the no-access notice', 403, 'space-a'],
  ['who only left it may go on reading it', 0, null],
  ['with a server that cannot say, the page stays as it is', 500, null],
] as const) test(`the public room on screen is lost: ${what}`, async (t) => {
  const { window, until } = await open(t, { user: { role: 'member' }, fail: answer ? { '/api/spaces/space-a': answer } : {} });
  await settle();
  window.__deftTestData.spaces = SPACES.filter((space) => space.id !== 'space-a');
  window.__deftDeliver('space:access_lost', { space_id: 'space-a' });
  if (notice) await until('the notice', () => window.__deftNoAccessNotice === notice);
  await settle();
  assert.equal(window.__deftNoAccessNotice ?? null, notice);
  assert.equal(new URLSearchParams(window.location.search).get('space'), notice ? null : 'space-a', 'and the address');
});

test('a list of rooms without a room forgets its kept messages, when nothing else said it was lost', async (t) => {
  const { window, until } = await open(t);
  await settle();
  window.__deftKeep('space-a');
  window.__deftKeep('space-b');
  window.__deftTestData.spaces = SPACES.filter((space) => space.id !== 'space-b');
  // The list is read again for a room someone added this person to.
  window.__deftDeliver('space:member_joined', { space_id: 'space-a', user_id: 'u-priya' });
  await until('the room forgotten', () => window.__deftKept('space-b') === 0);
  assert.equal(window.__deftKept('space-a'), 1);
});

/** Formats an ISO expiry in `zone` the same way the user menu header should display it. */
const expectedUntilInZone = (iso: string, zone: string, now: Date = new Date()) => {
  const dateKey = (d: Date) => {
    const parts = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: zone }).formatToParts(d);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
    return `${get('year')}-${get('month')}-${get('day')}`;
  };
  const end = new Date(iso);
  const todayKey = dateKey(now);
  const tomorrow = new Date(todayKey);
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  const tomorrowKey = tomorrow.toISOString().slice(0, 10);
  const clock = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: zone })
    .format(end).replace(/:00(?=\s)/, '').replace(/\s+/g, ' ');
  const endKey = dateKey(end);
  if (endKey === todayKey) return `Until ${clock}`;
  if (endKey === tomorrowKey) return `Until tomorrow at ${clock}`;
  const full = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: zone })
    .format(end).replace(/:00(?=\s)/, '').replace(/\s+/g, ' ');
  return `Until ${full}`;
};

const findDndDialog = (document: any) => [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')]
  .find((el: any) => el.querySelector('h2')?.textContent?.trim() === 'Do Not Disturb') as any;

const statusPatchCalls = (window: any) =>
  (window.__deftApiCalls ?? []).filter((call: { method: string; path: string }) => call.method === 'PATCH' && call.path === '/api/users/status');

test('Pause for… saves timed Do Not Disturb, shows Until time with a single moon and Clear, replaces cleanly, and clears on Disable/Clear', async (t) => {
  const app = await open(t, { user: { timezone: 'Europe/Paris', status_emoji: '🍜', status_text: 'Lunch' } });
  const dialog = () => findDndDialog(app.document);
  const userMenuPanel = () => app.menuItem('Log out')?.closest('[data-overlay]') as any;

  await app.userMenu();
  const labels = [...app.document.querySelectorAll('[role="menuitem"]')].map((el: any) => el.textContent.trim());
  assert.equal(labels.indexOf('Pause for\u2026'), labels.indexOf('Do Not Disturb') + 1, 'Pause for… sits directly below Do Not Disturb');

  app.click(app.menuItem('Pause for\u2026'));
  await app.until('the timed DND dialog opens', dialog);
  assert.equal(dialog().querySelector('h2')?.textContent.trim(), 'Do Not Disturb');
  assert.ok(dialog().textContent.includes('Replaces your current status'));
  assert.ok(app.named('Close', dialog()), 'dialog has a Close button');
  for (const label of ['30 minutes', '1 hour', '3 hours', 'Until tomorrow at 9 AM']) {
    assert.ok(app.named(label, dialog()), `dialog offers "${label}"`);
  }

  // Choose 1 hour -> single PATCH /api/users/status, closes on success, replaces prior status.
  const beforeOneHour = Date.now();
  app.click(app.named('1 hour', dialog()));
  await app.until('dialog closes after saving 1 hour', () => !dialog());
  assert.equal(statusPatchCalls(app.window).length, 1, 'saves once');
  const firstPatch = { ...app.window.__deftLastPatch } as { emoji: string; text: string; expires_at: string };
  assert.equal(firstPatch.emoji, '🌙');
  assert.equal(firstPatch.text, 'Do Not Disturb');
  assert.equal(new Date(firstPatch.expires_at).toISOString(), firstPatch.expires_at);
  const firstMins = (Date.parse(firstPatch.expires_at) - beforeOneHour) / 60_000;
  assert.ok(firstMins >= 59.5 && firstMins <= 60.5, `1 hour delta: ${firstMins}`);

  assert.equal(app.moons(), 1, 'one moon in sidebar');
  assert.equal(app.aside().textContent.split('Do Not Disturb').length - 1, 1, 'Do Not Disturb shown once in sidebar');
  assert.ok(!app.aside().textContent.includes('🌙'), 'no duplicate emoji moon in sidebar');
  assert.ok(!app.aside().textContent.includes('🍜'), 'prior status replaced');
  assert.equal(app.document.querySelectorAll('main [data-dnd-sign]').length, 1, 'one moon in phone header');

  await app.userMenu();
  const menuAfterFirst = userMenuPanel();
  assert.equal((menuAfterFirst.textContent.match(/🌙/g) ?? []).length, 1, 'single moon in menu header');
  assert.ok(menuAfterFirst.textContent.includes('Do Not Disturb'));
  assert.ok(menuAfterFirst.textContent.includes(expectedUntilInZone(firstPatch.expires_at, 'Europe/Paris')));
  assert.ok(app.named('Clear', menuAfterFirst));
  assert.ok(app.menuItem('Disable Do Not Disturb'));

  // Replace with 30 minutes cleanly.
  app.click(app.menuItem('Pause for\u2026'));
  await app.until('dialog reopens', dialog);
  const beforeThirty = Date.now();
  app.click(app.named('30 minutes', dialog()));
  await app.until('dialog closes after saving 30 minutes', () => !dialog());
  assert.equal(statusPatchCalls(app.window).length, 2, 'one PATCH for replacement');
  const secondPatch = { ...app.window.__deftLastPatch } as { emoji: string; text: string; expires_at: string };
  assert.deepEqual([secondPatch.emoji, secondPatch.text], ['🌙', 'Do Not Disturb']);
  const thirtyMins = (Date.parse(secondPatch.expires_at) - beforeThirty) / 60_000;
  assert.ok(thirtyMins >= 29.5 && thirtyMins <= 30.5, `30 minutes delta: ${thirtyMins}`);
  assert.notEqual(secondPatch.expires_at, firstPatch.expires_at);

  await app.userMenu();
  const menuAfterSecond = userMenuPanel();
  assert.equal((menuAfterSecond.textContent.match(/🌙/g) ?? []).length, 1);
  assert.ok(menuAfterSecond.textContent.includes(expectedUntilInZone(secondPatch.expires_at, 'Europe/Paris')));

  // Replace with Until tomorrow at 9 AM in profile timezone (Europe/Paris).
  app.click(app.menuItem('Pause for\u2026'));
  await app.until('dialog reopens for tomorrow 9 AM', dialog);
  app.click(app.named('Until tomorrow at 9 AM', dialog()));
  await app.until('dialog closes after saving tomorrow 9 AM', () => !dialog());
  assert.equal(statusPatchCalls(app.window).length, 3);
  const thirdPatch = { ...app.window.__deftLastPatch } as { emoji: string; text: string; expires_at: string };
  assert.deepEqual([thirdPatch.emoji, thirdPatch.text], ['🌙', 'Do Not Disturb']);
  const parisParts = new Intl.DateTimeFormat('en-US', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Europe/Paris',
  }).formatToParts(new Date(thirdPatch.expires_at));
  const part = (type: string) => parisParts.find((p) => p.type === type)?.value;
  assert.deepEqual([part('hour'), part('minute')], ['09', '00'], 'tomorrow 9 AM resolved in Europe/Paris');

  await app.userMenu();
  const menuAfterThird = userMenuPanel();
  assert.ok(menuAfterThird.textContent.includes('Until tomorrow at 9 AM'));
  assert.equal((menuAfterThird.textContent.match(/🌙/g) ?? []).length, 1);

  // Early Disable Do Not Disturb restores normal state.
  app.click(app.menuItem('Disable Do Not Disturb'));
  await app.until('DND turns off early via Disable', () => app.moons() === 0 && !app.menuItem('Log out'));
  await settle();
  assert.ok(app.aside().textContent.includes('Online'));
  assert.equal(app.document.querySelectorAll('[data-dnd-sign]').length, 0);
  await app.userMenu();
  assert.ok(app.menuItem('Do Not Disturb'));
  assert.ok(!app.named('Clear'));

  // Re-enable timed DND, then end early via Clear.
  app.click(app.menuItem('Pause for\u2026'));
  await app.until('dialog opens again', dialog);
  app.click(app.named('30 minutes', dialog()));
  await app.until('dialog closes', () => !dialog());
  assert.equal(app.moons(), 1);
  await app.userMenu();
  app.click(app.named('Clear'));
  await app.until('Clear restores Online state', () => app.moons() === 0 && !app.menuItem('Log out'));
  await settle();
  assert.ok(app.aside().textContent.includes('Online'));
  await app.userMenu();
  assert.ok(app.menuItem('Do Not Disturb'));
  assert.ok(!app.named('Clear'));
});

test('timed Do Not Disturb drops :00 on whole hours in profile time and guards duplicate clicks while saving', async (t) => {
  const onTheHour = new Date(Math.ceil((Date.now() + 60 * 60_000) / 3_600_000) * 3_600_000).toISOString();
  const app = await open(t, {
    user: { timezone: 'Europe/Paris', status_emoji: '🌙', status_text: 'Do Not Disturb', status_expires_at: onTheHour },
  });
  await app.userMenu();
  const menu = app.menuItem('Log out').closest('[data-overlay]') as any;
  const expected = expectedUntilInZone(onTheHour, 'Europe/Paris');
  assert.match(expected, /^Until (?:tomorrow at )?\d{1,2} [AP]M$/);
  assert.ok(menu.textContent.includes(expected), `menu header shows "${expected}"`);

  // Hold PATCH /api/users/status to verify a second click while in-flight sends no duplicate request.
  let finish = () => {};
  app.data.hold = { '/api/users/status': new Promise<void>((resolve) => { finish = resolve; }) };
  app.click(app.menuItem('Pause for\u2026'));
  const dialog = () => findDndDialog(app.document);
  await app.until('dialog opens', dialog);
  app.click(app.named('1 hour', dialog()));
  app.click(app.named('3 hours', dialog()));
  await app.until('first save is in flight', () => !app.data.hold['/api/users/status']);
  assert.equal(statusPatchCalls(app.window).length, 1, 'second click ignored while saving');
  finish();
  await app.until('dialog closes once save resolves', () => !dialog());
  assert.equal(statusPatchCalls(app.window).length, 1);
});

for (const [label, failure, expectedMessage] of [
  ['paused (503 PAUSED)', { status: 503, body: { error: 'Workspace paused', code: 'PAUSED' } }, 'Nothing was changed: this workspace is paused. See the notice at the top of the page.'],
  ['offline (network error)', 'network-error', 'Do Not Disturb could not be turned on. Try again.'],
  ['server failure (500)', { status: 500, body: { error: 'No', code: 'NO' } }, 'Do Not Disturb could not be turned on. Try again.'],
] as const) {
  test(`Pause for… keeps the dialog open with choice and inline retry on ${label}`, async (t) => {
    let shouldFail = true;
    const app = await open(t, {
      before(window) {
        const base = window.__deftApiOverride;
        window.__deftApiOverride = (method: string, bare: string, full: string) => {
          if (shouldFail && method === 'PATCH' && bare === '/api/users/status') return failure;
          return base(method, bare, full);
        };
      },
    });
    const dialog = () => findDndDialog(app.document);
    const RealDate: any = app.window.Date;
    let offsetMs = 0;
    const shiftedDate: any = new Proxy(RealDate, {
      construct(target, args, newTarget) {
        return Reflect.construct(target, args.length === 0 ? [RealDate.now() + offsetMs] : args, newTarget === shiftedDate ? target : newTarget);
      },
      apply(target, thisArg, args) {
        return args.length === 0 ? new RealDate(RealDate.now() + offsetMs).toString() : Reflect.apply(target, thisArg, args);
      },
      get(target, prop, receiver) {
        if (prop === 'now') return () => RealDate.now() + offsetMs;
        return Reflect.get(target, prop, receiver);
      },
    });
    app.window.Date = shiftedDate;
    try {
      await app.userMenu();
      app.click(app.menuItem('Pause for\u2026'));
      await app.until('dialog opens', dialog);
      app.click(app.named('1 hour', dialog()));
      await app.until('inline error appears', () => dialog()?.querySelector('[role="alert"]')?.textContent === expectedMessage);
      await settle();

      const firstAttempt = { ...app.window.__deftLastPatch } as { emoji: string; text: string; expires_at: string };
      assert.ok(dialog(), 'dialog stays open on failure');
      assert.equal(statusPatchCalls(app.window).length, 1, 'no automatic retry of failed write');
      assert.equal(app.named('1 hour', dialog()).getAttribute('data-selected'), 'true', 'chosen duration stays selected');
      assert.equal(app.moons(), 0, 'status stays unchanged on failure');
      assert.ok(app.aside().textContent.includes('Online'));
      const retryBtn = app.named('Try again', dialog());
      assert.ok(retryBtn, 'inline Try again button is shown');

      // Advance clock by +2 minutes before retrying to verify retry computes a fresh expiry ISO.
      offsetMs = 2 * 60_000;
      shouldFail = false;
      const beforeRetry = app.window.Date.now();
      app.click(retryBtn);
      await app.until('dialog closes after retry succeeds', () => !dialog());
      assert.equal(statusPatchCalls(app.window).length, 2, 'retry sends one new PATCH');
      const retried = { ...app.window.__deftLastPatch } as { emoji: string; text: string; expires_at: string };
      assert.deepEqual([retried.emoji, retried.text], ['🌙', 'Do Not Disturb']);
      const advanceMs = Date.parse(retried.expires_at) - Date.parse(firstAttempt.expires_at);
      assert.ok(advanceMs >= 115_000 && advanceMs <= 135_000, `retry recomputed fresh expiry (+${advanceMs} ms)`);
      const mins = (Date.parse(retried.expires_at) - beforeRetry) / 60_000;
      assert.ok(mins >= 59.5 && mins <= 60.5, `retried 1 hour delta: ${mins}`);
      assert.equal(app.moons(), 1);
    } finally {
      app.window.Date = RealDate;
    }
  });
}

test('an unsupported profile timezone falls back cleanly without throwing or locking the timed DND picker', async (t) => {
  const futureIso = new Date(Date.now() + 60 * 60_000).toISOString();
  const app = await open(t, {
    user: { timezone: 'Invalid/Timezone', status_emoji: '🌙', status_text: 'Do Not Disturb', status_expires_at: futureIso },
  });
  const dialog = () => findDndDialog(app.document);
  await app.userMenu();
  const menu = app.menuItem('Log out').closest('[data-overlay]') as any;
  assert.ok(menu.textContent.includes('Until '), 'menu header still formats Until time via safe fallback zone');

  app.click(app.menuItem('Pause for\u2026'));
  await app.until('dialog opens with unsupported timezone', dialog);
  app.click(app.named('Until tomorrow at 9 AM', dialog()));
  await app.until('dialog closes after saving with fallback timezone', () => !dialog());
  assert.equal(statusPatchCalls(app.window).length, 1);
  const saved = { ...app.window.__deftLastPatch } as { emoji: string; text: string; expires_at: string };
  assert.deepEqual([saved.emoji, saved.text], ['🌙', 'Do Not Disturb']);
  assert.equal(new Date(saved.expires_at).toISOString(), saved.expires_at);

  // Picker remains unlocked for subsequent selections.
  await app.userMenu();
  app.click(app.menuItem('Pause for\u2026'));
  await app.until('dialog reopens unlocked', dialog);
  app.click(app.named('30 minutes', dialog()));
  await app.until('second selection succeeds', () => !dialog());
  assert.equal(statusPatchCalls(app.window).length, 2);
});

test('on a phone, Pause for… opens from the sidebar menu and shows the single header moon on success', async (t) => {
  const app = await open(t, { width: 390 });
  const dialog = () => findDndDialog(app.document);
  app.click(app.named('Open navigation'));
  await app.until('navigation drawer opens', () => app.document.querySelector('aside[aria-modal="true"]'));
  await app.userMenu();
  app.click(app.menuItem('Pause for\u2026'));
  await app.until('timed DND dialog opens on phone', dialog);
  app.click(app.named('1 hour', dialog()));
  await app.until('dialog closes', () => !dialog());
  assert.equal(app.document.querySelectorAll('main [data-dnd-sign]').length, 1, 'single phone header moon');
});

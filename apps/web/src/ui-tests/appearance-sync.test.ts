// Saving a person's look: what a choice sends, what a failed one does, what /me brings, and what the end of a session
// clears. Two tabs: appearance-tabs.test.ts.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { act, createElement, type ReactElement } from 'react';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import type { Appearance } from '@deft/shared';
import { openPage } from './appearance-dom';
import { lookServer, router, settled, token } from './appearance-server';
import SettingsPage from '@/app/(app)/settings/page';
import { ThemeProvider, useTheme } from '@/components/theme-provider';
import { api } from '@/lib/api';
import { AuthContext, AuthProvider, useAuth } from '@/lib/auth-context';
import {
  adoptAppearanceFor, appearanceStatus, keepTried, resetAppearanceSyncForTest, retryAppearance, saveAppearance, tryHighlight,
} from '@/lib/appearance-sync';
import { keptForm } from '@/lib/custom-highlight';
import { clearSessionLocalData } from '@/lib/session-local-data';

function setup(t: TestContext) {
  const page = openPage({ dark: true });
  const back = lookServer();
  const realFetch = globalThis.fetch;
  globalThis.fetch = back.fetch as typeof fetch;
  resetAppearanceSyncForTest();
  const roots: { unmount(): void }[] = [];
  t.after(async () => {
    await act(async () => { for (const root of roots) root.unmount(); });
    clearSessionLocalData();
    resetAppearanceSyncForTest();
    globalThis.fetch = realFetch;
    page.close();
  });
  /** What `/me` would bring now. */
  const me = async (user: string) => {
    adoptAppearanceFor(user, back.rows.get(user) ?? null);
    await settled();
  };
  const signIn = async (user: string) => { api.setTokens(token(user), token(user)); await me(user); };
  const save = async (change: Partial<Appearance>) => { saveAppearance(change); await settled(); };
  /** The page is loaded again: what was in memory goes, what is in storage stays. */
  const reload = async (user: string) => { resetAppearanceSyncForTest(); await me(user); };
  const online = async () => { page.window.dispatchEvent(new page.window.Event('online')); await settled(); };
  const run = (fn: () => unknown) => act(async () => { await fn(); await settled(); });
  const mount = async (tree: ReactElement) => {
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(page.window.document.body.appendChild(page.window.document.createElement('div')));
    roots.push(root);
    await run(() => root.render(createElement(AppRouterContext.Provider, { value: router },
      createElement(PathnameContext.Provider, { value: '/dashboard' }, tree))));
  };
  /** The signed-in app, as `user`. */
  const signedInApp = async (user: string) => {
    api.setTokens(token(user), token(user));
    const seen = { auth: null as unknown as ReturnType<typeof useAuth> };
    const Probe = () => { seen.auth = useAuth(); return null; };
    await mount(createElement(AuthProvider, null, createElement(Probe)));
    return () => seen.auth;
  };
  const accent = () => page.attribute('data-accent') ?? 'violet';
  const entry = () => JSON.parse(page.stored('deft-appearance') ?? 'null');
  const bodies = () => back.requests.map((r) => r.body);
  return { page, back, me, signIn, save, reload, online, run, mount, signedInApp, accent, entry, bodies };
}

test('a choice shows at once and sends what the screen shows, leaving out what was never chosen', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  await f.save({ accent: 'moss' });
  f.back.elsewhere('a', { mode: 'dark' });
  await f.save({ mode: 'light' });
  assert.deepEqual(f.bodies(), [{ accent: 'moss' }, { mode: 'light', accent: 'moss' }], 'no if_rev: the last save wins');
  assert.equal(f.page.classes(), 'light');
  assert.equal(appearanceStatus(), 'saved');
  assert.deepEqual(f.entry(), { userId: 'a', rev: 3, mode: 'light', accent: 'moss', unsaved: false });
});

test('a choice on a page whose person is no longer the one signed in changes nothing', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  await f.save({ accent: 'moss' });
  const before = f.entry();
  f.page.window.localStorage.setItem('deft-access-token', token('b'));
  await f.save({ mode: 'light', accent: 'plum' });
  assert.equal(f.accent(), 'moss');
  assert.equal(f.page.stored('deft-accent'), 'moss');
  assert.equal(f.page.stored('deft-theme'), null);
  assert.deepEqual(f.entry(), before);
  assert.equal(f.back.requests.length, 1);
});

test('one request at a time: a choice made meanwhile goes after it, and the answer does not change the screen', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['hang'];
  saveAppearance({ accent: 'moss' });
  saveAppearance({ accent: 'blue' });
  saveAppearance({ mode: 'light' });
  await settled();
  assert.equal(f.back.requests.length, 1);
  await f.me('a');
  assert.equal(f.accent(), 'blue', 'what is on its way is not undone');
  f.back.release();
  await settled();
  assert.deepEqual(f.bodies(), [{ accent: 'moss' }, { mode: 'light', accent: 'blue' }]);
  assert.equal(f.accent(), 'blue');
  assert.equal(f.page.classes(), 'light');
  assert.equal(appearanceStatus(), 'saved');
  assert.equal(f.entry().unsaved, false);
});

test('a save that fails for any reason stays unsaved, and nothing tries again by itself', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  for (const [behaviour, status] of [['offline', 'unsaved'], ['missing', 'unsaved'], ['paused', 'paused']] as const) {
    f.back.state.next = [behaviour];
    const before = f.back.requests.length;
    await f.save({ accent: 'moss' });
    assert.equal(appearanceStatus(), status, behaviour);
    assert.equal(f.back.requests.length, before + 1, behaviour);
    assert.equal(f.entry().unsaved, 'retry', behaviour);
    assert.equal(f.accent(), 'moss');
  }
});

for (const later of ['"Try now"', 'back online', 'the next /me'] as const) {
  test(`an unsaved choice goes again with the count it was made on (${later})`, async (t) => {
    const f = setup(t);
    await f.signIn('a');
    f.back.state.next = ['offline'];
    await f.save({ accent: 'moss' });
    if (later === '"Try now"') { retryAppearance(); await settled(); }
    else if (later === 'back online') await f.online();
    else await f.reload('a');
    assert.deepEqual(f.bodies().slice(1), [{ accent: 'moss', if_rev: 0 }]);
    assert.equal(f.back.look('a').accent, 'moss');
    assert.equal(appearanceStatus(), 'saved');
    assert.equal(f.entry().unsaved, false);
  });
}

test('a later try that finds a newer choice on the account takes the account\'s look', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['offline', 'offline'];
  await f.save({ accent: 'moss' });
  f.back.elsewhere('a', { mode: 'light' });
  retryAppearance();
  await settled();
  assert.equal(appearanceStatus(), 'unsaved', 'still unreachable: nothing changes');
  retryAppearance();
  await settled();
  assert.equal(f.page.classes(), 'light');
  assert.equal(f.accent(), 'violet', 'no colour on the account: the standard one, not the dropped one');
  assert.equal(f.page.stored('deft-accent'), null);
  assert.equal(appearanceStatus(), 'idle');
  assert.deepEqual(f.entry(), { userId: 'a', rev: 1, mode: 'light', accent: null, unsaved: false });
  await f.online();
  assert.equal(f.back.requests.length, 3, 'nothing is left to send');
});

test('a reload while the first of two choices is out still ends on the second', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['slow'];
  saveAppearance({ accent: 'moss' });
  saveAppearance({ accent: 'blue' });
  await settled();
  await f.reload('a');
  f.back.release();
  await settled();
  assert.deepEqual(f.bodies(), [{ accent: 'moss' }, { accent: 'blue' }]);
  assert.equal(f.back.look('a').accent, 'blue');
  assert.equal(f.accent(), 'blue');
});

test('two choices made while a later try waits to be refused are not thrown away with it', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['offline', 'hang'];
  await f.save({ accent: 'moss' });
  f.back.elsewhere('a', { accent: 'plum' });
  retryAppearance();
  saveAppearance({ accent: 'blue' });
  saveAppearance({ accent: 'moss' });
  await settled();
  f.back.release();
  await settled();
  assert.deepEqual(f.bodies().slice(1), [{ accent: 'moss', if_rev: 0 }, { accent: 'moss' }]);
  assert.equal(f.back.look('a').accent, 'moss');
  assert.equal(f.accent(), 'moss');
});

test('picking a colour does not fix the mode the last person left in the browser', async (t) => {
  const f = setup(t);
  f.page.window.localStorage.setItem('deft-theme', 'dark');
  await f.signIn('b');
  await f.save({ accent: 'teal' });
  assert.deepEqual(f.bodies(), [{ accent: 'teal' }]);
  await f.save({ mode: 'light' });
  await f.save({ accent: 'plum' });
  assert.deepEqual(f.bodies()[2], { mode: 'light', accent: 'plum' }, 'their own mode goes along');
});

for (const when of ['on first load', 'while signed in'] as const) {
  test(`an expired session ${when} ends with no user and no loading`, async (t) => {
    const f = setup(t);
    f.back.state.expired = when === 'on first load';
    const auth = await f.signedInApp('a');
    if (when === 'while signed in') {
      f.back.state.expired = true;
      await f.run(() => auth().refreshUser());
    }
    assert.equal(auth().user, null);
    assert.equal(auth().loading, false);
  });
}

test('a late profile answer of the person before is ignored', async (t) => {
  const f = setup(t);
  f.back.rows.set('b', { mode: null, accent: 'blue', rev: 1 });
  const auth = await f.signedInApp('b');
  const profile = { id: 'a', appearance: { mode: 'light', accent: 'moss', rev: 9 } };
  await f.run(() => auth().replaceUser(profile as unknown as Parameters<ReturnType<typeof useAuth>['replaceUser']>[0]));
  assert.equal(auth().user?.id, 'b');
  assert.equal(f.accent(), 'blue');
});

test('/me for someone new here: their look or the standard one, and only a colour nobody owns stays', async (t) => {
  const f = setup(t);
  f.page.window.localStorage.setItem('deft-accent', 'moss');
  f.page.html.setAttribute('data-accent', 'moss');
  await f.signIn('a');
  assert.equal(f.accent(), 'moss', 'no entry: the browser\'s own choice');
  assert.deepEqual(f.back.requests, []);
  assert.deepEqual(f.entry(), { userId: 'a', rev: 0, mode: null, accent: null, unsaved: false });

  await f.reload('b');
  assert.equal(f.accent(), 'violet', 'a\'s colour does not go to b');
  assert.equal(f.page.stored('deft-accent'), null);

  f.back.rows.set('c', { mode: 'light', accent: 'blue', rev: 4 });
  await f.signIn('c');
  assert.equal(f.page.classes(), 'light');
  assert.equal(f.page.stored('deft-theme'), 'light');
  assert.equal(f.accent(), 'blue');
  assert.deepEqual(f.entry(), { userId: 'c', rev: 4, mode: 'light', accent: 'blue', unsaved: false });
});

test('/me for the same person: the account\'s look, unless the answer is older than what is kept', async (t) => {
  const f = setup(t);
  f.back.rows.set('a', { mode: 'dark', accent: 'blue', rev: 3 });
  await f.signIn('a');
  adoptAppearanceFor('a', { mode: 'light', accent: 'moss', rev: 2 });
  adoptAppearanceFor('a', undefined);
  assert.equal(f.accent(), 'blue');
  assert.equal(f.page.classes(), 'dark');
  f.back.elsewhere('a', { mode: 'light', accent: 'moss' });
  await f.me('a');
  assert.equal(f.accent(), 'moss');
  assert.equal(f.page.classes(), 'light');
  assert.equal(f.entry().rev, 4);
});

test('the end of a session clears that person\'s entry and colour, and keeps the mode', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  await f.save({ mode: 'light' });
  f.back.state.next = ['offline'];
  await f.save({ accent: 'plum' });
  api.clearTokens();
  assert.equal(f.accent(), 'violet');
  assert.equal(f.page.stored('deft-accent'), null);
  assert.equal(f.entry(), null);
  assert.equal(f.page.stored('deft-theme'), 'light');
  assert.equal(appearanceStatus(), 'idle');
  await f.signIn('b');
  retryAppearance();
  await settled();
  assert.deepEqual(f.back.requests.map((r) => r.user), ['a', 'a']);
  assert.equal(f.accent(), 'violet');
});

test('a tab never clears another person\'s look, and one with nobody signed in clears nothing shared', async (t) => {
  const f = setup(t);
  const theirs = JSON.stringify({ userId: 'b', rev: 1, mode: null, accent: 'moss', unsaved: 'retry' });
  const other = () => {
    f.page.window.localStorage.setItem('deft-appearance', theirs);
    f.page.window.localStorage.setItem('deft-accent', 'moss');
  };
  other();
  clearSessionLocalData();
  assert.equal(f.page.stored('deft-appearance'), theirs);
  assert.equal(f.page.stored('deft-accent'), 'moss');

  await f.signIn('a');
  other();
  api.clearTokens();
  assert.equal(f.page.stored('deft-appearance'), theirs);
  assert.equal(f.page.stored('deft-accent'), 'moss');
});

test('a late answer for someone who has left changes nothing, and their next choice is not sent', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['hang'];
  saveAppearance({ accent: 'moss' });
  saveAppearance({ mode: 'light' });
  await settled();
  api.clearTokens();
  await f.signIn('b');
  f.back.release();
  await settled();
  assert.equal(f.back.requests.length, 1);
  assert.equal(f.accent(), 'violet');
  assert.equal(f.entry().userId, 'b');
  assert.equal(appearanceStatus(), 'idle');
});

test('the light and dark switch saves when signed in, and the Dark button leaves "match my device"', async (t) => {
  const f = setup(t);
  let toggle = () => {};
  const Probe = () => { toggle = useTheme().toggleTheme; return null; };
  const value = { user: { id: 'a', role: 'member', name: 'A' }, org: { id: 'org', name: 'Org' } } as never;
  f.page.html.setAttribute('data-mode', 'system');
  f.page.html.setAttribute('class', 'dark');
  await f.mount(createElement(ThemeProvider, null, createElement(Probe),
    createElement(AuthContext.Provider, { value }, createElement(SettingsPage))));
  const buttons = [...f.page.window.document.querySelectorAll('button')] as any[];
  await f.run(() => buttons.find((button) => button.textContent.trim() === 'Dark').click());
  assert.equal(f.page.stored('deft-theme'), 'dark');
  assert.equal(f.page.attribute('data-mode'), 'dark');
  assert.deepEqual(f.back.requests, [], 'signed out: the browser only');

  await f.run(() => f.signIn('a'));
  await f.run(() => toggle());
  assert.deepEqual(f.back.requests, [{ user: 'a', body: { mode: 'light' } }]);
});

test('the signed-in app takes the account\'s look, and the next person does not get its colour', async (t) => {
  const f = setup(t);
  f.back.rows.set('a', { mode: 'light', accent: 'moss', rev: 1 });
  const auth = await f.signedInApp('a');
  assert.equal(f.accent(), 'moss');
  assert.equal(f.page.classes(), 'light');
  await f.run(() => auth().verifyTwoStep('b', { code: '123456' }));
  assert.equal(auth().user?.id, 'b');
  assert.equal(f.accent(), 'violet');
  assert.equal(f.page.stored('deft-accent'), null);
});

test('an identity reply that comes after signing out is not taken', async (t) => {
  const f = setup(t);
  const auth = await f.signedInApp('a');
  const before = auth().user;
  f.back.state.holdMe = true;
  await f.run(() => { void auth().refreshUser(); });
  // Another tab signed out, and its event has not reached this one yet.
  f.page.window.localStorage.removeItem('deft-access-token');
  f.page.window.localStorage.removeItem('deft-refresh-token');
  await f.run(() => f.back.release());
  assert.equal(auth().user, before);
});

test('every way a session ends goes through clearSessionLocalData', () => {
  const src = path.join(__dirname, '..');
  const callers = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .filter((file) => readFileSync(path.join(src, file), 'utf8').includes('clearAllChatDrafts('))
    .map((file) => file.replaceAll('\\', '/'))
    .sort();
  assert.deepEqual(callers, ['lib/chat-drafts.ts', 'lib/session-local-data.ts']);
});

/** The colours a pointer passes on its way across the picker. */
const PASSED = Array.from({ length: 60 }, (_, i) => `#DC4D${(16 + i).toString(16).toUpperCase()}` as const);

test('a colour being tried shows at once and is neither stored nor sent; letting go saves the last one, once', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  await f.save({ accent: 'moss' });
  for (const colour of PASSED) {
    tryHighlight(colour);
    assert.equal(f.accent(), colour);
  }
  await settled();
  assert.equal(f.page.stored('deft-accent'), 'moss');
  assert.equal(f.back.requests.length, 1);
  keepTried();
  keepTried();
  await settled();
  assert.deepEqual(f.bodies().slice(1), [{ accent: '#DC4D4B' }]);
  assert.equal(f.back.look('a').accent, '#DC4D4B');
  assert.equal(f.page.stored('deft-accent'), keptForm('#DC4D4B'));
  assert.equal(f.accent(), '#DC4D4B');
  assert.equal(appearanceStatus(), 'saved');
});

test('a pause saves the colour being tried, once', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  for (const colour of PASSED) tryHighlight(colour);
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.deepEqual(f.bodies(), [{ accent: '#DC4D4B' }]);
  keepTried();
  await settled();
  assert.equal(f.back.requests.length, 1, 'nothing is left to keep');
});

test('a tried colour that could not be saved behaves as any choice: it stays, and "Try now" sends it', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['offline'];
  tryHighlight('#DC4D21');
  keepTried();
  await settled();
  assert.equal(appearanceStatus(), 'unsaved');
  assert.equal(f.accent(), '#DC4D21');
  assert.deepEqual([f.entry().accent, f.entry().unsaved], ['#DC4D21', 'retry']);
  retryAppearance();
  await settled();
  assert.deepEqual(f.bodies(), [{ accent: '#DC4D21' }, { accent: '#DC4D21', if_rev: 0 }]);
  assert.equal(appearanceStatus(), 'saved');
});

test('a named colour chosen after trying one of one\'s own is the one that stays', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  tryHighlight('#DC4D21');
  await f.save({ accent: 'teal' });
  keepTried();
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.deepEqual(f.bodies(), [{ accent: 'teal' }]);
  assert.equal(f.accent(), 'teal');
});

test('/me that comes while a colour is being tried does not take it off the screen', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  await f.save({ accent: 'moss' });
  tryHighlight('#DC4D21');
  await f.me('a');
  assert.equal(f.accent(), '#DC4D21');
  keepTried();
  await settled();
  assert.equal(f.back.look('a').accent, '#DC4D21');
});

test('signing out drops the colour being tried: it is not kept, sent, or shown to the next person', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  await f.save({ accent: '#0A9F4C' });
  tryHighlight('#DC4D21');
  api.clearTokens();
  keepTried();
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(f.accent(), 'violet');
  assert.equal(f.page.stored('deft-accent'), null);
  assert.equal(f.page.html.getAttribute('style') || '', '', 'none of its values are left on the page');
  await f.signIn('b');
  assert.equal(f.accent(), 'violet');
  assert.deepEqual(f.back.requests.map((r) => r.user), ['a']);
});

test('a page whose person is no longer the one signed in tries nothing', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  await f.save({ accent: 'moss' });
  f.page.window.localStorage.setItem('deft-access-token', token('b'));
  tryHighlight('#DC4D21');
  keepTried();
  await settled();
  assert.equal(f.accent(), 'moss');
  assert.equal(f.page.stored('deft-accent'), 'moss');
  assert.equal(f.back.requests.length, 1);
});

test('the account\'s own colour is taken as any other; one an older or newer release wrote is not', async (t) => {
  const f = setup(t);
  f.back.rows.set('a', { mode: 'dark', accent: '#DC4D21', rev: 3 });
  await f.signIn('a');
  assert.equal(f.accent(), '#DC4D21');
  assert.equal(f.page.stored('deft-accent'), keptForm('#DC4D21'));
  f.back.elsewhere('a', { accent: '#dc4d21 or newer' as never });
  await f.me('a');
  assert.equal(f.accent(), '#DC4D21', 'an unknown answer leaves the browser\'s own choice');
});

// These leave storage refusing, so they run last.
test('with storage full, a later choice does not bring back the colour still stored', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  await f.save({ accent: 'blue' });
  f.page.fillStorage();
  await f.save({ accent: 'graphite' });
  await f.save({ mode: 'dark' });
  assert.deepEqual(f.bodies()[2], { mode: 'dark', accent: 'graphite' });
  assert.equal(f.back.look('a').accent, 'graphite');
});

test('with storage full, the choice is kept in memory and can still be sent', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.page.fillStorage();
  f.back.state.next = ['offline'];
  await f.save({ accent: 'moss' });
  assert.equal(appearanceStatus(), 'unsaved');
  retryAppearance();
  await settled();
  assert.equal(f.back.look('a').accent, 'moss');
  assert.equal(appearanceStatus(), 'saved');
  assert.equal(f.accent(), 'moss');
});

test('with storage blocked, a choice still works for this page', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.page.blockStorage();
  assert.doesNotThrow(() => saveAppearance({ mode: 'light', accent: 'moss' }));
  await settled();
  assert.equal(f.page.classes(), 'light');
  assert.equal(f.accent(), 'moss');
});

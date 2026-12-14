// The browser and the account kept in step: the last choice wins, an unsaved one is sent again only while the account
// has not changed since, and nothing lands on the next person. Two tabs: appearance-tabs.test.ts.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { act, createElement, type ReactElement } from 'react';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import type { Appearance } from '@deft/shared';
import { openPage } from './appearance-dom';
import { lookServer, NONE, router, settled, token } from './appearance-server';
import SettingsPage from '@/app/(app)/settings/page';
import { ThemeProvider, useTheme } from '@/components/theme-provider';
import { api } from '@/lib/api';
import { AuthContext, AuthProvider, useAuth } from '@/lib/auth-context';
import {
  adoptAppearanceFor, appearanceStatus, resetAppearanceSyncForTest, retryAppearance, saveAppearance,
} from '@/lib/appearance-sync';
import { clearSessionLocalData } from '@/lib/session-local-data';

function setup(t: TestContext) {
  const page = openPage({ dark: true });
  const back = lookServer();
  const realFetch = globalThis.fetch;
  globalThis.fetch = back.fetch as typeof fetch;
  resetAppearanceSyncForTest();
  clearSessionLocalData();
  const roots: { unmount(): void }[] = [];
  t.after(async () => {
    await act(async () => { for (const root of roots) root.unmount(); });
    resetAppearanceSyncForTest();
    clearSessionLocalData();
    globalThis.fetch = realFetch;
    page.close();
  });
  const signIn = async (user: string) => {
    api.setTokens(token(user), token(user));
    adoptAppearanceFor(user, back.look(user));
    await settled();
  };
  const save = async (change: Partial<Appearance>) => { saveAppearance(change); await settled(); };
  /** The page is loaded again: what was in memory goes, what is in storage stays. */
  const reload = async (user: string) => {
    resetAppearanceSyncForTest();
    adoptAppearanceFor(user, back.look(user));
    await settled();
  };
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
  const waiting = () => JSON.parse(page.stored('deft-appearance-unsaved') ?? 'null');
  const bodies = () => back.requests.map((r) => r.body);
  return { page, back, signIn, save, reload, online, run, mount, signedInApp, accent, waiting, bodies };
}

test('the account\'s choice is applied and written to the browser, with whose it is', async (t) => {
  const f = setup(t);
  f.page.window.localStorage.setItem('deft-theme', 'dark');
  f.back.rows.set('a', { mode: 'light', accent: 'moss', rev: 3 });
  await f.signIn('a');
  assert.equal(f.page.classes(), 'light');
  assert.equal(f.accent(), 'moss');
  assert.equal(f.page.stored('deft-theme'), 'light');
  assert.equal(f.page.stored('deft-accent'), 'moss');
  assert.deepEqual(JSON.parse(f.page.stored('deft-appearance')!), { userId: 'a', mode: 'light', accent: 'moss', rev: 3 });
  assert.deepEqual(f.back.requests, []);
});

test('an account with no choice leaves the browser\'s, and sends nothing', async (t) => {
  const f = setup(t);
  f.page.window.localStorage.setItem('deft-theme', 'light');
  f.page.html.setAttribute('class', 'light');
  f.page.html.setAttribute('data-mode', 'light');
  await f.signIn('a');
  assert.equal(f.page.classes(), 'light');
  assert.equal(f.page.stored('deft-theme'), 'light');
  assert.deepEqual(f.back.requests, []);
});

test('someone else\'s colour goes, also when this account has no choice', async (t) => {
  const f = setup(t);
  f.page.window.localStorage.setItem('deft-appearance', JSON.stringify({ userId: 'a', mode: null, accent: 'moss', rev: 1 }));
  f.page.window.localStorage.setItem('deft-accent', 'moss');
  f.page.html.setAttribute('data-accent', 'moss');
  await f.signIn('b');
  assert.equal(f.accent(), 'violet');
  assert.equal(f.page.stored('deft-accent'), null);
});

test('a colour with no owner is the browser\'s own choice and stays', async (t) => {
  const f = setup(t);
  f.page.window.localStorage.setItem('deft-accent', 'moss');
  f.page.html.setAttribute('data-accent', 'moss');
  await f.signIn('a');
  assert.equal(f.accent(), 'moss');
  assert.equal(f.page.stored('deft-accent'), 'moss');
});

test('the end of a session takes the highlight and the waiting choice, and keeps the mode', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  await f.save({ mode: 'light', accent: 'moss' });
  f.back.state.next = ['offline'];
  await f.save({ accent: 'plum' });
  api.clearTokens();
  assert.equal(f.accent(), 'violet');
  assert.equal(f.page.stored('deft-accent'), null);
  assert.equal(f.page.stored('deft-appearance'), null);
  assert.equal(f.waiting(), null);
  assert.equal(f.page.stored('deft-theme'), 'light');
  assert.equal(f.page.classes(), 'light');
});

test('the next person starts violet, also when the last person\'s save had failed', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['offline'];
  await f.save({ accent: 'moss' });
  api.clearTokens();
  await f.signIn('b');
  retryAppearance();
  await settled();
  assert.equal(f.accent(), 'violet');
  assert.deepEqual(f.back.requests.map((r) => r.user), ['a']);
});

test('quick choices go one at a time, each with the count it was made on, and the last wins', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['hang'];
  saveAppearance({ accent: 'moss' });
  saveAppearance({ accent: 'blue' });
  await settled();
  assert.equal(f.back.requests.length, 1, 'one save at a time');
  adoptAppearanceFor('a', NONE);
  assert.equal(f.accent(), 'blue');
  f.back.release();
  await settled();
  assert.deepEqual(f.bodies(), [{ accent: 'moss', if_rev: 0 }, { accent: 'blue', if_rev: 1 }]);
  assert.equal(f.back.look('a').accent, 'blue');
  assert.equal(f.accent(), 'blue');
  assert.equal(appearanceStatus(), 'saved');
  assert.equal(f.waiting(), null);
});

test('a colour and then a mode, while the first save waits, are both saved', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['hang'];
  saveAppearance({ accent: 'moss' });
  saveAppearance({ mode: 'light' });
  await settled();
  f.back.release();
  await settled();
  assert.deepEqual(f.back.look('a'), { mode: 'light', accent: 'moss', rev: 2 });
});

test('a save that failed is still shown after a reload, marked unsaved, and sent again', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['offline', 'offline'];
  await f.save({ accent: 'moss' });
  assert.equal(appearanceStatus(), 'unsaved');
  assert.deepEqual(f.waiting(), { userId: 'a', rev: 0, accent: 'moss' });

  await f.reload('a');
  assert.equal(appearanceStatus(), 'unsaved');
  assert.equal(f.accent(), 'moss');

  await f.reload('a');
  assert.equal(f.back.look('a').accent, 'moss');
  assert.equal(appearanceStatus(), 'saved');
  assert.equal(f.waiting(), null);
});

for (const again of ['online', 'reload'] as const) {
  test(`a choice that failed is dropped when the account has a newer one (${again})`, async (t) => {
    const f = setup(t);
    await f.signIn('a');
    f.back.state.next = ['offline'];
    await f.save({ accent: 'moss' });
    f.back.elsewhere('a', { accent: 'blue' });
    if (again === 'online') await f.online();
    else await f.reload('a');
    assert.equal(f.back.look('a').accent, 'blue');
    assert.equal(f.accent(), 'blue');
    assert.equal(f.waiting(), null);
    assert.notEqual(appearanceStatus(), 'unsaved');
  });
}

test('going back to the old colour on purpose beats the choice that failed', async (t) => {
  const f = setup(t);
  f.back.rows.set('a', { mode: null, accent: 'violet', rev: 1 });
  await f.signIn('a');
  f.back.state.next = ['offline'];
  await f.save({ accent: 'moss' });
  await f.save({ accent: 'violet' });
  await f.online();
  await f.reload('a');
  assert.equal(f.back.look('a').accent, 'violet');
  assert.equal(f.accent(), 'violet');
  assert.equal(f.back.requests.length, 2);
});

test('a choice made now, on a page that is behind, is sent once more with the new count', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.elsewhere('a', { mode: 'light' });
  await f.save({ accent: 'moss' });
  assert.deepEqual(f.bodies(), [{ accent: 'moss', if_rev: 0 }, { accent: 'moss', if_rev: 1 }]);
  assert.deepEqual(f.back.look('a'), { mode: 'light', accent: 'moss', rev: 2 });
  assert.equal(f.page.classes(), 'light');
  assert.equal(appearanceStatus(), 'saved');
});

test('refused as stale twice, it stays unsaved', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.elsewhere('a', { mode: 'light' });
  const answer = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const response = await answer(input, init);
    f.back.elsewhere('a', { mode: 'dark' });
    return response;
  }) as typeof fetch;
  await f.save({ accent: 'moss' });
  assert.equal(f.back.requests.length, 2);
  assert.equal(appearanceStatus(), 'unsaved');
  assert.equal(f.accent(), 'moss');
});

test('an older answer about the account is ignored', async (t) => {
  const f = setup(t);
  f.back.rows.set('a', { mode: 'dark', accent: 'blue', rev: 3 });
  await f.signIn('a');
  adoptAppearanceFor('a', { mode: 'light', accent: 'moss', rev: 2 });
  assert.equal(f.accent(), 'blue');
  assert.equal(f.page.classes(), 'dark');
  assert.equal(f.page.stored('deft-accent'), 'blue');
  assert.equal(JSON.parse(f.page.stored('deft-appearance')!).rev, 3);
});

test('a late answer for someone who has left never reaches the next person', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['hang'];
  saveAppearance({ accent: 'moss' });
  saveAppearance({ mode: 'light' });
  await settled();
  api.clearTokens();
  f.back.release();
  await settled();
  await f.signIn('b');
  assert.equal(f.back.requests.length, 1, 'the waiting mode is not sent as anyone');
  assert.equal(f.back.rows.has('b'), false);
  assert.equal(f.accent(), 'violet');
});

test('a user without `appearance` (a profile save, an older server) leaves the look alone', async (t) => {
  const f = setup(t);
  f.back.rows.set('a', { mode: 'light', accent: 'moss', rev: 1 });
  await f.signIn('a');
  adoptAppearanceFor('a', undefined);
  adoptAppearanceFor('a', null);
  assert.equal(f.accent(), 'moss');
  assert.equal(f.page.classes(), 'light');
});

test('a server without the route is not asked again until the person says so', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['missing'];
  await f.save({ accent: 'moss' });
  assert.equal(appearanceStatus(), 'unsaved');
  await f.online();
  await f.reload('a');
  assert.equal(f.back.requests.length, 1);
  assert.equal(f.accent(), 'moss');

  await f.save({ accent: 'teal' });
  assert.equal(f.back.look('a').accent, 'teal');
});

test('"Try now" sends what the server would not take', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['missing'];
  await f.save({ accent: 'moss' });
  retryAppearance();
  await settled();
  assert.equal(f.back.look('a').accent, 'moss');
  assert.equal(appearanceStatus(), 'saved');
});

test('a paused workspace says so and keeps the choice to send', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['paused'];
  await f.save({ accent: 'teal' });
  assert.equal(appearanceStatus(), 'paused');
  assert.equal(f.accent(), 'teal');
  await f.online();
  assert.equal(f.back.look('a').accent, 'teal');
});

test('with storage full, the status follows the request and the choice is not flipped back', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.page.fillStorage();
  f.back.state.next = ['offline'];
  await f.save({ accent: 'moss' });
  assert.equal(appearanceStatus(), 'unsaved');
  adoptAppearanceFor('a', f.back.look('a'));
  await settled();
  assert.equal(f.back.look('a').accent, 'moss', 'kept in memory and sent');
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

test('the light and dark switch saves to the account when signed in, and only to the browser when not', async (t) => {
  const f = setup(t);
  let toggle = () => {};
  const Probe = () => { toggle = useTheme().toggleTheme; return null; };
  await f.mount(createElement(ThemeProvider, null, createElement(Probe)));
  await f.run(() => toggle());
  assert.equal(f.page.stored('deft-theme'), 'light');
  assert.deepEqual(f.back.requests, []);

  await f.run(() => f.signIn('a'));
  await f.run(() => toggle());
  assert.deepEqual(f.back.requests, [{ user: 'a', body: { mode: 'dark', if_rev: 0 } }]);
});

test('the Dark button in Settings leaves Match system, also when dark is already showing', async (t) => {
  const f = setup(t);
  f.page.html.setAttribute('data-mode', 'system');
  f.page.html.setAttribute('class', 'dark');
  const value = { user: { id: 'a', role: 'member', name: 'A' }, org: { id: 'org', name: 'Org' } } as never;
  await f.mount(createElement(ThemeProvider, null,
    createElement(AuthContext.Provider, { value }, createElement(SettingsPage))));
  const buttons = [...f.page.window.document.querySelectorAll('button')] as any[];
  await f.run(() => buttons.find((button) => button.textContent.trim() === 'Dark').click());
  assert.equal(f.page.stored('deft-theme'), 'dark');
  assert.equal(f.page.attribute('data-mode'), 'dark');
});

test('the signed-in app takes the account\'s look, and drops it when refused or when another tab signs out', async (t) => {
  const f = setup(t);
  f.back.rows.set('a', { mode: 'light', accent: 'moss', rev: 1 });
  const auth = await f.signedInApp('a');
  assert.equal(f.accent(), 'moss');
  assert.equal(f.page.classes(), 'light');

  f.back.state.refused = true;
  await f.run(() => auth().refreshUser());
  assert.equal(f.accent(), 'violet');
  assert.equal(f.page.stored('deft-accent'), null);
  assert.equal(f.page.classes(), 'light', 'the mode stays');

  f.back.state.refused = false;
  await f.run(() => auth().refreshUser());
  assert.equal(f.accent(), 'moss');
  await f.run(() => f.page.otherTab('deft-refresh-token', null));
  assert.equal(f.accent(), 'violet');
  assert.equal(f.page.stored('deft-accent'), null);
});

test('a save refused because the person was removed ends the session like a refused identity check', async (t) => {
  const f = setup(t);
  const auth = await f.signedInApp('a');
  f.back.state.next = ['removed'];
  await f.run(() => saveAppearance({ accent: 'moss' }));
  assert.equal(auth().user, null);
  assert.equal(f.accent(), 'violet');
  assert.equal(f.page.stored('deft-accent'), null);
  assert.equal(f.waiting(), null);
});

test('a sign-in finished with a two-step code takes the previous person\'s colour away', async (t) => {
  const f = setup(t);
  f.back.rows.set('a', { mode: null, accent: 'moss', rev: 1 });
  const auth = await f.signedInApp('a');
  assert.equal(f.accent(), 'moss');
  await f.run(() => auth().verifyTwoStep('b', { code: '123456' }));
  assert.equal(auth().user?.id, 'b');
  assert.equal(f.accent(), 'violet');
  assert.equal(f.page.stored('deft-accent'), null);
});

test('an invitation accepted over a sign-in: the old person\'s slow identity check changes nothing', async (t) => {
  const f = setup(t);
  f.back.rows.set('a', { mode: 'light', accent: 'moss', rev: 1 });
  f.back.rows.set('b', { mode: 'dark', accent: 'blue', rev: 1 });
  f.back.state.holdMe = true;
  const auth = await f.signedInApp('a');
  // As app/invite/invite-accept.tsx does it.
  await f.run(() => {
    clearSessionLocalData();
    api.setTokens(token('b'), token('b'));
    void auth().refreshUser();
  });
  await f.run(() => f.back.release());
  assert.equal(auth().user?.id, 'b');
  assert.equal(f.accent(), 'blue');
  assert.equal(f.page.classes(), 'dark');
});

test('a profile saved under a sign-in that has gone is not taken', async (t) => {
  const f = setup(t);
  f.back.rows.set('b', { mode: null, accent: 'blue', rev: 1 });
  const auth = await f.signedInApp('b');
  const profile = { id: 'a', appearance: { mode: 'light', accent: 'moss', rev: 9 } };
  await f.run(() => auth().replaceUser(profile as unknown as Parameters<ReturnType<typeof useAuth>['replaceUser']>[0]));
  assert.equal(auth().user?.id, 'b');
  assert.equal(f.accent(), 'blue');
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

// The browser and the account kept in step: a choice follows the person, and never the next person on the same
// browser. The server here keeps looks the way PATCH /api/auth/me/appearance does (apps/api/src/routes/auth.ts).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { act, createElement } from 'react';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import type { Appearance } from '@deft/shared';
import { openPage } from './appearance-dom';
import { ThemeProvider, useTheme } from '@/components/theme-provider';
import { api } from '@/lib/api';
import { AuthProvider, useAuth } from '@/lib/auth-context';
import {
  adoptAppearanceFor, appearanceStatus, resetAppearanceSyncForTest, retryAppearance, saveAppearance,
} from '@/lib/appearance-sync';
import { clearSessionLocalData } from '@/lib/session-local-data';

const token = (userId: string, sid: string) =>
  `h.${Buffer.from(JSON.stringify({ id: userId, org_id: 'org', sid })).toString('base64url')}.s`;

const NONE: Appearance = { mode: null, accent: null, rev: 0 };

function server() {
  const rows = new Map<string, Appearance>();
  const requests: { user: string; body: Record<string, unknown> }[] = [];
  const held: (() => void)[] = [];
  const state = { next: [] as ('offline' | 'hang' | 'missing' | 'paused')[], refused: false };
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json' },
  });
  const fetch = async (input: unknown, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const whoIsAsking = () => {
      const access = new Headers(init.headers).get('Authorization')!.split(' ')[1]!;
      return JSON.parse(Buffer.from(access.split('.')[1]!, 'base64url').toString()).id as string;
    };
    if (url.pathname === '/api/auth/me') {
      if (state.refused) return reply(403, { error: 'Removed', code: 'FORBIDDEN' });
      const id = whoIsAsking();
      return reply(200, { user: { id, appearance: rows.get(id) ?? NONE }, org: { id: 'org' } });
    }
    if (url.pathname !== '/api/auth/me/appearance' || init.method !== 'PATCH') return reply(404, { code: 'NOT_FOUND' });
    const user = whoIsAsking();
    const body = JSON.parse(String(init.body)) as { mode?: Appearance['mode']; accent?: Appearance['accent']; if_rev?: number };
    requests.push({ user, body });
    const behaviour = state.next.shift();
    if (behaviour === 'offline') throw new TypeError('offline');
    if (behaviour === 'missing') return reply(404, { error: 'Not found', code: 'NOT_FOUND' });
    if (behaviour === 'paused') return reply(503, { error: 'paused', code: 'PAUSED' });
    if (behaviour === 'hang') await new Promise<void>((resolve) => held.push(resolve));
    const row = rows.get(user) ?? NONE;
    if (body.if_rev !== undefined && body.if_rev !== row.rev) return reply(409, { error: 'changed', code: 'STALE', appearance: row });
    const saved = { mode: body.mode ?? row.mode, accent: body.accent ?? row.accent, rev: row.rev + 1 };
    rows.set(user, saved);
    return reply(200, saved);
  };
  return {
    rows, requests, state, fetch,
    look: (user: string) => rows.get(user) ?? NONE,
    /** Another device saved this. */
    elsewhere(user: string, change: Partial<Appearance>) {
      const row = rows.get(user) ?? NONE;
      rows.set(user, { ...row, ...change, rev: row.rev + 1 });
    },
    release() { for (const resolve of held.splice(0)) resolve(); },
  };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 30));

function setup(t: TestContext) {
  const page = openPage({ dark: true });
  const back = server();
  const realFetch = globalThis.fetch;
  globalThis.fetch = back.fetch as typeof fetch;
  clearSessionLocalData();
  resetAppearanceSyncForTest();
  t.after(() => {
    clearSessionLocalData();
    resetAppearanceSyncForTest();
    globalThis.fetch = realFetch;
    page.close();
  });
  const signIn = async (user: string, sid = `${user}-1`) => {
    api.setTokens(token(user, sid), token(user, sid));
    adoptAppearanceFor(user, back.look(user));
    await settled();
  };
  const save = async (change: Partial<Appearance>) => { saveAppearance(change); await settled(); };
  const accent = () => page.attribute('data-accent') ?? 'violet';
  const unsaved = () => ['mode', 'accent'].filter((field) => page.stored(`deft-appearance-unsaved-${field}`) !== null);
  return { page, back, signIn, save, accent, unsaved };
}

test('the account\'s choice is applied and written to the browser', async (t) => {
  const f = setup(t);
  f.page.window.localStorage.setItem('deft-theme', 'dark');
  f.back.rows.set('a', { mode: 'light', accent: 'moss', rev: 3 });
  await f.signIn('a');
  assert.equal(f.page.classes(), 'light');
  assert.equal(f.accent(), 'moss');
  assert.equal(f.page.stored('deft-theme'), 'light');
  assert.equal(f.page.stored('deft-accent'), 'moss');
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

test('the end of a session takes the highlight away and keeps the mode', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  await f.save({ mode: 'light', accent: 'moss' });
  assert.equal(f.accent(), 'moss');
  f.back.state.next = ['offline'];
  await f.save({ accent: 'plum' });
  api.clearTokens();
  assert.equal(f.accent(), 'violet');
  assert.equal(f.page.stored('deft-accent'), null);
  assert.equal(f.page.stored('deft-theme'), 'light');
  assert.equal(f.page.classes(), 'light');
  assert.deepEqual(f.unsaved(), []);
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

test('two quick choices are sent in order, the second wins, and a reload in between flips nothing', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['hang'];
  saveAppearance({ accent: 'moss' });
  saveAppearance({ accent: 'blue' });
  await settled();
  assert.equal(f.back.requests.length, 1, 'one save at a time');
  adoptAppearanceFor('a', { mode: null, accent: 'moss', rev: 1 });
  assert.equal(f.accent(), 'blue');
  f.back.release();
  await settled();
  assert.deepEqual(f.back.requests.map((r) => r.body), [{ accent: 'moss' }, { accent: 'blue' }]);
  assert.equal(f.back.look('a').accent, 'blue');
  assert.equal(f.accent(), 'blue');
  assert.equal(appearanceStatus(), 'saved');
});

test('a save that failed is still shown after a reload, marked unsaved, and sent again', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['offline', 'offline'];
  await f.save({ accent: 'moss' });
  assert.equal(appearanceStatus(), 'unsaved');
  assert.equal(f.accent(), 'moss');

  resetAppearanceSyncForTest();
  adoptAppearanceFor('a', f.back.look('a'));
  await settled();
  assert.equal(appearanceStatus(), 'unsaved');
  assert.equal(f.accent(), 'moss');

  resetAppearanceSyncForTest();
  adoptAppearanceFor('a', f.back.look('a'));
  await settled();
  assert.equal(f.back.look('a').accent, 'moss');
  assert.equal(appearanceStatus(), 'saved');
  assert.deepEqual(f.unsaved(), []);
});

for (const where of ['this tab', 'another tab']) {
  test(`a save still on its way when someone else signs in (${where}) never changes theirs`, async (t) => {
    const f = setup(t);
    await f.signIn('a');
    f.back.state.next = ['hang'];
    saveAppearance({ accent: 'moss' });
    saveAppearance({ mode: 'light' });
    await settled();
    if (where === 'this tab') {
      api.clearTokens();
    } else {
      // The other tab signed A out and B in; this tab has not heard of it yet.
      f.page.window.localStorage.removeItem('deft-accent');
      f.page.window.localStorage.setItem('deft-access-token', token('b', 'b-1'));
      f.page.window.localStorage.setItem('deft-refresh-token', token('b', 'b-1'));
    }
    f.back.release();
    await settled();
    if (where === 'another tab') clearSessionLocalData();
    await f.signIn('b');
    assert.equal(f.back.requests.length, 1, 'the waiting mode is not sent as anyone');
    assert.equal(f.back.rows.has('b'), false);
    assert.equal(f.accent(), 'violet');
  });
}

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

test('a failed choice never comes back over a later one saved in another tab', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['offline'];
  await f.save({ accent: 'moss' });
  // The other tab saves Blue: it writes the browser's choice and clears the unsaved entry.
  f.back.elsewhere('a', { accent: 'blue' });
  f.page.otherTab('deft-appearance-unsaved-accent', null);
  f.page.otherTab('deft-accent', 'blue');
  f.page.html.setAttribute('data-accent', 'blue');
  retryAppearance();
  await settled();
  assert.equal(f.back.requests.length, 1);
  assert.equal(f.accent(), 'blue');
  assert.equal(f.back.look('a').accent, 'blue');
});

test('a choice that failed on one device never beats a newer one from another', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['offline'];
  await f.save({ accent: 'moss' });
  f.back.elsewhere('a', { accent: 'blue' });
  f.page.window.dispatchEvent(new f.page.window.Event('online'));
  await settled();
  assert.deepEqual(f.back.requests.map((r) => r.body), [{ accent: 'moss' }, { accent: 'moss', if_rev: 0 }]);
  assert.equal(f.back.look('a').accent, 'blue');
  assert.equal(f.accent(), 'blue');
  assert.deepEqual(f.unsaved(), []);
});

test('the same after a reload: the newer choice from another device is shown and the old one dropped', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['offline'];
  await f.save({ accent: 'moss' });
  f.back.elsewhere('a', { accent: 'blue' });
  resetAppearanceSyncForTest();
  adoptAppearanceFor('a', f.back.look('a'));
  await settled();
  assert.equal(f.accent(), 'blue');
  assert.equal(f.back.requests.length, 1);
  assert.deepEqual(f.unsaved(), []);
});

test('a colour on one device and a mode on another are both kept', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['offline'];
  await f.save({ accent: 'moss' });
  f.back.elsewhere('a', { mode: 'light' });
  retryAppearance();
  await settled();
  assert.deepEqual(f.back.look('a'), { mode: 'light', accent: 'moss', rev: 2 });
  assert.equal(f.accent(), 'moss');
  assert.equal(f.page.classes(), 'light');
  assert.equal(appearanceStatus(), 'saved');
});

test('a second choice of the same colour field, made while the first was saving, is retried after a failure', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['hang', 'offline'];
  saveAppearance({ accent: 'moss' });
  saveAppearance({ accent: 'blue' });
  await settled();
  f.back.release();
  await settled();
  assert.equal(f.back.look('a').accent, 'moss');
  retryAppearance();
  await settled();
  assert.equal(f.back.look('a').accent, 'blue');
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

test('a server without the route, or a paused workspace, leaves the choice working and unsaved', async (t) => {
  const f = setup(t);
  await f.signIn('a');
  f.back.state.next = ['missing'];
  await f.save({ accent: 'moss' });
  assert.equal(appearanceStatus(), 'unsaved');
  f.back.state.next = ['paused'];
  await f.save({ accent: 'teal' });
  assert.equal(appearanceStatus(), 'paused');
  assert.equal(f.accent(), 'teal');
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
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(f.page.window.document.body.appendChild(f.page.window.document.createElement('div')));
  await act(async () => root.render(createElement(PathnameContext.Provider, { value: '/chat' },
    createElement(ThemeProvider, null, createElement(Probe)))));
  await act(async () => toggle());
  assert.equal(f.page.stored('deft-theme'), 'light');
  assert.deepEqual(f.back.requests, []);

  await act(async () => { await f.signIn('a'); });
  await act(async () => { toggle(); await settled(); });
  assert.deepEqual(f.back.requests, [{ user: 'a', body: { mode: 'dark' } }]);
  await act(async () => root.unmount());
});

test('the signed-in app takes the account\'s look, and drops it when refused or when another tab signs out', async (t) => {
  const f = setup(t);
  f.back.rows.set('a', { mode: 'light', accent: 'moss', rev: 1 });
  api.setTokens(token('a', 'a-1'), token('a', 'a-1'));
  let auth!: ReturnType<typeof useAuth>;
  const Probe = () => { auth = useAuth(); return null; };
  const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(f.page.window.document.body.appendChild(f.page.window.document.createElement('div')));
  await act(async () => {
    root.render(createElement(AppRouterContext.Provider, { value: router as never },
      createElement(PathnameContext.Provider, { value: '/dashboard' },
        createElement(AuthProvider, null, createElement(Probe)))));
    await settled();
  });
  assert.equal(f.accent(), 'moss');
  assert.equal(f.page.classes(), 'light');

  f.back.state.refused = true;
  await act(async () => { await auth.refreshUser(); });
  assert.equal(f.accent(), 'violet');
  assert.equal(f.page.stored('deft-accent'), null);
  assert.equal(f.page.classes(), 'light', 'the mode stays');

  f.back.state.refused = false;
  await act(async () => { await auth.refreshUser(); });
  assert.equal(f.accent(), 'moss');
  await act(async () => { f.page.otherTab('deft-refresh-token', null); await settled(); });
  assert.equal(f.accent(), 'violet');
  assert.equal(f.page.stored('deft-accent'), null);
  await act(async () => root.unmount());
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

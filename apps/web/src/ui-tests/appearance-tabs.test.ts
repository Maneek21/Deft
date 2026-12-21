// Two tabs of one browser: each its own page and its own copy of the app, sharing storage. What one writes reaches
// the other as a `storage` event; the tests only say when each tab gets its turn.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { act, createElement } from 'react';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import { openPage, sharedStorage, type Page } from './appearance-dom';
import { lookServer, router, settled, token } from './appearance-server';
import { keptForm } from '@/lib/custom-highlight';

const APP = path.join(__dirname, '..');
const load = createRequire(__filename);

/** A fresh copy of the app's own modules, so that two tabs share nothing in memory. */
function loadApp() {
  for (const file of Object.keys(load.cache)) {
    const inside = path.relative(APP, file);
    if (!inside.startsWith('..') && !path.isAbsolute(inside) && !inside.startsWith('ui-tests')) delete load.cache[file];
  }
  return {
    theme: load('../components/theme-provider') as typeof import('@/components/theme-provider'),
    auth: load('../lib/auth-context') as typeof import('@/lib/auth-context'),
    sync: load('../lib/appearance-sync') as typeof import('@/lib/appearance-sync'),
  };
}

function browser(t: TestContext) {
  const back = lookServer();
  const realFetch = globalThis.fetch;
  globalThis.fetch = back.fetch as typeof fetch;
  const shared = sharedStorage();
  const opened: { page: Page; unmount(): Promise<void> }[] = [];
  t.after(async () => {
    for (const tab of opened.reverse()) {
      tab.page.activate();
      await tab.unmount();
      tab.page.close();
    }
    globalThis.fetch = realFetch;
  });

  async function openTab() {
    const page = openPage({ dark: true, path: '/dashboard', shared });
    const app = loadApp();
    const seen = { auth: null as unknown as ReturnType<typeof app.auth.useAuth> };
    const Probe = () => { seen.auth = app.auth.useAuth(); return null; };
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(page.window.document.body.appendChild(page.window.document.createElement('div')));
    /** This tab gets its turn: the events it has not seen, then `fn`, then whatever that sets off. */
    const run = async (fn: () => unknown = () => {}) => {
      page.activate();
      await act(async () => {
        page.deliver();
        await fn();
        await settled();
      });
    };
    opened.push({ page, unmount: () => act(async () => root.unmount()) });
    await run(() => root.render(createElement(AppRouterContext.Provider, { value: router },
      createElement(PathnameContext.Provider, { value: '/dashboard' },
        createElement(app.theme.ThemeProvider, null, createElement(app.auth.AuthProvider, null, createElement(Probe)))))));
    return {
      page, run, sync: app.sync,
      auth: () => seen.auth,
      status: () => app.sync.appearanceStatus(),
      save: (change: Parameters<typeof app.sync.saveAppearance>[0]) => run(() => app.sync.saveAppearance(change)),
      accent: () => page.attribute('data-accent') ?? 'violet',
    };
  }

  /** Signed in before the first tab opens. */
  const signedIn = (user: string) => {
    const earlier = openPage({ shared });
    earlier.window.localStorage.setItem('deft-access-token', token(user));
    earlier.window.localStorage.setItem('deft-refresh-token', token(user));
  };

  return { back, openTab, signedIn };
}

test('a tab that hears late that someone else signed in leaves their colour and their unsaved choice', async (t) => {
  const f = browser(t);
  f.signedIn('a');
  const late = await f.openTab();
  const other = await f.openTab();
  await other.run(() => other.auth().login('b', 'pw'));
  f.back.state.next = ['offline'];
  await other.save({ accent: 'moss' });
  assert.equal(other.status(), 'unsaved');

  // A choice on the tab that has not heard yet changes nothing, neither screen nor storage.
  const entry = other.page.stored('deft-appearance');
  late.page.activate();
  late.sync.saveAppearance({ accent: 'plum' });
  assert.equal(late.accent(), 'violet');
  assert.equal(late.page.stored('deft-accent'), 'moss');
  assert.equal(late.page.stored('deft-appearance'), entry);

  await late.run();
  assert.equal(late.auth().user?.id, 'b');
  assert.equal(late.accent(), 'moss');
  assert.equal(late.page.stored('deft-accent'), 'moss');
  assert.equal(f.back.look('b').accent, 'moss', 'what was waiting is sent, not wiped');
  assert.deepEqual(f.back.requests.map((r) => r.user), ['b', 'b']);
});

test('a colour of one\'s own reaches the other tab when it is kept, not while it is tried', async (t) => {
  const f = browser(t);
  f.signedIn('a');
  const one = await f.openTab();
  const two = await f.openTab();
  await one.run(() => { one.sync.tryHighlight('#DC4D00'); one.sync.tryHighlight('#DC4D21'); });
  await two.run();
  assert.equal(one.accent(), '#DC4D21');
  assert.equal(two.accent(), 'violet');
  await one.run(() => one.sync.keepTried());
  await two.run();
  assert.equal(two.accent(), '#DC4D21');
  assert.equal(two.page.html.getAttribute('style'), one.page.html.getAttribute('style'));
  assert.equal(two.page.stored('deft-accent'), keptForm('#DC4D21'));
  assert.equal(f.back.requests.length, 1);
});

test('another tab only follows the screen, and never puts its older choice over the newer one', async (t) => {
  const f = browser(t);
  f.signedIn('a');
  const one = await f.openTab();
  const two = await f.openTab();
  f.back.state.next = ['offline'];
  await one.save({ accent: 'moss' });
  await two.run();
  assert.equal(two.accent(), 'moss');
  await two.save({ accent: 'blue' });

  await one.run(() => one.page.window.dispatchEvent(new one.page.window.Event('online')));
  assert.equal(f.back.requests.length, 2);
  assert.equal(one.accent(), 'blue');
  assert.equal(f.back.look('a').accent, 'blue');
  assert.equal(one.status(), 'idle');
});

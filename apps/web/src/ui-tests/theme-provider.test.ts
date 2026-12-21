// What ThemeProvider does once the page is running: it keeps what the first-paint script put on <html>, follows the
// device on match system and other tabs, and shows the person's highlight only on pages that are not public.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { act, createElement, type ReactElement } from 'react';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import { openPage, type Page } from './appearance-dom';
import NotFound from '@/app/not-found';
import { ThemeProvider, useHighlight, useTheme } from '@/components/theme-provider';
import { CUSTOM_VARIABLES, customTones, keptForm } from '@/lib/custom-highlight';

type Seen = ReturnType<typeof useTheme> & { highlight: ReturnType<typeof useHighlight> };

type Setup = {
  dark?: boolean;
  path?: string;
  /** localStorage before the page is mounted. */
  storage?: Record<string, string>;
  /** What the first-paint script left on <html>; null when it did not run. */
  painted?: { class: string; mode: string; accent?: string } | null;
};

async function mount(t: TestContext, setup: Setup = {}) {
  const page: Page = openPage({ dark: setup.dark, path: setup.path ?? '/chat' });
  for (const [key, value] of Object.entries(setup.storage ?? {})) page.window.localStorage.setItem(key, value);
  if (setup.painted) {
    page.html.setAttribute('class', setup.painted.class);
    page.html.setAttribute('data-mode', setup.painted.mode);
    if (setup.painted.accent) page.html.setAttribute('data-accent', setup.painted.accent);
  }
  const seen: { now: Seen | null } = { now: null };
  const Probe = () => { seen.now = { ...useTheme(), highlight: useHighlight() }; return null; };
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(page.window.document.body.appendChild(page.window.document.createElement('div')));
  const open = (path: string, shows?: ReactElement) => act(async () => root.render(
    createElement(PathnameContext.Provider, { value: path },
      createElement(ThemeProvider, null, createElement(Probe), shows)),
  ));
  await open(setup.path ?? '/chat');
  t.after(async () => {
    await act(async () => root.unmount());
    page.close();
  });
  return { page, open, theme: () => seen.now!, run: (change: () => void) => act(async () => change()) };
}

const signedIn = { 'deft-refresh-token': 'a-token' };

test('mounting keeps what was painted, even when another tab stored something else while the page loaded', async (t) => {
  const f = await mount(t, {
    storage: { ...signedIn, 'deft-theme': 'dark', 'deft-accent': 'blue' },
    painted: { class: 'light', mode: 'light', accent: 'moss' },
  });
  assert.equal(f.page.classes(), 'light');
  assert.equal(f.page.attribute('data-mode'), 'light');
  assert.equal(f.page.attribute('data-accent'), 'moss');
  assert.deepEqual([f.theme().mode, f.theme().theme, f.theme().highlight], ['light', 'light', 'moss']);
});

test('mounting adds no highlight that was not painted', async (t) => {
  const f = await mount(t, { storage: { ...signedIn, 'deft-accent': 'blue' }, painted: { class: 'dark', mode: 'system' }, dark: true });
  assert.equal(f.page.attribute('data-accent'), null);
  assert.equal(f.theme().highlight, 'violet');
});

test('without the first-paint script, the page starts from the stored choices', async (t) => {
  const f = await mount(t, { storage: { ...signedIn, 'deft-theme': 'light', 'deft-accent': 'plum' }, dark: true });
  assert.equal(f.page.classes(), 'light');
  assert.equal(f.page.attribute('data-mode'), 'light');
  assert.equal(f.page.attribute('data-accent'), 'plum');
});

/** The values of a colour of one's own that are on <html>. */
const own = (page: Page) => Object.fromEntries(CUSTOM_VARIABLES.flatMap((name) => {
  const value = page.html.style.getPropertyValue(name);
  return value ? [[name, value]] : [];
}));

test('a colour of one\'s own is kept for the next first paint, and its values are on the page only while it is shown', async (t) => {
  const f = await mount(t, { storage: signedIn, painted: { class: 'dark', mode: 'system' }, dark: true });
  await f.run(() => f.theme().setHighlight('#DC4D21'));
  assert.equal(f.page.attribute('data-accent'), '#DC4D21');
  assert.equal(f.theme().highlight, '#DC4D21');
  assert.equal(f.page.stored('deft-accent'), keptForm('#DC4D21'));
  assert.deepEqual(own(f.page), customTones('#DC4D21'));
  // Both modes' values are there: the device going light needs no new ones.
  await f.run(() => f.page.deviceDark(false));
  assert.equal(f.page.classes(), 'light');
  assert.deepEqual(own(f.page), customTones('#DC4D21'));
  await f.open('/license');
  assert.equal(f.page.attribute('data-accent'), null);
  assert.deepEqual(own(f.page), {});
  await f.open('/nothing-here', createElement(NotFound));
  assert.equal(f.page.attribute('data-accent'), null);
  assert.deepEqual(own(f.page), {});
  await f.open('/chat');
  assert.deepEqual([f.page.attribute('data-accent'), own(f.page)], ['#DC4D21', customTones('#DC4D21')]);
  await f.run(() => f.theme().setHighlight('moss'));
  assert.equal(f.page.attribute('data-accent'), 'moss');
  assert.equal(f.page.stored('deft-accent'), 'moss');
  assert.deepEqual(own(f.page), {});
});

test('without the first-paint script, as after React\'s development remount, a colour of one\'s own comes back whole', async (t) => {
  const f = await mount(t, { storage: { ...signedIn, 'deft-accent': keptForm('#123456') }, dark: true });
  assert.equal(f.page.attribute('data-accent'), '#123456');
  assert.deepEqual(own(f.page), customTones('#123456'));
});

test('a colour of one\'s own made in another tab is followed, and one that is not in the kept form is not', async (t) => {
  const f = await mount(t, { storage: signedIn, painted: { class: 'dark', mode: 'system' }, dark: true });
  await f.run(() => f.page.otherTab('deft-accent', keptForm('#DC4D21')));
  assert.equal(f.theme().highlight, '#DC4D21');
  assert.deepEqual(own(f.page), customTones('#DC4D21'));
  await f.run(() => f.page.otherTab('deft-accent', '#DC4D21;background:url(//x.y)'));
  assert.equal(f.page.attribute('data-accent'), null);
  assert.deepEqual(own(f.page), {});
});

test('match system follows the device without a reload; a chosen mode does not', async (t) => {
  const f = await mount(t, { painted: { class: 'light', mode: 'system' } });
  await f.run(() => f.page.deviceDark(true));
  assert.equal(f.page.classes(), 'dark');
  assert.equal(f.theme().theme, 'dark');
  await f.run(() => f.theme().setMode('light'));
  await f.run(() => f.page.deviceDark(false));
  await f.run(() => f.page.deviceDark(true));
  assert.equal(f.page.classes(), 'light');
  await f.run(() => f.theme().setMode('system'));
  assert.equal(f.page.classes(), 'dark', 'back on match system, it is the device again');
});

test('the light and dark switch, used on match system, picks the opposite of what is on screen', async (t) => {
  const f = await mount(t, { dark: true, painted: { class: 'dark', mode: 'system' } });
  await f.run(() => f.theme().toggleTheme());
  assert.equal(f.page.stored('deft-theme'), 'light');
  assert.equal(f.theme().mode, 'light');
  assert.equal(f.page.classes(), 'light');
  await f.run(() => f.theme().toggleTheme());
  assert.equal(f.page.stored('deft-theme'), 'dark');
});

test('once running, a change made in another tab is followed', async (t) => {
  const f = await mount(t, { storage: signedIn, painted: { class: 'dark', mode: 'system' }, dark: true });
  await f.run(() => f.page.otherTab('deft-theme', 'light'));
  assert.equal(f.page.classes(), 'light');
  assert.equal(f.theme().mode, 'light');
  await f.run(() => f.page.otherTab('deft-accent', 'teal'));
  assert.equal(f.page.attribute('data-accent'), 'teal');
  assert.equal(f.theme().highlight, 'teal');
  await f.run(() => f.page.otherTab('deft-accent', null));
  assert.equal(f.page.attribute('data-accent'), null);
  assert.equal(f.theme().highlight, 'violet');
});

test('public pages are violet, also for someone signed in, and the highlight comes back on the way out', async (t) => {
  const f = await mount(t, { storage: { ...signedIn, 'deft-accent': 'moss' }, painted: { class: 'dark', mode: 'system', accent: 'moss' }, dark: true });
  await f.open('/license');
  assert.equal(f.page.attribute('data-accent'), null);
  assert.equal(f.theme().highlight, 'violet');
  await f.open('/settings');
  assert.equal(f.page.attribute('data-accent'), 'moss');
});

test('a page opened on sign-in shows the stored highlight once a signed-in page opens', async (t) => {
  const f = await mount(t, { path: '/login', storage: { 'deft-accent': 'moss' }, painted: { class: 'dark', mode: 'system' }, dark: true });
  assert.equal(f.page.attribute('data-accent'), null);
  f.page.window.localStorage.setItem('deft-refresh-token', 'a-token');
  await f.open('/dashboard');
  assert.equal(f.page.attribute('data-accent'), 'moss');
});

test('a chosen highlight is stored and shown, and still works for this page when storage is blocked', async (t) => {
  const f = await mount(t, { storage: signedIn, painted: { class: 'dark', mode: 'system' }, dark: true });
  await f.run(() => f.theme().setHighlight('graphite'));
  assert.equal(f.page.stored('deft-accent'), 'graphite');
  assert.equal(f.page.attribute('data-accent'), 'graphite');
  f.page.blockStorage();
  await f.run(() => f.theme().setHighlight('blue'));
  await f.run(() => f.theme().setMode('light'));
  assert.equal(f.page.attribute('data-accent'), 'blue');
  assert.equal(f.page.classes(), 'light');
  await f.open('/license');
  await f.open('/chat');
  assert.equal(f.page.attribute('data-accent'), 'blue');
});

test('the browser bar takes the colour of the page that is on screen', async (t) => {
  const f = await mount(t, { painted: { class: 'light', mode: 'light' }, dark: true });
  const style = f.page.window.document.createElement('style');
  style.textContent = ':root { --surface: #010101; } .light { --surface: #FEFEFE; }';
  const meta = f.page.window.document.createElement('meta');
  meta.setAttribute('name', 'theme-color');
  meta.setAttribute('content', '#010101');
  f.page.window.document.head.append(style, meta);
  await f.open('/tasks');
  assert.equal(meta.getAttribute('content'), '#FEFEFE');
  // The bar is the page's colour, never the highlight.
  await f.run(() => f.theme().setHighlight('#DC4D21'));
  assert.equal(meta.getAttribute('content'), '#FEFEFE');
  await f.run(() => f.theme().setMode('dark'));
  assert.equal(meta.getAttribute('content'), '#010101');
  // The framework can swap the tag when the page changes.
  await f.run(() => f.theme().setMode('light'));
  const fresh = f.page.window.document.createElement('meta');
  fresh.setAttribute('name', 'theme-color');
  fresh.setAttribute('content', '#010101');
  meta.replaceWith(fresh);
  await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
  assert.equal(fresh.getAttribute('content'), '#FEFEFE');
});

test('a device that cannot be asked for light or dark does not stop the page', async (t) => {
  const page = openPage({ path: '/chat' });
  Object.defineProperty(globalThis, 'matchMedia', { configurable: true, writable: true, value: () => { throw new TypeError('no'); } });
  page.html.setAttribute('class', 'dark');
  page.html.setAttribute('data-mode', 'system');
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(page.window.document.body.appendChild(page.window.document.createElement('div')));
  t.after(async () => {
    await act(async () => root.unmount());
    page.close();
  });
  await act(async () => root.render(createElement(PathnameContext.Provider, { value: '/chat' },
    createElement(ThemeProvider, null, createElement('p', null, 'here')))));
  assert.equal(page.window.document.body.textContent, 'here');
  assert.equal(page.classes(), 'dark');
});

test('an unknown address shows the default highlight, keeps the saved one, and gives it back', async (t) => {
  const f = await mount(t, {
    storage: { ...signedIn, 'deft-accent': 'moss' },
    painted: { class: 'dark', mode: 'system', accent: 'moss' },
    dark: true,
  });
  await f.open('/nothing-here', createElement(NotFound));
  assert.equal(f.page.attribute('data-accent'), null);
  assert.equal(f.theme().highlight, 'violet');
  assert.equal(f.page.stored('deft-accent'), 'moss');
  // Another tab changing the highlight does not colour this page.
  await f.run(() => f.page.otherTab('deft-accent', 'plum'));
  assert.equal(f.page.attribute('data-accent'), null);
  await f.open('/chat');
  assert.equal(f.page.attribute('data-accent'), 'plum');
});

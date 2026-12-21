// Settings → Appearance, and the one-time "Keep it dark?" question.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { act, type ReactNode } from 'react';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import type { Appearance } from '@deft/shared';
import { openPage } from './appearance-dom';
import { AppearanceForm } from '@/app/(app)/settings/appearance/appearance-form';
import { BottomNotices } from '@/components/bottom-notices';
import { KeepDarkNote } from '@/components/keep-dark-note';
import { ThemeProvider } from '@/components/theme-provider';
import { api } from '@/lib/api';
import { adoptAppearanceFor, resetAppearanceSyncForTest } from '@/lib/appearance-sync';
import { clearSessionLocalData } from '@/lib/session-local-data';

const token = `h.${Buffer.from(JSON.stringify({ id: 'a', org_id: 'org', sid: 's' })).toString('base64url')}.s`;
const NONE: Appearance = { mode: null, accent: null, rev: 0 };
const settled = () => new Promise((resolve) => setTimeout(resolve, 30));

/** `account`: what `/me` brings. Null: nothing saved, as the server answers. `unknown`: a reply that does not say. */
type Setup = { dark?: boolean; storage?: Record<string, string>; account?: Appearance | 'unknown'; signedIn?: boolean };

async function mount(t: TestContext, ui: ReactNode, setup: Setup = {}) {
  const page = openPage({ dark: setup.dark ?? true, path: '/settings/appearance' });
  for (const [key, value] of Object.entries(setup.storage ?? {})) page.window.localStorage.setItem(key, value);
  const sent: Record<string, unknown>[] = [];
  const next: ('ok' | 'offline' | 'paused' | 'hang')[] = [];
  let release = () => {};
  let row = typeof setup.account === 'object' ? setup.account : NONE;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: unknown, init: RequestInit = {}) => {
    const body = JSON.parse(String(init.body)) as Partial<Appearance>;
    sent.push(body);
    const behaviour = next.shift();
    if (behaviour === 'offline') throw new TypeError('offline');
    if (behaviour === 'hang') await new Promise<void>((resolve) => { release = resolve; });
    if (behaviour === 'paused') return new Response(JSON.stringify({ code: 'PAUSED' }), { status: 503 });
    row = { mode: body.mode ?? row.mode, accent: body.accent ?? row.accent, rev: row.rev + 1 };
    return new Response(JSON.stringify(row), { status: 200 });
  }) as typeof fetch;
  clearSessionLocalData();
  resetAppearanceSyncForTest();
  const { createRoot } = await import('react-dom/client');
  const host = page.window.document.body.appendChild(page.window.document.createElement('div'));
  const root = createRoot(host);
  await act(async () => root.render(
    <PathnameContext.Provider value="/settings/appearance"><ThemeProvider>{ui}</ThemeProvider></PathnameContext.Provider>,
  ));
  if (setup.signedIn !== false) {
    api.setTokens(token, token);
    await act(async () => {
      adoptAppearanceFor('a', setup.account === 'unknown' ? undefined : setup.account ?? null);
      await settled();
    });
  }
  t.after(async () => {
    await act(async () => root.unmount());
    clearSessionLocalData();
    resetAppearanceSyncForTest();
    globalThis.fetch = realFetch;
    page.close();
  });
  const click = (element: any) => act(async () => { element.click(); await settled(); });
  const find = (selector: string) => [...host.querySelectorAll(selector)] as any[];
  const button = (name: string) => find('button').find((b) => b.textContent.trim() === name);
  const radio = (name: string) => find('label').find((l) => l.textContent.trim() === name)!.querySelector('input');
  const answer = () => act(async () => { release(); await settled(); });
  return { page, host, sent, next, answer, click, find, button, radio, text: () => host.textContent as string };
}

const groups = (f: { find: (s: string) => any[]; host: any }) => f.find('[role="radiogroup"]').map((group) => ({
  name: f.host.querySelector(`#${group.getAttribute('aria-labelledby')}`)?.textContent,
  choices: [...group.querySelectorAll('input[type="radio"]')].map((input: any) => input.closest('label').textContent.trim()),
  names: new Set([...group.querySelectorAll('input[type="radio"]')].map((input: any) => input.name)).size,
  chosen: [...group.querySelectorAll('input[type="radio"]')].filter((input: any) => input.checked).map((input: any) => input.value),
}));

test('two labelled radio groups, one for the mode and one for the highlight', async (t) => {
  const f = await mount(t, <AppearanceForm />);
  assert.match(f.text(), /Choose how Deft looks to you\. Nobody else sees your choice\./);
  assert.deepEqual(groups(f), [
    { name: 'Mode', choices: ['Light', 'Dark', 'Match system'], names: 1, chosen: ['system'] },
    { name: 'Highlight', choices: ['Rose', 'Orange', 'Gold', 'Moss', 'Jade', 'Teal', 'Sky', 'Blue', 'Violet', 'Plum', 'Graphite'], names: 1, chosen: ['violet'] },
  ]);
});

test('choosing applies at once and saves; the chosen colour carries the tick', async (t) => {
  const f = await mount(t, <AppearanceForm />);
  await f.click(f.radio('Moss'));
  assert.equal(f.page.attribute('data-accent'), 'moss');
  assert.equal(f.page.stored('deft-accent'), 'moss');
  await f.click(f.radio('Light'));
  assert.equal(f.page.classes(), 'light');
  assert.deepEqual(f.sent, [{ accent: 'moss' }, { mode: 'light', accent: 'moss' }]);
  const ticked = f.find('[data-swatch]').filter((swatch) => swatch.querySelector('svg[data-on="true"]')).map((swatch) => swatch.getAttribute('data-swatch'));
  assert.deepEqual(ticked, ['moss']);
  assert.match(f.text(), /Saved to your account\./);
});

test('each swatch shows its own colour, whatever highlight and mode the page is in', async (t) => {
  const f = await mount(t, <AppearanceForm />, { account: { mode: 'dark', accent: 'plum', rev: 1 } });
  for (const swatch of f.find('[data-swatch]')) {
    assert.equal(swatch.getAttribute('data-accent'), swatch.getAttribute('data-swatch'));
    // The light values of that colour, which is what the drawing shows in both modes (globals.css).
    assert.ok(swatch.classList.contains('light'));
    assert.equal(swatch.getAttribute('aria-hidden'), 'true');
  }
  assert.equal(f.find('[data-swatch]').length, 11);
});

test('the preview shows a button, a link, a selected row, an unread count and a status', async (t) => {
  const f = await mount(t, <AppearanceForm />);
  const preview = f.find('[data-preview]')[0]!;
  for (const piece of ['New task', 'A link', 'Selected row', '3', 'In Progress', 'Done']) assert.ok(preview.textContent.includes(piece), piece);
  assert.equal(preview.querySelectorAll('button, a, input').length, 0, 'nothing in the preview can be pressed');
});

test('a save that failed says so, with a way to try now', async (t) => {
  const f = await mount(t, <AppearanceForm />);
  f.next.push('offline');
  await f.click(f.radio('Blue'));
  assert.match(f.text(), /Not saved to your account yet\. Deft will try again\./);
  await f.click(f.button('Try now'));
  assert.equal(f.sent.length, 2);
  assert.match(f.text(), /Saved to your account\./);
  assert.equal(f.button('Try now'), undefined);
});

test('"Try now" hands the keyboard to the line that says it saved', async (t) => {
  const f = await mount(t, <AppearanceForm />);
  f.next.push('offline');
  await f.click(f.radio('Blue'));
  const button = f.button('Try now');
  button.focus();
  await f.click(button);
  const line = f.find('[role="status"]')[0]!;
  assert.match(line.textContent, /Saved to your account\./);
  assert.ok(f.page.window.document.activeElement === line, 'focus is not lost to the page');
});

test('a late answer leaves the keyboard where the person has gone', async (t) => {
  const f = await mount(t, <AppearanceForm />);
  f.next.push('offline', 'hang');
  await f.click(f.radio('Blue'));
  const button = f.button('Try now');
  button.focus();
  await f.click(button);
  const radio = f.radio('Blue');
  radio.focus();
  await f.answer();
  assert.match(f.text(), /Saved to your account\./);
  assert.equal(f.button('Try now'), undefined);
  assert.ok(f.page.window.document.activeElement === radio, 'focus stays on the control the person moved to');
});

test('a paused answer to "Try now" hands the keyboard to the line too', async (t) => {
  const f = await mount(t, <AppearanceForm />);
  f.next.push('offline', 'paused');
  await f.click(f.radio('Blue'));
  const button = f.button('Try now');
  button.focus();
  await f.click(button);
  const line = f.find('[role="status"]')[0]!;
  assert.match(line.textContent, /This workspace is read-only right now/);
  assert.ok(f.page.window.document.activeElement === line, 'focus is not lost with the button');
});

test('the line that is read out after a save leaves the fixed sentence out', async (t) => {
  const f = await mount(t, <AppearanceForm />);
  await f.click(f.radio('Blue'));
  assert.equal(f.find('[role="status"]')[0]!.textContent, 'Saved to your account.');
  assert.match(f.text(), /Status colours stay the same with every highlight\./);
});

test('the pills answer to hover and press, show in forced colours, and the page ends above the notices', async (t) => {
  const f = await mount(t, <AppearanceForm />);
  const pill = f.radio('Moss').nextElementSibling;
  for (const name of ['group-hover:bg-[var(--bg-hover)]', 'group-active:bg-[var(--bg-active)]', 'forced-colors:peer-checked:border-[Highlight]']) {
    assert.ok(pill.classList.contains(name), name);
  }
  for (const swatch of f.find('[data-swatch]')) assert.ok(swatch.classList.contains('forced-color-adjust-none'));
  assert.ok(f.host.firstElementChild.classList.contains('pb-[var(--bottom-clear,0px)]'));
  assert.ok(f.find('[role="radiogroup"]')[1]!.classList.contains('md:flex-nowrap'), 'six highlights on one line');
});

test('a paused workspace says the choice stays in this browser', async (t) => {
  const f = await mount(t, <AppearanceForm />);
  f.next.push('paused');
  await f.click(f.radio('Teal'));
  assert.match(f.text(), /This workspace is read-only right now, so your choice stays in this browser\./);
  assert.equal(f.page.attribute('data-accent'), 'teal');
  assert.equal(f.button('Try now'), undefined);
});

test('before anything is chosen, the page does not claim it has saved', async (t) => {
  const f = await mount(t, <AppearanceForm />);
  assert.doesNotMatch(f.text(), /Saved to your account/);
  assert.match(f.text(), /Your choice saves to your account\./);
});

const QUESTION = /Deft now matches your device\. Keep it dark\?/;

test('someone who never chose, on a light device, is asked once; keeping it dark saves dark', async (t) => {
  const f = await mount(t, <KeepDarkNote />, { dark: false });
  assert.match(f.text(), QUESTION);
  await f.click(f.button('Keep it dark'));
  assert.equal(f.page.classes(), 'dark');
  assert.deepEqual(f.sent, [{ mode: 'dark' }]);
  assert.doesNotMatch(f.text(), QUESTION);
});

test('answering "match my device" saves that, so it is not asked on another device', async (t) => {
  const f = await mount(t, <KeepDarkNote />, { dark: false });
  await f.click(f.button('Match my device'));
  assert.equal(f.page.classes(), 'light');
  assert.deepEqual(f.sent, [{ mode: 'system' }]);
  assert.doesNotMatch(f.text(), QUESTION);
});

for (const [who, setup] of [
  ['whose screen did not change (a dark device)', { dark: true }],
  ['who had chosen in this browser', { dark: false, storage: { 'deft-theme': 'light' } }],
  ['whose account has a choice', { dark: false, account: { mode: 'system', accent: null, rev: 1 } }],
  ['whose account choice is not known', { dark: false, account: 'unknown' }],
  ['who is signed out', { dark: false, signedIn: false }],
  ['who has already answered in this browser', { dark: false, storage: { 'deft-keep-dark-answered:a': '1' } }],
] as const) {
  test(`nobody ${who} is asked`, async (t) => {
    const f = await mount(t, <KeepDarkNote />, setup as Setup);
    assert.doesNotMatch(f.text(), QUESTION);
  });
}

test('an answer is remembered in this browser even when saving it failed', async (t) => {
  const f = await mount(t, <KeepDarkNote />, { dark: false });
  f.next.push('offline');
  await f.click(f.button('Match my device'));
  assert.equal(f.page.stored('deft-keep-dark-answered:a'), '1');
});

test('the question is in the app\'s notice column, so it shows on every page', async (t) => {
  const f = await mount(t, <BottomNotices />, { dark: false });
  assert.match(f.find('#deft-bottom-notices')[0]!.textContent, QUESTION);
});

test('the account menu and search each open the Appearance page', () => {
  const read = (file: string) => readFileSync(new URL(`../components/${file}`, import.meta.url), 'utf8');
  // As the other links do: the phone's side menu closes first.
  assert.match(read('sidebar.tsx'), /label: 'Appearance',[\s\S]{0,120}handleNav\(\); router\.push\('\/settings\/appearance'\)/);
  assert.match(read('command-palette.tsx'), /label: 'Open appearance settings',[\s\S]{0,120}router\.push\('\/settings\/appearance'\)/);
});

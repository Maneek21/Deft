// Settings → Appearance with its colour picker, and the one-time "Keep it dark?" question. How the picker looks and
// answers to a real mouse and finger is in appearance-mounted.test.ts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { act, type ReactNode } from 'react';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import { HIGHLIGHT_COLOURS, type Appearance } from '@deft/shared';
import { openPage } from './appearance-dom';
import { AppearanceForm } from '@/app/(app)/settings/appearance/appearance-form';
import { BottomNotices } from '@/components/bottom-notices';
import { KeepDarkNote } from '@/components/keep-dark-note';
import { ThemeProvider } from '@/components/theme-provider';
import { api } from '@/lib/api';
import { adoptAppearanceFor, resetAppearanceSyncForTest } from '@/lib/appearance-sync';
import { customTones, keptForm } from '@/lib/custom-highlight';
import { clearSessionLocalData } from '@/lib/session-local-data';

const token = `h.${Buffer.from(JSON.stringify({ id: 'a', org_id: 'org', sid: 's' })).toString('base64url')}.s`;
const NONE: Appearance = { mode: null, accent: null, rev: 0 };
const settled = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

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
  const radio = (name: string) => find('input[type="radio"]').find((input) => nameOf(input) === name)!;
  const answer = () => act(async () => { release(); await settled(); });
  return { page, host, sent, next, answer, click, find, button, radio, text: () => host.textContent as string };
}

/** What a radio button is called: its own label, or the words beside it. */
const nameOf = (input: any) => input.getAttribute('aria-label') ?? input.closest('label').textContent.trim();

const groups = (f: { find: (s: string) => any[]; host: any }) => f.find('[role="radiogroup"]').map((group) => ({
  name: f.host.querySelector(`#${group.getAttribute('aria-labelledby')}`)?.textContent,
  choices: [...group.querySelectorAll('input[type="radio"]')].map(nameOf),
  names: new Set([...group.querySelectorAll('input[type="radio"]')].map((input: any) => input.name)).size,
  chosen: [...group.querySelectorAll('input[type="radio"]')].filter((input: any) => input.checked).map((input: any) => input.value),
}));

test('two labelled radio groups, one for the mode and one for the accent colour', async (t) => {
  const f = await mount(t, <AppearanceForm />);
  assert.match(f.text(), /Choose how Deft looks to you\. Nobody else sees your choice\./);
  assert.deepEqual(groups(f), [
    { name: 'Mode', choices: ['Light', 'Dark', 'Match system'], names: 1, chosen: ['system'] },
    { name: 'Accent colour', choices: ['Rose', 'Orange', 'Gold', 'Moss', 'Jade', 'Teal', 'Sky', 'Blue', 'Violet', 'Plum', 'Graphite', 'Custom'], names: 1, chosen: ['violet'] },
  ]);
  // A swatch has no words beside it: its name shows on hover, and the chosen one's beside the preview.
  for (const input of f.find('[role="radiogroup"]')[1]!.querySelectorAll('input')) assert.equal(input.closest('label').title, nameOf(input));
  assert.equal(f.find('[data-accent-name]')[0]!.textContent, 'Violet');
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
  const shown = Object.fromEntries(f.find('[data-swatch]').map((swatch) => [swatch.getAttribute('data-swatch'), swatch.style.background.toUpperCase()]));
  assert.deepEqual(shown, { ...HIGHLIGHT_COLOURS, custom: '' });
  assert.ok(f.find('[data-swatch="custom"]')[0]!.classList.contains('deft-any-colour'), 'every colour, from globals.css');
  for (const swatch of f.find('[data-swatch]')) assert.equal(swatch.getAttribute('aria-hidden'), 'true');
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
  assert.match(f.text(), /Status colours stay the same\./);
});

test('the pills answer to hover and press, show in forced colours, and the page ends above the notices', async (t) => {
  const f = await mount(t, <AppearanceForm />);
  const pill = f.radio('Light').nextElementSibling;
  for (const name of ['group-hover:bg-[var(--bg-hover)]', 'group-active:bg-[var(--bg-active)]', 'forced-colors:peer-checked:border-[Highlight]']) {
    assert.ok(pill.classList.contains(name), name);
  }
  for (const swatch of f.find('[data-swatch]')) assert.ok(swatch.classList.contains('forced-color-adjust-none'));
  assert.ok(f.host.firstElementChild.classList.contains('pb-[var(--bottom-clear,0px)]'));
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

// ── A colour of one's own ───────────────────────────────────────────────────────────────────────────────────────────

const PAUSE = 900;
type Form = Awaited<ReturnType<typeof mount>>;

/** The picker's handles, with the square 200 wide and 100 high at the top left, and a pointer that can be held. */
function picker(f: Form) {
  const square = f.find('[role="slider"]')[0];
  const hue = f.find('input[type="range"]')[0];
  const hex = f.find('input[type="text"]')[0];
  if (square) {
    let held = false;
    square.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 });
    square.setPointerCapture = () => { held = true; };
    square.hasPointerCapture = () => held;
    square.addEventListener('pointerup', () => { held = false; });
  }
  const { window } = f.page;
  const pointer = (type: string, clientX = 0, clientY = 0, pointerType = 'mouse') => act(async () => {
    square.dispatchEvent(new window.PointerEvent(type, { bubbles: true, isPrimary: true, pointerId: 1, pointerType, button: 0, buttons: 1, clientX, clientY }));
  });
  const press = (element: any, key: string, shiftKey = false) => act(async () => {
    element.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, shiftKey }));
  });
  const type = (element: any, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  return { square, hue, hex, pointer, press, type, message: () => f.find('[role="alert"]')[0]?.textContent };
}
const wait = (ms: number) => act(async () => { await settled(ms); });
/** Holds the clock, so that a slow machine is not taken for a person who paused. The answer lets `ms` go by and starts it again. */
function holdClock(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return async (ms: number) => {
    await act(async () => { t.mock.timers.tick(ms); });
    t.mock.timers.reset();
    await wait(30);
  };
}
/** The colour in each save that was sent. */
const colours = (f: Form) => f.sent.map(({ accent }) => accent);
const own = (accent: `#${string}`, mode: Appearance['mode'] = 'light'): Setup => ({ account: { mode, accent, rev: 1 } });

test('Custom opens the picker on the colour in use, and saves it as one of your own', async (t) => {
  const f = await mount(t, <AppearanceForm />, { account: { mode: 'light', accent: 'moss', rev: 1 } });
  assert.equal(f.find('[data-picker]').length, 0, 'a named colour has no picker');
  await f.click(f.radio('Custom'));
  assert.equal(f.page.attribute('data-accent'), '#3D6B52');
  assert.deepEqual(colours(f), ['#3D6B52']);
  assert.equal(picker(f).hex.value, '#3D6B52');
  assert.ok(f.radio('Custom').checked);
  assert.equal(f.find('[data-accent-name]')[0]!.textContent, '#3D6B52');
  await f.click(f.radio('Rose'));
  assert.equal(f.find('[data-picker]').length, 0);
  assert.equal(f.page.attribute('data-accent'), 'rose');
});

test('a colour saved earlier is there when the page opens', async (t) => {
  const f = await mount(t, <AppearanceForm />, own('#DC4D21'));
  assert.ok(f.radio('Custom').checked);
  const p = picker(f);
  assert.equal(p.hex.value, '#DC4D21');
  assert.equal(p.square.getAttribute('aria-valuetext'), 'Saturation 85%, brightness 86%');
  assert.equal(p.hue.value, '14');
  assert.deepEqual(f.sent, []);
});

for (const pointerType of ['mouse', 'touch']) {
  test(`dragging by ${pointerType} changes the app all the way, and saves once on letting go`, async (t) => {
    const f = await mount(t, <AppearanceForm />, own('#FF0000'));
    const p = picker(f);
    const letGo = holdClock(t);
    await p.pointer('pointermove', 60, 60, pointerType);
    assert.equal(f.page.attribute('data-accent'), '#FF0000', 'passing over it is not dragging');
    await p.pointer('pointerdown', 100, 0, pointerType);
    assert.equal(f.page.attribute('data-accent'), '#FF8080');
    const seen = new Set<string | null>();
    for (let x = 100; x <= 260; x += 4) {
      await p.pointer('pointermove', x, 50, pointerType);
      seen.add(f.page.attribute('data-accent'));
    }
    assert.ok(seen.size > 20, 'the app follows');
    assert.equal(f.page.attribute('data-accent'), '#800000', 'and stops at the edge');
    assert.deepEqual(f.sent, [], 'nothing is sent on the way');
    await p.pointer('pointerup', 260, 50, pointerType);
    await letGo(PAUSE);
    assert.deepEqual(colours(f), ['#800000']);
    assert.match(f.text(), /Saved to your account\./);
  });
}

test('the picker by keyboard: arrows, larger steps with Shift, one save after a pause', async (t) => {
  const f = await mount(t, <AppearanceForm />, own('#804040'));
  const p = picker(f);
  const at = () => p.square.getAttribute('aria-valuetext');
  const letGo = holdClock(t);
  assert.equal(at(), 'Saturation 50%, brightness 50%');
  await p.press(p.square, 'ArrowRight');
  await p.press(p.square, 'ArrowUp');
  assert.equal(at(), 'Saturation 51%, brightness 51%');
  await p.press(p.square, 'ArrowLeft', true);
  await p.press(p.square, 'ArrowDown', true);
  assert.equal(at(), 'Saturation 41%, brightness 41%');
  for (let i = 0; i < 8; i += 1) await p.press(p.square, 'ArrowUp', true);
  assert.equal(at(), 'Saturation 41%, brightness 100%');
  await p.press(p.hue, 'ArrowRight', true);
  assert.equal(p.hue.value, '10');
  await p.press(p.hue, 'ArrowLeft', true);
  await p.press(p.hue, 'ArrowLeft', true);
  assert.equal(p.hue.value, '0');
  await p.type(p.hue, '240');
  assert.equal(f.page.attribute('data-accent'), '#9696FF');
  assert.deepEqual(f.sent, []);
  await letGo(PAUSE);
  assert.deepEqual(colours(f), ['#9696FF']);
});

test('black and grey keep the place of the handles, so the way back is there', async (t) => {
  const f = await mount(t, <AppearanceForm />, own('#4080C0'));
  const p = picker(f);
  const hue = p.hue.value;
  await p.pointer('pointerdown', 150, 100);
  assert.equal(f.page.attribute('data-accent'), '#000000');
  assert.equal(p.square.getAttribute('aria-valuetext'), 'Saturation 75%, brightness 0%');
  assert.equal(p.hue.value, hue);
  await p.type(p.hue, '120');
  assert.equal(p.hue.value, '120', 'the hue can be chosen first');
  await p.pointer('pointermove', 200, 0);
  assert.equal(f.page.attribute('data-accent'), '#00FF00');
  await p.pointer('pointerup', 200, 0);
});

test('Escape and the close button close the picker, keep the colour and go back to Custom', async (t) => {
  const f = await mount(t, <AppearanceForm />, own('#FF0000'));
  const focused = () => f.page.window.document.activeElement;
  await picker(f).press(picker(f).square, 'ArrowDown', true);
  await picker(f).press(picker(f).square, 'Escape');
  assert.equal(f.find('[data-picker]').length, 0);
  assert.ok(focused() === f.radio('Custom'));
  await wait(30);
  assert.deepEqual(colours(f), ['#E60000'], 'kept at once');
  // Custom is still the choice: a press on it opens the picker again.
  await f.click(f.radio('Custom'));
  assert.equal(picker(f).hex.value, '#E60000');
  await f.click(f.find('button[aria-label="Close custom colour"]')[0]);
  assert.equal(f.find('[data-picker]').length, 0);
  assert.ok(focused() === f.radio('Custom'));
  await picker(f).press(f.radio('Custom'), 'Enter');
  assert.equal(f.find('[data-picker]').length, 1);
  assert.equal(f.sent.length, 1);
});

test('a typed HEX applies once it is whole, is kept with Enter, and shows in capitals', async (t) => {
  const f = await mount(t, <AppearanceForm />, own('#FF0000'));
  const p = picker(f);
  const letGo = holdClock(t);
  await p.type(p.hex, 'dc4d2');
  assert.equal(f.page.attribute('data-accent'), '#FF0000');
  assert.equal(p.message(), '', 'someone still typing is not told off');
  await p.type(p.hex, 'dc4d21');
  assert.equal(f.page.attribute('data-accent'), '#DC4D21');
  assert.equal(p.hex.value, 'dc4d21');
  assert.deepEqual(f.sent, []);
  await p.press(p.hex, 'Enter');
  await letGo(0);
  assert.equal(p.hex.value, '#DC4D21');
  assert.deepEqual(colours(f), ['#DC4D21']);
});

test('a wrong HEX keeps the last good colour and says what to do, to a screen reader too', async (t) => {
  const f = await mount(t, <AppearanceForm />, own('#138CCE'));
  const p = picker(f);
  assert.equal(p.message(), '', 'the place for the message is on the page before the message');
  for (const wrong of ['#12', 'red', '#DC4D21FF', '#GGGGGG', '', 'url(#a)']) {
    await p.type(p.hex, wrong);
    await p.press(p.hex, 'Enter');
    assert.equal(p.message(), 'Use six digits, for example #DC4D21.', wrong);
    assert.equal(p.hex.getAttribute('aria-invalid'), 'true');
    assert.ok(p.hex.getAttribute('aria-describedby').split(' ').includes(f.find('[role="alert"]')[0]!.id));
    assert.equal(f.page.attribute('data-accent'), '#138CCE');
  }
  await p.type(p.hex, 'zz');
  assert.notEqual(p.message(), '', 'what can never become a colour is said at once');
  await wait(PAUSE);
  assert.deepEqual(f.sent, []);
  await p.type(p.hex, '#1c6a73');
  assert.equal(p.message(), '');
  assert.notEqual(p.hex.getAttribute('aria-invalid'), 'true');
  // Moving a handle puts the field right as well.
  await p.type(p.hex, 'zz');
  await p.press(p.square, 'ArrowUp', true);
  assert.equal(p.message(), '');
  assert.equal(p.hex.value, f.page.attribute('data-accent'));
});

test('a button colour that had to move is said in one line; a named colour never says it', async (t) => {
  const f = await mount(t, <AppearanceForm />, own('#FFFF00'));
  const p = picker(f);
  const moved = (hex: `#${string}`, mode: 'light' | 'dark') => `Button colour adjusted to ${customTones(hex)[`--own-${mode}-fill`]} for readability.`;
  assert.ok(f.text().includes(moved('#FFFF00', 'light')));
  assert.equal(p.hex.value, '#FFFF00', 'the chosen colour is shown as it was chosen');
  await p.type(p.hex, '#000000');
  assert.doesNotMatch(f.text(), /adjusted/, 'black needs no change in light');
  assert.match(f.text(), /Status colours stay the same\./);
  await f.click(f.radio('Dark'));
  assert.ok(f.text().includes(moved('#000000', 'dark')));
  await f.click(f.radio('Sky'));
  assert.doesNotMatch(f.text(), /adjusted/);
});

test('a dragged colour whose save failed behaves like any other choice', async (t) => {
  const f = await mount(t, <AppearanceForm />, own('#FF0000'));
  const p = picker(f);
  f.next.push('offline');
  await p.pointer('pointerdown', 200, 50);
  await p.pointer('pointerup', 200, 50);
  await wait(30);
  assert.match(f.text(), /Not saved to your account yet\. Deft will try again\./);
  assert.equal(f.page.attribute('data-accent'), '#800000');
  await f.click(f.button('Try now'));
  assert.deepEqual(colours(f), ['#800000', '#800000']);
  assert.match(f.text(), /Saved to your account\./);
});

test('a colour chosen in another tab moves the handles here', async (t) => {
  const f = await mount(t, <AppearanceForm />, own('#FF0000'));
  await act(async () => { f.page.otherTab('deft-accent', keptForm('#0000FF')); });
  assert.equal(picker(f).hex.value, '#0000FF');
  assert.equal(picker(f).hue.value, '240');
  await act(async () => { f.page.otherTab('deft-accent', 'jade'); });
  assert.equal(f.find('[data-picker]').length, 0);
  assert.ok(f.radio('Jade').checked);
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

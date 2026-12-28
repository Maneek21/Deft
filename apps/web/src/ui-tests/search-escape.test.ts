import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { before } from 'node:test';
import { fileURLToPath } from 'node:url';

// Search opens with the keyboard already in its field, and Escape closes it wherever the keyboard is. The real search
// button and palette, in a page without a browser.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { Window } = createRequire(path.join(web, '../../packages/doc-schema/package.json'))('happy-dom');

const ENTRY = `import { createElement, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import { CommandPalette } from '@/components/command-palette';
import { SearchButton } from '@/components/search-button';
createRoot(document.getElementById('root')).render(createElement(Fragment, null, createElement(SearchButton, { variant: 'field' }), createElement(CommandPalette)));`;

let code = '';
before(async () => {
  const result = await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    define: { 'process.env.NODE_ENV': '"test"' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  code = result.outputFiles[0].text;
});

test('search has the keyboard as soon as it shows, and Escape closes it from anywhere', async (t) => {
  const window = new Window({ url: 'http://127.0.0.1/tasks', settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  t.after(() => window.happyDOM.close());
  const document = window.document;
  document.body.innerHTML = '<div id="root"></div>';
  window.console.timeStamp = () => {};
  window.eval(code);
  const until = async (what: string, check: () => unknown) => {
    for (const start = Date.now(); !check();) {
      assert.ok(Date.now() - start < 5000, what);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const field = () => document.querySelector('input[placeholder="Search anything..."]');
  const press = (key: string, target: any = document.activeElement ?? document.body) => {
    const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
  };
  const search = () => document.querySelector('button[aria-label="Search tasks"]');
  await until('the search button', search);
  // The palette listens once it is mounted.
  await new Promise((resolve) => setTimeout(resolve, 50));

  // The moment it is there: a key pressed at once must land in the field.
  search().focus();
  search().click();
  for (let turn = 0; !field(); turn += 1) { assert.ok(turn < 1000, 'it opens'); await new Promise((resolve) => setImmediate(resolve)); }
  assert.ok(document.activeElement === field(), 'the keyboard is in the field, with no gap');
  press('Escape');
  await until('Escape from the field closes it', () => !field());

  for (const where of ['the page', 'the button that opened it', 'the ESC button'] as const) {
    search().click();
    await until('it opens', field);
    const target = where === 'the page' ? document.body : where === 'the ESC button' ? field().parentElement.querySelector('button') : search();
    field().blur();
    if (target !== document.body) target.focus();
    assert.ok(press('Escape', target).defaultPrevented, `${where}: Escape is taken`);
    await until(`Escape from ${where} closes it`, () => !field());
  }

  // Closed, it leaves Escape to the rest of the app.
  assert.equal(press('Escape', document.body).defaultPrevented, false);
});

test('Escape leaves a command that asks for words first, then search, wherever the keyboard is', async (t) => {
  const window = new Window({ url: 'http://127.0.0.1/tasks', settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  t.after(() => window.happyDOM.close());
  const document = window.document;
  document.body.innerHTML = '<div id="root"></div>';
  window.console.timeStamp = () => {};
  window.eval(code);
  const until = async (what: string, check: () => unknown) => {
    for (const start = Date.now(); !check();) {
      assert.ok(Date.now() - start < 5000, what);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const field = (hint: string) => document.querySelector(`input[placeholder="${hint}"]`);
  const escape = () => document.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await until('the search button', () => document.querySelector('button[aria-label="Search tasks"]'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  document.querySelector('button[aria-label="Search tasks"]').click();
  await until('it opens', () => field('Search anything...'));
  const input = field('Search anything...');
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, '/set status');
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  await until('the command is listed', () => document.body.textContent.includes('Set status'));
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await until('it asks for the words', () => field('e.g. 🍕 Lunch'));
  escape();
  await until('back in the list of commands', () => field('Search anything...')?.value === '/');
  escape();
  await until('closed', () => !document.querySelector('input'));
});

test('search is a named window: Tab stays in it, and closing it gives the keyboard back', async (t) => {
  const window = new Window({ url: 'http://127.0.0.1/tasks', settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  t.after(() => window.happyDOM.close());
  const document = window.document;
  document.body.innerHTML = '<textarea id="message"></textarea><div id="root"></div><a id="after" href="/x">after</a>';
  window.console.timeStamp = () => {};
  window.eval(code);
  const until = async (what: string, check: () => unknown) => {
    for (const start = Date.now(); !check();) {
      assert.ok(Date.now() - start < 5000, what);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const field = () => document.querySelector('input[placeholder="Search anything..."]');
  const message = document.getElementById('message');
  const press = (key: string, more: Record<string, unknown> = {}, target: any = document.activeElement ?? document.body) => {
    const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...more });
    target.dispatchEvent(event);
    return event;
  };
  const type = (words: string) => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(field(), words);
    field().dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  await until('the search button', () => document.querySelector('button[aria-label="Search tasks"]'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const open = async () => {
    message.focus();
    press('k', { ctrlKey: true });
    await until('it opens', field);
    assert.ok(document.activeElement === field(), 'the keyboard is in the field');
  };

  await open();
  const panel = field().closest('[role="dialog"]');
  assert.equal(panel?.getAttribute('aria-label'), 'Search');
  assert.equal(panel.getAttribute('aria-modal'), 'true');
  const stops = [...panel.querySelectorAll('input, button')];
  assert.ok(stops.length > 1);
  assert.ok(press('Tab', { shiftKey: true }).defaultPrevented, 'back from the first');
  assert.ok(document.activeElement === stops.at(-1), 'to the last');
  assert.ok(press('Tab').defaultPrevented, 'on from the last');
  assert.ok(document.activeElement === field(), 'to the first');
  assert.equal(press('Tab').defaultPrevented, false, 'in between the browser goes on by itself');

  const ways: Array<[string, () => void]> = [
    ['Escape', () => { press('Escape'); }],
    ['the shortcut again', () => { press('k', { ctrlKey: true }); }],
    ['the ESC button', () => { panelNow().querySelector('button').click(); }],
    ['a click beside it', () => { field().blur(); panelNow().parentElement.click(); }],
  ];
  const panelNow = () => field().closest('[role="dialog"]');
  for (const [name, way] of ways) {
    if (!field()) await open();
    way();
    await until(`${name} closes it`, () => !field());
    await until(`${name}: the keyboard is back in the message`, () => document.activeElement === message);
  }

  // A command that changes something here, and leads nowhere, does the same.
  await open();
  type('/toggle dark');
  await until('the command is listed', () => document.body.textContent.includes('Toggle dark mode'));
  press('Enter', {}, field());
  await until('it closes', () => !field());
  await until('the keyboard is back in the message', () => document.activeElement === message);

  // The page stays where it was scrolled to: the shortcut works far from what had the keyboard.
  const taken: unknown[] = [];
  await open();
  const focus = message.focus;
  message.focus = function (options: unknown) { taken.push(options); focus.call(this); };
  press('Escape');
  await until('the keyboard is back in the message', () => document.activeElement === message);
  delete message.focus;
  assert.deepEqual(taken.map((options) => ({ ...(options as object) })), [{ preventScroll: true }]);

  // Also when a frame is drawn before the window is gone, as after an answer from the server.
  const later = window.requestAnimationFrame;
  window.requestAnimationFrame = (draw: (at: number) => void) => { draw(0); return 0; };
  await open();
  press('Escape');
  await until('it closes', () => !field());
  await until('the keyboard is back in the message, whenever a frame is drawn', () => document.activeElement === message);
  window.requestAnimationFrame = later;

  // An answer that comes after the window was closed leaves the keyboard, and a search opened since, alone.
  for (const answer of [{ body: {} }, { status: 500, body: {} }]) {
    let release = (_: unknown) => {};
    window.__deftApiOverride = (method: string, asked: string) => (method === 'PATCH' && asked === '/api/users/dnd'
      ? new Promise((resolve) => { release = resolve; }) : undefined);
    const sent = () => window.__deftApiCalls.filter((call: { path: string }) => call.path === '/api/users/dnd').length;
    const before = sent();
    await open();
    type('/toggle do not');
    await until('the command is listed', () => document.body.textContent.includes('Toggle Do Not Disturb'));
    press('Enter', {}, field());
    await until('it is asked for', () => sent() > before);
    press('Escape');
    if (field()) press('Escape');
    await until('it closes', () => !field());
    await until('the keyboard is back in the message', () => document.activeElement === message);
    await open();
    type('/tog');
    release(answer);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(field()?.value, '/tog', `${answer.status ?? 200}: the search opened since stays`);
    assert.ok(!panelNow().textContent.includes('could not be changed'), 'and says nothing of the other one');
    press('Escape');
    if (field()) press('Escape');
    await until('it closes', () => !field());
  }

  // Nor does it close one that asks for words since, however that command was chosen.
  const byKey = () => { press('Enter', {}, field()); };
  // A press of the mouse gives the button the keyboard first.
  const byMouse = () => { const row = [...panelNow().querySelectorAll('button')].find((button) => button.textContent.includes('Set status'))!; row.focus(); row.click(); };
  for (const [first, route, answer, choose] of [
    ['Toggle Do Not Disturb', 'PATCH /api/users/dnd', { body: {} }, byKey],
    ['Toggle Do Not Disturb', 'PATCH /api/users/dnd', { body: {} }, byMouse],
    ['New document', 'POST /api/drives/mine', { status: 500, body: {} }, byKey],
  ] as const) {
    let release = (_: unknown) => {};
    window.__deftApiOverride = (method: string, asked: string) => (`${method} ${asked}` === route
      ? new Promise((resolve) => { release = resolve; }) : undefined);
    const words = () => document.querySelector('input[placeholder="e.g. 🍕 Lunch"]');
    const sent = window.__deftApiCalls.length;
    await open();
    type(`/${first.toLowerCase()}`);
    await until('the command is listed', () => panelNow().textContent.includes(first));
    press('Enter', {}, field());
    await until('it is asked for', () => window.__deftApiCalls.slice(sent).some((call: { path: string }) => route.endsWith(call.path)));
    type('/set status');
    await until('the command is listed', () => panelNow().textContent.includes('Set status') && !panelNow().textContent.includes(first));
    choose();
    await until('it asks for the words', words);
    await until('the field for them has the keyboard', () => document.activeElement === words());
    release(answer);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(words(), 'it still asks for them');
    assert.ok(!words()!.closest('[role="dialog"]')!.querySelector('[role="alert"]'), 'and says nothing of the other one');
    press('Escape');
    await until('back in the list of commands', () => field()?.value === '/');
    press('Escape');
    await until('it closes', () => !field());
  }

  // A message that is gone meanwhile takes no keyboard.
  await open();
  message.remove();
  press('Escape');
  await until('it closes', () => !field());
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(document.activeElement === document.body);
});

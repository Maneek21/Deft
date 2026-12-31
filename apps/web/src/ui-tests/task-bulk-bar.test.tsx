import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';

type HappyWindow = {
  document: Document; HTMLElement: typeof HTMLElement; Element: typeof Element; Node: typeof Node;
  KeyboardEvent: typeof KeyboardEvent; localStorage: Storage; CustomEvent: typeof CustomEvent;
  requestAnimationFrame: typeof requestAnimationFrame; cancelAnimationFrame: typeof cancelAnimationFrame;
  happyDOM: { close(): Promise<void> };
};
const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { Window } = createRequire(path.join(web, '../../packages/doc-schema/package.json'))('happy-dom') as { Window: new (options: { url: string }) => HappyWindow };
const KEYS = ['window', 'document', 'HTMLElement', 'Element', 'Node', 'KeyboardEvent', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT', 'CustomEvent'] as const;
const saved = new Map<string, PropertyDescriptor | undefined>();
let win: HappyWindow | undefined;

before(() => {
  win = new Window({ url: 'http://localhost/tasks' });
  const values: Record<string, unknown> = {
    window: win, document: win.document, HTMLElement: win.HTMLElement, Element: win.Element, Node: win.Node, KeyboardEvent: win.KeyboardEvent,
    localStorage: win.localStorage, requestAnimationFrame: win.requestAnimationFrame.bind(win), cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
    IS_REACT_ACT_ENVIRONMENT: true, CustomEvent: win.CustomEvent,
  };
  for (const key of KEYS) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value: values[key], configurable: true, writable: true });
  }
  win.Element.prototype.scrollIntoView = () => {};
});
after(async () => {
  await win?.happyDOM.close();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

async function mounted(element: ReactElement, run: (host: HTMLElement, act: (work: () => void | Promise<void>) => Promise<void>) => Promise<void>) {
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const host = document.createElement('div');
  document.body.appendChild(host);
  let root!: Root;
  await act(async () => { root = createRoot(host); root.render(element); });
  try { await run(host, async (work) => { await act(async () => { await work(); }); }); } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
}

type Calls = { statuses: string[]; deleted: number; cancelled: number };
async function mountBar(count: number, run: (host: HTMLElement, act: (work: () => void | Promise<void>) => Promise<void>, calls: Calls) => Promise<void>) {
  const { TaskBulkBar } = await import('@/components/task-bulk-bar');
  const calls: Calls = { statuses: [], deleted: 0, cancelled: 0 };
  const props = {
    count, members: [], labels: [], onAssignee() {}, onPriority() {}, onChange() {},
    onStatus: (status: string) => { calls.statuses.push(status); },
    onDelete: () => { calls.deleted += 1; }, onCancel: () => { calls.cancelled += 1; },
  };
  await mounted(createElement(TaskBulkBar, props), (host, act) => run(host, act, calls));
}
const buttonByText = (root: ParentNode, label: string) => [...root.querySelectorAll('button')].find((button) => button.textContent === label);

test('Status menu lists six ordered statuses with decorative icons and selects Cancelled', () => mountBar(2, async (host, act, calls) => {
  const trigger = buttonByText(host, 'Status')!;
  await act(() => trigger.click());
  const menu = document.querySelector('[role="menu"][aria-label="Status"]');
  assert.ok(menu);
  const items = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  assert.deepEqual(items.map((item) => item.textContent), ['Backlog', 'To Do', 'In Progress', 'In Review', 'Done', 'Cancelled']);
  for (const item of items) {
    const icon = item.querySelector('svg');
    assert.ok(icon, item.textContent ?? '');
    assert.equal(icon.getAttribute('aria-hidden'), 'true');
    assert.equal(icon.parentElement?.getAttribute('aria-hidden'), 'true');
    assert.equal(item.querySelector('[role="img"]'), null);
  }
  await act(() => items.find((item) => item.textContent === 'Cancelled')!.click());
  assert.deepEqual(calls, { statuses: ['cancelled'], deleted: 0, cancelled: 0 });
  assert.equal(document.querySelector('[role="menu"][aria-label="Status"]'), null);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
}));

test('Escape closes the open Status menu without invoking callbacks', () => mountBar(2, async (host, act, calls) => {
  const trigger = buttonByText(host, 'Status')!;
  await act(() => trigger.click());
  assert.ok(document.querySelector('[role="menu"][aria-label="Status"]'));
  await act(() => { document.dispatchEvent(new win!.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
  assert.equal(document.querySelector('[role="menu"][aria-label="Status"]'), null);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.deepEqual(calls, { statuses: [], deleted: 0, cancelled: 0 });
}));

test('count 0 renders the selection prompt with Cancel and no Status menu', () => mountBar(0, async (host, act, calls) => {
  assert.match(host.textContent ?? '', /Select tasks to edit together/);
  assert.equal(buttonByText(host, 'Status'), undefined);
  assert.equal(document.querySelector('[role="menu"]'), null);
  const cancel = buttonByText(host, 'Cancel');
  assert.ok(cancel);
  await act(() => cancel.click());
  assert.deepEqual(calls, { statuses: [], deleted: 0, cancelled: 1 });
}));

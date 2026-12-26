// An agent this person may not use, in every list that offers agents: it is
// there, greyed out, and says whom to ask; neither the pointer nor the keyboard
// picks it. A mention of it offers no "Request" button.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement, createRef, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { NativeProjection } from '@/lib/native-mentions';
import type { NativeMentionPopupRef } from '@/components/editor/native-mention-popup';

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { Window } = createRequire(path.join(web, '../../packages/doc-schema/package.json'))('happy-dom');

const ASK = 'Ask Dana for access';
const KEYS = ['window', 'document', 'HTMLElement', 'Element', 'Node', 'KeyboardEvent', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT', 'CustomEvent'] as const;
const saved = new Map<string, PropertyDescriptor | undefined>();
let win: any;

before(() => {
  win = new Window({ url: 'http://localhost/chat' });
  const values: Record<string, unknown> = {
    window: win, document: win.document, HTMLElement: win.HTMLElement, Element: win.Element, Node: win.Node, KeyboardEvent: win.KeyboardEvent,
    localStorage: win.localStorage, requestAnimationFrame: win.requestAnimationFrame.bind(win), cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
    IS_REACT_ACT_ENVIRONMENT: true, CustomEvent: win.CustomEvent,
  };
  for (const key of KEYS) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value: values[key], configurable: true, writable: true });
  }
  win.Element.prototype.scrollIntoView = () => undefined;
});
after(async () => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
  }
  await win.happyDOM.close();
});

async function mounted(element: ReactElement, run: (host: HTMLElement, act: (work: () => void) => Promise<void>) => Promise<void>) {
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const host = document.createElement('div');
  document.body.appendChild(host);
  let root!: Root;
  await act(async () => { root = createRoot(host); root.render(element); });
  try { await run(host, async (work) => { await act(async () => { work(); }); }); } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
}

const item = (id: string, label: string, extra: Partial<NativeProjection> = {}): NativeProjection => ({
  ref: { resource_type: 'person', resource_id: id } as NativeProjection['ref'], state: 'available', label, group: 'Agents', ...extra,
});
const key = (name: string) => new win.KeyboardEvent('keydown', { key: name, cancelable: true }) as unknown as KeyboardEvent;

test('the mention list shows it greyed out with whom to ask, and neither a click nor the keyboard picks it', async () => {
  const { NativeMentionPopup } = await import('@/components/editor/native-mention-popup');
  const picked: string[] = [];
  const ref = createRef<NativeMentionPopupRef>();
  const items = [item('robin', 'Robin', { ask_for_access: ASK }), item('ember', 'Ember'), item('scout', 'Scout', { ask_for_access: 'Ask an admin for access' }), item('vale', 'Vale')];
  await mounted(createElement(NativeMentionPopup, { ref, items, command: (chosen) => picked.push(chosen.label!) }), async (host, act) => {
    const options = [...host.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    assert.deepEqual(options.map((option) => option.getAttribute('aria-disabled')), ['true', null, 'true', null]);
    assert.match(options[0]!.textContent!, /Robin.*Ask Dana for access/);
    const chosen = () => host.querySelector('[aria-selected="true"]')?.textContent;
    assert.equal(chosen(), 'Ember', 'the first one that can be picked');
    await act(() => options[0]!.click());
    assert.deepEqual(picked, []);
    await act(() => { ref.current!.onKeyDown(key('ArrowDown')); });
    assert.equal(chosen(), 'Vale', 'the arrow keys pass over it');
    await act(() => { ref.current!.onKeyDown(key('ArrowDown')); });
    assert.equal(chosen(), 'Ember');
    await act(() => { ref.current!.onKeyDown(key('Enter')); });
    assert.deepEqual(picked, ['Ember']);
  });
});

test('Enter picks nothing when every match is an agent this person may not use', async () => {
  const { NativeMentionPopup } = await import('@/components/editor/native-mention-popup');
  const picked: string[] = [];
  const ref = createRef<NativeMentionPopupRef>();
  await mounted(createElement(NativeMentionPopup, { ref, items: [item('robin', 'Robin', { ask_for_access: ASK })], command: (chosen) => picked.push(chosen.label!) }), async (host, act) => {
    await act(() => { ref.current!.onKeyDown(key('ArrowDown')); ref.current!.onKeyDown(key('Enter')); ref.current!.onKeyDown(key('Tab')); });
    assert.deepEqual(picked, []);
    assert.equal(host.querySelector('[aria-selected="true"]'), null);
  });
});

test('the older mention list says the same words', async () => {
  const { MentionAutocomplete } = await import('@/components/mention-autocomplete');
  const html = renderToStaticMarkup(createElement(MentionAutocomplete, {
    query: 'robin', onSelect() {}, onClose() {},
    initialMembers: [{ id: 'robin', name: 'Robin', kind: 'agent', avatar_url: null, agent_can_invoke: false, agent_ask_for_access: ASK }],
  }));
  assert.match(html, /Ask Dana for access/);
  assert.doesNotMatch(html, /<button/);
});

test('a field menu keeps it out of reach of the pointer and the arrow keys', async () => {
  const { TaskFieldMenu } = await import('@/components/task-field-menu');
  const picked: string[] = [];
  const option = (label: string, ask?: string) => ({ label, checked: false, onSelect: () => { picked.push(label); }, unavailable: ask });
  await mounted(createElement(TaskFieldMenu, { label: 'Assignee', value: { text: 'Assignee' }, items: [option('Unassigned'), option('Robin', ASK), option('Ember')] }), async (host, act) => {
    await act(() => host.querySelector<HTMLButtonElement>('button')!.click());
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('.deft-menu-item')];
    const robin = buttons.find((button) => button.textContent!.includes('Robin'))!;
    assert.equal(robin.disabled, true);
    assert.match(robin.textContent!, /Ask Dana for access/);
    await act(() => robin.click());
    assert.deepEqual(picked, []);
    buttons[0]!.focus();
    await act(() => { buttons[0]!.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }) as unknown as Event); });
    assert.match(document.activeElement!.textContent!, /Ember/);
  });
});

test('a custom person field shows unavailable agents with a reason', async () => {
  const { personFieldOption } = await import('@/lib/agent-access');
  assert.deepEqual(personFieldOption({ name: 'Robin', agent_can_invoke: false, agent_ask_for_access: ASK }),
    { disabled: true, label: 'Robin · Ask Dana for access' });
  assert.deepEqual(personFieldOption({ name: 'Dana' }), { disabled: false, label: 'Dana' });
});

test('the table, the bulk bar and a follow-up offer it greyed out too', async () => {
  const { askForAccess } = await import('@/lib/agent-access');
  assert.equal(askForAccess({ agent_can_invoke: false, agent_ask_for_access: ASK }), ASK);
  assert.equal(askForAccess({ agent_can_invoke: false }), 'Ask an admin for access');
  assert.equal(askForAccess({ agent_can_invoke: true }), undefined);
  assert.equal(askForAccess({}), undefined, 'a person');

  const members = [{ id: 'robin', name: 'Robin', avatar_url: null, kind: 'agent', agent_can_invoke: false, agent_ask_for_access: ASK }, { id: 'ember', name: 'Ember', avatar_url: null, kind: 'agent', agent_can_invoke: true }];
  const { TaskTable } = await import('@/components/task-table');
  const { DEFAULT_TASK_VIEW_CONFIG } = await import('@/lib/task-view-config');
  const table = renderToStaticMarkup(createElement(TaskTable, {
    tasks: [{
      id: 'one', number: 1, title: 'One', description: null, status: 'todo', priority: 'p2' as const, assignee_id: null, assignee_name: null, assignee_avatar: null,
      created_by: 'u1', creator_name: null, due_date: null, start_date: null, sort_order: 0, source_message_id: null, is_deleted: false,
      project_id: 'p', project_prefix: 'BCN', project_name: 'Beacon', project_color: null, labels: [], parent_task_id: null, subtask_count: 0, subtask_done_count: 0,
      created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
    }],
    projectPrefix: 'BCN', onTaskClick() {}, onTaskPatch: async () => true, onToggleSelect() {}, members, availableLabels: [],
    selectedTaskId: null, viewConfig: DEFAULT_TASK_VIEW_CONFIG, onViewConfigChange() {},
  }));
  assert.match(table, /<option value="robin" disabled="">Robin · Ask Dana for access<\/option>/);
  assert.match(table, /<option value="ember">Ember<\/option>/);

  const { TaskBulkBar } = await import('@/components/task-bulk-bar');
  const assigned: Array<string | null> = [];
  await mounted(createElement(TaskBulkBar, {
    count: 2, members, labels: [], onStatus() {}, onAssignee: (id: string | null) => { assigned.push(id); }, onPriority() {}, onChange() {}, onDelete() {}, onCancel() {},
  }), async (host, act) => {
    await act(() => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Assignee')!.click());
    const row = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((button) => button.textContent!.includes('Robin'))!;
    assert.match(row.parentElement!.textContent!, /Ask Dana for access/);
    await act(() => row.click());
    assert.deepEqual(assigned, []);
  });

  const { normalizeModuleMembersResponse } = await import('@/lib/modules');
  assert.deepEqual(normalizeModuleMembersResponse(members).map((member) => member.askForAccess), [ASK, undefined]);
});

test('a mention of an agent this person may not use offers no request', async () => {
  const { NativeReferenceLabel } = await import('@/components/native-reference-chip');
  const draw = (extra: Partial<NativeProjection>) => renderToStaticMarkup(createElement(NativeReferenceLabel, { item: item('robin', 'Robin', extra), onOpen() {}, onRequest() {} }));
  assert.match(draw({}), />Request</);
  const refused = draw({ ask_for_access: ASK });
  assert.match(refused, /@Robin/);
  assert.doesNotMatch(refused, /Request/);
});

test('the line for the sender is read from the answer to what they sent', async () => {
  const { agentAccessNotice } = await import('@/lib/agent-access');
  assert.equal(agentAccessNotice({ id: 'm1', agent_access_notice: 'Robin won’t respond. Ask Dana for access.' }), 'Robin won’t respond. Ask Dana for access.');
  for (const answer of [null, {}, { agent_access_notice: '' }, { agent_access_notice: 4 }]) assert.equal(agentAccessNotice(answer), null);
});

test('an agent that is not in the room is marked in the list, and can still be picked', async () => {
  const { NativeMentionPopup } = await import('@/components/editor/native-mention-popup');
  const picked: string[] = [];
  const items = [item('ember', 'Ember', { not_in_room: true, description: 'Research' })];
  await mounted(createElement(NativeMentionPopup, { items, command: (chosen) => picked.push(chosen.label!) }), async (host, act) => {
    const option = host.querySelector<HTMLButtonElement>('[role="option"]')!;
    assert.match(option.textContent!, /Ember.*Not in this room/);
    assert.equal(option.getAttribute('aria-disabled'), null);
    await act(() => option.click());
    assert.deepEqual(picked, ['Ember']);
  });
});

test('the sender gets no setup notice for a person named Claude, including one newly added', async t => {
  const { sayAgentsNotInRoom } = await import('@/lib/agent-access');
  const { api } = await import('@/lib/api');
  const { setActiveSessionCacheScope } = await import('@/lib/session-cache');
  setActiveSessionCacheScope('chat-session');
  t.after(() => setActiveSessionCacheScope(null));
  const people = [{ name: 'Dana', kind: 'human' }, { name: 'Claude', kind: 'human' }];
  t.mock.method(api, 'get', async () => Response.json(people));
  const said: string[] = [];
  for (const members of [people, people.slice(0, 1)]) {
    await sayAgentsNotInRoom({}, 'room', notice => said.push(notice.message), { text: '@CLAUDE help', members });
  }
  assert.deepEqual(said, []);
});

test('the sender notice ignores code, quotes, links and chosen mentions, even beside a plain handle', async t => {
  const { sayAgentsNotInRoom } = await import('@/lib/agent-access');
  const { api } = await import('@/lib/api');
  const { setActiveSessionCacheScope } = await import('@/lib/session-cache');
  setActiveSessionCacheScope('chat-session');
  t.after(() => setActiveSessionCacheScope(null));
  const members = [{ name: 'Dana', kind: 'human' }];
  const read = t.mock.method(api, 'get', async () => Response.json(members));
  const said: string[] = [];
  const send = (html: string, text = 'Try @chatgpt here') => sayAgentsNotInRoom({}, 'room', notice => said.push(notice.message), { text, html, members });
  for (const html of [
    '<p>Try <code>@chatgpt</code> here</p>', '<pre><code>Try @chatgpt here</code></pre>',
    '<blockquote><p>Try <strong>@chatgpt</strong> here</p></blockquote>',
    '<p>Try <a href="https://example.org/">@chatgpt</a> here</p>',
    '<p>Try <span data-mention-uuid="human">@chatgpt</span> here</p>',
    '<p>Try <span data-deft-ref-kind="person" data-deft-ref-id="human">@chatgpt</span> here</p>',
    '<p>Try `ask @chatgpt here` instead.</p>', '<p>```</p><p>@chatgpt help</p><p>```</p>',
    '<p>&gt; Try @chatgpt here</p>', '<p>[Try @chatgpt here](https://example.org)</p>',
    '<p>Try <q>ask @chatgpt here</q></p>', '<p>Try ``ask @chatgpt here``</p>',
    '<p>~~~</p><p>Try @chatgpt here</p><p>~~~</p>',
    '<p>```ts</p><p>@chatgpt help</p>', '<p>~~~</p><p>@chatgpt help</p>',
    '<p>Tell them "ask @chatgpt for help"</p>', '<p>She said “ask @chatgpt here”</p>',
    '<p>Begin forwarded message:</p><p>@chatgpt help</p>',
    '<p>--- Forwarded message ---</p><p>@chatgpt help</p>',
    '<p>-----Original Message-----</p><p>@chatgpt help</p>',
    '<p>See [ask @chatgpt here](https://example.org/?a[0]=1)</p>',
  ]) await send(html);
  assert.deepEqual([...said], []);
  assert.equal(read.mock.callCount(), 0);
  await send('<p>Try <code>@chatgpt</code> here</p><p>@codex help</p>', 'Try @chatgpt here\n@codex help');
  assert.deepEqual(said, ["@codex isn't connected, so it won't reply."]);
});

test('a typed handle outside pasted Markdown still gets a notice', async t => {
  const { sayAgentsNotInRoom } = await import('@/lib/agent-access');
  const { api } = await import('@/lib/api');
  const { setActiveSessionCacheScope } = await import('@/lib/session-cache');
  setActiveSessionCacheScope('chat-session');
  t.after(() => setActiveSessionCacheScope(null));
  const members = [{ name: 'Member', kind: 'human' }];
  t.mock.method(api, 'get', async () => Response.json(members));
  for (const text of [
    'Run `npm test` then ask @codex',
    'See [docs](https://example.com) and ask @codex',
    '> quoted @chatgpt here\n@codex help',
    '[ask @chatgpt here](https://example.com) then @codex',
    '```\n@chatgpt help\n```\n@codex help',
    '~~~\n@chatgpt help\n~~~\n@codex help',
    '@codex what does a lone ` mean?',
    'Use ``` for code blocks then ask @codex',
    'Use ~~~ then ask @codex',
    '~~~ separator then ask @codex',
    '```\n> ```\n@codex help',
    '~~~\n> ~~~\n@codex help',
    'Tell them “ask @chatgpt here” then @codex help',
    '@codex help\n-----Original Message-----\n@chatgpt help',
  ]) {
    const said: string[] = [];
    const html = '<p>' + text.replaceAll('>', '&gt;').replaceAll('\n', '</p><p>') + '</p>';
    await sayAgentsNotInRoom({}, 'room', notice => said.push(notice.message), { text, html, members });
    assert.deepEqual(said, ["@codex isn't connected, so it won't reply."], text);
  }
});

test('the sender reads that an agent is not in the room, with "Add to room" only where they may add it', async () => {
  const { sayAgentsNotInRoom, onAddAgentToRoom } = await import('@/lib/agent-access');
  const said: Array<{ message: string; action?: { label: string; run: () => Promise<void | 'stay'> } }> = [];
  const line = (can_add: boolean) => ({ agents_not_in_room: [{ user_id: 'ember', message: 'Ember isn’t in this room, so it can’t see your message.', can_add }] });
  sayAgentsNotInRoom(line(true), 'room-1', (toast) => said.push(toast));
  sayAgentsNotInRoom(line(false), 'room-1', (toast) => said.push(toast));
  for (const answer of [null, {}, { agents_not_in_room: 'no' }, { agents_not_in_room: [{}] }]) sayAgentsNotInRoom(answer, 'room-1', (toast) => said.push(toast));
  assert.deepEqual(said.map((toast) => [toast.message, toast.action?.label]), [
    ['Ember isn’t in this room, so it can’t see your message.', 'Add to room'], ['Ember isn’t in this room, so it can’t see your message.', undefined],
  ]);

  const asked: string[] = [];
  const stop = [onAddAgentToRoom('room-1', (id) => asked.push(`1:${id}`)), onAddAgentToRoom('room-2', (id) => asked.push(`2:${id}`))];
  await said[0]!.action!.run();
  assert.deepEqual(asked, ['1:ember'], 'only that room asks about adding it');
  stop.forEach((end) => end());
});

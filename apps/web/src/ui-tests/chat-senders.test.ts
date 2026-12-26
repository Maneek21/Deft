/**
 * Who wrote each message, in the real channel and thread (170): the production
 * SpaceChat and ThreadPanel, with only the network, socket, session and message
 * box replaced, drawn in an in-memory page.
 *
 * Everyone is online here, so a missing dot is the component's own decision.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { Window } = createRequire(path.join(web, '../../packages/doc-schema/package.json'))('happy-dom');
const file = (relative: string) => JSON.stringify(path.join(web, relative));

const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 10, minute)).toISOString();
const message = (id: string, name: string, kind: string | undefined, minute: number, extra: object = {}) => ({
  id, space_id: 's1', user_id: `u-${id}`, user_name: name, user_avatar: null, ...(kind ? { user_kind: kind } : {}),
  content: `Hello from ${id}`, is_deleted: false, is_pinned: false, edited_at: null, created_at: at(minute),
  reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [], files: [], parent_id: null, metadata: null, ...extra,
});
const MESSAGES = [
  message('nadia', 'Nadia', 'human', 0),
  message('namesake', 'Defty', 'human', 1),
  message('defty', 'Defty', 'agent', 2),
  message('forge', 'Forge', 'agent', 3, { metadata: { is_agent_reply: true, model: 'forge-1' } }),
  message('paused', 'Fern', 'agent', 4),
  message('stopped', 'Finch', 'agent', 5),
  message('over', 'Flint', 'agent', 6),
  message('hook', 'Deploys', 'system', 7, { metadata: { channel_hook: { hook_id: 'h1', name: 'Deploys' } } }),
];
const working = { is_active: true, unhealthy: false, daily_cost_cents: 0, daily_budget_cents: 10_000 };
const EMPLOYEES = [
  { user_id: 'u-forge', id: 'e-forge', name: 'Forge', ...working },
  { user_id: 'u-paused', id: 'e-paused', name: 'Fern', ...working, is_active: false },
  { user_id: 'u-stopped', id: 'e-stopped', name: 'Finch', ...working, unhealthy: true },
  { user_id: 'u-over', id: 'e-over', name: 'Flint', ...working, daily_cost_cents: 10_000 },
];
const MEMBERS = MESSAGES.filter((entry) => entry.id !== 'hook').map((entry) => ({
  id: entry.user_id, name: entry.user_name, kind: entry.user_kind, email: `${entry.id}@example.test`, avatar_url: null, role: 'member',
}));
const direct = (id: string, type: string, ...others: string[]) => ({ id, name: id, type, description: null, is_default: false, member_ids: ['u-priya', ...others] });
const SPACES = [
  direct('d-nadia', 'dm', 'u-nadia'), direct('d-defty', 'dm', 'u-defty'), direct('d-forge', 'dm', 'u-forge'),
  direct('d-group', 'group_dm', 'u-nadia', 'u-forge'),
];

const ENTRY = `
import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '@/lib/api';
import { AuthContext, useAuth } from '@/lib/auth-context';
import { ChatContext } from '@/lib/chat-context';
import { Sidebar } from ${file('src/components/sidebar.tsx')};
import { MentionAutocomplete } from ${file('src/components/mention-autocomplete.tsx')};
import { PublicSpacePreview } from ${file('src/components/public-space-preview.tsx')};
import { SpaceMembersPanel } from ${file('src/components/space-members-panel.tsx')};
import { SpaceChat } from ${file('src/components/space-chat.tsx')};
import { ThreadPanel } from ${file('src/components/thread-panel.tsx')};
const { messages, members, spaces } = globalThis.__senders;
// The list of names keeps what it loads only for the same signed-in session.
const token = 'h.' + btoa(JSON.stringify({ id: 'u-priya', org_id: 'org-1', sid: 'test' })) + '.s';
api.getAccessToken = () => token;
// The chat listens for live messages only with a session.
localStorage.setItem('deft-access-token', token);
const presence = new Map(messages.map((m) => [m.user_id, 'online']));
const context = { spaces: [{ id: 's1', name: 'launch', type: 'public', description: null, topic: null, is_default: false }], activeSpaceId: 's1',
  setActiveSpaceId() {}, syncActiveSpaceIdFromUrl() {}, presence, threadMessage: null, setThreadMessage(opened) { if (opened) globalThis.__senders.opened = opened; }, unreadCounts: new Map(globalThis.__senders.unread ?? []),
  mentionCounts: new Map(), markSpaceRead() {}, refreshSpaces() {}, orgMembers: members, openDmWith: async (id) => { (globalThis.__senders.dms ??= []).push(id); return false; }, huddleBusy: false,
  huddleError: null, clearHuddleError() {}, activeHuddles: new Map() };
const surface = globalThis.__senders.surface === 'thread'
  ? createElement(ThreadPanel, { parentMessage: messages[0], spaceId: 's1', spaceName: 'launch', isDm: false, broadcasts: false, onClose() {} })
  : globalThis.__senders.surface === 'side menu'
  ? createElement(function Drawer() {
      // The phone's menu: open or shut as the page keeps it, and every change written down.
      const [open, setOpen] = useState(Boolean(globalThis.__senders.mobileOpen));
      return createElement(Sidebar, { spaces, activeSpaceId: 's1', onSelectSpace() {}, presence, mobileOpen: open, setMobileOpen(next) { (globalThis.__senders.drawer ??= []).push(next); setOpen(next); } });
    })
  : globalThis.__senders.surface === 'members'
  ? createElement(SpaceMembersPanel, { spaceId: 's1', spaceName: 'launch', spaceType: 'public', onClose() {} })
  : globalThis.__senders.surface === 'preview'
  ? createElement(PublicSpacePreview, { spaceId: 's1', ready: true, initialThreadId: 'nadia' })
  : globalThis.__senders.surface === 'names'
  ? createElement(MentionAutocomplete, { query: '', onSelect(chosen) { globalThis.__senders.chosen = chosen; }, onClose() {} })
  : createElement(SpaceChat, { spaceId: 's1', spaceName: 'launch', spaceType: 'public' });
globalThis.__senders.root = createRoot(document.getElementById('root'));
globalThis.__senders.root.render(createElement(AuthContext.Provider, { value: useAuth() },
  createElement(ChatContext.Provider, { value: context }, surface)));
`;

let code = '';
before(async () => {
  const result = await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@': path.join(web, 'src'),
    },
    plugins: [{
      name: 'boundaries',
      setup(b: any) {
        // The session knows Defty's user id, as GET /api/auth/me says it.
        b.onResolve({ filter: /^@\/lib\/auth-context$/ }, () => ({ path: 'session', namespace: 'session' }));
        b.onLoad({ filter: /.*/, namespace: 'session' }, () => ({ loader: 'tsx', resolveDir: web, contents: `
          import { useAuth as base } from ${file('test/mounted/deft-auth.tsx')};
          export * from ${file('test/mounted/deft-auth.tsx')};
          const value = base();
          const session = { ...value, org: { ...value.org, defty_user_id: 'u-defty' } };
          export function useAuth() { return session; }` }));
        // The message box is not under test, and needs a real browser.
        b.onResolve({ filter: /^\.\/rich-composer$/ }, () => ({ path: 'composer', namespace: 'composer' }));
        b.onLoad({ filter: /.*/, namespace: 'composer' }, () => ({ loader: 'js', contents: 'export const RichComposer = () => null; export const SCHEDULE_WITH_DOCUMENTS = "";' }));
      },
    }],
  });
  code = result.outputFiles.find((output: { path: string }) => !output.path.endsWith('.css')).text;
});

const open: Array<() => Promise<void>> = [];
after(async () => { for (const close of open) await close(); });

async function show(surface: 'channel' | 'thread' | 'side menu' | 'members' | 'names' | 'preview', extra: { unread?: Array<[string, number]>; employees?: object[]; mobileOpen?: boolean } = {}) {
  const window = new Window({ url: 'http://127.0.0.1/chat?space=s1', settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  window.document.body.innerHTML = '<div id="root"></div>';
  // The phone's menu closes by itself in a window wide enough for the menu beside the page.
  if (extra.mobileOpen) window.happyDOM.setViewport({ width: 360, height: 780 });
  window.__senders = { surface, messages: MESSAGES, members: MEMBERS, spaces: SPACES, unread: extra.unread, mobileOpen: extra.mobileOpen };
  window.__deftApiOverride = (_method: string, bare: string) => {
    if (bare === '/api/messages/s1') return { body: { messages: MESSAGES, next_cursor: null } };
    if (bare === '/api/spaces/s1') return { body: { id: 's1', name: 'launch', type: 'public' } };
    if (bare === '/api/messages/nadia/thread') return { body: { parent: MESSAGES[0], replies: MESSAGES.slice(1) } };
    if (bare.startsWith('/api/members/u-')) {
      // As the server answers: a paused agent and a webhook are in no member list.
      if (['/api/members/u-paused', '/api/members/u-hook'].includes(bare)) return { status: 404, body: { error: 'Member not found', code: 'NOT_FOUND' } };
      const sender = MESSAGES.find((entry) => `/api/members/${entry.user_id}` === bare)!;
      return { body: { id: sender.user_id, name: sender.user_name, kind: sender.user_kind, email: '', avatar_url: null, role: 'member', last_seen_at: null } };
    }
    if (bare === '/api/members' || bare === '/api/spaces/s1/members') return { body: MEMBERS };
    if (bare === '/api/agent-employees') return { body: extra.employees ?? EMPLOYEES };
    return undefined;
  };
  const problems: string[] = [];
  window.addEventListener('error', (event: any) => problems.push(String(event.error?.stack ?? event.message).slice(0, 400)));
  window.console.error = (...args: unknown[]) => { problems.push(args.map(String).join(' ').slice(0, 400)); };
  // React's development build marks its work on the timeline; this page has none.
  window.console.timeStamp = () => {};
  window.eval(code);
  open.push(async () => { window.__senders.root?.unmount(); await window.happyDOM.close(); });
  const started = Date.now();
  // The last thing to arrive: an agent's state, or where no state shows, the last row.
  const last = { names: 'Flint', preview: 'Hello from hook', channel: 'Stopped', thread: 'Stopped', 'side menu': 'Stopped', members: 'Stopped' }[surface];
  while (!window.document.body.textContent.includes(last)) {
    assert.ok(Date.now() - started < 15_000, `the rows and the agents' states: ${window.document.body.textContent.slice(0, 600)}\n${problems.join('\n')}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return window.document;
}

/** The row of one message: the closest ancestor that holds its avatar too. */
function row(document: any, id: string) {
  const text = [...document.querySelectorAll('.message-content, p, span, div')]
    .filter((element: any) => element.textContent.trim() === `Hello from ${id}`).at(-1);
  assert.ok(text, `the message from ${id}`);
  let element = text;
  while (element && !element.querySelector('[data-avatar]')) element = element.parentElement;
  assert.ok(element, `${id} has an avatar`);
  return element;
}

for (const surface of ['channel', 'thread'] as const) {
  test(`${surface}: people are circles, agents squares with the word Agent, a webhook has a plug and no tag`, async () => {
    const document = await show(surface);
    const seen = Object.fromEntries(MESSAGES.map(({ id }) => {
      const element = row(document, id);
      const avatar = element.querySelector('[data-avatar]');
      return [id, {
        shape: /rounded-(full|\[10px\])/.exec(avatar.className)?.[1],
        fill: /background: ?var\((--[\w-]+)\)/.exec(avatar.getAttribute('style'))?.[1]?.replace(/-\d-bg$/, ''),
        plug: Boolean(avatar.querySelector('.lucide-plug')),
        online: element.querySelector('[style*="--status-green"]') !== null,
        words: [...element.querySelectorAll('span')].map((span: any) => span.textContent.trim())
          .filter((words: string) => ['Agent', 'BOT', 'AI', 'Paused', 'Stopped', 'Over budget'].includes(words)),
      }];
    }));
    const online = surface === 'channel';
    const person = { shape: 'full', fill: '--person-tint', plug: false, online, words: [] };
    const agent = { shape: '[10px]', fill: '--agent-square-bg', plug: false, online: false, words: ['Agent'] };
    assert.deepEqual(seen, {
      nadia: person,
      namesake: person,
      defty: { ...agent, fill: '--defty-square-bg' },
      forge: agent,
      paused: { ...agent, words: ['Agent', 'Paused'] },
      stopped: { ...agent, words: ['Agent', 'Stopped'] },
      over: agent,
      hook: { shape: 'full', fill: '--surface-container-high', plug: true, online: false, words: [] },
    });
  });
}

test('the profile card keeps the shape and says the state, and only a person is online there', async () => {
  const document = await show('channel');
  const card = async (id: string, name: string) => {
    row(document, id).querySelector('[data-avatar]').click();
    const started = Date.now();
    for (;;) {
      const open = document.querySelector('.fixed.w-\\[280px\\]');
      if (open?.querySelector('[data-avatar]') && open.textContent.includes(name)) return open;
      assert.ok(Date.now() - started < 5_000, `the card of ${id}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  const facts = async (id: string, name: string) => {
    const open = await card(id, name);
    const avatar = open.querySelector('[data-avatar]');
    const seen = {
      square: avatar.className.includes('rounded-[10px]'),
      dot: open.querySelector('[style*="--status-green"]') !== null,
      active: open.textContent.includes('Active now'),
      offline: open.textContent.includes('Offline'),
      message: [...open.querySelectorAll('button')].some((button: any) => button.textContent.trim() === 'Message'),
      words: ['Agent', 'Paused', 'Stopped', 'Over budget'].filter((word) => [...open.querySelectorAll('span')].some((span: any) => span.textContent.trim() === word)),
    };
    open.querySelector('button').click();
    return seen;
  };
  const agent = { square: true, dot: false, active: false, offline: false, message: true };
  assert.deepEqual(await facts('nadia', 'Nadia'), { square: false, dot: true, active: true, offline: false, message: true, words: [] });
  // Not in the member list: what the message said of its sender, and nothing to do.
  assert.deepEqual(await facts('paused', 'Fern'), { ...agent, message: false, words: ['Agent', 'Paused'] });
  assert.deepEqual(await facts('over', 'Flint'), { ...agent, words: ['Agent'] });
  assert.deepEqual(await facts('defty', 'Defty'), { ...agent, words: ['Agent'] });
  assert.deepEqual(await facts('hook', 'Deploys'), { ...agent, square: false, message: false, words: [] });
});

test('a thread that opens by itself knows what kind of sender wrote its first message', async () => {
  const document = await show('channel');
  const window = document.defaultView;
  // An agent answers what the reader asked: the thread opens. An answer to somebody else opens nothing here.
  window.__deftDeliver('message:new', message('priya', 'Priya Shah', 'human', 8, { metadata: { note: 'kept' } }));
  window.__deftDeliver('message:new', { ...message('other', 'Forge', 'agent', 9), space_id: 's1', parent_id: 'nadia', metadata: { is_agent_reply: true } });
  window.__deftDeliver('message:new', { ...message('answer', 'Forge', 'agent', 9), space_id: 's1', parent_id: 'priya', metadata: { is_agent_reply: true } });
  const started = Date.now();
  while (!window.__senders.opened) {
    assert.ok(Date.now() - started < 5_000, 'the thread opens');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  // Nothing of it is left out: the thread shows this copy when its own read fails.
  const { id, user_kind, metadata } = window.__senders.opened;
  assert.deepEqual({ id, user_kind, metadata: JSON.parse(JSON.stringify(metadata)) }, { id: 'priya', user_kind: 'human', metadata: { note: 'kept' } });
});

test('a channel read before joining shows who wrote each message, and so does its thread', async () => {
  const document = await show('preview');
  const avatars = [...document.querySelectorAll('[data-avatar]')].map((avatar: any) => avatar.getAttribute('data-avatar'));
  assert.deepEqual(avatars, ['person', 'person', 'defty', 'agent', 'agent', 'agent', 'agent', 'webhook']);
  const bylines = (root: any) => [...root.querySelectorAll('p')].map((line: any) => spoken(line))
    .filter((line) => MESSAGES.some(({ user_name }) => line.startsWith(user_name))).map((line) => line.replace(/ \d.*$/, ''));
  const expected = ['Nadia', 'Defty', 'Defty Agent', 'Forge Agent', 'Fern Agent', 'Finch Agent', 'Flint Agent', 'Deploys'];
  const thread = document.querySelector('section[aria-label="Thread"]');
  const started = Date.now();
  while (bylines(thread).length < expected.length - 1) {
    assert.ok(Date.now() - started < 5_000, `the replies: ${thread.textContent}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.deepEqual(bylines(thread), expected.slice(1));
  thread.remove();
  assert.deepEqual(bylines(document), expected);
});

test('the list of names opens with agents in it: people first, each with its shape, Defty by its id', async () => {
  const document = await show('names');
  const options = [...document.querySelectorAll('button')].filter((button: any) => button.querySelector('[data-avatar]'));
  assert.deepEqual(options.map((option: any) => [
    option.querySelector('[data-avatar]').getAttribute('data-avatar'), spoken(option),
  ]), [
    ['person', 'Nadia'], ['person', 'Defty'],
    ['defty', 'Defty Agent'], ['agent', 'Forge Agent'], ['agent', 'Fern Agent'], ['agent', 'Finch Agent'], ['agent', 'Flint Agent'],
  ]);
  (options[2] as any).click();
  assert.deepEqual({ ...document.defaultView.__senders.chosen }, { type: 'person', id: 'u-defty', name: 'Defty' });
});

/** What a screen reader says for an element: labels instead of content, nothing that is hidden, and tooltips too. */
function spoken(element: any): string {
  if (element.nodeType === 3) return element.textContent;
  if (element.nodeType !== 1 || element.getAttribute('aria-hidden') === 'true') return '';
  const words = element.getAttribute('aria-label') ?? element.getAttribute('alt') ?? [...element.childNodes].map(spoken).join(' ');
  return `${words} ${element.getAttribute('title') ?? ''}`.replace(/\s+/g, ' ').trim();
}
const times = (text: string, name: string) => text.split(new RegExp(`\\b${name}\\b`)).length - 1;

test('a side menu row, a message row and a member row each say a name once', async () => {
  const said: string[] = [];
  const once = (element: any, ...names: string[]) => {
    const words = spoken(element);
    said.push(words);
    for (const name of names) assert.equal(times(words, name), 1, `"${words}" says ${name} once`);
  };

  const sideMenu = await show('side menu');
  const direct = (id: string) => sideMenu.querySelector(`a[href="/chat?space=${id}"]`);
  for (const [id, ...names] of [['d-nadia', 'Nadia'], ['d-defty', 'Defty'], ['d-group', 'Nadia', 'Forge']]) {
    assert.ok(direct(id!).querySelector('[data-avatar]'), `${id} has an avatar`);
    once(direct(id!), ...names);
  }
  // An agent employee is listed once, in the Agent employees list (Q08), not again under Direct messages. It is the
  // same kind of link as a direct message, so it opens in a new tab and closes the phone's menu.
  const links = [...sideMenu.querySelectorAll('a[href="/chat?space=d-forge"]')];
  assert.equal(links.length, 1, 'the agent has one row');
  const agent = links[0] as any;
  assert.ok(agent.querySelector('[data-avatar="agent"]'), 'it has the agent avatar');
  assert.match(agent.parentElement.firstElementChild.textContent, /Agent employees/, 'under Agent employees, not Direct messages');
  once(agent, 'Forge');
  assert.ok(agent.title, 'the row still tells how the agent is connected');

  const channel = await show('channel');
  for (const { id, user_name } of MESSAGES) once(row(channel, id), user_name);

  const members = await show('members');
  for (const { name, email } of MEMBERS) {
    const address = [...members.querySelectorAll('p')].find((line: any) => line.textContent === email) as any;
    let element = address;
    while (!element.querySelector('[data-avatar]')) element = element.parentElement;
    once(element, name);
  }
  assert.equal(said.length, 4 + MESSAGES.length + MEMBERS.length);
});

test('an agent employee row: the chat is an ordinary link with its counts named; with no chat yet it is a button that opens one', async () => {
  // Forge has a chat with 3 new messages and 2 plans waiting; Flint has no chat yet (it is not in the direct messages).
  const sideMenu = await show('side menu', {
    unread: [['d-forge', 3]],
    employees: EMPLOYEES.map((employee) => (employee.name === 'Forge' ? { ...employee, pending_action_count: 2 } : employee)),
  });
  const forge = sideMenu.querySelector('a[href="/chat?space=d-forge"]') as any;
  assert.ok(forge, 'the chat that exists is a link');
  assert.equal(forge.querySelector('[title="3 unread messages"]')?.textContent.trim(), '3', 'the unread count says what it counts');
  assert.equal(forge.querySelector('[title="2 awaiting approval"]')?.textContent.trim(), '2', 'the approvals count says what it counts');
  assert.ok(![...forge.querySelectorAll('span')].some((span: any) => span.textContent.trim() === 'Agent'), 'new messages take the place of the Agent tag');
  assert.equal(forge.querySelector('[title$="awaiting approval"]') !== forge.querySelector('[title$="unread messages"]'), true, 'the two counts are two marks');
  // A title on a span is not part of a link's name: the words are in the row for a screen reader too.
  const readers = [...forge.querySelectorAll('.sr-only')].map((one: any) => one.textContent.trim());
  assert.deepEqual(readers, ['unread messages', 'awaiting approval']);

  const rows = [...sideMenu.querySelectorAll('button')].filter((button: any) => button.textContent.includes('Flint'));
  assert.equal(rows.length, 1, 'no chat yet: one button');
  assert.equal(sideMenu.querySelector('a[href*="u-over"]'), null);
  const closedBefore = (sideMenu.defaultView.__senders.drawer ?? []).length;
  (rows[0] as any).click();
  await new Promise((resolve) => setTimeout(resolve, 50));
  // The test's openDmWith fails: the phone's menu and its scrim lie over the notice column, so it closes first and the error can be read.
  assert.deepEqual([...sideMenu.defaultView.__senders.drawer].slice(closedBefore), [false], 'the menu closes, also when the chat could not be opened');
  assert.deepEqual([...sideMenu.defaultView.__senders.dms], ['u-over'], 'pressing it opens the chat with that agent');
});

test('on a phone, a first chat with an agent that cannot be opened (360 px) leaves the menu: no menu and no dimmed ground over the notice', async () => {
  const sideMenu = await show('side menu', { mobileOpen: true });
  assert.ok(sideMenu.querySelector('.deft-scrim'), 'the dimmed ground is there while the menu is open');
  assert.ok(sideMenu.querySelector('[role="dialog"][aria-label="Navigation"]'), 'and the menu is a dialog');
  const flint = [...sideMenu.querySelectorAll('button')].find((button: any) => button.textContent.includes('Flint')) as any;
  flint.click();
  await new Promise((resolve) => setTimeout(resolve, 50));
  // The test's chat cannot be opened; the failure is told in the notice column, which these two would cover (z 80 over 70).
  assert.equal(sideMenu.querySelector('.deft-scrim'), null, 'the dimmed ground is gone');
  assert.equal(sideMenu.querySelector('[role="dialog"][aria-label="Navigation"]'), null, 'and so is the open menu');
});

const personal = (id: string, name: string, owner: string, extra: object = {}) => ({
  user_id: `u-${id}`, id: `e-${id}`, name, is_active: true, runtime_kind: 'claude_code', personal_agent: 'claude', access_profile: { preset: 'private', owner_user_id: owner }, ...extra,
});
const PRIVATE = { state: 'restricted', title: 'Private', detail: '' };

test('the side menu lists shared agents and your own, and leaves out other people’s', async () => {
  const document = await show('side menu', { employees: [...EMPLOYEES,
    personal('mine', 'Claude (Priya)', 'u-priya'), personal('hers', 'Claude (Nadia)', 'u-nadia', { program_status: PRIVATE }), personal('left', 'Claude (Omar)', '', { access_profile: { preset: 'private', owner_user_id: null } })] });
  const names = [...document.querySelectorAll('.deft-nav-row')].map((each: any) => each.textContent);
  for (const name of ['Forge', 'Claude (Priya)']) assert.ok(names.some((text: string) => text.includes(name)), name);
  for (const name of ['Claude (Nadia)', 'Claude (Omar)']) assert.equal(names.some((text: string) => text.includes(name)), false, name);
});

test('the members of a room show somebody else’s own agent as private', async () => {
  const document = await show('members', { employees: [...EMPLOYEES.slice(1), personal('forge', 'Forge', 'u-nadia', { program_status: PRIVATE })] });
  const name = [...document.querySelectorAll('p')].find((each: any) => each.textContent === 'Forge');
  assert.ok(name.parentElement.textContent.includes('Private'));
});

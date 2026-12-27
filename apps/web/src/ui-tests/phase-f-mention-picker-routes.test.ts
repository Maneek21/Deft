import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement, type ContextType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuthContext } from '@/lib/auth-context';
import { api } from '@/lib/api';
import { setActiveSessionCacheScope } from '@/lib/session-cache';
import { sayAgentsNotInRoom } from '@/lib/agent-access';
import {
  MentionAutocomplete,
  buildMentionPickerModel,
  type MentionMember,
} from '@/components/mention-autocomplete';

const here = dirname(fileURLToPath(import.meta.url));
const pickerPath = resolve(here, '..', 'components', 'mention-autocomplete.tsx');
const aiSettingsPath = resolve(here, '..', 'app', '(app)', 'settings', 'ai', 'page.tsx');
const spaceChatPath = resolve(here, '..', 'components', 'space-chat.tsx');
const threadPanelPath = resolve(here, '..', 'components', 'thread-panel.tsx');

const MEMBERS: MentionMember[] = [
  { id: 'u-ana', name: 'Ana Ortiz', avatar_url: null, kind: 'human' },
  { id: 'u-defty', name: 'Defty', avatar_url: null, kind: 'agent', agent_slug: 'defty', agent_is_active: true },
];

test('connected agent employees with slug claude/chatgpt or handle_aliases match cleanly in the Agents section', () => {
  const membersWithConnectedAgents: MentionMember[] = [
    ...MEMBERS,
    {
      id: 'u-agent-claude',
      name: 'Claude Code',
      avatar_url: null,
      kind: 'agent',
      agent_slug: 'claude',
      agent_wake_mode: 'external_chat',
      agent_is_active: true,
      agent_channel_connected: true,
    },
    {
      id: 'u-agent-staging',
      name: 'Staging Runner',
      avatar_url: null,
      kind: 'agent',
      agent_slug: 'staging-bot',
      agent_wake_mode: 'polling',
      agent_is_active: true,
      agent_channel_connected: false,
    },
    {
      id: 'u-agent-codex',
      name: 'Codex Runner',
      avatar_url: null,
      kind: 'agent',
      agent_slug: 'codex',
      handle_aliases: ['chatgpt'],
      agent_wake_mode: 'manual',
      agent_is_active: true,
    },
  ];

  const claudeModel = buildMentionPickerModel({
    query: 'cla',
    members: membersWithConnectedAgents,
  });
  assert.equal(claudeModel.agents.length, 1);
  assert.equal(claudeModel.agents[0]!.id, 'u-agent-claude');
  assert.equal(claudeModel.unboundAiHandle, null);
  assert.deepEqual(claudeModel.allOptions, [{ type: 'person', id: 'u-agent-claude', name: 'Claude Code' }]);

  const claudeHtml = renderToStaticMarkup(createElement(MentionAutocomplete, {
    query: 'cla',
    initialMembers: membersWithConnectedAgents,
    onSelect() {},
    onClose() {},
  }));
  assert.match(claudeHtml, /Claude Code/);
  assert.match(claudeHtml, /@claude/);
  assert.match(claudeHtml, /Listener/);
  assert.doesNotMatch(claudeHtml, /Workspace AI routes/);
  assert.doesNotMatch(claudeHtml, /isn(?:&#x27;|')t connected as a workspace agent yet/);

  const offlineHtml = renderToStaticMarkup(createElement(MentionAutocomplete, {
    query: 'staging',
    initialMembers: membersWithConnectedAgents,
    onSelect() {},
    onClose() {},
  }));
  assert.match(offlineHtml, /Staging Runner/);
  assert.match(offlineHtml, />Offline</);
  assert.doesNotMatch(offlineHtml, />Listener</);

  const chatgptModel = buildMentionPickerModel({
    query: 'chat',
    members: membersWithConnectedAgents,
  });
  assert.equal(chatgptModel.agents.length, 1);
  assert.equal(chatgptModel.agents[0]!.id, 'u-agent-codex');
  assert.equal(chatgptModel.unboundAiHandle, null);

  const chatgptHtml = renderToStaticMarkup(createElement(MentionAutocomplete, {
    query: 'chat',
    initialMembers: membersWithConnectedAgents,
    onSelect() {},
    onClose() {},
  }));
  assert.match(chatgptHtml, /Codex Runner/);
  assert.match(chatgptHtml, /Manual pickup/);
  assert.doesNotMatch(chatgptHtml, /isn(?:&#x27;|')t connected as a workspace agent yet/);
});

test('a human named Claude stays selectable alongside help for the missing agent', () => {
  const membersWithHumanClaude: MentionMember[] = [
    ...MEMBERS,
    { id: 'u-claude', name: 'Claude', avatar_url: null, kind: 'human' },
  ];

  const model = buildMentionPickerModel({
    query: 'cla',
    members: membersWithHumanClaude,
  });
  assert.equal(model.humans.length, 1);
  assert.equal(model.humans[0]!.id, 'u-claude');
  assert.equal(model.agents.length, 0);
  assert.equal(model.unboundAiHandle, 'claude');

  const html = renderToStaticMarkup(createElement(MentionAutocomplete, {
    query: 'cla',
    initialMembers: membersWithHumanClaude,
    onSelect() {},
    onClose() {},
  }));
  assert.match(html, />Claude</);
  assert.match(html, /data-unbound-ai-guidance="claude"/);
});

function pickerFor(role: string, query: string) {
  const value = { user: { role } } as ContextType<typeof AuthContext>;
  return renderToStaticMarkup(createElement(AuthContext.Provider, { value }, createElement(MentionAutocomplete, {
    query, initialMembers: MEMBERS, onSelect() {}, onClose() {},
  })));
}

test('owners and admins can choose a personal connection or connect a workspace agent', () => {
  for (const [query, handle] of [['cla', 'claude'], ['chat', 'chatgpt'], ['@CODEX', 'codex']] as const) {
    const model = buildMentionPickerModel({
      query,
      members: MEMBERS,
    });
    assert.equal(model.agents.length, 0);
    assert.equal(model.unboundAiHandle, handle);

    const html = pickerFor('owner', query);
    assert.match(html, new RegExp(`data-unbound-ai-guidance="${handle}"`));
    assert.match(html, new RegExp(`@${handle} isn(?:&#x27;|')t connected as a workspace agent yet\\.`));
    assert.match(html, /href="\/settings\/mcp-access"/);
    assert.match(html, /Use Deft inside (Claude|ChatGPT|Codex)/);
    assert.match(html, /href="\/settings\/agent-employees\/create"/);
    assert.match(html, /Connect a workspace agent/);
    assert.match(pickerFor('admin', query), /href="\/settings\/agent-employees\/create"/);
    assert.doesNotMatch(html, /\/settings\/ai/);
    assert.doesNotMatch(html, /Workspace AI routes/i);
    assert.doesNotMatch(html, /workspace provider|API key|handle route/i);
  }

  const peopleOnlyModel = buildMentionPickerModel({
    query: 'cla',
    members: MEMBERS,
    peopleOnly: true,
  });
  assert.equal(peopleOnlyModel.unboundAiHandle, null);

  // A comment on a document offers no Defty, which answers none; the agents that do answer stay.
  const defty = MEMBERS.find((member) => member.name === 'Defty')!;
  const names = (withoutUserId: string | null) => buildMentionPickerModel({ query: '', members: MEMBERS, peopleOnly: true, withoutUserId }).allOptions.map((option) => option.name);
  assert.ok(names(null).includes('Defty'));
  assert.deepEqual(names(defty.id), names(null).filter((name) => name !== 'Defty'));
  // Its name, written out, does not end the list for a person whose name begins with it.
  const marsh: MentionMember = { id: 'u-marsh', name: 'Defty Marsh', avatar_url: null, kind: 'human' };
  const written = buildMentionPickerModel({ query: 'defty ', members: [...MEMBERS, marsh], peopleOnly: true, withoutUserId: defty.id });
  assert.deepEqual(written.allOptions.map((option) => option.name), ['Defty Marsh']);
});

for (const role of ['member', 'guest']) {
  test(`the old picker tells a ${role} whom to ask and offers only personal settings`, () => {
    const html = pickerFor(role, 'chatgpt');
    assert.doesNotMatch(html, /agent-employees\/create/);
    assert.match(html, /Ask a workspace owner or admin/);
    assert.match(html, /href="\/settings\/mcp-access"/);
  });
}

test('a stale list or a failed check cannot tell the sender that a connected agent is missing', async t => {
  setActiveSessionCacheScope('room-session');
  t.after(() => setActiveSessionCacheScope(null));
  const notices: string[] = [];
  const send = () => sayAgentsNotInRoom({}, 'room', toast => notices.push(toast.message), { text: '@claude help', members: MEMBERS });
  const read = t.mock.method(api, 'get', async () => Response.json([...MEMBERS, { name: 'Coding Buddy', kind: 'agent', agent_slug: 'claude' }]));
  await send();
  assert.deepEqual([...notices], []);
  read.mock.mockImplementation(async () => Response.json([], { status: 503 }));
  await send();
  read.mock.mockImplementation(async () => { throw new Error('offline'); });
  await send();
  read.mock.mockImplementation(async () => Response.json([]));
  await send();
  assert.deepEqual(notices, []);
});

test('a plain typed handle gets one sender notice, with no false notice for aliases, partial names or picked references', async t => {
  const members = [...MEMBERS, { kind: 'agent', name: 'Helper', agent_slug: 'codex', agent_handle_aliases: ['Claude'] }];
  setActiveSessionCacheScope('room-session');
  t.after(() => setActiveSessionCacheScope(null));
  const read = t.mock.method(api, 'get', async (_path: string) => Response.json(members));
  const notices: string[] = [];
  const send = (text: string) => sayAgentsNotInRoom({}, 'room', toast => notices.push(toast.message), { text, members });
  for (const text of ['@claude', '@CODEX', 'a@chatgpt.com', '@chatgpt-bot', '@chat', '<@user|ChatGPT>', '[[deft:person:chatgpt]]']) await send(text);
  assert.deepEqual([...notices], []);
  await sayAgentsNotInRoom({ agent_access_notice: 'Ask Dana' }, 'room', toast => notices.push(toast.message), { text: '@chatgpt', members });
  assert.deepEqual([...notices], [], 'leave a server notice alone');
  assert.equal(read.mock.callCount(), 0);
  await send('Hello @ChatGPT, are you there? @chatgpt');
  assert.equal(read.mock.callCount(), 1);
  assert.equal(read.mock.calls[0]!.arguments[0], '/api/members');
  assert.deepEqual(notices, ["@chatgpt isn't connected, so it won't reply."]);
});

test('Workspace AI routes and handle_routes are removed from mention-autocomplete.tsx and settings/ai/page.tsx', () => {
  const pickerSource = readFileSync(pickerPath, 'utf8');
  assert.doesNotMatch(pickerSource, /Workspace AI routes/);
  assert.doesNotMatch(pickerSource, /handle_routes/);
  assert.doesNotMatch(pickerSource, /\/api\/members\/handle-routes/);
  assert.doesNotMatch(pickerSource, /data-workspace-route/);
  assert.doesNotMatch(pickerSource, /WorkspaceHandleRouteSummary/);

  const rawTailwindColor = /\b(?:bg|text|border|ring|fill|stroke|from|to|via)-(?:slate|gray|zinc|red|amber|green|emerald|blue|indigo|purple)-\d{2,3}\b/;
  assert.doesNotMatch(pickerSource, rawTailwindColor, 'must not use raw Tailwind color utility classes');
  assert.doesNotMatch(pickerSource, /#[0-9a-fA-F]{3,8}\b/, 'must not use raw #hex color literals');

  const aiSettingsSource = readFileSync(aiSettingsPath, 'utf8');
  assert.doesNotMatch(aiSettingsSource, /handle_routes/);
  assert.doesNotMatch(aiSettingsSource, /HandleRoutesSection|HandleRouteCard|AddCustomHandleCard/);
  assert.doesNotMatch(aiSettingsSource, /Handle routes|Workspace @handle routes/);
  assert.match(aiSettingsSource, /data-defty-ai-scope-callout/);
  assert.match(aiSettingsSource, /href="\/settings\/mcp-access"/);
  assert.match(aiSettingsSource, /href="\/settings\/agent-employees"/);
});

test('space-chat.tsx and thread-panel.tsx no longer render via @ Defty handle-route attribution', () => {
  const spaceChatSource = readFileSync(spaceChatPath, 'utf8');
  const threadPanelSource = readFileSync(threadPanelPath, 'utf8');

  for (const [label, source] of [
    ['space-chat.tsx', spaceChatSource],
    ['thread-panel.tsx', threadPanelSource],
  ] as const) {
    assert.doesNotMatch(source, /via @/, `${label} must not render via @ attribution`);
    assert.doesNotMatch(source, /routed_handle/, `${label} must not reference routed_handle`);
    assert.doesNotMatch(source, /routed_model/, `${label} must not reference routed_model`);
    assert.doesNotMatch(source, /data-defty-route-attribution/, `${label} must not render Defty route attribution badge`);
  }
});

test('mounted MentionAutocomplete preserves agent_channel_connected through /api/members normalization for connected, offline, manual, paused, and unknown agents', async () => {
  const { createRequire } = await import('node:module');
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { api } = await import('@/lib/api');

  const requireDoc = createRequire(resolve(here, '..', '..', '..', '..', 'packages', 'doc-schema', 'package.json'));
  const { Window } = requireDoc('happy-dom') as { Window: new (opts?: { url?: string }) => any };
  const win = new Window({ url: 'https://workspace.example.test/spaces/general' });
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const prevStorage = (globalThis as any).localStorage;
  const prevAct = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  const origGet = api.get.bind(api);
  const origGetAccessToken = api.getAccessToken.bind(api);

  Object.assign(globalThis, {
    window: win,
    document: win.document,
    localStorage: win.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const fakePayload = Buffer.from(JSON.stringify({ id: 'u-ana', org_id: 'org-1', sid: 'sess-1' })).toString('base64url');
  const fakeToken = `eyJhbGciOiJub25lIn0.${fakePayload}.sig`;
  (api as any).getAccessToken = () => fakeToken;
  win.localStorage.setItem('deft-access-token', fakeToken);

  const fixtureMembers = [
    { id: 'agent-connected', kind: 'agent', name: 'Runner Live', agent_slug: 'runner-live', agent_wake_mode: 'polling', agent_is_active: true, agent_channel_connected: true },
    { id: 'agent-offline', kind: 'agent', name: 'Runner Down', agent_slug: 'runner-down', agent_wake_mode: 'polling', agent_is_active: true, agent_channel_connected: false },
    { id: 'agent-unknown', kind: 'agent', name: 'Runner New', agent_slug: 'runner-new', agent_wake_mode: 'polling', agent_is_active: true },
    { id: 'agent-manual', kind: 'agent', name: 'Runner Manual', agent_slug: 'runner-manual', agent_wake_mode: 'manual', agent_is_active: true, agent_channel_connected: false },
    { id: 'agent-paused', kind: 'agent', name: 'Runner Paused', agent_slug: 'runner-paused', agent_wake_mode: 'polling', agent_is_active: false, agent_channel_connected: true },
    // As a guest is told of them.
    { id: 'agent-here', kind: 'agent', name: 'Runner Here', agent_slug: 'runner-here', agent_is_active: true, agent_channel_connected: true },
    { id: 'agent-away', kind: 'agent', name: 'Runner Away', agent_slug: 'runner-away', agent_is_active: true, agent_channel_connected: false },
  ];

  const requestedUrls: string[] = [];
  (api as any).get = async (url: string) => {
    requestedUrls.push(url);
    if (url === '/api/members') return Response.json(fixtureMembers);
    if (url === '/api/groups') return Response.json([]);
    return Response.json([]);
  };

  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(createElement(MentionAutocomplete, {
        query: 'runner',
        onSelect() {},
        onClose() {},
      }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    assert.ok(requestedUrls.includes('/api/members'), 'picker must fetch /api/members');
    const buttons = Array.from(container.querySelectorAll('button')).map((b: any) => b.textContent ?? '');
    const rowFor = (name: string) => buttons.find((text) => text.includes(name)) ?? '';

    assert.match(rowFor('Runner Live'), /Listener/, 'connected polling agent must show Listener');
    assert.doesNotMatch(rowFor('Runner Live'), /Not connected|Offline/);
    assert.match(rowFor('Runner Down'), /Offline/, 'disconnected polling agent must show Offline');
    assert.doesNotMatch(rowFor('Runner Down'), /Not connected|Listener/);
    assert.match(rowFor('Runner New'), /Not connected/, 'unknown connection status must show Not connected');
    assert.match(rowFor('Runner Manual'), /Manual pickup/, 'manual wake mode must show Manual pickup');
    assert.match(rowFor('Runner Paused'), /Paused/, 'inactive agent must show Paused');
    assert.match(rowFor('Runner Here'), /Listener/);
    assert.match(rowFor('Runner Away'), /Offline/);
  } finally {
    await act(async () => {
      root.unmount();
    });
    (api as any).get = origGet;
    (api as any).getAccessToken = origGetAccessToken;
    if (prevWindow === undefined) delete (globalThis as any).window; else (globalThis as any).window = prevWindow;
    if (prevDocument === undefined) delete (globalThis as any).document; else (globalThis as any).document = prevDocument;
    if (prevStorage === undefined) delete (globalThis as any).localStorage; else (globalThis as any).localStorage = prevStorage;
    if (prevAct === undefined) delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT; else (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prevAct;
    await win.happyDOM.close();
  }
});

test('restricted agents explain access without being selectable by keyboard or pointer', () => {
  const members: MentionMember[] = [{ id: 'restricted', name: 'Research', kind: 'agent', avatar_url: null, agent_can_invoke: false }];
  const model = buildMentionPickerModel({ query: 'research', members });
  assert.deepEqual(model.allOptions, []);
  const html = renderToStaticMarkup(createElement(MentionAutocomplete, {
    query: 'research', initialMembers: members, onSelect() {}, onClose() {},
  }));
  assert.match(html, /Ask an admin for access/);
  assert.doesNotMatch(html, /<button/);
});

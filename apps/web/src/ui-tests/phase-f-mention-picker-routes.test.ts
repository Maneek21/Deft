import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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

test('a human named Claude matches in People and suppresses the unbound guidance card', () => {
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
  assert.equal(model.unboundAiHandle, null);

  const html = renderToStaticMarkup(createElement(MentionAutocomplete, {
    query: 'cla',
    initialMembers: membersWithHumanClaude,
    onSelect() {},
    onClose() {},
  }));
  assert.match(html, />Claude</);
  assert.doesNotMatch(html, /data-unbound-ai-guidance=/);
});

test('unbound @claude and @chatgpt render the two honest CTAs (Personal MCP and Connected Agent) with zero workspace-route copy', () => {
  for (const [query, handle] of [['cla', 'claude'], ['chat', 'chatgpt']] as const) {
    const model = buildMentionPickerModel({
      query,
      members: MEMBERS,
    });
    assert.equal(model.agents.length, 0);
    assert.equal(model.unboundAiHandle, handle);

    const html = renderToStaticMarkup(createElement(MentionAutocomplete, {
      query,
      initialMembers: MEMBERS,
      onSelect() {},
      onClose() {},
    }));
    assert.match(html, new RegExp(`data-unbound-ai-guidance="${handle}"`));
    assert.match(html, new RegExp(`@${handle} isn(?:&#x27;|')t connected as a workspace agent yet\\.`));
    assert.match(html, /href="\/settings\/mcp-access"/);
    assert.match(html, /Use Deft inside Claude \/ ChatGPT \(Personal MCP\)/);
    assert.match(html, /href="\/settings\/agent-employees\/create"/);
    assert.match(html, /Put Claude \/ ChatGPT on call here \(Connected Agent\)/);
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

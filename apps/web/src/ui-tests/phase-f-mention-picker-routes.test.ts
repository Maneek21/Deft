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
  type WorkspaceHandleRouteSummary,
} from '@/components/mention-autocomplete';
import { mentionSelectionContent } from '@/lib/mention-suggestions';

const here = dirname(fileURLToPath(import.meta.url));
const pickerPath = resolve(here, '..', 'components', 'mention-autocomplete.tsx');
const membersRoutePath = resolve(here, '..', '..', '..', 'api', 'src', 'routes', 'members.ts');

const MEMBERS: MentionMember[] = [
  { id: 'u-ana', name: 'Ana Ortiz', avatar_url: null, kind: 'human' },
  { id: 'u-defty', name: 'Defty', avatar_url: null, kind: 'agent', agent_slug: 'defty', agent_is_active: true },
];

const CLAUDE_ROUTE: WorkspaceHandleRouteSummary = {
  handle: 'claude',
  provider: 'anthropic',
  model: 'claude-sonnet-4',
  label: 'Defty · claude-sonnet-4',
  available: true,
  unavailable_reason: null,
  defty_user_id: 'u-defty',
};

const CHATGPT_ROUTE_NEEDS_KEY: WorkspaceHandleRouteSummary = {
  handle: 'chatgpt',
  provider: 'openai',
  model: 'gpt-5',
  label: 'Defty · gpt-5',
  available: false,
  unavailable_reason: 'Needs API key',
  defty_user_id: 'u-defty',
};

test('configured @claude and @chatgpt routes produce selectable buttons with provider/availability labels and zero not-set-up warning', () => {
  const claudeModel = buildMentionPickerModel({
    query: 'cla',
    members: MEMBERS,
    handleRoutes: [CLAUDE_ROUTE, CHATGPT_ROUTE_NEEDS_KEY],
  });
  assert.equal(claudeModel.workspaceRoutes.length, 1);
  assert.equal(claudeModel.workspaceRoutes[0]!.handle, 'claude');
  assert.equal(claudeModel.unboundAiHandle, null);
  assert.equal(claudeModel.allOptions.length, 1);
  assert.deepEqual(mentionSelectionContent(claudeModel.allOptions[0]!), [{ type: 'text', text: '@claude ' }]);

  const claudeHtml = renderToStaticMarkup(createElement(MentionAutocomplete, {
    query: 'cla',
    initialMembers: MEMBERS,
    initialHandleRoutes: [CLAUDE_ROUTE, CHATGPT_ROUTE_NEEDS_KEY],
    onSelect() {},
    onClose() {},
  }));
  assert.match(claudeHtml, /data-workspace-route="claude"/);
  assert.match(claudeHtml, /Workspace AI routes/);
  assert.match(claudeHtml, /@claude/);
  assert.match(claudeHtml, /Anthropic · claude-sonnet-4/);
  assert.match(claudeHtml, />Ready</);
  assert.doesNotMatch(claudeHtml, /is not set up to answer inside Deft/i);

  const chatgptModel = buildMentionPickerModel({
    query: 'chat',
    members: MEMBERS,
    handleRoutes: [CLAUDE_ROUTE, CHATGPT_ROUTE_NEEDS_KEY],
  });
  assert.equal(chatgptModel.workspaceRoutes.length, 1);
  assert.equal(chatgptModel.workspaceRoutes[0]!.handle, 'chatgpt');
  assert.equal(chatgptModel.unboundAiHandle, null);
  assert.deepEqual(mentionSelectionContent(chatgptModel.allOptions[0]!), [{ type: 'text', text: '@chatgpt ' }]);

  const chatgptHtml = renderToStaticMarkup(createElement(MentionAutocomplete, {
    query: 'chat',
    initialMembers: MEMBERS,
    initialHandleRoutes: [CLAUDE_ROUTE, CHATGPT_ROUTE_NEEDS_KEY],
    onSelect() {},
    onClose() {},
  }));
  assert.match(chatgptHtml, /data-workspace-route="chatgpt"/);
  assert.match(chatgptHtml, /@chatgpt/);
  assert.match(chatgptHtml, /OpenAI · gpt-5/);
  assert.match(chatgptHtml, />Needs key</);
  assert.doesNotMatch(chatgptHtml, /is not set up to answer inside Deft/i);
});

test('a human named Claude colliding with @claude hides the workspace route and shows the human member instead', () => {
  const membersWithHumanClaude: MentionMember[] = [
    ...MEMBERS,
    { id: 'u-claude', name: 'Claude', avatar_url: null, kind: 'human' },
  ];

  const model = buildMentionPickerModel({
    query: 'cla',
    members: membersWithHumanClaude,
    handleRoutes: [CLAUDE_ROUTE],
  });
  assert.equal(model.humans.length, 1);
  assert.equal(model.humans[0]!.id, 'u-claude');
  assert.equal(model.workspaceRoutes.length, 0);
  assert.equal(model.unboundAiHandle, null);
  assert.deepEqual(model.allOptions, [{ type: 'person', id: 'u-claude', name: 'Claude' }]);

  // Also ensure searching by provider ("anthropic") cannot surface a colliding route.
  const byProvider = buildMentionPickerModel({
    query: 'anthropic',
    members: membersWithHumanClaude,
    handleRoutes: [CLAUDE_ROUTE],
  });
  assert.equal(byProvider.workspaceRoutes.length, 0);

  const html = renderToStaticMarkup(createElement(MentionAutocomplete, {
    query: 'cla',
    initialMembers: membersWithHumanClaude,
    initialHandleRoutes: [CLAUDE_ROUTE],
    onSelect() {},
    onClose() {},
  }));
  assert.match(html, />Claude</);
  assert.doesNotMatch(html, /data-workspace-route="claude"/);
  assert.doesNotMatch(html, /Workspace AI routes/);
  assert.doesNotMatch(html, /is not set up to answer inside Deft/i);
});

test('an active agent employee colliding with @claude takes precedence over the workspace route', () => {
  const membersWithClaudeAgent: MentionMember[] = [
    ...MEMBERS,
    {
      id: 'u-agent-claude',
      name: 'Claude Worker',
      avatar_url: null,
      kind: 'agent',
      agent_slug: 'claude',
      agent_is_active: true,
    },
  ];

  const model = buildMentionPickerModel({
    query: 'cla',
    members: membersWithClaudeAgent,
    handleRoutes: [CLAUDE_ROUTE],
  });
  assert.equal(model.agents.length, 1);
  assert.equal(model.agents[0]!.id, 'u-agent-claude');
  assert.equal(model.workspaceRoutes.length, 0);
  assert.equal(model.unboundAiHandle, null);
});

test('unconfigured @chatgpt still shows honest setup guidance when only @claude is configured', () => {
  const model = buildMentionPickerModel({
    query: 'chat',
    members: MEMBERS,
    handleRoutes: [CLAUDE_ROUTE],
  });
  assert.equal(model.workspaceRoutes.length, 0);
  assert.equal(model.unboundAiHandle, 'chatgpt');

  const html = renderToStaticMarkup(createElement(MentionAutocomplete, {
    query: 'chat',
    initialMembers: MEMBERS,
    initialHandleRoutes: [CLAUDE_ROUTE],
    onSelect() {},
    onClose() {},
  }));
  assert.doesNotMatch(html, /data-workspace-route=/);
  assert.match(html, /@chatgpt is not set up to answer inside Deft/);
  assert.match(html, /\/settings\/mcp-access/);
  assert.match(html, /\/settings\/ai/);
});

test('disabled aliases (empty handleRoutes) and peopleOnly contexts show no workspace route button', () => {
  const disabledModel = buildMentionPickerModel({
    query: 'cla',
    members: MEMBERS,
    handleRoutes: [],
  });
  assert.equal(disabledModel.workspaceRoutes.length, 0);
  assert.equal(disabledModel.unboundAiHandle, 'claude');

  const disabledHtml = renderToStaticMarkup(createElement(MentionAutocomplete, {
    query: 'cla',
    initialMembers: MEMBERS,
    initialHandleRoutes: [],
    onSelect() {},
    onClose() {},
  }));
  assert.doesNotMatch(disabledHtml, /data-workspace-route=/);
  assert.doesNotMatch(disabledHtml, /Workspace AI routes/);
  assert.match(disabledHtml, /@claude is not set up to answer inside Deft/);

  const peopleOnlyModel = buildMentionPickerModel({
    query: 'cla',
    members: MEMBERS,
    handleRoutes: [CLAUDE_ROUTE],
    peopleOnly: true,
  });
  assert.equal(peopleOnlyModel.workspaceRoutes.length, 0);
  assert.equal(peopleOnlyModel.unboundAiHandle, null);
});

test('static hygiene: mention-autocomplete.tsx uses zero raw Tailwind colors or hex literals and members route stays credential-free', () => {
  const pickerSource = readFileSync(pickerPath, 'utf8');
  const rawTailwindColor = /\b(?:bg|text|border|ring|fill|stroke|from|to|via)-(?:slate|gray|zinc|red|amber|green|emerald|blue|indigo|purple)-\d{2,3}\b/;
  assert.doesNotMatch(pickerSource, rawTailwindColor, 'must not use raw Tailwind color utility classes');
  assert.doesNotMatch(pickerSource, /#[0-9a-fA-F]{3,8}\b/, 'must not use raw #hex color literals');

  const membersSource = readFileSync(membersRoutePath, 'utf8');
  assert.match(membersSource, /memberRoutes\.get\('\/handle-routes'/);
  assert.match(membersSource, /isHandleRouteAliasesEnabled/);
  assert.match(membersSource, /resolveMentionHandleDestination/);
  assert.match(membersSource, /resolveHandleRouteProvider/);
});

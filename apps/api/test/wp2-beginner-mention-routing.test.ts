import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizePlainAgentMentions } from '../src/lib/agent-mention-normalization.js';
import {
  formatProviderUnavailableReply,
  normalizeWorkspaceHandleMentions,
  resolveMentionHandleDestination,
} from '../src/lib/mention-handle-routing.js';

const here = dirname(fileURLToPath(import.meta.url));
const pickerSource = readFileSync(
  resolve(here, '..', '..', 'web', 'src', 'components', 'mention-autocomplete.tsx'),
  'utf8',
);

const DEFTY_ID = 'user-defty';

describe('WP2 everyday @defty / @claude / @chatgpt mention routing', () => {
  test('unbound @claude and @chatgpt stay unbound with honest setup guidance and zero silent substitution', () => {
    const claude = resolveMentionHandleDestination({
      handle: '@claude',
      activeEmployees: [],
      humanNames: ['Ana'],
      workspaceHandleRoutes: {},
      deftyUserId: DEFTY_ID,
      deftyProviderReady: true,
    });
    assert.equal(claude.kind, 'unbound');
    assert.match(claude.guidance, /Personal AI connections/i);

    const chatgpt = resolveMentionHandleDestination({
      handle: '@chatgpt',
      activeEmployees: [],
      humanNames: ['Ana'],
      workspaceHandleRoutes: {},
      deftyUserId: DEFTY_ID,
      deftyProviderReady: true,
    });
    assert.equal(chatgpt.kind, 'unbound');

    // No rewriting of unbound handles in message text.
    const unchanged = normalizeWorkspaceHandleMentions({
      content: 'Hey @claude and @chatgpt please review this',
      workspaceHandleRoutes: {},
      activeEmployees: [],
      humanNames: ['Ana'],
      deftyUserId: DEFTY_ID,
    });
    assert.equal(unchanged.content, 'Hey @claude and @chatgpt please review this');
    assert.equal(unchanged.matchedRoutes.length, 0);
  });

  test('explicit workspace handle routes resolve honestly as Defty · <model> without substituting other handles', () => {
    const routes = {
      claude: { provider: 'anthropic' as const, model: 'claude-sonnet-4-5' },
    };

    const claude = resolveMentionHandleDestination({
      handle: 'claude',
      activeEmployees: [],
      humanNames: ['Ana'],
      workspaceHandleRoutes: routes,
      deftyUserId: DEFTY_ID,
      deftyProviderReady: true,
    });
    assert.equal(claude.kind, 'workspace_route');
    assert.equal(claude.routedVia, 'defty');
    assert.equal(claude.label, 'Defty · claude-sonnet-4-5');

    // @chatgpt is NOT configured, so it must remain unbound (no silent substitution).
    const chatgpt = resolveMentionHandleDestination({
      handle: 'chatgpt',
      activeEmployees: [],
      humanNames: ['Ana'],
      workspaceHandleRoutes: routes,
      deftyUserId: DEFTY_ID,
      deftyProviderReady: true,
    });
    assert.equal(chatgpt.kind, 'unbound');

    const rewritten = normalizeWorkspaceHandleMentions({
      content: 'Ask @claude to check, leave @chatgpt plain',
      workspaceHandleRoutes: routes,
      activeEmployees: [],
      humanNames: ['Ana'],
      deftyUserId: DEFTY_ID,
    });
    assert.equal(rewritten.content, `Ask <@${DEFTY_ID}|Defty> to check, leave @chatgpt plain`);
    assert.equal(rewritten.matchedRoutes.length, 1);
    assert.equal(rewritten.matchedRoutes[0]!.handle, 'claude');
  });

  test('an active connected employee takes precedence over a workspace route for the same handle', () => {
    const claudeWorker = {
      userId: 'user-agent-claude',
      name: 'Claude Code',
      slug: 'claude-code',
      handleAliases: ['claude'],
    };

    const dest = resolveMentionHandleDestination({
      handle: 'claude',
      activeEmployees: [claudeWorker],
      humanNames: ['Ana'],
      workspaceHandleRoutes: {
        claude: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
      },
      deftyUserId: DEFTY_ID,
      deftyProviderReady: true,
    });
    assert.equal(dest.kind, 'employee');
    assert.equal(dest.employee.userId, 'user-agent-claude');

    const plain = normalizePlainAgentMentions('Hey @claude check PR 42', [claudeWorker], ['Ana']);
    assert.equal(plain.content, 'Hey <@user-agent-claude|Claude Code> check PR 42');
    assert.deepEqual(plain.resolvedUserIds, ['user-agent-claude']);
  });

  test('human name collisions return ambiguous and never commandeer an existing person handle', () => {
    const destVsRoute = resolveMentionHandleDestination({
      handle: 'claude',
      activeEmployees: [],
      humanNames: ['Claude'],
      workspaceHandleRoutes: {
        claude: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
      },
      deftyUserId: DEFTY_ID,
      deftyProviderReady: true,
    });
    assert.equal(destVsRoute.kind, 'ambiguous');
    assert.equal(destVsRoute.candidates.length, 2);

    const destVsEmployee = resolveMentionHandleDestination({
      handle: 'claude',
      activeEmployees: [{ userId: 'user-agent-claude', name: 'Claude Worker', slug: 'claude' }],
      humanNames: ['Claude'],
      workspaceHandleRoutes: {},
      deftyUserId: DEFTY_ID,
      deftyProviderReady: true,
    });
    assert.equal(destVsEmployee.kind, 'ambiguous');

    // Workspace route normalizer must NOT hijack @claude when a human is named Claude.
    const untouched = normalizeWorkspaceHandleMentions({
      content: 'Hi @claude can you review?',
      workspaceHandleRoutes: {
        claude: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
      },
      activeEmployees: [],
      humanNames: ['Claude'],
      deftyUserId: DEFTY_ID,
    });
    assert.equal(untouched.content, 'Hi @claude can you review?');
    assert.equal(untouched.matchedRoutes.length, 0);
  });

  test('zero-setup provider unavailable reply is role-aware and always gives a Personal MCP escape hatch', () => {
    const adminReply = formatProviderUnavailableReply({ role: 'admin', provider: 'anthropic' });
    assert.match(adminReply, /Settings -> AI/);
    assert.match(adminReply, /Personal AI connections/);
    assert.doesNotMatch(adminReply, /Ask a workspace admin/);

    const memberReply = formatProviderUnavailableReply({ role: 'member', provider: 'openai' });
    assert.match(memberReply, /Ask a workspace admin/);
    assert.match(memberReply, /Personal AI connections/);

    const ollamaReply = formatProviderUnavailableReply({ role: 'owner', provider: 'ollama' });
    assert.match(ollamaReply, /Ollama endpoint/);
  });

  test('mention picker matches agent slugs, shows pickup status, and offers honest unbound @claude/@chatgpt guidance', () => {
    assert.match(pickerSource, /agent_slug/);
    assert.match(pickerSource, /Manual pickup/);
    assert.match(pickerSource, /COMMON_UNBOUND_AI_HANDLES/);
    assert.match(pickerSource, /\/settings\/mcp-access/);
    assert.match(pickerSource, /does not listen for @mentions here/);
  });
});

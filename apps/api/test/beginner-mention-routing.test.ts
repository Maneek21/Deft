import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizePlainAgentMentions } from '../src/lib/agent-mention-normalization.js';
import {
  formatProviderUnavailableReply,
  resolveMentionHandleDestination,
  sanitizeHandleAliases,
} from '../src/lib/mention-handle-routing.js';

const webSource = (path: string) => readFileSync(new URL(`../../web/src/${path}`, import.meta.url), 'utf8');

const DEFTY_ID = 'user-defty';

describe('everyday @defty / @claude / @chatgpt mention routing', () => {
  test('unbound @claude and @chatgpt stay unbound with honest two-path guidance and never route to Defty', () => {
    const claude = resolveMentionHandleDestination({
      handle: '@claude',
      activeEmployees: [],
      humanNames: ['Ana'],
      deftyUserId: DEFTY_ID,
      deftyProviderReady: true,
    });
    assert.equal(claude.kind, 'unbound');
    assert.match(claude.guidance, /not connected/i);
    assert.match(claude.guidance, /Personal AI connections \(MCP\)/i);
    assert.match(claude.guidance, /Connected Agent/i);
    assert.doesNotMatch(claude.guidance, /workspace route|Settings -> AI/i);

    const chatgpt = resolveMentionHandleDestination({
      handle: '@chatgpt',
      activeEmployees: [],
      humanNames: ['Ana'],
      deftyUserId: DEFTY_ID,
      deftyProviderReady: true,
    });
    assert.equal(chatgpt.kind, 'unbound');
    assert.match(chatgpt.guidance, /not connected/i);
    assert.match(chatgpt.guidance, /Personal AI connections \(MCP\)/i);
    assert.match(chatgpt.guidance, /Connected Agent/i);
    assert.doesNotMatch(chatgpt.guidance, /workspace route|Settings -> AI/i);

    // Unbound handles remain plain text with zero silent rewriting.
    const unchanged = normalizePlainAgentMentions(
      'Hey @claude and @chatgpt please review this',
      [],
      ['Ana'],
    );
    assert.equal(unchanged.content, 'Hey @claude and @chatgpt please review this');
    assert.deepEqual(unchanged.resolvedUserIds, []);
  });

  test('only @defty / @deft / @agent resolve to Defty', () => {
    for (const handle of ['@defty', 'deft', '@AGENT']) {
      const dest = resolveMentionHandleDestination({
        handle,
        activeEmployees: [],
        humanNames: ['Ana'],
        deftyUserId: DEFTY_ID,
        deftyProviderReady: true,
      });
      assert.equal(dest.kind, 'defty');
      assert.equal(dest.userId, DEFTY_ID);
      assert.equal(dest.label, 'Defty');
    }
  });

  test('an older employee cannot take a built-in handle via its name, slug or aliases', () => {
    const activeEmployees = [{ userId: 'external', name: 'DeFty', slug: 'deft', handleAliases: ['agent', 'defty-system'] }];
    for (const handle of ['defty', 'deft', 'agent']) {
      const dest = resolveMentionHandleDestination({ handle, activeEmployees, humanNames: [], deftyUserId: DEFTY_ID, deftyProviderReady: true });
      assert.equal(dest.kind, 'defty', handle);
    }
    const content = '@defty @deft @agent @defty-system';
    assert.equal(normalizePlainAgentMentions(content, activeEmployees).content, content);
  });

  test('a reserved look-alike cannot be an alias and never changes the recipient of an exact mention', () => {
    assert.deepEqual(sanitizeHandleAliases(['defty', 'defty-system', 'agent', 'here', 'D\u0435fty', 'D\u0395FT\u03a5', 'helper']), ['helper']);
    const activeEmployees = [
      { userId: 'old', name: 'D\u0435fty', slug: 'old', handleAliases: ['D\u00e9fty'] },
      { userId: 'second', name: '\u039caya', slug: 'second' },
    ];
    const content = '@defty @D\u0435fty @D\u00e9fty @maya @rose';
    assert.equal(normalizePlainAgentMentions(content, activeEmployees).content, content);
    const dest = resolveMentionHandleDestination({
      handle: '@defty', activeEmployees, humanNames: [], deftyUserId: DEFTY_ID, deftyProviderReady: true,
    });
    assert.equal(dest.kind, 'defty');
  });

  test('active connected agent_employees own @claude / @chatgpt handles via slug or handleAliases', () => {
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
      deftyUserId: DEFTY_ID,
      deftyProviderReady: true,
    });
    assert.equal(dest.kind, 'employee');
    assert.equal(dest.employee.userId, 'user-agent-claude');

    const bySlug = resolveMentionHandleDestination({
      handle: '@claude',
      activeEmployees: [{ userId: 'user-agent-claude-2', name: 'Claude Worker', slug: 'claude' }],
      humanNames: ['Ana'],
      deftyUserId: DEFTY_ID,
      deftyProviderReady: true,
    });
    assert.equal(bySlug.kind, 'employee');
    assert.equal(bySlug.employee.userId, 'user-agent-claude-2');

    const plain = normalizePlainAgentMentions('Hey @claude check PR 42', [claudeWorker], ['Ana']);
    assert.equal(plain.content, 'Hey <@user-agent-claude|Claude Code> check PR 42');
    assert.deepEqual(plain.resolvedUserIds, ['user-agent-claude']);
  });

  test('human name collisions return ambiguous and never commandeer an existing person handle', () => {
    const destVsEmployee = resolveMentionHandleDestination({
      handle: 'claude',
      activeEmployees: [{ userId: 'user-agent-claude', name: 'Claude Worker', slug: 'claude' }],
      humanNames: ['Claude'],
      deftyUserId: DEFTY_ID,
      deftyProviderReady: true,
    });
    assert.equal(destVsEmployee.kind, 'ambiguous');
    assert.equal(destVsEmployee.candidates.length, 2);

    const humanOnly = resolveMentionHandleDestination({
      handle: 'claude',
      activeEmployees: [],
      humanNames: ['Claude'],
      deftyUserId: DEFTY_ID,
      deftyProviderReady: true,
    });
    assert.equal(humanOnly.kind, 'unbound');
    assert.match(humanOnly.guidance, /workspace member, not an agent/i);

    const untouched = normalizePlainAgentMentions(
      'Hi @claude can you review?',
      [{ userId: 'user-agent-claude', name: 'Claude Worker', slug: 'claude' }],
      ['Claude'],
    );
    assert.equal(untouched.content, 'Hi @claude can you review?');
    assert.deepEqual(untouched.resolvedUserIds, []);
    assert.deepEqual(untouched.ambiguousAliases, ['claude']);
  });

  test('zero-setup provider unavailable reply is role-aware and always gives a Personal MCP escape hatch', () => {
    const adminReply = formatProviderUnavailableReply({ role: 'admin', provider: 'anthropic' });
    assert.match(adminReply, /Settings → AI/);
    assert.match(adminReply, /Personal AI connections/);
    assert.doesNotMatch(adminReply, /Ask a workspace admin/);

    const memberReply = formatProviderUnavailableReply({ role: 'member', provider: 'openai' });
    assert.match(memberReply, /Ask a workspace admin/);
    assert.match(memberReply, /Personal AI connections/);

    const ollamaReply = formatProviderUnavailableReply({ role: 'owner', provider: 'ollama' });
    assert.match(ollamaReply, /Ollama endpoint/);
  });

  test('mention pickers match agent slugs and share setup guidance for unbound @claude, @chatgpt and @codex', () => {
    const pickerSource = webSource('components/mention-autocomplete.tsx');
    const native = webSource('components/editor/native-mention-popup.tsx');
    const suggestions = webSource('lib/mention-suggestions.ts');
    const help = webSource('components/agent-mention-help.tsx');
    assert.match(pickerSource, /agent_slug/);
    assert.match(pickerSource, /Manual pickup/);
    for (const picker of [pickerSource, native]) {
      assert.match(picker, /findUnboundAiHandle\(/);
      assert.match(picker, /<AgentMentionHelp\b/);
    }
    for (const app of ['Claude', 'ChatGPT', 'Codex']) {
      assert.match(suggestions, new RegExp(`${app.toLowerCase()}: '${app}'`));
    }
    assert.match(suggestions, /Object\.keys\(AI_APPS\)/);
    assert.match(suggestions, /member\.agent_slug/);
    assert.match(help, /isn&apos;t connected as a workspace agent yet/);
    assert.match(help, /href="\/settings\/mcp-access"/);
    assert.match(help, /Use Deft inside \{AI_APPS\[handle\]\}/);
    assert.match(help, /role === 'owner' \|\| role === 'admin'/);
    assert.match(help, /canCreate \? \(\s*<Link href="\/settings\/agent-employees\/create"/);
    assert.match(help, /Connect a workspace agent/);
    assert.match(help, /Ask \{whomToAsk\(members\)\}/);
    assert.doesNotMatch([pickerSource, native, suggestions, help].join('\n'), /handle_routes/);
  });
});

test('both handle resolvers keep tied agents and human names ambiguous', () => {
  const own = { userId: 'mine', name: 'Robin', slug: 'robin', handleAliases: ['claude'], ownedBySender: true };
  const other = { userId: 'other', name: 'Claude', slug: 'ember' };
  for (const [agents, humans, expected] of [
    [[own, other], [], 'mine'],
    [[{ ...own, ownedBySender: false, mayUse: false }, other], [], 'other'],
    [[own, other], ['CLAUDE'], null],
    [[own, { ...other, ownedBySender: true }], [], null],
    [[{ ...own, ownedBySender: false }, other], [], null],
    [[{ ...own, connectedAsOwn: true }, { ...other, ownedBySender: true }], [], 'mine'],
    [[{ ...own, connectedAsOwn: true }, { ...other, ownedBySender: true }], ['Claude'], null],
    [[{ ...own, connectedAsOwn: true, mayUse: false }, { ...other, ownedBySender: true }], [], 'other'],
  ] as const) {
    const result = resolveMentionHandleDestination({ handle: '@Claude', activeEmployees: [...agents], humanNames: [...humans],
      deftyUserId: 'defty', deftyProviderReady: true });
    assert.equal(result.kind === 'employee' ? result.employee.userId : result.kind, expected ?? 'ambiguous');
    assert.deepEqual(normalizePlainAgentMentions('@claude', [...agents], [...humans]).resolvedUserIds, expected ? [expected] : []);
  }
  // Only for @claude and @codex.
  const shared = [{ ...own, handleAliases: ['ember'], connectedAsOwn: true }, { ...other, ownedBySender: true }];
  assert.deepEqual(normalizePlainAgentMentions('@ember', shared, []).resolvedUserIds, []);
  assert.equal(resolveMentionHandleDestination({ handle: 'ember', activeEmployees: shared, humanNames: [], deftyUserId: 'defty', deftyProviderReady: true }).kind, 'ambiguous');
});

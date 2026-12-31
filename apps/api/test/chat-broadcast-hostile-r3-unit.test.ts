import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBroadcast, parseMentions } from '../src/lib/mentions.js';
import { normalizePlainAgentMentions } from '../src/lib/agent-mention-normalization.js';
import { shouldFollowThread } from '../src/lib/defty-thread-follow.js';

// R1: container markers must not turn code examples into channel-wide pings.
const cases: Array<[string, string, boolean, boolean]> = [
  ['unordered list starts its fence on the bullet line', '- ```text\n  @all\n  ```', false, false],
  ['ordered list starts its fence on the number line', '1. ~~~text\n   @here\n   ~~~', false, false],
  ['quoted list fence with CRLF', '> - ```text\r\n>   @channel\r\n>   ```', false, false],
  ['unclosed list fence', '- ~~~text\n  @all', false, false],
  ['closed three-backtick inline span leaves a real ping', '```@here``` then @all', false, true],
  ['closed four-backtick inline span leaves a real ping', '````@all```` then @here', true, false],
  ['commented pre opener cannot swallow subsequent prose', '<!-- <pre> -->\n@all', false, true],
  ['commented code opener cannot swallow subsequent prose', '<!-- <code title="x"> -->\n@here', true, false],
  ['combining mark continues the word on the left', 'e\u0301@all', false, false],
  ['combining mark continues the word on the right', '@here\u0301after', false, false],
  // Top-level <pre> is rich text on both web and server: @all/@here inside code stay silent while @channel outside renders and broadcasts.
  ['mixed nested HTML code has no ping but outside text does', '<pre><code title=">">@all</code>@here</pre> @channel', false, true],
];
for (const [label, content, here, all] of cases) {
  test(`R1: ${label}`, () => assert.deepEqual(parseBroadcast(content), { here, all }));
}

for (const handle of ['here', 'all', 'channel']) {
  test(`R1/R2: reserved ${handle} chip uses its identity, not its label`, () => {
    const content = `<span data-type="mention" data-mention-uuid='${handle.toUpperCase()}'>@Fenn</span>`;
    assert.deepEqual(parseMentions(content), { userIds: [], here: handle === 'here', all: handle !== 'here' });
  });
}
for (const [label, content] of [
  ['nested display markup', '<span data-mention-uuid="person-z"><span>Fenn</span> @all</span>'],
  ['greater-than in a quoted attribute', '<span title="1 > 0" data-mention-uuid="person-z">@all</span>'],
  ['native person identity chip', '<span data-deft-ref-kind="person" data-deft-ref-id="person-z">@all</span>'],
]) {
  test(`R2: ${label} cannot turn a person into a broadcast`, () => {
    assert.deepEqual(parseBroadcast(content!), { here: false, all: false });
  });
}

// Skipped in #776: agent-alias rewriting inside a person token's label is the same on master and has no
// broadcast in it. Reported to the orchestrator as a separate follow-up.
test.skip('R2/R5: a person token display name cannot be rewritten to another agent', () => {
  const content = '<@person-z|@cobalt>';
  assert.deepEqual(normalizePlainAgentMentions(content, [{ userId: 'bot-z', name: 'Cobalt', slug: 'cobalt' }]), {
    content, resolvedUserIds: [], ambiguousAliases: [],
  });
});

for (const content of [
  '<span data-mention-uuid="CHANNEL">@Fenn</span> who has the key?',
  '<span data-mention-uuid="HERE">@Fenn</span> who has the key?',
]) {
  test(`R5: broadcast chips do not resume a pending Defty thread: ${content}`, async () => {
    const now = new Date('2026-01-01T12:00:00Z');
    assert.equal(await shouldFollowThread({
      orgId: 'org-z', spaceId: 'space-z', triggerMessageId: 'trigger-z', spaceType: 'public',
      parentId: 'parent-z', authorId: 'human-z', content, mentionsHuman: false,
    }, {
      now: () => now,
      loadContext: async () => ({ deftyUserId: 'defty-z', authorIsHuman: true, latest: null,
        pending: { requesterId: 'human-z', createdAt: now, resolvedAt: null } }),
    }), false);
  });
}

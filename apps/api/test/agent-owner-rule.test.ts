import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/**
 * Check raw reads as well as comparisons. A projection such as
 * `owner_id: agentEmployees.created_by` can turn into a permission much later.
 * Route new decisions through agent-owner-rule. List intentional reads here
 * with a reason and an exact count, never an exemption for a whole file.
 */
type Read = [expression: string, why: string, count?: number];
const dispatch = 'The dispatch record goes to canActorInvokeEmployee with its overrides.';
const projection = 'created_by: agentEmployees.created_by,';
const inventory: Record<string, Read[]> = {
  'lib/agent-owner-rule.ts': [
    ['ownerId: agentEmployees.created_by,', 'Input to the shared SQL membership check.'],
    ["typeof employee.created_by !== 'string'", 'Reject an absent creator.'],
    ['employee.created_by.trim() || null', 'Normalize a creator after the owner check.'],
    ['employee.created_by?.trim() !== actorId', 'Reject a different actor before looking up membership.'],
  ],
  'lib/agent-ownership.ts': [
    ['eq(agentEmployees.created_by, memberId)', 'Pause and mark the agents of someone who has already left.', 2],
    ['owner_user_id: agent.created_by,', 'Keep the previous owner in takeover audit history.'],
  ],
  'lib/agent-stopped-work.ts': [
    ['eq(agentEmployees.created_by, scope.askerId)', 'Lock the same agents as member removal, including former owners.'],
  ],
  'lib/agent-channel-authority.ts': [
    ['ownerId: sql`ae.created_by`,', 'Input to currentAgentOwnerSql in the claim query.'],
    ['ownerId: sql`asked_agent.created_by`,', 'Input to agentAccessAllowsSql for individual requests.'],
  ],
  'lib/agent-action-requester.ts': [
    ['ownerId: sql`asked_employee.created_by`,', 'Input to agentAccessAllowsSql for proposals.'],
  ],
  'lib/agent-management.ts': [[projection, 'Loaded alongside ownerLeft for currentAgentOwnerId under lock.']],
  'lib/agent-access-policy.ts': [
    ['owner_user_id: employee.created_by ?? null,', 'The operator profile receives a row with the former owner masked.'],
  ],
  'lib/agent-access-hint.ts': [
    [projection, dispatch],
    ['agent.created_by ? [agent.created_by] : []', 'Collect candidates for the eligibleAgentOwner query.'],
    ["names.get(agent.created_by ?? '')", 'Only visible eligible owners without a departure marker get a name.'],
  ],
  'routes/agent-employees.ts': [
    ['employee.created_by ?? []', 'Collect candidate names for the visible membership query.'],
    ["ownerLeft ? null : ownerNames.get(row.created_by ?? '')", 'List names require a current owner.'],
    ["ownerLeft ? null : ownerNames.get(employee.created_by ?? '')", 'Detail names require a current owner.'],
  ],
  'lib/dispatch-agent-message.ts': [[projection, dispatch, 2]],
  'lib/dispatch-agent-task.ts': [[projection, dispatch, 3]],
  'lib/agent-document-comment-dispatch.ts': [[projection, dispatch]],
  'lib/employee-thread-follow.ts': [[projection, dispatch]],
  'lib/agent-work-records.ts': [[projection, dispatch], ['createdBy: row.created_by,', dispatch], ['created_by: employee.createdBy,', dispatch, 2]],
  'lib/agent-channel.ts': [['created_by: params.createdBy,', 'The person issuing the channel key.']],
  'lib/agent-mention-context.ts': [],
  'lib/agent-personal-program.ts': [],
  'lib/agent-program-status.ts': [],
  'lib/mcp-tools/room-reads.ts': [],
  'lib/mcp-tools/stopped-request-guard.ts': [],
  'routes/agent-channel.ts': [],
  'routes/members.ts': [],
};

function unlisted(source: string, allowed: Read[]) {
  let text = source.replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, ' ');
  for (const [expression, why, count = 1] of allowed) {
    for (let i = 0; i < count; i++) {
      assert.ok(text.includes(expression), `Stale inventory entry for ${expression} (${why})`);
      text = text.replace(expression, ' ');
    }
  }
  // Credentials and rooms have their own creators, unrelated to employee ownership.
  text = text.replace(/\b(?:apiKeys|spaces|mcpTokens|agentChannelTokens|agentWebhooks)\.created_by\b/g, ' ');
  return text.match(/\b\w+\??\.\s*(?:created_by|createdBy|creator)\b|\[\s*['"]created_by['"]\s*\]|\b(?:created_by|createdBy)\s*(?:[!=<>]=?|is distinct from)|(?:[!=<>]=?=?)\s*(?:created_by|createdBy)\b/gi) ?? [];
}

test('agent access, status and lookups use the current owner', () => {
  for (const [file, allowed] of Object.entries(inventory)) {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
    assert.deepEqual(unlisted(source, allowed), [], `Review raw creator reads in ${file}`);
  }
});

test('the inventory catches direct, reversed, projected and SQL owner checks', () => {
  assert.deepEqual(unlisted('// A clone.\ncreated_by: actorId,', []), []);
  for (const read of [
    'employee.created_by?.trim() === actorId', 'user.id !==\n agent.created_by', 'owner_id: agentEmployees.created_by',
    "agent['created_by'] === user", 'eq(agentEmployees.created_by, user)', 'asked_agent.created_by = actor_id',
    'btrim(ae.created_by) as owner_trimmed', 'created_by is distinct from actor_id',
  ]) assert.ok(unlisted(read, []).length, read);
});

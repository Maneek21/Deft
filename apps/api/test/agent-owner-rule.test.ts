import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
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
    ['ownerId: agentEmployees.created_by,', 'Input to the shared SQL membership check, with and without the switch for personal agents.', 2],
    ["typeof employee.created_by !== 'string'", 'Reject an absent creator.'],
    ['employee.created_by.trim() || null', 'Normalize a creator after the owner check.'],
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
    ['seated_agent.created_by', 'A personal agent works only beside the person who made it; it grants nobody anything.'],
  ],
  'lib/agent-personal-program.ts': [
    ["ownerId: column('created_by'),", 'Input to currentAgentOwnerSql for the named agent row.'],
    ["then ${column('created_by')} end", 'Keeps the proposals of a personal agent from everyone else once its owner has left.'],
  ],
  'lib/personal-agent-rule.ts': [
    ['found.created_by AS owner_id', 'findPersonalAgent drops it for an owner who left.'],
    ['eq(agentEmployees.created_by, ownerId)', 'personalAgentsOfSql leaves out agents whose owner left.'],
  ],
  'lib/personal-agents.ts': [
    ['eq(agentEmployees.created_by, ownerId)', 'Rename the agents that carry the name of the person who made them.'],
  ],
  'lib/module-action-visibility.ts': [['private_agent.created_by', 'Hides what a personal agent did from everyone else, owners and admins included.']],
  'lib/agent-message-run-details.ts': [['agent_employees.created_by IS DISTINCT FROM', 'Hides the run details of a personal agent from everyone else.']],
  'lib/retrieve-context.ts': [['ownerId: sql`note_owner.created_by`,', 'Input to currentAgentOwnerSql for unbound notes.']],
  'lib/defty-audience.ts': [['ownerId: sql`connected.created_by`,', 'Input to currentAgentOwnerSql for unrestricted tasks.']],
  'lib/agent-trigger-authority.ts': [
    ['triggers.created_by', 'Author of the stored trigger.'],
    ['trigger_task.created_by', 'Task author for an overdue or stalled task trigger.'],
  ],
  'lib/agent-management.ts': [[projection, 'Loaded alongside ownerLeft for currentAgentOwnerId under lock.']],
  'lib/agent-access-hint.ts': [[projection, dispatch]],
  'lib/person-behind-agent.ts': [[projection, dispatch]],
  'routes/agent-employees.ts': [
    ['employee.created_by ?? []', 'Collect candidate names for the visible membership query.'],
  ],
  'lib/dispatch-agent-message.ts': [[projection, dispatch, 2]],
  'lib/dispatch-agent-task.ts': [[projection, dispatch, 3]],
  'lib/agent-document-comment-dispatch.ts': [[projection, dispatch]],
  'lib/employee-thread-follow.ts': [[projection, dispatch]],
  'lib/agent-schedules.ts': [[projection, 'The run and the settings pass it to canActorInvokeEmployee with its overrides.']],
  'lib/agent-work-records.ts': [[projection, dispatch], ['createdBy: row.created_by,', dispatch], ['created_by: employee.createdBy,', dispatch, 2]],
  'lib/agent-channel.ts': [['created_by: params.createdBy,', 'The person issuing the channel key.']],
  'lib/agent-keys-start.ts': [['table.created_by', 'Maker of a key, not the owner of an agent.']],
  'routes/tasks.ts': [[projection, 'Access hints pass the creator and overrides to the invocation check.'], ['t.created_by', 'Task author display.', 2]],
  'lib/native-mentions.ts': [
    ["'created_by', asked_agent.created_by,", 'Access hints also receive the overrides.'],
    ['t.created_by', 'Task mention author.'], ['d.created_by', 'Document mention author.'],
  ],
  // Ambiguous aliases in unrelated queries. Keep these exceptions local.
  'lib/space-seats.ts': [['eq(agentEmployees.created_by, userId)', 'A personal agent leaves a room with the person who made it.']],
  'routes/spaces.ts': [['space.created_by === user.id', 'Space visibility.'], ['created_by === user.id', 'Room management.', 2]],
  'routes/teams.ts': [['row.created_by', 'Who linked something to a team.']],
  'lib/drive-files.ts': [['row.created_by', 'File and version authors.', 2]],
  'lib/drive-file-links.ts': [['link.created_by', 'File link maker.']],
  'lib/task-templates.ts': [['template.created_by', 'Task template author.']],
  'lib/document-outside-links.ts': [['image.created_by', 'Maker of the link the image belongs to.']],
  'lib/drives-move/placement.ts': [['created_by = ${authorId}', 'Folder creator.'], ['d.createdBy', 'Document author.'], ['v.createdBy', 'Version author.']],
  'lib/app-integration-destination-runtime.ts': [['row.created_by', 'Document move actor.']],
  'lib/app-private-defty-service.ts': [['s.created_by', 'Conversation creator.']],
  'lib/native-mention-visibility.ts': [['t.created_by', 'Task creator.']],
  'lib/task-recurrence-service.ts': [['recurringTask.created_by', 'Task creator.']],
  'lib/task-visibility.ts': [["createdBy: column('created_by'),", 'Task creator.']],
  'lib/mcp-tools/human/domains/tasks.ts': [['t.created_by', 'Task creator.']],
  'workers/github-sync.ts': [['live.created_by', 'Task creator.']],
  'workers/handlers/duplicate-detect.ts': [['existing.created_by', 'Task creator.']],
};

function unlisted(source: string, allowed: Read[]) {
  let text = source.replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, ' ');
  for (const [expression, why, count = 1] of allowed) {
    for (let i = 0; i < count; i++) {
      assert.ok(text.includes(expression), `Stale inventory entry for ${expression} (${why})`);
      text = text.replace(expression, ' ');
    }
  }
  // The named tables below are records with their own authors. An alias of
  // agent_employees always counts, even if it resembles another table name.
  const aliases = new Set([...text.matchAll(/\b(?:from|join)\s+agent_employees\s+(?:as\s+)?(\w+)/gi)].map(m => m[1]));
  text = text.replace(/\b(\w+)\??\.(created_by|createdBy)\b/g, (read, name) => {
    if (aliases.has(name)) return read;
    return /^(apiKeys|mcpTokens|agentChannelTokens|agentWebhooks|keyRecord|channelHooks|spaces?|chat|room|placeable_chat|teams?|tasks?|newTask|taskImports?|taskTemplates|crossReferences|userGroups|rule|clips?|documents?|documentVersions|version|driveFiles|driveFileVersions|driveFileLinks|documentOutsideLinks|ask_creator|export_(version|space|task|document|file|drive|folder))$/.test(name)
      || /^(params|input|i)\.createdBy$/.test(read) ? ' ' : read;
  });
  return text.match(/\b\w+\??\.\s*(?:created_by|createdBy|creator)\b|[[(]\s*['"]created_by['"]\s*[\])]|\b(?:created_by|createdBy)\s*(?:[!=<>]=?|is distinct from)|(?:[!=<>]=?=?)\s*(?:created_by|createdBy)\b/gi) ?? [];
}

test('agent access, status and lookups use the current owner', () => {
  const root = fileURLToPath(new URL('../src/', import.meta.url));
  const remaining = new Set(Object.keys(inventory));
  const violations: string[] = [];
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    const file = relative(root, path).split(sep).join('/');
    remaining.delete(file);
    const reads = unlisted(readFileSync(path, 'utf8'), inventory[file] ?? []);
    if (reads.length) violations.push(file + ' ' + reads.join(', '));
  }
  assert.deepEqual([...remaining, ...violations], []);
});

test('unbound memory requires a current owner, while public room readers are independent of ownership', async () => {
  const { PgDialect } = await import('drizzle-orm/pg-core');
  const { agentNoteVisibleSql } = await import('../src/lib/retrieve-context.js');
  const { conversationReadersQuery } = await import('../src/lib/defty-audience.js');
  const notes = agentNoteVisibleSql({
    orgId: 'org', conversationId: 'room', askerId: 'reader', shared: true,
    readerIds: ['reader', 'agent'], narrowReaderIds: [], agentProjectScopes: [],
  });
  assert.ok(notes);
  const dialect = new PgDialect();
  const { sql, params } = dialect.sqlToQuery(notes);
  assert.ok(sql.includes("note_owner.heartbeat_overrides ->> 'owner_left'"));
  assert.match(sql, /"org_members"\."is_active"/);
  assert.ok(params.includes('guest'));
  assert.doesNotMatch(dialect.sqlToQuery(conversationReadersQuery('org', 'room')).sql, /owner_left|created_by/);
});

test('the inventory catches direct, reversed, projected and SQL owner checks', () => {
  assert.deepEqual(unlisted('// A clone.\ncreated_by: actorId,', []), []);
  for (const read of [
    'employee.created_by?.trim() === actorId', 'user.id !==\n agent.created_by', 'owner_id: agentEmployees.created_by',
    "agent['created_by'] === user", "column('created_by')", 'eq(agentEmployees.created_by, user)', 'asked_agent.created_by = actor_id',
    'select task.created_by from agent_employees task', 'note_owner.created_by', 'connected.created_by',
    'btrim(ae.created_by) as owner_trimmed', 'created_by is distinct from actor_id',
  ]) assert.ok(unlisted(read, []).length, read);
});

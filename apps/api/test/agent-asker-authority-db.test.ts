/**
 * An agent works for the person who asked. The rule is checked again wherever
 * the agent acts (lib/agent-channel-authority.ts askerAuthoritySql), so work
 * queued while someone had access is not taken, continued or answered once
 * they have lost it. What people read of finished work does not change.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/agent-asker-authority-db.test.ts
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from '../src/lib/db.js';
import { canActorInvokeEmployee } from '../src/lib/agent-access-policy.js';
import { agentAccessAllowsSql, agentPolicyCteSql, askerAuthorityRowSql, askerAuthoritySql, ASKING_EVENT_KINDS } from '../src/lib/agent-channel-authority.js';
import { publishAgentChannelEvent } from '../src/lib/agent-channel.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';

let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner = '', maya = '', sam = '', pat = '';

const mayAsk = async (eventId: string) => {
  const { rows } = await db.execute(sql`SELECT ${askerAuthoritySql(sql`${eventId}`)} AS allowed`);
  return (rows[0] as { allowed: boolean }).allowed;
};

/** An event as an earlier release could have left it: written with no check. */
async function queue(employeeId: string, kind: string, source: { kind: string; id: string; spaceId?: string }, actorId: string | null, key = `${kind}:${randomUUID()}`) {
  const id = randomUUID();
  await db.execute(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key)
    VALUES (${id}, ${ws.orgId}, ${employeeId}, ${kind}, ${source.kind}, ${source.id}, ${source.spaceId ?? null}, ${actorId}, ${key})`);
  return id;
}

before(async () => {
  ws = await createAgentAccessWorkspace('Asker rule');
  owner = await ws.person('Olive', 'owner');
  maya = await ws.person('Maya');
  sam = await ws.person('Sam');
  pat = await ws.person('Pat');
});
after(() => ws.drop());

test('the access policy gives one answer in SQL and in TypeScript', async () => {
  const { id } = await ws.agent('Robin Policy', maya);
  const design = await ws.team([sam]);
  const archived = await ws.team([sam]);
  await db.execute(sql`UPDATE teams SET is_archived = true WHERE id = ${archived}`);
  const empty = await ws.team([]);
  const nbsp = '\u00a0', bom = '\ufeff', lineSeparator = '\u2028';
  const policies: Array<[string, unknown]> = [
    ['nothing stored', null],
    ['no policy among the settings', { checklist: ['a'] }],
    ['settings that are a list', ['access_policy']],
    ['settings that are text', 'access_policy'],
    ['settings that are a number', 7],
    ['a policy that is null', { access_policy: null }],
    ['a policy that is text', { access_policy: 'workspace' }],
    ['a policy that is a list', { access_policy: [{ preset: 'workspace' }] }],
    ['an empty policy', { access_policy: {} }],
    ['an unknown preset', { access_policy: { preset: 'everyone', allowed_user_ids: [sam] } }],
    ['a preset in capitals', { access_policy: { preset: 'Workspace' } }],
    ['a preset with a space', { access_policy: { preset: 'workspace ' } }],
    ['a preset that is not text', { access_policy: { preset: true, allowed_user_ids: [sam] } }],
    ['a preset that is null', { access_policy: { preset: null } }],
    ['workspace', { access_policy: { preset: 'workspace' } }],
    ['workspace with a list it ignores', { access_policy: { preset: 'workspace', allowed_user_ids: [] } }],
    ['private', { access_policy: { preset: 'private' } }],
    ['private with Sam', { access_policy: { preset: 'private', allowed_user_ids: [sam] } }],
    ['private with Sam in odd spaces', { access_policy: { preset: 'private', allowed_user_ids: [`${nbsp}\t${sam}${bom}${lineSeparator}\n`] } }],
    ['private with a zero-width space, which is not trimmed', { access_policy: { preset: 'private', allowed_user_ids: [`${sam}\u200b`] } }],
    ['private with entries that are not text', { access_policy: { preset: 'private', allowed_user_ids: [null, 5, { id: sam }, [sam], ''] } }],
    ['private with a list that is an object', { access_policy: { preset: 'private', allowed_user_ids: { 0: sam } } }],
    ['private with a list that is text', { access_policy: { preset: 'private', allowed_user_ids: sam } }],
    ['private with a team it ignores', { access_policy: { preset: 'private', allowed_team_ids: [design] } }],
    ['team with no team', { access_policy: { preset: 'team' } }],
    ['team', { access_policy: { preset: 'team', allowed_team_ids: [design] } }],
    ['team in odd spaces', { access_policy: { preset: 'team', allowed_team_ids: [` ${design}${nbsp}`] } }],
    ['team that is archived', { access_policy: { preset: 'team', allowed_team_ids: [archived] } }],
    ['team with nobody in it', { access_policy: { preset: 'team', allowed_team_ids: [empty] } }],
    ['team and a person', { access_policy: { preset: 'team', allowed_team_ids: [empty], allowed_user_ids: [pat] } }],
    ['team whose list is text', { access_policy: { preset: 'team', allowed_team_ids: design } }],
    ['team that does not exist', { access_policy: { preset: 'team', allowed_team_ids: [randomUUID()] } }],
  ];
  const actors: Array<[string, string]> = [['its owner', maya], ['Sam', sam], ['Pat', pat], ['the workspace owner', owner], ['nobody', ''], ['blank', ` ${nbsp}`]];
  const answers = new Set<boolean>();
  for (const [name, overrides] of policies) {
    for (const [who, actorId] of actors) {
      const expected = await canActorInvokeEmployee(ws.orgId, { id, created_by: maya, heartbeat_overrides: overrides, project_ids: null }, actorId);
      const { rows } = await db.execute(sql`SELECT ${agentAccessAllowsSql({
        employeeId: sql`${id}::text`, runtimeKind: sql`'custom_mcp'`,
        orgId: sql`${ws.orgId}::text`, ownerId: sql`${maya}::text`, overrides: sql`${overrides === null ? null : JSON.stringify(overrides)}::jsonb`,
      }, sql`${actorId}::text`)} AS allowed`);
      assert.equal((rows[0] as { allowed: boolean }).allowed, expected, `${name}, asked by ${who}`);
      answers.add(expected);
    }
  }
  assert.equal(answers.size, 2, 'the cases cover both answers');
});

test('queued requests from other people stop when a personal program takes over a shared agent', async () => {
  const agent = await ws.agent('Wren', maya, { preset: 'workspace' });
  const spaceId = await ws.room('private', [maya, sam, agent.userId]);
  const ask = async (userId: string) => queue(agent.id, 'message.created', { kind: 'message', id: await ws.say(spaceId, userId), spaceId }, userId);
  const other = await ask(sam);
  const own = await ask(maya);
  assert.equal(await mayAsk(other), true);
  await ws.run(sql`INSERT INTO agent_channel_connections (id, org_id, agent_employee_id, runtime_kind, protocol_version, status, last_seen_at, metadata)
    VALUES (${randomUUID()}, ${ws.orgId}, ${agent.id}, 'claude_code', '2', 'connected', now(),
      '{"worker_id":"w","runtime_capabilities":["personal_program_v1"]}'::jsonb)`);
  assert.equal(await mayAsk(own), true);
  assert.equal(await mayAsk(other), false);
  const { rows } = await db.execute(sql`
    with agent_ctx as materialized (${agentPolicyCteSql(sql`${ws.orgId}`, sql`${agent.id}`)})
    select ev.id, ${askerAuthorityRowSql('ev')} as sweep,
      ${askerAuthorityRowSql('ev', undefined, 'agent_ctx')} as claim
    from agent_channel_events ev join agent_ctx on agent_ctx.id = ev.agent_employee_id
    where ev.id in (${own}, ${other})`);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.sweep, row.id === own, 'workspace sweep');
    assert.equal(row.claim, row.id === own, 'claim and single-agent sweep');
  }
});

test('each kind of request stops when the person who asked loses access to the agent, the workspace or the source', async () => {
  const robin = await ws.agent('Robin', maya, { preset: 'private', allowed_user_ids: [sam] });
  const room = await ws.room('private', [maya, sam, robin.userId]);
  const task = await ws.task(maya, { visibleTo: [sam, robin.userId] });
  const doc = await ws.commentedDocument(maya, [maya, sam, robin.userId]);
  const sources: Record<string, { kind: string; id: string; spaceId?: string }> = {
    'message.created': { kind: 'message', id: await ws.say(room, sam), spaceId: room },
    'task.assigned': { kind: 'task', id: task },
    'task.commented': { kind: 'task', id: task },
    'task.status_changed': { kind: 'task', id: task },
    'document.commented': { kind: 'document_comment', id: doc.commentId },
    'certification.challenge': { kind: 'certification', id: randomUUID() },
  };
  const losses: Array<[string, () => Promise<unknown>, () => Promise<unknown>, (kind: string) => boolean]> = [
    ['the policy no longer names them',
      () => db.execute(sql`UPDATE agent_employees SET heartbeat_overrides = '{"access_policy":{"preset":"private"}}' WHERE id = ${robin.id}`),
      () => db.execute(sql`UPDATE agent_employees SET heartbeat_overrides = ${JSON.stringify({ access_policy: { preset: 'private', allowed_user_ids: [sam] } })}::jsonb WHERE id = ${robin.id}`),
      () => true],
    ['they left the workspace',
      () => db.execute(sql`UPDATE org_members SET is_active = false WHERE org_id = ${ws.orgId} AND user_id = ${sam}`),
      () => db.execute(sql`UPDATE org_members SET is_active = true WHERE org_id = ${ws.orgId} AND user_id = ${sam}`),
      () => true],
    ['they left the room',
      () => db.execute(sql`DELETE FROM space_members WHERE space_id = ${room} AND user_id = ${sam}`),
      () => ws.join(room, sam),
      (kind) => kind === 'message.created'],
    ['the task was hidden from them',
      () => db.execute(sql`UPDATE tasks SET metadata = jsonb_set(metadata, '{visible_user_ids}', ${JSON.stringify([robin.userId])}::jsonb) WHERE id = ${task}`),
      () => db.execute(sql`UPDATE tasks SET metadata = jsonb_set(metadata, '{visible_user_ids}', ${JSON.stringify([sam, robin.userId])}::jsonb) WHERE id = ${task}`),
      (kind) => kind.startsWith('task.')],
    ['the document was closed to them',
      () => db.execute(sql`DELETE FROM drive_members WHERE drive_id = ${doc.driveId} AND principal_id = ${sam}`),
      () => db.execute(sql`INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role) VALUES (${randomUUID()}, ${ws.orgId}, ${doc.driveId}, 'user', ${sam}, 'full')`),
      (kind) => kind === 'document.commented'],
  ];
  for (const kind of ASKING_EVENT_KINDS) {
    const event = await queue(robin.id, kind, sources[kind]!, sam);
    assert.equal(await mayAsk(event), true, `${kind}: allowed while they have access`);
    for (const [loss, take, giveBack, ends] of losses) {
      await take();
      assert.equal(await mayAsk(event), !ends(kind), `${kind}: ${loss}`);
      await giveBack();
      assert.equal(await mayAsk(event), true, `${kind}: allowed again after ${loss}`);
    }
    assert.equal(await mayAsk(await queue(robin.id, kind, sources[kind]!, null)), false, `${kind}: refused when nobody is recorded`);
    assert.equal(await mayAsk(await queue(robin.id, kind, sources[kind]!, maya)), true, `${kind}: the owner of a Private agent`);
    assert.equal(await mayAsk(await queue(robin.id, kind, sources[kind]!, pat)), false, `${kind}: someone never allowed`);
  }
});

test('work the system starts has no asker to check, and a deleted source is not a loss of access', async () => {
  const robin = await ws.agent('Robin System', maya, { preset: 'private' });
  const room = await ws.room('private', [maya, robin.userId]);
  for (const kind of ['heartbeat.tick', 'webhook.received', 'certification.restart_proof']) {
    assert.equal(await mayAsk(await queue(robin.id, kind, { kind: 'certification', id: randomUUID() }, null)), true, kind);
    assert.equal(await mayAsk(await queue(robin.id, kind, { kind: 'certification', id: randomUUID(), spaceId: room }, owner)), true, `${kind}, started by an admin`);
  }
  const task = await ws.task(maya);
  const event = await queue(robin.id, 'task.assigned', { kind: 'task', id: task }, maya);
  await db.execute(sql`UPDATE tasks SET is_deleted = true WHERE id = ${task}`);
  assert.equal(await mayAsk(event), true, 'the source rule refuses it; it is not a loss of access');
  const asked = await queue(robin.id, 'message.created', { kind: 'message', id: await ws.say(room, maya), spaceId: room }, maya);
  await db.execute(sql`UPDATE spaces SET is_archived = true WHERE id = ${room}`);
  assert.equal(await mayAsk(asked), true, 'a member keeps an archived room');
});

test('an approval result follows back to the person who asked, not to the one who approved', async () => {
  const robin = await ws.agent('Robin Approval', maya, { preset: 'private', allowed_user_ids: [sam] });
  const room = await ws.room('private', [maya, sam, robin.userId]);
  const messageId = await ws.say(room, sam);
  const asked = await queue(robin.id, 'message.created', { kind: 'message', id: messageId, spaceId: room }, sam, `message:${messageId}:employee:${robin.id}`);
  const propose = async (channelEventId: string | null, citedMessageId: string | null) => {
    const actionId = randomUUID();
    await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, action, params, approval_tier, approval_status, message_id, channel_event_id)
      VALUES (${actionId}, ${ws.orgId}, ${sam}, ${robin.id}, 'mcp', 'create_task', '{}', 'quick', 'approved', ${citedMessageId}, ${channelEventId})`);
    return queue(robin.id, 'approval.resolved', { kind: 'message', id: messageId, spaceId: room }, owner, `approval.resolved:${actionId}:approved`);
  };
  const bound = await propose(asked, messageId);
  const cited = await propose(null, messageId);
  const second = await propose(bound, null);
  const unasked = await propose(null, null);
  for (const [name, event] of Object.entries({ bound, cited, second, unasked })) assert.equal(await mayAsk(event), true, `${name}: Sam may ask`);
  // A legacy personal runtime has to stop the same requests without a connection,
  // including when the approval was granted by the workspace owner.
  await ws.run(sql`UPDATE agent_employees SET runtime_kind = 'claude_code' WHERE org_id = ${ws.orgId} AND id = ${robin.id}`);
  for (const event of [bound, cited, second]) assert.equal(await mayAsk(event), false);
  await ws.run(sql`UPDATE agent_employees SET runtime_kind = 'custom_mcp' WHERE org_id = ${ws.orgId} AND id = ${robin.id}`);
  await db.execute(sql`UPDATE agent_employees SET heartbeat_overrides = '{"access_policy":{"preset":"private"}}' WHERE id = ${robin.id}`);
  assert.equal(await mayAsk(bound), false, 'a proposal made during the request');
  assert.equal(await mayAsk(cited), false, 'a proposal that only cites the message');
  assert.equal(await mayAsk(second), false, 'an approval that led to another');
  assert.equal(await mayAsk(unasked), true, 'nobody asked for it, so nobody can lose access');
});

test('even a manager cannot send a pending connection check to a personal program', async () => {
  const robin = await ws.agent('Robin', maya, { preset: 'private' });
  const room = await ws.room('private', [maya, owner, robin.userId]);
  const challenge = await queue(robin.id, 'certification.challenge', { kind: 'certification', id: randomUUID(), spaceId: room }, owner);
  assert.equal(await mayAsk(challenge), true, 'an admin can test a non-personal agent');
  await ws.run(sql`UPDATE agent_employees SET runtime_kind = 'codex' WHERE org_id = ${ws.orgId} AND id = ${robin.id}`);
  assert.equal(await mayAsk(challenge), false, 'admin permissions cannot send tests to a personal program');
});

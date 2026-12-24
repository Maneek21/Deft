/**
 * A member's own agent makes documents and comments only where its owner may
 * (lib/personal-agents.ts). An agent that is not somebody's own needs its own
 * access only.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/personal-agent-owner-rights-db.test.ts
 */
import { after, afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { getTableName, sql } from 'drizzle-orm';
import { closeDb, db } from '../src/lib/db.js';
import { createAgentDocument } from '../src/lib/agent-document-write-tools.js';
import { verifyDocumentCommentReplyAnchor } from '../src/lib/agent-document-comment-dispatch.js';
import { issueAgentChannelToken } from '../src/lib/agent-channel.js';
import { publishAgentComment, replyToComment } from '../src/lib/document-comments.js';
import { connectPersonalAgent } from '../src/lib/personal-agents.js';
import { issueScopedEmployeeMcpToken } from '../src/lib/mcp-token.js';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';
import { agentRoutes } from '../src/routes/agent.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
type Role = 'view' | 'comment' | 'edit' | 'full' | null;
const ROLES: Role[] = [null, 'view', 'comment', 'edit', 'full'];
type Agent = { id: string; userId: string; mcp: string; channel: string };
type Place = { driveId: string; folderId: string; documentId: string; commentId: string };

let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let boss: string, mei: string;

const app = new Hono();
app.route('/mcp', mcpServerV1Routes);
app.route('/channel', agentChannelRoutes);
app.use('/web/*', async (c, next) => {
  c.set('user' as never, { id: c.req.header('x-user')!, org_id: ws.orgId, role: 'member' } as never);
  await next();
});
app.route('/web/agent', agentRoutes);

const rows = async (query: ReturnType<typeof sql>) => (await ws.run(query)).rows as any[];

beforeEach(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Owner rights');
  boss = await ws.person('Olga Owner', 'owner');
  mei = await ws.person('Mei Lin');
});
afterEach(async () => {
  if (options.skip) return;
  const accounts = await rows(sql`SELECT user_id FROM agent_employees WHERE org_id = ${ws.orgId}`);
  await ws.run(sql`DELETE FROM agent_employee_skills WHERE agent_employee_id IN (SELECT id FROM agent_employees WHERE org_id = ${ws.orgId})`);
  for (const table of ['document_events', 'document_shares', 'document_spreadsheets', 'document_comment_replies', 'document_comments', 'document_suggestions', 'agent_actions']) {
    await ws.run(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${ws.orgId}`).catch(() => undefined);
  }
  await ws.run(sql`DELETE FROM documents WHERE org_id = ${ws.orgId}`);
  await ws.run(sql`DELETE FROM doc_folder_links WHERE org_id = ${ws.orgId}`);
  await ws.run(sql`DELETE FROM doc_folders WHERE org_id = ${ws.orgId}`);
  await ws.drop();
  for (const { user_id } of accounts) await ws.run(sql`DELETE FROM users WHERE id = ${user_id}`);
});
after(() => closeDb());

async function ownAgent(): Promise<Agent> {
  const connected = await connectPersonalAgent(ws.orgId, mei, 'claude');
  assert.ok(connected.ok);
  const [row] = await rows(sql`SELECT user_id FROM agent_employees WHERE id = ${connected.id}`);
  return { id: connected.id, userId: row.user_id, ...connected.keys };
}
async function sharedAgent(): Promise<Agent> {
  const { id, userId } = await ws.agent('Helper', mei, { preset: 'workspace' });
  await ws.run(sql`UPDATE agent_employees SET trust_level = 'conservative' WHERE id = ${id}`);
  const mcp = await issueScopedEmployeeMcpToken({ orgId: ws.orgId, employeeId: id, name: 'test', createdBy: mei, resourceScopes: ['read:workspace', 'write:workspace'] } as never);
  const channel = await issueAgentChannelToken({ orgId: ws.orgId, employeeId: id, employeeName: 'Helper', createdBy: mei } as never);
  return { id, userId, mcp: mcp.raw, channel: channel.raw };
}

async function allow(driveId: string, userId: string, role: Role) {
  await ws.run(sql`DELETE FROM drive_members WHERE drive_id = ${driveId} AND principal_id = ${userId}`);
  if (role) await ws.run(sql`INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role) VALUES (${randomUUID()}, ${ws.orgId}, ${driveId}, 'user', ${userId}, ${role})`);
}
/** A drive the agent may edit, with a folder and a document, and `role` for its owner. */
async function place(agent: Agent, role: Role): Promise<Place> {
  const { driveId, documentId, commentId } = await ws.commentedDocument(boss, [boss]);
  const folderId = randomUUID();
  await ws.run(sql`INSERT INTO doc_folders (id, org_id, drive_id, name, created_by) VALUES (${folderId}, ${ws.orgId}, ${driveId}, 'Plans', ${boss})`);
  await allow(driveId, agent.userId, 'edit');
  await allow(driveId, mei, role);
  return { driveId, folderId, documentId, commentId };
}
async function tool(agent: Agent, name: string, args: object): Promise<{ error: boolean; text: string }> {
  const response = await app.request('/mcp', {
    method: 'POST', headers: { authorization: `Bearer ${agent.mcp}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await response.json() as any;
  assert.ok(body.result, `${name}: ${response.status} ${JSON.stringify(body)}`);
  return { error: body.result.isError === true, text: body.result.content[0].text };
}
const calls = (at: Place): Array<[string, string, Record<string, unknown>]> => [
  ['a drive', 'document_create', { title: 'New', markdown: 'Secret plan', drive_id: at.driveId }],
  ['a folder', 'document_create', { title: 'New', markdown: 'Secret plan', drive_id: at.driveId, folder_id: at.folderId }],
  ['a parent', 'document_create', { title: 'New', markdown: 'Secret plan', parent_document_id: at.documentId }],
  ['a comment', 'document_comment', { document_id: at.documentId, body_markdown: 'Secret remark', idempotency_key: randomUUID() }],
];
const needs = (name: string): Role[] => (name === 'document_create' ? ['edit', 'full'] : ['comment', 'edit', 'full']);
async function proposed(agent: Agent, name: string, args: object): Promise<string> {
  const answer = await tool(agent, name, args);
  assert.equal(answer.error, false, answer.text);
  const id = JSON.parse(answer.text).approval_id;
  assert.ok(id, answer.text);
  return id;
}
async function approve(id: string) {
  const response = await app.request(`/web/agent/actions/${id}/approve`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-user': mei }, body: '{}' });
  return { status: response.status, body: await response.json() as any };
}
const actionOf = async (id: string) => (await rows(sql`SELECT approval_status, executed_at, error, params FROM agent_actions WHERE id = ${id}`))[0];
const documentsMade = async () => (await rows(sql`SELECT id FROM documents WHERE org_id = ${ws.orgId} AND title = 'New'`)).length;
const commentOf = async (id: string) => (await rows(sql`SELECT body_text, body_json, is_deleted FROM document_comments WHERE action_id = ${id}`))[0];

test('its owner’s right in the place decides what it proposes', options, async () => {
  const agent = await ownAgent();
  for (const role of ROLES) {
    const at = await place(agent, role);
    for (const [where, name, args] of calls(at)) {
      const answer = await tool(agent, name, args);
      const label = `${where}, owner ${role}: ${answer.text}`;
      assert.equal(answer.error, !needs(name).includes(role), label);
      if (!answer.error) continue;
      const expected = name === 'document_comment' ? (role ? 'You can only view this document' : 'Document not found') : where === 'a parent' ? 'Document not found' : 'Drive not found';
      assert.ok(answer.text.includes(expected), label);
      assert.equal(answer.text.includes('edit access'), false, label);
    }
  }
});

test('a shared agent proposes with its own right, whatever the person who made it may do', options, async () => {
  const agent = await sharedAgent();
  for (const role of ROLES) {
    const at = await place(agent, role);
    for (const [where, name, args] of calls(at)) {
      const answer = await tool(agent, name, args);
      assert.equal(answer.error, false, `${where}, ${role}: ${answer.text}`);
    }
  }
  const at = await place(agent, null);
  await allow(at.driveId, agent.userId, 'view');
  for (const [where, name, args] of calls(at)) {
    // Its own right is checked when the document is made, and when the comment is proposed.
    if (name === 'document_comment') assert.equal((await tool(agent, name, args)).error, true, where);
  }
});

test('a chat’s folder its owner may use counts as it does for a person, and no other place in the drive', options, async () => {
  const agent = await ownAgent();
  const room = await ws.room('private', [mei]);
  const at = await place(agent, 'view');
  await ws.run(sql`INSERT INTO doc_folder_links (id, org_id, drive_id, folder_id, principal_type, principal_id, role) VALUES (${randomUUID()}, ${ws.orgId}, ${at.driveId}, ${at.folderId}, 'space', ${room}, 'edit')`);
  const { createPlaceRefusal, createDocument } = await import('../src/lib/documents.js');
  await createDocument({ orgId: ws.orgId, userId: mei, driveId: at.driveId, folderId: at.folderId, title: 'By Mei' });
  assert.equal(await createPlaceRefusal(db, { orgId: ws.orgId, userId: mei, driveId: at.driveId, folderId: at.folderId }), null);
  assert.equal((await tool(agent, 'document_create', { title: 'New', drive_id: at.driveId, folder_id: at.folderId })).error, false);
  assert.equal((await tool(agent, 'document_create', { title: 'New', drive_id: at.driveId })).error, true);
  assert.equal(await createPlaceRefusal(db, { orgId: ws.orgId, userId: mei, driveId: at.driveId }), 'Drive not found');
  assert.equal(await createPlaceRefusal(db, { orgId: ws.orgId, userId: mei }), 'Drive not found', 'never the agent’s own drive');
});

test('with no place named, the drive picked is one its owner may create in', options, async () => {
  const agent = await ownAgent();
  await place(agent, 'view');
  const none = await tool(agent, 'document_create', { title: 'New' });
  assert.equal(none.error, true, none.text);
  const good = await place(agent, 'edit');
  const id = await proposed(agent, 'document_create', { title: 'New' });
  assert.equal((await actionOf(id)).params.drive_id, good.driveId);
  const third = await place(agent, 'full');
  await ws.run(sql`UPDATE drives SET name = 'Third' WHERE id = ${third.driveId}`);
  await ws.run(sql`UPDATE drives SET name = 'Read only' WHERE org_id = ${ws.orgId} AND name = 'Drive' AND id <> ${good.driveId}`);
  const choose = await tool(agent, 'document_create', { title: 'New' });
  assert.equal(choose.error, true);
  assert.match(choose.text, /Choose a shared drive from/);
  assert.equal(choose.text.includes('Read only'), false, choose.text);
});

for (const lost of [null, 'view'] as const) {
  test(`the right lost before the approval (${lost ?? 'none'} left) ends the proposal as failed`, options, async () => {
    const agent = await ownAgent();
    for (const through of ['web', 'resolver']) {
      const at = await place(agent, 'full');
      for (const [where, name, args] of calls(at)) {
        await allow(at.driveId, mei, 'full');
        const id = await proposed(agent, name, args);
        await allow(at.driveId, mei, lost);
        const before = await documentsMade();
        if (through === 'web') await approve(id);
        else {
          const { approveAction } = await import('../src/lib/agent-approval-resolver.js');
          await approveAction(id, mei);
        }
        const row = await actionOf(id), label = `${through} ${where}: ${JSON.stringify(row)}`;
        assert.equal(row.approval_status, 'approved', label);
        assert.ok(row.executed_at, label);
        assert.match(row.error, /not found|only view/, label);
        assert.equal(await documentsMade(), before, label);
        if (name === 'document_comment') {
          const comment = await commentOf(id);
          assert.deepEqual([comment.is_deleted, comment.body_text, JSON.stringify(comment.body_json).includes('Secret')], [true, '', false], label);
        }
        // It is over: having the right back brings nothing back.
        await allow(at.driveId, mei, 'full');
        await approve(id);
        assert.equal(await documentsMade(), before, `${label} again`);
      }
    }
  });
}

/** Runs `then` once, on another connection, right before the first statement on `table` inside a transaction. */
async function beforeStatementOn(table: string, then: () => Promise<unknown>, run: () => Promise<unknown>): Promise<number> {
  const original = db.transaction.bind(db);
  let hit = 0;
  (db as any).transaction = (work: any, ...rest: any[]) => original(async (tx: any) => {
    for (const verb of ['insert', 'update'] as const) {
      const start = tx[verb].bind(tx);
      tx[verb] = (target: any) => {
        const builder = start(target);
        if (getTableName(target) !== table || hit > 0) return builder;
        const field = verb === 'insert' ? 'values' : 'set';
        const fill = builder[field].bind(builder);
        builder[field] = (values: any) => {
          const inner = fill(values);
          const settle = inner.then.bind(inner), returning = inner.returning?.bind(inner);
          const once = async () => { if (hit === 0) { hit += 1; await then(); } };
          inner.then = (resolve: any, reject: any) => once().then(() => settle(resolve, reject), reject);
          if (returning) inner.returning = (...args: any[]) => {
            const last = returning(...args), end = last.then.bind(last);
            last.then = (resolve: any, reject: any) => once().then(() => end(resolve, reject), reject);
            return last;
          };
          return inner;
        };
        return builder;
      };
    }
    return work(tx);
  }, ...rest);
  try { await run(); } finally { (db as any).transaction = original; }
  return hit;
}

test('the right lost while the document is being written: nothing is made', options, async () => {
  const agent = await ownAgent();
  const at = await place(agent, 'full');
  for (const [where, name, args] of calls(at).filter(([, name]) => name === 'document_create')) {
    await allow(at.driveId, mei, 'full');
    const id = await proposed(agent, name, args);
    const hit = await beforeStatementOn('documents', () => ws.run(sql`UPDATE drive_members SET role = 'view' WHERE drive_id = ${at.driveId} AND principal_id = ${mei}`), () => approve(id));
    assert.equal(hit, 1, where);
    const row = await actionOf(id);
    assert.deepEqual([row.approval_status, Boolean(row.executed_at), await documentsMade()], ['approved', true, 0], `${where}: ${row.error}`);
    assert.match(row.error, /not found/, where);
  }
});

test('the writers ask again by themselves, and a shared agent’s do not', options, async () => {
  for (const [agent, own] of [[await ownAgent(), true], [await sharedAgent(), false]] as const) {
    const at = await place(agent, 'full');
    const comment = calls(at)[3]!;
    const id = await proposed(agent, comment[1], comment[2]);
    const [{ params }] = await rows(sql`SELECT params FROM agent_actions WHERE id = ${id}`);
    const create = await proposed(agent, 'document_create', { title: 'New', markdown: 'Secret plan', drive_id: at.driveId });
    await allow(at.driveId, mei, 'view');
    const published = await publishAgentComment({ orgId: ws.orgId, actionId: id, params });
    assert.equal(published.success, !own);
    assert.equal((await commentOf(id)).body_text, own ? '' : 'Secret remark');
    const before = await documentsMade();
    const written = await createAgentDocument({ orgId: ws.orgId, actionId: create, creatorId: agent.userId, agentEmployeeId: agent.id, params: (await actionOf(create)).params });
    assert.equal(written.success, !own);
    assert.equal(await documentsMade() - before, own ? 0 : 1);
  }
});

test('its answer to a comment needs its owner’s right to comment, also when that goes at the last moment', options, async () => {
  const body = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Answer' }] }] } as never;
  for (const [agent, own] of [[await ownAgent(), true], [await sharedAgent(), false]] as const) {
    for (const role of ROLES) {
      const at = await place(agent, role);
      const answered = await replyToComment(agent.userId, ws.orgId, at.documentId, at.commentId, body).then(() => null, (error) => error);
      assert.equal(answered === null, !own || ['comment', 'edit', 'full'].includes(role!), `${own} ${role} ${answered}`);
      if (answered) assert.deepEqual([answered.status, answered.message], role ? [403, 'You can only view this document'] : [404, 'Document not found']);
    }
    // Through the connection, as the bridge and a plain reply send it.
    for (const role of ['view', 'comment'] as const) {
      const at = await place(agent, role);
      const event = randomUUID();
      await ws.run(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, actor_user_id, payload, idempotency_key, status)
        VALUES (${event}, ${ws.orgId}, ${agent.id}, 'document.commented', 'document_comment', ${at.commentId}, ${mei}, ${JSON.stringify({ document_id: at.documentId, comment_id: at.commentId })}::jsonb,
          ${`c-${event}`}, 'pending')`);
      const polled = await (await app.request('/channel/events?protocol_version=deft.agent_channel.v2&adapter_version=1.0&worker_id=w&lease_ms=60000&limit=50&capabilities=single_flight_claims,renewable_leases,fencing_tokens,terminal_outcomes,identity_bound_mcp,wiki_memory_sync_v1,runtime_reconciliation_v1,runtime_attestation_v1', { headers: { authorization: `Bearer ${agent.channel}` } })).json() as any;
      const claim = polled.events.find((one: any) => one.id === event)?.claim_token;
      const send = async (path: string, more: object) => app.request(`/channel/${path}`, {
        method: 'POST', headers: { authorization: `Bearer ${agent.channel}`, 'content-type': 'application/json' }, body: JSON.stringify({ event_id: event, claim_token: claim, ...more }),
      });
      const runtime_request_key = `run-${randomUUID()}`;
      const acked = await send('ack', { state: 'received', runtime_request_key });
      assert.equal(acked.status, 200, await acked.text());
      const reply = await send('reply', { content: 'Here it is', idempotency_key: randomUUID(), runtime_request_key });
      const text = await reply.text(), written = (await rows(sql`SELECT 1 FROM document_comment_replies WHERE comment_id = ${at.commentId}`)).length;
      const allowed = !own || role === 'comment';
      assert.deepEqual([reply.status === 200, written], [allowed, allowed ? 1 : 0], `${own} ${role} ${reply.status} ${text}`);
      if (!allowed) assert.equal(reply.status, 403, text);
      await ws.run(sql`UPDATE agent_channel_events SET status = 'completed', completed_at = now(), lease_expires_at = NULL WHERE id = ${event}`);
    }
  }
});

test('a document its owner cannot open is not found, whatever right the agent has', options, async () => {
  const body = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Answer' }] }] } as never;
  const [own, shared] = [await ownAgent(), await sharedAgent()];
  /** What a comment, an answer, the answer through the connection and an approved comment say. */
  const answers = async (agent: Agent, right: Role, ownerRight: Role) => {
    const at = await place(agent, 'full');
    const args = calls(at)[3]!;
    const id = await proposed(agent, args[1], args[2]);
    await allow(at.driveId, mei, ownerRight);
    await allow(at.driveId, agent.userId, right);
    const comment = await tool(agent, 'document_comment', { ...args[2], idempotency_key: randomUUID() });
    const reply = await replyToComment(agent.userId, ws.orgId, at.documentId, at.commentId, body).then(() => 'done', (error) => error.message);
    const checked = await verifyDocumentCommentReplyAnchor({ orgId: ws.orgId, documentId: at.documentId, commentId: at.commentId, employeeUserId: agent.userId, requiredRole: 'comment' });
    const published = await publishAgentComment({ orgId: ws.orgId, actionId: id, params: (await actionOf(id)).params });
    return [comment.error ? comment.text : 'done', reply, checked.ok ? 'done' : checked.detail, published.success ? 'done' : published.error];
  };
  const missing = 'Document not found', viewOnly = 'You can only view this document';
  for (const right of [null, 'view', 'edit'] as const) {
    const said = await answers(own, right, null);
    assert.ok(said[0]!.includes(missing), `${right}: ${said[0]}`);
    assert.deepEqual(said.slice(1), [missing, missing, missing], String(right));
  }
  assert.deepEqual((await answers(own, 'view', 'edit')).slice(1), [viewOnly, 'Employee document role "view" does not meet required role "comment"', viewOnly]);
  // Only its own right counts for an agent that is not somebody's own.
  assert.deepEqual((await answers(shared, 'view', null)).slice(1), [viewOnly, 'Employee document role "view" does not meet required role "comment"', viewOnly]);
  assert.deepEqual((await answers(shared, 'edit', null)).slice(1), ['done', 'done', 'done']);
});

test('its edit of a document or a sheet needs the edit right of the person who asked', options, async () => {
  const agent = await ownAgent();
  const [{ id: dm }] = await rows(sql`SELECT s.id FROM spaces s JOIN space_members m ON m.space_id = s.id WHERE m.user_id = ${agent.userId} AND s.type = 'dm'`);
  const block = 'b1';
  for (const role of ['view', 'comment', 'edit'] as const) {
    const at = await place(agent, role);
    await ws.run(sql`UPDATE documents SET content_json = ${JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: block }, content: [{ type: 'text', text: 'Old words' }] }] })}::jsonb WHERE id = ${at.documentId}`);
    const { createDocument } = await import('../src/lib/documents.js');
    const sheet = await createDocument({ orgId: ws.orgId, userId: boss, driveId: at.driveId, kind: 'spreadsheet', title: 'Numbers' });
    const message = await ws.say(dm, mei, 'please change it'), item = randomUUID();
    await ws.run(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, action, params, approval_tier, approval_status, source, message_id)
      VALUES (${item}, ${ws.orgId}, ${mei}, ${agent.id}, 'chat_mention', ${JSON.stringify({ space_id: dm })}::jsonb, 'auto', 'pending', 'mention', ${message})`);
    const [{ content_json }] = await rows(sql`SELECT content_json FROM documents WHERE id = ${at.documentId}`);
    const edit = await tool(agent, 'document_edit', { document_id: at.documentId, work_item_id: item, summary: 'x', ops: [{ op: 'replace', block_id: content_json.content[0].attrs.blockId, markdown: 'New words' }] });
    const cells = await tool(agent, 'sheet_write_cells', { document_id: sheet.id, work_item_id: item, summary: 'x', ops: [{ op: 'set', cell: 'A1', value: '1' }] });
    for (const answer of [edit, cells]) {
      if (role === 'edit') assert.doesNotMatch(answer.text, /NO_EDIT|edit access|can only/i, answer.text);
      else assert.equal(answer.error, true, `${role}: ${answer.text}`);
    }
  }
});

// An agent that reads a record of one app is told the title and type of the
// record of another app it links to, only when it may read both apps.
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { MODULE_OPERATION_RESULT_SCHEMAS } from '@deft/shared/modules';
import { executeToolCall } from '../src/lib/agent-context.js';
import { humanModuleActor } from '../src/lib/module-service.js';
import { executeModuleReadOperation } from '../src/lib/module-read-operations.js';
import { MODULE_MCP_READ_TOOLS } from '../src/lib/mcp-tools/modules.js';
import { ROOM_GUEST_REFUSAL } from '../src/lib/mcp-tools/room-reads.js';
import { humanFetch } from '../src/lib/mcp-tools/human/domains/search.js';
import { issueScopedEmployeeMcpToken } from '../src/lib/mcp-token.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { addRecord, CONTACTS_ID, dropLinkOrg, employeeActor, INVOICES_ID, link, seedLinkOrg, setApp, whileRemoved, type LinkOrg } from './fixtures/app-links.js';

const url = safeTestDatabaseUrl();
const skip = !url;
let client: pg.Client;
let org: LinkOrg;
let other: LinkOrg;
const app = new Hono();
let bearer: string;
let acme: string;
let globex: string;
let invoice: string;
const company = (id: string, title: string) => ({ record_id: id, title, type: 'Company', app: 'Contacts', module_id: CONTACTS_ID, collection_key: 'companies' });
/** What every reader is told while both apps are open to it. */
const both = () => [
  { field_key: 'company', records: [company(acme, 'Acme')], not_available: false },
  { field_key: 'also_for', records: [company(globex, 'Globex'), company(acme, 'Acme')], not_available: false },
];
/** And once the other app is closed to it: no name, and no number of links. */
const closed = [{ field_key: 'company', records: [], not_available: true }, { field_key: 'also_for', records: [], not_available: true }];

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url });
  await client.connect();
  org = await seedLinkOrg(client);
  other = await seedLinkOrg(client);
  acme = await addRecord(org, 'contacts', 'Acme');
  globex = await addRecord(org, 'contacts', 'Globex');
  invoice = await addRecord(org, 'invoices', 'INV-1');
  await link(org, invoice, [acme]);
  await link(org, invoice, [globex, acme], 'also_for');
  bearer = (await issueScopedEmployeeMcpToken({ orgId: org.orgId, employeeId: org.employee, bcryptRounds: 4 })).raw;
  app.route('/api/mcp/v1', mcpServerV1Routes);
});

after(async () => {
  if (skip) return;
  for (const one of [org, other]) if (one) await dropLinkOrg(client, one);
  await client.end();
  await closeDb();
});

async function overMcp(name: string, args: Record<string, unknown>) {
  const response = await app.request('/api/mcp/v1', { method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  const { result } = await response.json() as any;
  return { isError: result.isError === true, text: result.content.map((item: { text: string }) => item.text).join('\n'), first: result.content[0].text as string };
}

type Reader = [string, () => Promise<{ text: string; links: unknown }>];
/** One reading each: the employee over MCP, the employee in a run, and Defty. */
const readers: Reader[] = [
  ['employee over MCP', async () => {
    const answer = await overMcp('module_record_get', { record_id: invoice });
    return { text: answer.text, links: answer.isError ? undefined : JSON.parse(answer.first).record.links };
  }],
  ['employee in a run', async () => {
    const answer = await executeToolCall('module_record_get', { record_id: invoice }, org.orgId, org.agentUser, undefined, org.employee);
    return { text: JSON.stringify(answer), links: (answer.result as any).record.links };
  }],
  ['Defty', async () => {
    const answer = await executeToolCall('module_record_get', { record_id: invoice }, org.orgId, org.member);
    return { text: JSON.stringify(answer), links: (answer.result as any).record.links };
  }],
];

test('with access to both apps every reader learns whose invoice it is', { skip }, async () => {
  await setApp(org, 'invoices', { agent_access: 'read' });
  await setApp(org, 'contacts', { agent_access: 'read' });
  for (const [name, read] of readers) assert.deepEqual((await read()).links, both(), name);
  // The list gives the same, and the answers still fit their published shape.
  const list = await executeModuleReadOperation(employeeActor(org), 'module_record_query', { module_id: INVOICES_ID, collection_key: 'invoices', filters: [] });
  assert.deepEqual((list.result as any).items[0].links, both());
  assert.ok(MODULE_OPERATION_RESULT_SCHEMAS.module_record_query.safeParse(list.result).success);
  // A record of an app without such a field is as it was.
  const plain = await executeModuleReadOperation(employeeActor(org), 'module_record_get', { record_id: acme });
  assert.equal(Object.hasOwn((plain.result as any).record, 'links'), false);
});

test('agent access off in the other app: only "not available", no name, no id and no count', { skip }, async () => {
  await setApp(org, 'invoices', { agent_access: 'write' });
  await setApp(org, 'contacts', { agent_access: 'none' });
  for (const [name, read] of readers) {
    const answer = await read();
    assert.deepEqual(answer.links, closed, name);
    for (const secret of ['Acme', 'Globex', acme, globex]) assert.ok(!answer.text.includes(secret), `${name}: ${secret}`);
  }
});

test('agent access off in the app that holds the link: no record at all, as before', { skip }, async () => {
  await setApp(org, 'invoices', { agent_access: 'none' });
  await setApp(org, 'contacts', { agent_access: 'read' });
  for (const [name, read] of readers) {
    const text = await read().then((answer) => { assert.equal(answer.links, undefined, name); return answer.text; }, (error) => String(error));
    assert.match(text, /Agent access is not turned on/, name);
    assert.doesNotMatch(text, /INV-1|Acme|Globex/, name);
  }
});

test('the other app turned off or removed: the same "not available", for an agent and for a person', { skip }, async () => {
  await setApp(org, 'invoices', { agent_access: 'read' });
  await setApp(org, 'contacts', { agent_access: 'read' });
  const person = async () => {
    const answer = await humanFetch({ id: `module_record:${invoice}` }, { org_id: org.orgId, user_id: org.member, role: 'member', scopes: ['read:modules'] } as never);
    return { text: answer.content[0]!.text, links: JSON.parse(answer.content[0]!.text).links };
  };
  assert.deepEqual((await person()).links, both());
  const all: Reader[] = [...readers, ['person with their own key', person]];
  const check = async (state: string) => {
    for (const [name, read] of all) {
      const answer = await read();
      assert.deepEqual(answer.links, closed, `${state}: ${name}`);
      for (const secret of ['Acme', 'Globex', acme, globex]) assert.ok(!answer.text.includes(secret), `${state}: ${name}: ${secret}`);
    }
  };
  await setApp(org, 'contacts', { enabled: false });
  try { await check('off'); } finally { await setApp(org, 'contacts', { enabled: true }); }
  await whileRemoved(client, org.contacts, () => check('removed'));
});

test('scopes, guests and other workspaces are refused as for a direct read', { skip }, async () => {
  const args = { caller_employee_slug: org.employeeSlug, record_id: invoice };
  const context = { org_id: org.orgId, employee_id: org.employee, employee_slug: org.employeeSlug, trust_level: 'standard' as const, token_id: 'token' };
  const unscoped = await MODULE_MCP_READ_TOOLS.module_record_get!(args, { ...context, scopes: ['read:apps', 'read:tasks'] });
  assert.equal(unscoped.content[0]!.text, 'Missing MCP scope: read:modules');
  const person = (scopes: string[]) => humanModuleActor({ orgId: org.orgId, userId: org.member, role: 'member', source: 'mcp', scopes });
  await assert.rejects(executeModuleReadOperation(person([]), 'module_record_get', { record_id: invoice }), { code: 'MODULE_SCOPE_REQUIRED' });
  await assert.rejects(executeModuleReadOperation(humanModuleActor({ orgId: org.orgId, userId: org.guest, role: 'guest' }), 'module_record_get', { record_id: invoice }),
    { code: 'MODULE_NOT_FOUND', message: 'App not found' });
  await assert.rejects(executeToolCall('module_record_get', { record_id: invoice }, org.orgId, org.guest), { code: 'MODULE_NOT_FOUND' });
  await setApp(other, 'invoices', { agent_access: 'read' });
  await assert.rejects(executeModuleReadOperation(employeeActor(other), 'module_record_get', { record_id: invoice }), { code: 'MODULE_RECORD_NOT_FOUND' });
});

test('a stored link that names a record of another workspace is not available', { skip }, async () => {
  const theirs = await addRecord(other, 'invoices', 'THEIRS');
  await link(other, theirs, [await addRecord(other, 'contacts', 'Their company')]);
  await setApp(other, 'invoices', { agent_access: 'read' });
  await setApp(other, 'contacts', { agent_access: 'read' });
  await client.query('UPDATE resource_relation_edges SET target_provider_instance_id = $1, target_resource_id = $2 WHERE org_id = $3', [org.contacts, acme, other.orgId]);
  const answer = await executeModuleReadOperation(employeeActor(other), 'module_record_get', { record_id: theirs });
  assert.deepEqual((answer.result as any).record.links, [{ field_key: 'company', records: [], not_available: true }, { field_key: 'also_for', records: [], not_available: false }]);
  assert.ok(!JSON.stringify(answer).includes(acme));
});

test('while a guest reads the conversation the agent gets no record and no link', { skip }, async () => {
  await setApp(org, 'invoices', { agent_access: 'read' });
  await setApp(org, 'contacts', { agent_access: 'read' });
  const ask = async (readersOfRoom: string[]) => {
    const [room, message] = [randomUUID(), randomUUID()];
    await client.query("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $1, 'private', $3)", [room, org.orgId, org.owner]);
    for (const user of [...readersOfRoom, org.agentUser]) await client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), room, user]);
    await client.query("INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'Whose invoice is it?')", [message, org.orgId, room, org.member]);
    await client.query(`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, payload, idempotency_key,
        status, claim_owner, claim_token, claimed_at, lease_expires_at, delivered_at)
      VALUES ($1, $2, $3, 'message.created', 'message', $4, $5, $6, '{}', $1, 'delivered', 'worker', $1, now(), now() + interval '5 minutes', now())`,
    [randomUUID(), org.orgId, org.employee, message, room, org.member]);
    try { return await overMcp('module_record_get', { record_id: invoice }); } finally {
      await client.query('DELETE FROM agent_channel_events WHERE org_id = $1', [org.orgId]);
    }
  };
  const members = await ask([org.owner, org.member]);
  assert.deepEqual(JSON.parse(members.first).record.links, both());
  const guest = await ask([org.owner, org.member, org.guest]);
  assert.deepEqual([guest.isError, guest.text], [true, ROOM_GUEST_REFUSAL]);
});

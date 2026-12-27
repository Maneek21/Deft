// Who may read the name of a linked record: one check of every way in, for each thing that can close it.
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { humanFetch, humanSearch } from '../src/lib/mcp-tools/human/domains/search.js';
import { issueScopedEmployeeMcpToken } from '../src/lib/mcp-token.js';
import { exportWorkspace } from '../src/lib/workspace-export/export.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { searchRoutes } from '../src/routes/search.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { addRecord, archive, dropLinkOrg, INVOICES_ID, link, seedLinkOrg, setApp, web, whileRemoved, type LinkOrg } from './fixtures/app-links.js';

const url = safeTestDatabaseUrl();
const skip = !url;
const NAME = 'Zanzibar Freight';
const app = new Hono();
let client: pg.Client;
let org: LinkOrg;
let other: LinkOrg;
let scratch: string;
let company: string;
let invoice: string;
const bearer = new Map<LinkOrg, string>();
let exports = 0;

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url });
  await client.connect();
  scratch = await mkdtemp(join(tmpdir(), 'deft-app-links-access-'));
  app.route('/api/mcp/v1', mcpServerV1Routes);
  [org, other] = [await seedLinkOrg(client), await seedLinkOrg(client)];
  for (const one of [org, other]) {
    bearer.set(one, (await issueScopedEmployeeMcpToken({ orgId: one.orgId, employeeId: one.employee, bcryptRounds: 4 })).raw);
    for (const name of ['contacts', 'invoices'] as const) await setApp(one, name, { agent_access: 'read' });
  }
  company = await addRecord(org, 'contacts', NAME);
  invoice = await addRecord(org, 'invoices', 'INV-1');
  await link(org, invoice, [company]);
});

after(async () => {
  if (skip) return;
  for (const one of [org, other]) if (one) await dropLinkOrg(client, one);
  await client.end();
  await closeDb();
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

type Way = [name: string, ask: () => Promise<string>];
const said = async (work: () => Promise<unknown>) => { try { return JSON.stringify(await work()); } catch (error) { return `refused: ${String(error)}`; } };

/** The signed-in person: list, record page, both pickers of names, search, their own AI app and their download. */
function person(from: LinkOrg, role: 'owner' | 'member' | 'guest'): Way[] {
  const get = web(from, role);
  const context = { org_id: from.orgId, user_id: from[role], role, scopes: ['read:modules', 'read:workspace'] } as never;
  const search = new Hono();
  search.use('*', async (c, next) => { c.set('user' as never, { id: from[role], org_id: from.orgId, email: null, name: role, role } as never); await next(); });
  search.route('/api/search', searchRoutes);
  return [
    ['list', async () => (await get('/invoices/records/query', { method: 'POST', body: { collection_key: 'invoices', filters: [] } })).text],
    ['record', async () => (await get(`/invoices/records/${invoice}?collection_key=invoices`)).text],
    ['links of the record', async () => (await get(`/invoices/records/${invoice}/resource-relations/company`)).text],
    ['picker', async () => (await get(`/invoices/records/${invoice}/resource-relations/company/options?q=zanzibar`)).text],
    ['search', async () => (await search.request('/api/search?q=zanzibar')).text().then((text) => text.replace(/"query":"[^"]*"/g, ''))],
    ['own AI app, record', () => said(() => humanFetch({ id: `module_record:${invoice}` }, context))],
    ['own AI app, search', () => said(() => humanSearch({ query: 'zanzibar' }, context))],
    ['Defty, record', () => said(() => executeToolCall('module_record_get', { record_id: invoice }, from.orgId, from[role]))],
    ['download', async () => {
      const { root } = await exportWorkspace({ databaseUrl: url!, workspace: from.slug, scope: { kind: 'member', member: from[role] }, outDir: join(scratch, `out-${++exports}`), uploadsDir: scratch });
      const files = (await readdir(join(root, 'data'), { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile() && /modules/.test(entry.parentPath));
      return (await Promise.all(files.map((entry) => readFile(join(entry.parentPath, entry.name), 'utf8')))).join('\n');
    }],
  ];
}

/** The agent with its own key, in a run, and Defty for a person. */
function agents(from: LinkOrg): Way[] {
  const tools: [string, Record<string, unknown>][] = [
    ['module_record_get', { record_id: invoice }],
    ['module_record_query', { module_id: INVOICES_ID, collection_key: 'invoices', filters: [] }],
    ['module_record_search', { query: 'zanzibar' }],
  ];
  return tools.flatMap(([name, args]): Way[] => [
    [`agent key, ${name}`, async () => (await app.request('/api/mcp/v1', { method: 'POST', headers: { authorization: `Bearer ${bearer.get(from)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).text()],
    [`agent run, ${name}`, () => said(() => executeToolCall(name, args, from.orgId, from.agentUser, undefined, from.employee))],
    [`Defty, ${name}`, () => said(() => executeToolCall(name, args, from.orgId, from.member))],
  ]);
}

const naming = async (ways: Way[]) => {
  const found: string[] = [];
  for (const [name, ask] of ways) if (/zanzibar freight/i.test(await ask())) found.push(name);
  return found;
};

test('while both apps are on, a member, the owner and the agents read the name in the places that show it', { skip }, async () => {
  const places = ['links of the record', 'picker', 'search', 'own AI app, record', 'own AI app, search', 'Defty, record', 'download'];
  assert.deepEqual(await naming(person(org, 'member')), places);
  assert.deepEqual(await naming(person(org, 'owner')), places);
  assert.deepEqual(await naming(agents(org)), agents(org).map(([name]) => name));
});

test('a guest and another workspace read it nowhere', { skip }, async () => {
  assert.deepEqual(await naming(person(org, 'guest')), []);
  for (const role of ['owner', 'member', 'guest'] as const) assert.deepEqual(await naming(person(other, role)), []);
  assert.deepEqual(await naming(agents(other)), []);
});

test('an agent without the right to the other app reads neither the name, nor the id, nor a number', { skip }, async () => {
  await setApp(org, 'contacts', { agent_access: 'none' });
  try {
    for (const [name, ask] of agents(org)) {
      const text = await ask();
      assert.ok(!/zanzibar freight/i.test(text) && !text.includes(company) && !/more\\*":/.test(text), name);
    }
    assert.ok((await naming(person(org, 'member'))).includes('links of the record'), 'a member still reads it');
  } finally { await setApp(org, 'contacts', { agent_access: 'read' }); }
});

test('the other app switched off a moment ago or removed: read nowhere, by nobody', { skip }, async () => {
  const everybody = [...person(org, 'member'), ...person(org, 'owner'), ...agents(org)];
  assert.ok((await naming(everybody)).length > 0, 'it was read just before');
  await setApp(org, 'contacts', { enabled: false });
  try { assert.deepEqual(await naming(everybody), []); } finally { await setApp(org, 'contacts', { enabled: true }); }
  await whileRemoved(client, org.contacts, async () => assert.deepEqual(await naming(everybody), []));
});

test('an archived record reads as not available, and no notice ever named it', { skip }, async () => {
  await archive(org, 'contacts', company);
  assert.deepEqual(await naming([...person(org, 'member'), ...person(org, 'owner'), ...agents(org)]), []);
  assert.match(await web(org)(`/invoices/records/${invoice}/resource-relations/company`).then((answer) => answer.text), /"state":"unavailable"/);
  assert.match(await said(() => executeToolCall('module_record_get', { record_id: invoice }, org.orgId, org.member)), /"records":\[\],"not_available":true/);
  const { rows } = await client.query('SELECT to_jsonb(n)::text AS text FROM notifications n WHERE org_id = $1', [org.orgId]);
  assert.ok(rows.every((row) => !/zanzibar/i.test(row.text)));
});

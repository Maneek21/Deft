// Who meets a deleted app: one walk through the places that can name an app or a record, for everybody. Nobody reads
// it while it is deleted, and once it is back every place answers as before.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { formatModuleRecordResourceId, type DeftModuleManifest } from '@deft/shared/modules';
import { RESOURCE_CONTRACT_VERSIONS } from '@deft/shared/resources';
import { executeToolCall } from '../src/lib/agent-context.js';
import { closeDb, db } from '../src/lib/db.js';
import { humanFetch, humanSearch } from '../src/lib/mcp-tools/human/domains/search.js';
import { issueScopedEmployeeMcpToken } from '../src/lib/mcp-token.js';
import { readEmployeeModuleDiscovery } from '../src/lib/module-discovery.js';
import { createModuleRecord, humanModuleActor, installModuleFromManifest, updateModuleInstallation, type ModuleInstallationView } from '../src/lib/module-service.js';
import { linkModuleRecordToTask } from '../src/lib/module-task-links.js';
import { workspaceHasApps } from '../src/lib/workspace-apps.js';
import { exportWorkspace } from '../src/lib/workspace-export/export.js';
import { inboxRoutes } from '../src/routes/inbox.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { moduleInstallationRoutes } from '../src/routes/module-installations.js';
import { moduleTaskLinkRoutes } from '../src/routes/module-task-links.js';
import { moduleRoutes } from '../src/routes/modules.js';
import { notificationRoutes } from '../src/routes/notifications.js';
import { searchRoutes } from '../src/routes/search.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { dropWorkspace } from './fixtures/drop-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const opts = { skip: !url && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };
/** The name of the app, of its record, or its slug. */
const NAMED = /quillfeather|zanzibar/i;

type Role = 'owner' | 'admin' | 'member' | 'guest';
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let agent: Awaited<ReturnType<(typeof ws)['agent']>>;
let freight: ModuleInstallationView, invoices: ModuleInstallationView;
let company: string, invoice: string, task: string, bearer: string, scratch: string, slug: string;
const people = {} as Record<Role, string>;
let exports = 0;

const file = (id: string, slug: string, name: string, fields: unknown[]) => ({ schema_version: '2', id: `workspace.${id}`, slug, version: '1.0.0', name,
  collections: [{ key: 'rows', name: 'Rows', fields: [{ key: 'name', label: 'Name', type: 'text', required: true }, ...fields], search: { title_field: 'name', subtitle_fields: [], fields: ['name'] } }] }) as unknown as DeftModuleManifest;

function web(role: Role) {
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('user' as never, { id: people[role], org_id: ws.orgId, email: null, name: role, role } as never); await next(); });
  app.route('/api', moduleTaskLinkRoutes);
  app.route('/api/modules', moduleRoutes);
  app.route('/api/module-installations', moduleInstallationRoutes);
  app.route('/api/search', searchRoutes);
  app.route('/api/inbox', inboxRoutes);
  app.route('/api/notifications', notificationRoutes);
  return async (path: string, body?: unknown) => {
    const response = await app.request(`/api${path}`, body === undefined ? undefined : { method: /\/resource-relations\/\w+$/.test(path) ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  };
}

before(async () => {
  if (!url) return;
  scratch = await mkdtemp(join(tmpdir(), 'deft-module-deletion-'));
  ws = await createAgentAccessWorkspace('Deleted app');
  slug = String((await db.execute(sql`SELECT slug FROM orgs WHERE id = ${ws.orgId}`)).rows[0]!.slug);
  for (const role of ['owner', 'admin', 'member', 'guest'] as const) people[role] = await ws.person(role, role);
  agent = await ws.agent('Clerk', people.owner);
  bearer = (await issueScopedEmployeeMcpToken({ orgId: ws.orgId, employeeId: agent.id, bcryptRounds: 4 })).raw;
  const actor = humanModuleActor({ orgId: ws.orgId, userId: people.owner, role: 'owner', source: 'rest' });
  freight = await installModuleFromManifest(actor, file('freight', 'quillfeather', 'Quillfeather ledger',
    [{ key: 'parent', label: 'Parent', type: 'resource_ref', target: { module_id: 'workspace.invoices', resource_type: 'rows' } }]), { source: 'sideloaded' });
  invoices = await installModuleFromManifest(actor, file('invoices', 'invoices', 'Invoice desk',
    [{ key: 'company', label: 'Company', type: 'resource_ref', target: { module_id: 'workspace.freight', resource_type: 'rows' } }]), { source: 'sideloaded' });
  for (const app of [freight, invoices]) await updateModuleInstallation(actor, app.slug, { agent_access: 'read' });
  const add = async (app: ModuleInstallationView, name: string) => (await createModuleRecord(actor, { module_id: app.module_id, collection_key: 'rows', data: { name }, relations: {},
    expected_manifest_digest: app.manifest_digest, idempotency_key: randomUUID() } as never)).record!.id;
  [company, invoice, task] = [await add(freight, 'Zanzibar Freight'), await add(invoices, 'INV-1'), await ws.task(people.member)];
  await linkModuleRecordToTask(actor, task, formatModuleRecordResourceId(company));
  const ref = (app: ModuleInstallationView, id: string) => ({ schema_version: RESOURCE_CONTRACT_VERSIONS.ref, provider: { kind: 'module', provider_instance_id: app.id }, resource_type: 'rows', resource_id: id });
  // A link in each direction between the two apps.
  const linked = await web('member')(`/modules/invoices/records/${invoice}/resource-relations/company`, { refs: [ref(freight, company)], expected_revision: 0, idempotency_key: randomUUID() });
  assert.equal(linked.status, 200, linked.text);
  const back = await web('member')(`/modules/quillfeather/records/${company}/resource-relations/parent`, { refs: [ref(invoices, invoice)], expected_revision: 0, idempotency_key: randomUUID() });
  assert.equal(back.status, 200, back.text);
  // A notice that names a record of the app, as its reminders write it.
  for (const user of [people.owner, people.member, people.guest]) {
    await db.execute(sql`INSERT INTO notifications (id, org_id, user_id, type, title, body, link, metadata) VALUES (${randomUUID()}, ${ws.orgId}, ${user}, 'reminder', 'Rows, Due: today', 'Zanzibar Freight',
      '/modules/quillfeather/rows', ${JSON.stringify({ reminder_id: `app-date:x:${user}`, named_app_id: freight.id })}::jsonb)`);
  }
});
after(async () => {
  if (ws) await dropWorkspace(ws.orgId, [...Object.values(people), agent.userId]);
  await closeDb();
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

type Way = [name: string, ask: () => Promise<string>];
const said = async (work: () => Promise<unknown>) => { try { return JSON.stringify(await work()); } catch (error) { return `refused: ${String(error)}`; } };
/** An answer without the words that were asked for. */
const answer = (text: string) => text.replace(/"query":"[^"]*"/g, '');

async function download(scope: { kind: 'workspace' } | { kind: 'member'; member: string }): Promise<string> {
  const { root } = await exportWorkspace({ databaseUrl: url!, workspace: slug, scope: scope as never, outDir: join(scratch, `out-${++exports}`), uploadsDir: scratch });
  const files = (await readdir(join(root, 'data'), { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile() && /modules/.test(join(entry.parentPath, entry.name)));
  return (await Promise.all(files.map(async (entry) => `${entry.parentPath.slice(root.length)}/${entry.name}\n${await readFile(join(entry.parentPath, entry.name), 'utf8')}`))).sort().join('\n');
}

function person(role: Role): Way[] {
  const get = web(role), context = { org_id: ws.orgId, user_id: people[role], role, scopes: ['read:modules', 'read:workspace', 'read:tasks'] } as never;
  const pages: Array<[string, string, unknown?]> = [
    ['apps', '/modules'], ['navigation', '/modules/navigation'], ['the app', '/modules/quillfeather'], ['its records', '/modules/quillfeather/records?collection_key=rows'],
    ['its list', '/modules/quillfeather/records/query', { collection_key: 'rows', filters: [] }], ['its record', `/modules/quillfeather/records/${company}?collection_key=rows`],
    ['its references', `/modules/quillfeather/references?collection_key=rows&ids=${company}`], ['its file', '/modules/quillfeather/records/export', { collection_key: 'rows', filters: [] }],
    ['its archive', '/modules/quillfeather/archive?collection_key=rows'], ['its tasks', '/modules/quillfeather/task-queue?bucket=open&assignee=all&today=2031-01-01'], ['its reminders', '/modules/quillfeather/date-reminders'],
    ['list of the other app', '/modules/invoices/records/query', { collection_key: 'rows', filters: [] }], ['record of the other app', `/modules/invoices/records/${invoice}?collection_key=rows`],
    ['link of the other app', `/modules/invoices/records/${invoice}/resource-relations/company`], ['picker of the other app', `/modules/invoices/records/${invoice}/resource-relations/company/options?q=zanz`],
    ['what links to the other app', `/modules/invoices/records/${invoice}/incoming-links`], ['task', `/tasks/${task}/module-records`],
    ['search', '/search?q=zanzibar'], ['inbox', '/inbox'], ['notices', '/notifications'],
  ];
  return [
    ...pages.map(([name, path, body]): Way => [name, async () => answer((await get(path, body)).text)]),
    ['own AI app, record', () => said(() => humanFetch({ id: `module_record:${company}` }, context))],
    ['own AI app, search', async () => answer(await said(() => humanSearch({ query: 'zanzibar' }, context)))],
    ['download', () => download({ kind: 'member', member: people[role] })],
  ];
}

function agents(): Way[] {
  const app = new Hono();
  app.route('/api/mcp/v1', mcpServerV1Routes);
  const tools: Array<[string, Record<string, unknown>]> = [
    ['module_list', {}], ['module_schema_get', { module_id: freight.module_id }], ['module_record_get', { record_id: company }], ['module_record_search', { query: 'zanzibar' }],
    ['module_record_query', { module_id: freight.module_id, collection_key: 'rows', filters: [] }], ['module_record_query', { module_id: invoices.module_id, collection_key: 'rows', filters: [] }],
    ['module_record_get', { record_id: invoice }],
  ];
  return [
    ...tools.flatMap(([name, args], index): Way[] => [
      [`agent key, ${index} ${name}`, async () => (await app.request('/api/mcp/v1', { method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).text()],
      [`agent run, ${index} ${name}`, () => said(() => executeToolCall(name, args, ws.orgId, agent.userId, undefined, agent.id))],
      [`Defty, ${index} ${name}`, () => said(() => executeToolCall(name, args, ws.orgId, people.member))],
    ]),
    ['what an agent is told of the apps', () => said(() => readEmployeeModuleDiscovery({ org_id: ws.orgId, employee_id: agent.id, employee_slug: 'clerk', trust_level: 'autonomous' } as never))],
  ];
}

const naming = async (ways: Way[]) => {
  const found: string[] = [];
  for (const [name, ask] of ways) if (NAMED.test(await ask())) found.push(name);
  return found;
};
/** Everybody's places that name it, and word for word what the pages of the web say, without the times of a change. */
async function look() {
  const places = { owner: await naming(person('owner')), admin: await naming(person('admin')), member: await naming(person('member')), guest: await naming(person('guest')),
    agents: await naming(agents()), workspace: NAMED.test(await download({ kind: 'workspace' })) };
  const words: Record<string, string> = {};
  for (const role of ['owner', 'member'] as const) for (const [name, ask] of person(role)) words[`${role}, ${name}`] = (await ask()).replace(/"updated_at":"[^"]*"/g, '');
  return { places, words };
}

test('nobody meets a deleted app or a record of it; once it is back everything is as before', opts, async () => {
  const before = await look();
  // So that the walk below shows something: these places name it while it is there.
  for (const name of ['apps', 'navigation', 'the app', 'its record', 'its list', 'link of the other app', 'picker of the other app', 'what links to the other app', 'task', 'search', 'notices', 'own AI app, record', 'own AI app, search', 'download']) {
    assert.ok(before.places.member.includes(name), `a member reads it in: ${name}, not only ${before.places.member.join(', ')}`);
    assert.ok(before.places.owner.includes(name), `an owner reads it in: ${name}`);
  }
  assert.deepEqual(before.places.guest, []);
  assert.equal(before.places.agents.length, agents().length, before.places.agents.join(', '));
  assert.equal(before.places.workspace, true);

  const removed = await web('owner')(`/module-installations/${freight.id}/delete`, { typed_name: 'Quillfeather ledger', active_version_id: freight.active_version_id });
  assert.equal(removed.status, 200, removed.text);
  const during = await look();
  assert.deepEqual(during.places, { owner: [], admin: [], member: [], guest: [], agents: [], workspace: false });
  // The other app goes on working, and says of its link only that it is not available.
  const other = JSON.parse((await web('member')(`/modules/invoices/records/${invoice}/resource-relations/company`)).text);
  assert.deepEqual(other.relation.items.map((item: { state: string }) => item.state), ['unavailable']);
  assert.equal(await workspaceHasApps(ws.orgId), true);
  for (const path of ['/modules/quillfeather', `/modules/quillfeather/records/${company}?collection_key=rows`]) {
    for (const role of ['owner', 'member', 'guest'] as const) assert.equal((await web(role)(path)).status, 404, `${role} ${path}`);
  }
  // Only the list of deleted apps names it, to owners and admins.
  assert.match((await web('admin')('/module-installations/deleted')).text, NAMED);
  assert.equal((await web('member')('/module-installations/deleted')).status, 403);

  const back = await web('owner')(`/module-installations/${freight.id}/restore`, {});
  assert.equal(back.status, 200, back.text);
  // Agents get no access by its return: that is chosen again.
  assert.deepEqual((await look()).places.agents, []);
  await updateModuleInstallation(humanModuleActor({ orgId: ws.orgId, userId: people.owner, role: 'owner', source: 'rest' }), 'quillfeather', { agent_access: 'read' });
  const again = await look();
  assert.deepEqual(again.places, before.places);
  assert.deepEqual(again.words, before.words);
});

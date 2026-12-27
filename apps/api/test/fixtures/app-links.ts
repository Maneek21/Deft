/**
 * Two workspaces in which one app links to another: an invoices app, uploaded
 * as a version 2 file, whose `company` field points at the built-in Contacts.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import pg from 'pg';
import { parseSupportedDeftModuleManifest, type ModuleActor } from '@deft/shared/modules';
import { RESOURCE_CONTRACT_VERSIONS, type ModuleResourceRefV1 } from '@deft/shared/resources';
import {
  archiveModuleRecord, createModuleRecord, employeeModuleActor, getModuleInstallation, getModuleRecord, humanModuleActor, installBundledModule, updateModuleInstallation, upgradeModuleInstallationToManifest,
} from '../../src/lib/module-service.js';
import { moduleRoutes } from '../../src/routes/modules.js';

export const CONTACTS_ID = 'com.deft.contacts';
export const INVOICES_ID = 'org.example.invoices';

export const invoicesFile = {
  schema_version: '2', id: INVOICES_ID, slug: 'invoices', version: '1.0.0', name: 'Invoice desk',
  collections: [{
    key: 'invoices', name: 'Invoices', singular_name: 'Invoice',
    fields: [
      { key: 'number', label: 'Number', type: 'text', required: true },
      { key: 'company', label: 'Billed to', type: 'resource_ref', target: { module_id: CONTACTS_ID, resource_type: 'companies' } },
      { key: 'also_for', label: 'Also for', type: 'resource_ref', target: { module_id: CONTACTS_ID, resource_type: 'companies' }, multiple: true },
    ],
    search: { title_field: 'number', fields: ['number'] },
    views: [{ key: 'all', name: 'All', type: 'table', fields: ['number', 'company'] }],
  }],
};

export type LinkOrg = {
  orgId: string; slug: string; owner: string; member: string; guest: string; agentUser: string; employee: string; employeeSlug: string;
  actor: ModuleActor; contacts: string; invoices: string;
};

export const ref = (installation: string, type: string, id: string): ModuleResourceRefV1 => ({
  schema_version: RESOURCE_CONTRACT_VERSIONS.ref, provider: { kind: 'module', provider_instance_id: installation }, resource_type: type, resource_id: id,
});

/** The signed-in web routes, as this person of this workspace. */
export function web(org: LinkOrg, role: 'owner' | 'member' | 'guest' = 'member') {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, { id: org[role], org_id: org.orgId, email: null, name: role, role } as never);
    await next();
  });
  app.route('/api/modules', moduleRoutes);
  return async (path: string, init?: { method: string; body: unknown }) => {
    const response = await app.request(`/api/modules${path}`, init && {
      method: init.method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(init.body),
    });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) as any };
  };
}

export const employeeActor = (org: LinkOrg, scopes = ['read:modules']) =>
  employeeModuleActor({ orgId: org.orgId, employeeId: org.employee, trustLevel: 'standard', source: 'mcp', scopes });

export async function seedLinkOrg(client: pg.Client): Promise<LinkOrg> {
  const run = randomUUID().slice(0, 8);
  const id = (name: string) => `app-links-${name}-${run}`;
  const org = { orgId: id('org'), slug: id('org'), owner: id('owner'), member: id('member'), guest: id('guest'), agentUser: id('agent'),
    employee: id('employee'), employeeSlug: id('employee') };
  await client.query('INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $1)', [org.orgId, 'App links']);
  for (const [user, role, kind] of [[org.owner, 'owner', 'human'], [org.member, 'member', 'human'], [org.guest, 'guest', 'human'], [org.agentUser, 'member', 'agent']]) {
    await client.query('INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES ($1, $2, $3, $4, $5, true)',
      [user, `${user}@app-links.test`, role, kind, kind === 'agent']);
    await client.query('INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)', [randomUUID(), org.orgId, user, role]);
  }
  await client.query(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, is_byoa, is_active, created_by, max_daily_actions)
    VALUES ($1, $2, $3, 'Clerk', $4, 'custom', 'test', 'standard', true, true, $5, 500)`, [org.employee, org.orgId, org.agentUser, org.employeeSlug, org.owner]);
  await client.query('UPDATE users SET agent_employee_id = $1 WHERE id = $2', [org.employee, org.agentUser]);
  const actor = humanModuleActor({ orgId: org.orgId, userId: org.owner, role: 'owner', source: 'rest' });
  const contacts = await installBundledModule(actor, 'contacts');
  const seeded: LinkOrg = { ...org, actor, contacts: contacts.id, invoices: '' };
  const upload = await web(seeded, 'owner')('/sideload', { method: 'POST', body: invoicesFile });
  assert.equal(upload.status, 201, upload.text);
  seeded.invoices = upload.body.module.id;
  return seeded;
}

export async function addRecord(org: LinkOrg, app: 'contacts' | 'invoices', name: string, collection = app === 'contacts' ? 'companies' : 'invoices'): Promise<string> {
  const installation = await getModuleInstallation(org.actor, { slug: app });
  const { record } = await createModuleRecord(org.actor, {
    module_id: installation.module_id, collection_key: collection, data: app === 'contacts' ? { name } : { number: name }, relations: {},
    expected_manifest_digest: installation.manifest_digest, idempotency_key: randomUUID(),
  });
  return record!.id;
}

export async function link(org: LinkOrg, invoice: string, companies: string[], field = 'company', revision = 0): Promise<void> {
  const saved = await web(org)(`/invoices/records/${invoice}/resource-relations/${field}`, { method: 'PUT', body: {
    refs: companies.map((company) => ref(org.contacts, 'companies', company)), expected_revision: revision, idempotency_key: randomUUID(),
  } });
  assert.equal(saved.status, 200, saved.text);
}

export const setApp = (org: LinkOrg, app: 'contacts' | 'invoices', change: { enabled?: boolean; agent_access?: 'none' | 'read' | 'write' }) =>
  updateModuleInstallation(org.actor, app, change);

/** Takes an app out of the workspace for as long as `work` runs. */
export async function whileRemoved(client: pg.Client, installation: string, work: () => Promise<void>): Promise<void> {
  await client.query("UPDATE module_installations SET is_deleted = true, deleted_at = now(), deleted_by_actor_type = 'system', deleted_by_actor_id = 'test' WHERE id = $1", [installation]);
  try { await work(); } finally {
    await client.query('UPDATE module_installations SET is_deleted = false, deleted_at = NULL, deleted_by_actor_type = NULL, deleted_by_actor_id = NULL WHERE id = $1', [installation]);
  }
}

export async function archive(org: LinkOrg, app: 'contacts' | 'invoices', record: string): Promise<void> {
  await archiveModuleRecord(org.actor, { record_id: record, expected_revision: (await getModuleRecord(org.actor, record)).revision,
    expected_manifest_digest: (await getModuleInstallation(org.actor, { slug: app })).manifest_digest, idempotency_key: `archive-${record}` });
}

/** Updates the invoices app to a version with one more link field, `person`, which points to the people of Contacts. */
export async function addPersonField(org: LinkOrg): Promise<void> {
  const file = structuredClone(invoicesFile);
  file.version = '1.1.0';
  file.collections[0]!.fields.push({ key: 'person', label: 'Person', type: 'resource_ref', target: { module_id: CONTACTS_ID, resource_type: 'contacts' } });
  const { manifest_digest } = await getModuleInstallation(org.actor, { slug: 'invoices' });
  await upgradeModuleInstallationToManifest(org.actor, 'invoices', parseSupportedDeftModuleManifest(file), { source: 'sideloaded', expected_active_manifest_digest: manifest_digest });
}

export type Question = { text: string; values: unknown[] };

/** What the server asks the database while `work` runs. */
export async function questionsDuring<T>(work: () => Promise<T>): Promise<{ answer: T; questions: Question[] }> {
  const questions: Question[] = [];
  const client = pg.Client.prototype as any;
  const query = client.query;
  client.query = function (this: unknown, asked: any, values: unknown, ...rest: unknown[]) {
    questions.push({ text: typeof asked === 'string' ? asked : asked.text, values: Array.isArray(values) ? values : asked.values ?? [] });
    return query.call(this, asked, values, ...rest);
  };
  try { return { answer: await work(), questions }; } finally { client.query = query; }
}

export async function dropLinkOrg(client: pg.Client, org: LinkOrg): Promise<void> {
  await client.query('UPDATE users SET agent_employee_id = NULL WHERE id = $1', [org.agentUser]);
  for (const table of ['agent_channel_events', 'agent_mcp_call_audit', 'mcp_tokens', 'messages', 'resource_relation_receipts', 'resource_relation_edges', 'resource_relation_sets',
    'module_mutation_receipts', 'module_record_relations', 'module_records', 'module_versions', 'module_installations', 'audit_log']) {
    await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [org.orgId]);
  }
  await client.query('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)', [org.orgId]);
  for (const table of ['spaces', 'agent_employees', 'org_members']) await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [org.orgId]);
  await client.query('DELETE FROM users WHERE id = ANY($1)', [[org.owner, org.member, org.guest, org.agentUser]]);
  await client.query('DELETE FROM orgs WHERE id = $1', [org.orgId]);
}

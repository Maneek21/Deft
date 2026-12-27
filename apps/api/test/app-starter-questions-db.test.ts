import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test, { after } from 'node:test';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { moduleInstallations, moduleRecords, orgMembers, orgs, projects, tasks, users } from '@deft/db/schema';
import type { ModuleOperationName, ModuleRecordQueryRequest } from '@deft/shared/modules';
import { db, closeDb } from '../src/lib/db.js';
import { deftyModuleActor, getModuleInstallation, humanModuleActor, queryModuleRecords } from '../src/lib/module-service.js';
import { executeModuleReadOperation } from '../src/lib/module-read-operations.js';
import { linkModuleRecordToTask } from '../src/lib/module-task-links.js';
import { moduleRoutes } from '../src/routes/modules.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { APP_TEMPLATES, installAppTemplate, type AppTemplate } from '../../web/src/lib/app-templates.js';
import { resolveSampleDate } from '../../web/src/lib/sample-dates.js';
import { dateKeyInUserTimezone } from '../../web/src/lib/time.js';

/**
 * Five questions a team asks of each starter every week, with the read an agent
 * would do and the right answer, which was written down before it was tried.
 */
type Questions = {
  starter: string;
  /** Records one person takes on first: samples cannot name a person of the workspace. */
  mine?: Array<{ record: string; field: string }>;
  /** Deft tasks linked to a record first. */
  tasks?: Array<{ record: string; title: string }>;
  questions: Array<{
    question: string;
    read: { operation: ModuleOperationName; record?: string; input: Record<string, unknown> & { filters?: ModuleRecordQueryRequest['filters']; sort?: unknown } };
    expected: string[];
  }>;
};

const canRun = Boolean(safeTestDatabaseUrl());
after(closeDb);

/** A plain list of questions that take several reads: app-starters-more-db.test.ts asks those. */
type SteppedQuestions = Array<{ question: string }>;

function questionsOf(key: string): Questions | SteppedQuestions {
  return JSON.parse(readFileSync(new URL(`./fixtures/app-starter-questions/${key}.json`, import.meta.url), 'utf8')) as Questions | SteppedQuestions;
}

async function workspace() {
  const orgId = randomUUID();
  const userId = randomUUID();
  await db.insert(orgs).values({ id: orgId, name: 'Starter questions', slug: `questions-${orgId}` });
  await db.insert(users).values({ id: userId, name: 'Owner', email: `${userId}@example.test` });
  await db.insert(orgMembers).values({ id: randomUUID(), org_id: orgId, user_id: userId, role: 'owner', is_active: true });
  const app = new Hono();
  app.use('*', async (context, next) => {
    context.set('user', { id: userId, org_id: orgId, email: `${userId}@example.test`, name: 'Owner', role: 'owner' });
    await next();
  });
  app.route('/api/modules', moduleRoutes);
  const fetch = async (path: string, init: RequestInit) => app.request(path, init);
  const send = async (method: string, path: string, body: unknown) => {
    const response = await fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.ok(response.ok, `${method} ${path}: ${response.status} ${await response.clone().text()}`);
    return await response.json() as Record<string, any>;
  };
  return { orgId, userId, fetch, send, owner: humanModuleActor({ orgId, userId, role: 'owner', source: 'rest' }) };
}

async function installed(orgId: string, slug: string) {
  const [row] = await db.select().from(moduleInstallations).where(and(eq(moduleInstallations.org_id, orgId), eq(moduleInstallations.slug, slug)));
  assert.ok(row, slug);
  return row;
}

const titleOf = (template: AppTemplate, collectionKey: string, data: unknown) => String((data as Record<string, unknown>)[
  template.manifest.collections.find((item) => item.key === collectionKey)!.search!.title_field
]);

for (const template of APP_TEMPLATES) {
  const written = questionsOf(template.key);

  test(`${template.key}: every field earns its place in a layout, a filter, the search or a question`, () => {
    if (!Array.isArray(written)) assert.equal(written.starter, template.key);
    const questions = Array.isArray(written) ? written : written.questions;
    assert.equal(questions.length, 5);
    const asked = JSON.stringify(questions);
    for (const collection of template.manifest.collections) {
      const used = new Set<string>(collection.search?.fields ?? []);
      for (const view of collection.views ?? []) {
        // A form and a record page show every field, so they prove nothing.
        if (view.type === 'form' || view.type === 'detail') continue;
        for (const key of view.fields) used.add(key);
        if (view.type === 'timeline') for (const key of [view.start_field, view.end_field]) if (key) used.add(key);
        if (view.type === 'board') used.add(view.group_by);
        for (const preset of view.quick_filters ?? []) for (const filter of preset.filters) used.add(filter.field);
      }
      for (const field of collection.fields) {
        assert.ok(used.has(field.key) || asked.includes(`"${field.key}"`), `${template.key}: ${collection.key}.${field.key} is used nowhere`);
      }
    }
  });

  if (!Array.isArray(written)) test(`${template.key}: an agent answers the five weekly questions`, { skip: !canRun }, async () => {
    const { orgId, userId, fetch, send, owner } = await workspace();
    const result = await installAppTemplate({ template, name: template.name, withSamples: true, fetch });
    assert.equal(result.seedError, undefined);
    assert.equal(result.seeded, template.samples.length);
    const row = await installed(orgId, result.slug);
    await send('PATCH', `/api/modules/${result.slug}`, { agent_access: 'read' });

    const digest = (await getModuleInstallation(owner, { moduleId: row.module_id })).manifest_digest;
    const records = await db.select().from(moduleRecords).where(eq(moduleRecords.installation_id, row.id));
    const recordNamed = (title: string) => {
      const found = records.filter((record) => titleOf(template, record.collection_key, record.data) === title);
      assert.equal(found.length, 1, `one record is called ${title}`);
      return found[0]!;
    };
    for (const { record, field } of written.mine ?? []) {
      const target = recordNamed(record);
      await send('PATCH', `/api/modules/${result.slug}/records/${target.id}`, {
        patch: { [field]: userId }, expected_revision: target.revision,
        expected_manifest_digest: digest, idempotency_key: randomUUID(),
      });
    }
    if (written.tasks) {
      const projectId = randomUUID();
      await db.insert(projects).values({ id: projectId, org_id: orgId, name: 'Client care', prefix: 'CARE', lead_id: userId });
      for (const [index, { record, title }] of written.tasks.entries()) {
        const taskId = randomUUID();
        await db.insert(tasks).values({ id: taskId, org_id: orgId, project_id: projectId, number: index + 1, title, created_by: userId });
        await linkModuleRecordToTask(owner, taskId, `module_record:${recordNamed(record).id}`);
      }
    }

    const agent = deftyModuleActor({ orgId, userId, role: 'owner' });
    const today = dateKeyInUserTimezone(new Date());
    for (const { question, read, expected } of written.questions) {
      const about = read.record ? recordNamed(read.record) : null;
      const input = read.operation === 'module_record_query' ? {
        ...read.input, module_id: row.module_id, today,
        filters: (read.input.filters ?? []).map((filter) => ({ ...filter, value: resolveSampleDate(filter.value, today) })),
      } : read.operation === 'module_record_task_links' ? { ...read.input, resource_id: `module_record:${about!.id}` }
        : { ...read.input, record_id: about!.id };
      const { citations } = await executeModuleReadOperation(agent, read.operation, input);
      const answer = citations.map((citation) => (citation.type === 'task' ? citation.title.replace(/^[A-Z]+-\d+: /, '') : citation.title));
      if (read.input.sort) assert.deepEqual(answer, expected, question);
      else assert.deepEqual([...answer].sort(), [...expected].sort(), question);
    }
  });

  test(`${template.key}: every quick filter runs, and the samples show a late case and a missing one`, { skip: !canRun }, async () => {
    const { orgId, fetch, send, owner } = await workspace();
    const result = await installAppTemplate({ template, name: template.name, withSamples: true, fetch });
    const row = await installed(orgId, result.slug);
    const today = dateKeyInUserTimezone(new Date());
    const main = template.manifest.navigation!.default_collection;
    for (const collection of template.manifest.collections) {
      for (const view of collection.views ?? []) {
        for (const preset of view.quick_filters ?? []) {
          const page = await queryModuleRecords(owner, {
            module_id: row.module_id, collection_key: collection.key, filters: preset.filters, today, limit: 100,
          });
          if (collection.key === main && ['late', 'no_date', 'due_week', 'due_30_days'].includes(preset.key)) {
            assert.ok(page.records.length > 0, `${template.key}: ${preset.name}`);
          }
        }
        if (view.type !== 'board' || !view.summary) continue;
        const summary = await send('POST', `/api/modules/${result.slug}/records/summary`, {
          collection_key: collection.key, value_field: view.summary.value_field, unit_field: view.summary.unit_field, group_field: view.group_by, filters: [],
        });
        const samples = template.samples.filter((sample) => sample.collection === collection.key);
        for (const group of summary.groups as Array<{ group: string; unit: string; total: string }>) {
          const expected = samples.filter((sample) => sample.data[view.group_by] === group.group && sample.data[view.summary!.unit_field] === group.unit)
            .reduce((total, sample) => total + Number(sample.data[view.summary!.value_field]), 0);
          assert.equal(Number(group.total), expected, `${template.key}: ${group.group} in ${group.unit}`);
        }
        assert.ok(new Set((summary.groups as Array<{ unit: string }>).map((group) => group.unit)).size > 1, `${template.key}: more than one currency`);
      }
    }
  });

  test(`${template.key}: installs without samples and opens empty`, { skip: !canRun }, async () => {
    const { orgId, fetch } = await workspace();
    const result = await installAppTemplate({ template, name: template.name, withSamples: false, fetch });
    assert.equal(result.seedError, undefined);
    const row = await installed(orgId, result.slug);
    assert.equal(row.source, 'sideloaded');
    assert.equal((await db.select().from(moduleRecords).where(eq(moduleRecords.installation_id, row.id))).length, 0);
  });
}

test('an app installed from an older starter is a copy: a newer starter of the same name leaves it and its records as they are', { skip: !canRun }, async () => {
  const { orgId, fetch, send, owner } = await workspace();
  // The starter as it was before, installed by the name it had then.
  const before = JSON.parse(readFileSync(new URL('./fixtures/app-starters-before/vendor-tracker.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  await send('POST', '/api/modules/sideload', { ...before, id: 'workspace.vendor-tracker' });
  const old = await installed(orgId, 'vendor-tracker');
  const digest = (await getModuleInstallation(owner, { moduleId: old.module_id })).manifest_digest;
  await send('POST', '/api/modules/vendor-tracker/records', {
    collection_key: 'vendors', data: { name: 'Acme Hosting', annual_cost: 4800, website: 'https://example.com' }, relations: {},
    expected_manifest_digest: digest, idempotency_key: randomUUID(),
  });
  const snapshot = async () => ({
    installation: await installed(orgId, 'vendor-tracker'),
    records: await db.select().from(moduleRecords).where(eq(moduleRecords.installation_id, old.id)),
  });
  const untouched = await snapshot();

  const template = APP_TEMPLATES.find((item) => item.key === 'vendor-tracker')!;
  const next = await installAppTemplate({ template, name: 'Vendor tracker', withSamples: true, fetch });
  assert.equal(next.slug, 'vendor-tracker-2');
  assert.deepEqual(await snapshot(), untouched);

  // And it still works by its own file: "Website" is a field there, and not in the starter of today.
  assert.equal(template.manifest.collections[0]!.fields.some((field) => field.key === 'website'), false);
  await send('POST', '/api/modules/vendor-tracker/records', {
    collection_key: 'vendors', data: { name: 'Tidy', website: 'https://example.com/tidy' }, relations: {},
    expected_manifest_digest: digest, idempotency_key: randomUUID(),
  });
});

/** Values the starters held once and no longer hold; an update names them before it drops anything. */
const NO_LONGER_HELD: Record<string, Array<{ collection: string; record: Record<string, unknown>; gone: Record<string, unknown>; label: string }>> = {
  'vendor-tracker': [
    { collection: 'vendors', record: { name: 'Acme Hosting', status: 'active', category: 'software', annual_cost: 4800, renews_on: '2027-03-01' }, gone: { website: 'https://example.com' }, label: 'Website' },
    { collection: 'contracts', record: { title: 'Acme Hosting annual plan', status: 'signed', ends_on: '2027-03-01' }, gone: { value: 4800 }, label: 'Value' },
  ],
  'content-calendar': [
    { collection: 'pieces', record: { title: 'What is new this spring', status: 'drafting', channel: 'blog', publish_on: '2027-03-04' }, gone: { tags: ['launch'] }, label: 'Tags' },
  ],
  'hiring-pipeline': [
    { collection: 'candidates', record: { name: 'Dana', stage: 'interview', source: 'referral', email: 'dana@example.com' }, gone: {}, label: '' },
  ],
};

for (const [key, kept] of Object.entries(NO_LONGER_HELD)) {
  test(`${key}: an app from the older starter can be updated to the file of today, and no record loses a value unseen`, { skip: !canRun }, async () => {
    const { orgId, fetch, send, owner } = await workspace();
    const before = JSON.parse(readFileSync(new URL(`./fixtures/app-starters-before/${key}.json`, import.meta.url), 'utf8')) as Record<string, unknown>;
    await send('POST', '/api/modules/sideload', { ...before, id: `workspace.${key}` });
    const old = await installed(orgId, key);
    const digestNow = async () => (await getModuleInstallation(owner, { moduleId: old.module_id })).manifest_digest;
    const oldDigest = await digestNow();
    for (const { collection, record, gone } of kept) {
      await send('POST', `/api/modules/${key}/records`, {
        collection_key: collection, data: { ...record, ...gone }, relations: {}, expected_manifest_digest: oldDigest, idempotency_key: randomUUID(),
      });
    }
    const records = () => db.select().from(moduleRecords).where(eq(moduleRecords.installation_id, old.id));
    const today = { ...APP_TEMPLATES.find((item) => item.key === key)!.manifest, id: old.module_id };
    const update = async () => fetch(`/api/modules/${key}/upgrade`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': oldDigest },
      body: JSON.stringify(today),
    });

    if (kept.some(({ gone }) => Object.keys(gone).length > 0)) {
      const untouched = await records();
      const refused = await update();
      const said = await refused.text();
      assert.equal(refused.status, 400, said);
      for (const { label } of kept) assert.ok(said.includes(label), `${label}: ${said}`);
      assert.deepEqual(await records(), untouched);
      assert.equal(await digestNow(), oldDigest);
      // The person empties what the new file has no place for.
      for (const target of untouched) {
        const { gone } = kept.find(({ collection }) => collection === target.collection_key)!;
        await send('PATCH', `/api/modules/${key}/records/${target.id}`, {
          unset_fields: Object.keys(gone), expected_revision: target.revision,
          expected_manifest_digest: oldDigest, idempotency_key: randomUUID(),
        });
      }
    }
    const updated = await update();
    assert.equal(updated.status, 200, await updated.clone().text());
    assert.notEqual(await digestNow(), oldDigest);
    const after = await records();
    assert.equal(after.length, kept.length);
    for (const { collection, record } of kept) {
      const held = after.find((item) => item.collection_key === collection)!.data as Record<string, unknown>;
      for (const [field, value] of Object.entries(record)) assert.deepEqual(held[field], value, `${collection}.${field}`);
    }
  });
}

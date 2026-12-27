import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test, { after } from 'node:test';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { moduleInstallations, moduleRecordRelations, moduleRecords, orgMembers, orgs, projects, tasks, users } from '@deft/db/schema';
import {
  DeftModuleManifestV1Schema,
  isFirstPartyReservedId,
  validateModuleRecordData,
  type DeftModuleManifest,
  type ModuleActor,
  type ModuleRecord,
} from '@deft/shared/modules';
import { db, closeDb } from '../src/lib/db.js';
import { executeModuleReadOperation, isModuleReadOperation } from '../src/lib/module-read-operations.js';
import { humanModuleActor } from '../src/lib/module-service.js';
import { linkModuleRecordToTask } from '../src/lib/module-task-links.js';
import { moduleRoutes } from '../src/routes/modules.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
// The browser's own starter logic, driven against the real routes.
import { installAppTemplate, type AppTemplate, type AppTemplateSample } from '../../web/src/lib/app-templates.js';

const KEYS = ['shoot-planner', 'event-planner', 'user-interviews'] as const;
const canRun = Boolean(safeTestDatabaseUrl());
after(closeDb);

type Question = {
  question: string;
  /** Read in order. `{{record_id}}` and `{{<field>}}` come from the first record of the read before. */
  reads: Array<{ operation: string; input: Record<string, unknown> }>;
  expected: { titles: string[]; ordered?: boolean; relations?: Record<string, string[]> };
};

const readJson = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as unknown;
const questionsFor = (key: string) => readJson(`./fixtures/app-starter-questions/${key}.json`) as Question[];
const samplesFor = (key: string) => readJson(`../../web/src/lib/app-templates/${key}.samples.json`) as AppTemplateSample[];
const manifestFor = (key: string): DeftModuleManifest => (
  DeftModuleManifestV1Schema.parse(readJson(`../../web/src/lib/app-templates/${key}.json`))
);

const TODAY = new Date().toISOString().slice(0, 10);
/** A zone other than UTC, so a day in the person's calendar is not a UTC day. */
const ZONE = '+05:30';
const DATE_TOKEN = /^today([+-]\d+)?(T\d{2}:\d{2})?$/;

/** "today+12" → "2027-01-08"; "today+12T15:00" → "2027-01-08T15:00:00+05:30". Walks lists and objects. */
function withDates<T>(value: T): T {
  if (Array.isArray(value)) return value.map(withDates) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withDates(item)])) as T;
  }
  const match = typeof value === 'string' ? DATE_TOKEN.exec(value) : null;
  if (!match) return value;
  const day = new Date(`${TODAY}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + Number(match[1] ?? 0));
  const date = day.toISOString().slice(0, 10);
  return (match[2] ? `${date}${match[2]}:00${ZONE}` : date) as T;
}

function starter(key: string): AppTemplate {
  const manifest = manifestFor(key);
  return {
    key,
    name: manifest.name,
    description: manifest.description ?? '',
    icon: manifest.icon ?? 'database',
    manifest,
    samples: withDates(samplesFor(key)),
  };
}

async function seedOwner() {
  const orgId = randomUUID();
  const userId = randomUUID();
  await db.insert(orgs).values({ id: orgId, name: 'More starters', slug: `more-starters-${orgId}` });
  await db.insert(users).values({ id: userId, name: 'Owner', email: `${userId}@example.test` });
  await db.insert(orgMembers).values({ id: randomUUID(), org_id: orgId, user_id: userId, role: 'owner', is_active: true });
  const app = new Hono();
  app.use('*', async (context, next) => {
    context.set('user', { id: userId, org_id: orgId, email: `${userId}@example.test`, name: 'Owner', role: 'owner' });
    await next();
  });
  app.route('/api/modules', moduleRoutes);
  const fetch = async (path: string, init: RequestInit) => app.request(path, init);
  const defty: ModuleActor = { kind: 'defty', org_id: orgId, actor_id: userId, role: 'owner', source: 'defty' };
  return { orgId, userId, fetch, defty };
}

type Workspace = Awaited<ReturnType<typeof seedOwner>>;

async function installReadable(workspace: Workspace, key: string) {
  const template = starter(key);
  const installed = await installAppTemplate({ template, name: template.name, withSamples: true, fetch: workspace.fetch });
  assert.equal(installed.seedError, undefined);
  const response = await workspace.fetch(`/api/modules/${installed.slug}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent_access: 'read' }),
  });
  assert.equal(response.status, 200);
  return { template, installed };
}

for (const key of KEYS) {
  test(`${key}: a valid app file with a board first, short tables and plain words`, () => {
    const manifest = manifestFor(key);
    assert.equal(manifest.slug, key);
    assert.equal(isFirstPartyReservedId(manifest.id), false);
    const first = manifest.collections[0]!;
    assert.equal(manifest.navigation?.default_collection, first.key);
    assert.equal(first.views?.find((view) => view.key === manifest.navigation?.default_view)?.type, 'board');
    for (const collection of manifest.collections) {
      // The create form shows eight fields and the table seven; the rest would be out of sight.
      assert.ok(collection.fields.length <= 8, `${collection.key} has a short form`);
      for (const view of collection.views ?? []) {
        if (view.type === 'table') assert.ok(view.fields.length <= 7, `${collection.key} table shows every field it lists`);
      }
    }
    const words = JSON.stringify([
      manifest.name, manifest.description,
      manifest.collections.map((collection) => [
        collection.name, collection.singular_name,
        collection.fields.map((field) => [field.label, field.description]),
        collection.views?.map((view) => [view.name, 'quick_filters' in view ? view.quick_filters?.map((filter) => filter.name) : []]),
      ]),
      samplesFor(key).map((sample) => sample.data),
    ]);
    assert.doesNotMatch(words, /\b(modules?|collections?|manifests?)\b/i);
  });

  test(`${key}: every field is used by a list view, a quick filter or a question`, () => {
    const manifest = manifestFor(key);
    const asked = JSON.stringify(questionsFor(key));
    for (const collection of manifest.collections) {
      const used = new Set<string>();
      for (const view of collection.views ?? []) {
        if (view.type === 'form' || view.type === 'detail') continue;
        view.fields.forEach((field) => used.add(field));
        if (view.type === 'board') used.add(view.group_by);
        if (view.type === 'timeline') [view.start_field, view.end_field].forEach((field) => field && used.add(field));
        view.quick_filters?.forEach((filter) => filter.filters.forEach((item) => used.add(item.field)));
      }
      for (const field of collection.fields) {
        assert.ok(used.has(field.key) || asked.includes(`"${field.key}"`), `${collection.key}.${field.key} is used`);
      }
    }
  });

  test(`${key}: samples are valid, linked to earlier samples, and written with days that stay fresh`, () => {
    const manifest = manifestFor(key);
    const seen = new Map<string, string>();
    assert.doesNotMatch(JSON.stringify(samplesFor(key)), /\d{4}-\d{2}-\d{2}/, 'no fixed dates');
    for (const sample of withDates(samplesFor(key))) {
      const result = validateModuleRecordData(manifest, sample.collection, sample.data);
      assert.equal(result.success, true, `${sample.collection}: ${JSON.stringify(result)}`);
      const fields = manifest.collections.find((item) => item.key === sample.collection)!.fields;
      for (const [fieldKey, refs] of Object.entries(sample.links ?? {})) {
        const field = fields.find((item) => item.key === fieldKey);
        assert.ok(field?.type === 'relation', `${sample.collection}.${fieldKey} is a link`);
        for (const ref of [refs].flat()) assert.equal(seen.get(ref), field.target_collection, `${ref} comes first`);
      }
      if (sample.ref) seen.set(sample.ref, sample.collection);
    }
    for (const collection of manifest.collections) {
      assert.ok(samplesFor(key).some((sample) => sample.collection === collection.key), `${collection.key} has a sample`);
    }
  });

  test(`${key}: installs with and without samples through the real routes`, { skip: !canRun }, async () => {
    const { orgId, fetch } = await seedOwner();
    const template = starter(key);
    const links = template.samples.reduce((total, sample) => total + Object.values(sample.links ?? {}).flat().length, 0);
    for (const withSamples of [true, false]) {
      const result = await installAppTemplate({ template, name: `Team ${template.name} ${withSamples}`, withSamples, fetch });
      assert.equal(result.seedError, undefined);
      const [installation] = await db.select().from(moduleInstallations)
        .where(and(eq(moduleInstallations.org_id, orgId), eq(moduleInstallations.slug, result.slug)));
      assert.equal(installation?.source, 'sideloaded');
      const records = await db.select().from(moduleRecords).where(eq(moduleRecords.installation_id, installation!.id));
      assert.equal(records.length, withSamples ? template.samples.length : 0);
      const relations = await db.select().from(moduleRecordRelations).where(eq(moduleRecordRelations.installation_id, installation!.id));
      assert.equal(relations.length, withSamples ? links : 0);
    }
  });

  test(`${key}: the five weekly questions get the answers written down for them`, { skip: !canRun }, async (t) => {
    const workspace = await seedOwner();
    const { installed } = await installReadable(workspace, key);
    const questions = questionsFor(key);
    assert.equal(questions.length, 5);
    for (const { question, reads, expected } of questions) {
      await t.test(question, async () => {
        let records: ModuleRecord[] = [];
        let titles: string[] = [];
        for (const { operation, input } of reads) {
          assert.ok(isModuleReadOperation(operation));
          const previous = records[0];
          const filled = JSON.parse(JSON.stringify(withDates(input)).replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
            assert.ok(previous, 'the read before found a record');
            return String(name === 'record_id' ? previous.id : previous.data[name]);
          })) as Record<string, unknown>;
          const { result, citations } = await executeModuleReadOperation(workspace.defty, operation, {
            ...filled,
            ...(operation === 'module_record_query' ? { module_id: installed.moduleId, today: TODAY } : {}),
          });
          const page = result as { items: ModuleRecord[]; next_cursor: string | null };
          records = page.items;
          titles = citations.map((item) => item.title);
        }
        assert.deepEqual(expected.ordered ? titles : [...titles].sort(), expected.ordered ? expected.titles : [...expected.titles].sort());
        for (const [fieldKey, labels] of Object.entries(expected.relations ?? {})) {
          const found = records.flatMap((record) => record.relations ?? [])
            .filter((group) => group.field_key === fieldKey)
            .flatMap((group) => group.records.map((record) => record.label));
          assert.deepEqual(found.sort(), [...labels].sort(), fieldKey);
        }
      });
    }
  });

  test(`${key}: every quick filter runs, and the samples fill all but the calm ones`, { skip: !canRun }, async () => {
    const workspace = await seedOwner();
    const { template, installed } = await installReadable(workspace, key);
    const empty: string[] = [];
    for (const collection of template.manifest.collections) {
      const filters = new Map((collection.views ?? []).flatMap((view) => (
        'quick_filters' in view ? (view.quick_filters ?? []).map((filter) => [filter.name, filter.filters] as const) : []
      )));
      for (const [name, items] of filters) {
        const { result } = await executeModuleReadOperation(workspace.defty, 'module_record_query', {
          module_id: installed.moduleId, collection_key: collection.key, filters: items, today: TODAY,
        });
        if ((result as { items: unknown[] }).items.length === 0) empty.push(`${collection.key}: ${name}`);
      }
    }
    // Filters that show nothing until the team has its own trouble to show.
    const allowed: Record<string, string[]> = {
      'shoot-planner': ['shots: Today'],
      'event-planner': ['events: Next 7 days'],
      'user-interviews': ['interviews: Past, still planned', 'people: To ask'],
    };
    assert.deepEqual(empty.sort(), allowed[key]);
  });
}

test('user-interviews: a claim leads to the task that follows from it, and a person to their last interview', { skip: !canRun }, async () => {
  const workspace = await seedOwner();
  const { orgId, userId, defty } = workspace;
  const { installed } = await installReadable(workspace, 'user-interviews');
  const projectId = randomUUID();
  const taskId = randomUUID();
  await db.insert(projects).values({ id: projectId, org_id: orgId, name: 'Product', prefix: 'PROD', lead_id: userId });
  await db.insert(tasks).values({ id: taskId, org_id: orgId, project_id: projectId, number: 1, title: 'Make undo easy to find', created_by: userId });
  const find = async (collection: string, search: string) => {
    const { result } = await executeModuleReadOperation(defty, 'module_record_query', {
      module_id: installed.moduleId, collection_key: collection, search,
    });
    const [record] = (result as { items: ModuleRecord[] }).items;
    assert.ok(record, search);
    return record;
  };
  const claim = await find('learnings', 'undo button');
  await linkModuleRecordToTask(humanModuleActor({ orgId, userId, role: 'owner', source: 'rest' }), taskId, claim.resource_id);
  const linked = await executeModuleReadOperation(defty, 'module_record_task_links', { resource_id: claim.resource_id });
  assert.deepEqual(linked.citations.map((item) => item.title), ['PROD-1: Make undo easy to find']);

  // His newer interview did not happen, so the one before it is the last.
  const person = await find('people', 'Tomas');
  const latest = await executeModuleReadOperation(defty, 'module_record_latest_related', { record_id: person.id });
  assert.deepEqual(latest.citations.map((item) => item.title), ['How Tomas sets up his team']);
});

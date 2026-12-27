import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { Hono } from 'hono';
import { orgMembers, orgs, users } from '@deft/db/schema';
import type { DeftModuleManifest, ModuleRecord } from '@deft/shared/modules';
import { db, closeDb } from '../src/lib/db.js';
import { deftyModuleActor } from '../src/lib/module-service.js';
import { executeModuleReadOperation } from '../src/lib/module-read-operations.js';
import { moduleRoutes } from '../src/routes/modules.js';
import { ASKED, type Asked, type AskedRead } from './fixtures/app-starter-asked.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { APP_TEMPLATES, installAppTemplate } from '../../web/src/lib/app-templates.js';
import { APP_TEMPLATE_QUESTIONS } from '../../web/src/lib/app-templates/questions.js';
import { resolveSampleData, resolveSampleDate } from '../../web/src/lib/sample-dates.js';
import { dateKeyInUserTimezone, setUserTimezone } from '../../web/src/lib/time.js';

/**
 * The questions a person copies from the look before adding a starter, by their very texts: the reads of
 * fixtures/app-starter-asked.ts ask what the text says, and Deft's answer to them is the whole answer.
 */
const canRun = Boolean(safeTestDatabaseUrl());
after(closeDb);
setUserTimezone('Asia/Kolkata');

type Collection = DeftModuleManifest['collections'][number];
type Field = Collection['fields'][number];
const optionsOf = (field: Field) => ('options' in field ? field.options : []);

/** Every read of one question, those inside others too. */
function readsOf({ first, reads }: Asked): AskedRead[] {
  const deep = (read: AskedRead): AskedRead[] => [read, ...(read.within ? deep(read.within.read) : [])];
  return [...(first ? deep(first) : []), ...reads.flatMap(deep)];
}

/** Holds the reads and the answer against the words of the question. */
function assertAsksWhatItSays(manifest: DeftModuleManifest, text: string, asked: Asked) {
  const reads = readsOf(asked);
  const collectionOf = (key: string) => manifest.collections.find((item) => item.key === key)!;
  const filters = reads.flatMap((read) => read.filters.map((filter) => ({ ...filter, on: collectionOf(read.collection).fields.find((field) => field.key === filter.field)! })));
  const quoted = new Set([...text.matchAll(/“([^”]+)”/g)].map((match) => match[1]!).filter((name) => name !== '{app}'));

  // Names in quotes: a record type that is read, a field that is asked or said, a choice that is taken or left out.
  const said = new Set<string>();
  for (const { collection } of reads) said.add(collectionOf(collection).name);
  for (const { on } of filters) said.add(on.label);
  for (const { collection } of asked.reads) {
    for (const field of collectionOf(collection).fields) if ([...asked.give, ...(asked.order?.by ?? [])].includes(field.key)) said.add(field.label);
  }
  for (const { on, value } of filters) {
    const options = optionsOf(on);
    if (options.length === 0) continue;
    const named = options.filter((option) => quoted.has(option.label)).map((option) => option.value).sort();
    const taken = [value].flat().map(String).sort();
    const left = options.map((option) => option.value).filter((option) => !taken.includes(option)).sort();
    const negated = /is not “|Leave out/.test(text);
    // "the priority “Must have”" and "the role “Speaker”" name their field in plain words.
    assert.ok(named.length > 0, `${on.label} is in the text: ${text}`);
    assert.deepEqual(named, negated ? left : taken, `${on.label}: ${text}`);
    for (const option of options) if (named.includes(option.value)) said.add(option.label);
  }
  assert.deepEqual([...quoted].filter((name) => !said.has(name)), [], text);

  // Days, counted as the filters count them.
  const holds = (operator: string, value: string) => filters.some((filter) => filter.operator === operator && filter.value === value);
  const after = /one of the (\d+) days after/.exec(text);
  if (after) assert.ok(holds('date_relative', `next_${Number(after[1]) + 1}_days`), text);
  const before = /one of the (\d+) days before it/.exec(text);
  if (before) assert.ok(holds('gte', `today-${before[1]}`) && holds('lte', 'today'), text);
  const longAgo = /more than (\d+) days before today/.exec(text);
  if (longAgo) assert.ok(holds('lt', `today-${longAgo[1]}`), text);
  // "say which of them have a “Next check” before today" is said of each record, and leaves none out.
  assert.equal(holds('date_relative', 'past'), /(?<!days )before today/.test(text) && !/say which of them/.test(text), text);
  assert.equal(holds('gte', 'today'), /from today on|today or later/.test(text), text);

  const order = /the (oldest|soonest) first|by date/.test(text) ? 'asc' : /the newest first/.test(text) ? 'desc' : undefined;
  assert.equal(asked.order?.direction, order, text);
}

test('every question that can be copied has its answer written down here, under its own words', () => {
  let count = 0;
  for (const { key, manifest } of APP_TEMPLATES) {
    const questions = APP_TEMPLATE_QUESTIONS[key]!;
    assert.deepEqual(ASKED[key]?.asked.map(({ label }) => label), questions.map(({ label }) => label), key);
    questions.forEach(({ text }, index) => assertAsksWhatItSays(manifest, text, ASKED[key]!.asked[index]!));
    count += questions.length;
  }
  assert.equal(count, 27);
  assert.deepEqual(Object.keys(ASKED).sort(), APP_TEMPLATES.map(({ key }) => key).sort());
});

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

for (const template of APP_TEMPLATES) {
  test(`${template.key}: the questions as they are copied get the whole answer, and nothing beside it`, { skip: !canRun }, async (t) => {
    const orgId = randomUUID();
    const userId = randomUUID();
    await db.insert(orgs).values({ id: orgId, name: 'Copied questions', slug: `copied-${orgId}` });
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

    const today = dateKeyInUserTimezone(new Date());
    const { slug, moduleId, seedError } = await installAppTemplate({ template, name: template.name, withSamples: true, fetch });
    assert.equal(seedError, undefined);
    const module = (await send('PATCH', `/api/modules/${slug}`, { agent_access: 'read' })).module as { manifest_digest: string };
    const agent = deftyModuleActor({ orgId, userId, role: 'owner' });
    const collectionOf = (key: string) => template.manifest.collections.find((item) => item.key === key)!;
    const titleOf = (record: ModuleRecord) => String(record.data[collectionOf(record.collection_key).search!.title_field]);
    const query = async (read: Pick<AskedRead, 'collection' | 'filters'>, sort?: unknown): Promise<ModuleRecord[]> => {
      const { result } = await executeModuleReadOperation(agent, 'module_record_query', {
        module_id: moduleId, collection_key: read.collection, today, limit: 100, ...(sort ? { sort } : {}),
        filters: read.filters.map((filter) => ({ ...filter, value: resolveSampleDate(filter.value, today) })),
      });
      const page = result as { items: ModuleRecord[]; next_cursor: string | null };
      assert.equal(page.next_cursor, null);
      return page.items;
    };
    const { extra, asked } = ASKED[template.key]!;
    for (const { collection, data, links } of extra) {
      const relations: Record<string, string[]> = {};
      for (const [field, title] of Object.entries(links ?? {})) {
        const target = collectionOf(collection).fields.find((item) => item.key === field) as { target_collection: string };
        const found = (await query({ collection: target.target_collection, filters: [] })).filter((record) => titleOf(record) === title);
        assert.equal(found.length, 1, title);
        relations[field] = [found[0]!.id];
      }
      const mine = Object.fromEntries(Object.entries(data).map(([key, value]) => [key, value === '$me' ? userId : value]));
      await send('POST', `/api/modules/${slug}/records`, {
        collection_key: collection, data: resolveSampleData(template.manifest, collection, mine, today), relations,
        expected_manifest_digest: module.manifest_digest, idempotency_key: randomUUID(),
      });
    }

    const read = async (wanted: AskedRead): Promise<ModuleRecord[]> => {
      const records = await query(wanted);
      if (!wanted.within) return records;
      const { field, read: around } = wanted.within;
      const targets = new Set((await read(around)).map((record) => record.id));
      return records.filter((record) => record.relations?.some((group) => group.field_key === field && group.records.some((one) => targets.has(one.id))));
    };
    /** A value as a person reads it; a day as its distance from today; null when it is missing. */
    const said = (record: ModuleRecord, key: string): string | number | null => {
      const field = collectionOf(record.collection_key).fields.find((item) => item.key === key)!;
      if (field.type === 'relation') return record.relations?.find((group) => group.field_key === key)?.records.map((one) => one.label).join(', ') || null;
      if (field.type === 'member') return record.members?.find((group) => group.field_key === key)?.members.map((one) => one.label).join(', ') || null;
      const value = record.data[key];
      if (value === undefined || value === null) return null;
      if (field.type === 'date') return daysBetween(today, String(value));
      return optionsOf(field).find((option) => option.value === value)?.label ?? (value as string | number);
    };

    for (const question of APP_TEMPLATE_QUESTIONS[template.key]!) {
      await t.test(question.label, async () => {
        const { first, reads, order, give, expected, not } = asked.find(({ label }) => label === question.label)!;
        const before = first ? (await query(first, first.sort))[0] : undefined;
        /** Each record of the answer, with the first day that made it one. */
        const found = new Map<string, { record: ModuleRecord; on: number }>();
        for (const one of reads) {
          const filled = { ...one, filters: one.filters.map((filter) => ({ ...filter,
            value: typeof filter.value === 'string' ? filter.value.replace(/\{\{(\w+)\}\}/g, (_, key: string) => String(before!.data[key])) : filter.value })) } as AskedRead;
          const by = order?.by.find((key) => one.filters.some((filter) => filter.field === key)) ?? order?.by[0];
          for (const record of await read(filled)) {
            const on = by ? Number(said(record, by)) : 0;
            const known = found.get(record.id);
            found.set(record.id, { record, on: known ? Math.min(known.on, on) : on });
          }
        }
        const turn = order?.direction === 'desc' ? -1 : 1;
        const answer = [...found.values()].sort((a, b) => turn * (a.on - b.on))
          .map(({ record }) => [titleOf(record), ...give.map((key) => said(record, key))]);
        const plain = (rows: unknown[][]) => (order ? rows : [...rows].sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
        assert.deepEqual(plain(answer), plain(expected), question.text);
        // Those that must stay out are there: they are left out because the question leaves them out.
        const everything = new Set((await Promise.all([...new Set(reads.map((one) => one.collection))].map((collection) => query({ collection, filters: [] })))).flat().map(titleOf));
        for (const title of not) {
          assert.ok(everything.has(title), `${title} is in the app`);
          assert.ok(!answer.some(([name]) => name === title), `${title}: ${question.text}`);
        }
      });
    }
  });
}

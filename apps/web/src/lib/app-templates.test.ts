import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import {
  DeftModuleManifestV1Schema,
  isFirstPartyReservedId,
  validateModuleRecordData,
} from '@deft/shared/modules';
import {
  APP_TEMPLATES,
  appTemplateSlug,
  buildAppTemplateManifest,
  getAppTemplate,
  installAppTemplate,
  type AppTemplate,
} from './app-templates';
import { resolveSampleData, resolveSampleDate } from './sample-dates';
import { getUserTimezone, setUserTimezone } from './time';

/** Every word of a starter that a person reads. */
function wordsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(wordsOf);
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => (
    ['name', 'singular_name', 'label', 'description'].includes(key) || typeof item === 'object' ? wordsOf(item) : []
  ));
}

test('the starters are there, each a valid app file on its own with a board', () => {
  const keys = APP_TEMPLATES.map((template) => template.key);
  for (const key of ['client-work', 'customer-feedback', 'content-calendar', 'vendor-tracker', 'equipment', 'hiring-pipeline']) {
    assert.ok(keys.includes(key), key);
  }
  assert.equal(new Set(keys).size, keys.length);
  for (const template of APP_TEMPLATES) {
    // The raw JSON file is what the website offers for download.
    const raw = JSON.parse(readFileSync(new URL(`./app-templates/${template.key}.json`, import.meta.url), 'utf8'));
    assert.equal(DeftModuleManifestV1Schema.safeParse(raw).success, true, template.key);
    assert.equal(isFirstPartyReservedId(template.manifest.id), false);
    assert.ok(template.description.length > 0 && template.icon.length > 0);
    const defaultCollection = template.manifest.collections.find((item) => item.key === template.manifest.navigation?.default_collection);
    assert.ok(defaultCollection?.views?.some((view) => view.type === 'board'), `${template.key} opens on a record type with a board`);
    const defaultView = defaultCollection?.views?.find((view) => view.key === template.manifest.navigation?.default_view);
    assert.equal(defaultView?.type, 'board', `${template.key} opens on its board`);
    const words = [...wordsOf(raw), ...template.samples.flatMap((sample) => Object.values(sample.data).map(String))].join(' | ');
    assert.doesNotMatch(words, /\b(modules?|collections?|manifests?)\b/i);
  }
});

test('Light CRM is not on the page, because Contacts is the customer list, but its file for download is valid', () => {
  assert.equal(getAppTemplate('light-crm'), null);
  const read = (name: string) => JSON.parse(readFileSync(new URL(`./app-templates/${name}.json`, import.meta.url), 'utf8'));
  const manifest = DeftModuleManifestV1Schema.parse(read('light-crm'));
  for (const sample of read('light-crm.samples') as AppTemplate['samples']) {
    const data = resolveSampleData(manifest, sample.collection, sample.data, '2027-02-26');
    assert.equal(validateModuleRecordData(manifest, sample.collection, data).success, true, JSON.stringify(sample));
  }
});

test('every starter file is on the page, but for Light CRM', () => {
  const files = readdirSync(new URL('./app-templates/', import.meta.url))
    .filter((name) => name.endsWith('.json') && !name.endsWith('.samples.json')).map((name) => name.replace(/\.json$/, ''));
  assert.deepEqual(files.sort(), [...APP_TEMPLATES.map((template) => template.key), 'light-crm'].sort());
});

test('the samples of every starter show something late under a quick filter', () => {
  const today = '2027-02-26';
  for (const template of APP_TEMPLATES) {
    const late = template.manifest.collections.flatMap((collection) => {
      const presets = (collection.views ?? []).flatMap((view) => ('quick_filters' in view ? view.quick_filters ?? [] : []))
        .filter((preset) => preset.filters.some((filter) => filter.operator === 'date_relative' && filter.value === 'past'));
      const records = template.samples.filter((sample) => sample.collection === collection.key)
        .map((sample) => resolveSampleData(template.manifest, collection.key, sample.data, today));
      return presets.flatMap((preset) => records.filter((data) => preset.filters.every(({ field, operator, value }) => {
        const held = data[field];
        if (operator === 'date_relative') return typeof held === 'string' && held < today;
        if (operator === 'in') return (value as unknown[]).includes(held);
        if (operator === 'neq') return held !== value;
        assert.equal(operator, 'eq', `${template.key}: ${preset.name}`);
        return held === value;
      })));
    });
    assert.ok(late.length > 0, template.key);
  }
});

test('nobody in the samples has a full name, and every address is an example', () => {
  for (const template of APP_TEMPLATES) {
    for (const { data } of template.samples) {
      for (const key of ['contact_name', 'decider', 'person', 'said_by']) {
        if (data[key] !== undefined) assert.match(String(data[key]), /^\p{L}+ \p{Lu}\.(, .+)?$/u, `${template.key}: ${data[key]}`);
      }
      for (const [address] of JSON.stringify(data).matchAll(/https?:\/\/[^/"]+|@[\w.-]+/g)) assert.match(address, /^(https:\/\/|@)example\.com$/, `${template.key}: ${address}`);
    }
  }
});

test('every layout of a starter has quick filters, and a table shows no more than the seven fields it has room for', () => {
  for (const template of APP_TEMPLATES) {
    for (const collection of template.manifest.collections) {
      for (const view of collection.views ?? []) {
        if (view.type === 'form' || view.type === 'detail') continue;
        assert.ok((view.quick_filters ?? []).length > 0, `${template.key}: ${collection.key}/${view.key}`);
        if (view.type === 'table') assert.ok(view.fields.length <= 7, `${template.key}: ${collection.key}/${view.key}`);
      }
    }
  }
});

test('a written sample date becomes a day of the person\'s own calendar', () => {
  const before = getUserTimezone();
  try {
    setUserTimezone('Asia/Kolkata');
    assert.equal(resolveSampleDate('today', '2027-02-26'), '2027-02-26');
    assert.equal(resolveSampleDate('today+12', '2027-02-26'), '2027-03-10');
    assert.equal(resolveSampleDate('today-60', '2027-02-26'), '2026-12-28');
    assert.equal(resolveSampleDate('today+12T15:00', '2027-02-26'), '2027-03-10T09:30:00.000Z');
    assert.equal(resolveSampleDate('todays news', '2027-02-26'), 'todays news');
    // 02:30 does not exist on this day in Berlin, because the clocks go forward.
    setUserTimezone('Europe/Berlin');
    assert.equal(resolveSampleDate('today+1T02:30', '2027-03-27'), '2027-03-28T01:30:00.000Z');
  } finally {
    setUserTimezone(before);
  }
  const manifest = getAppTemplate('content-calendar')!.manifest;
  assert.deepEqual(
    resolveSampleData(manifest, 'pieces', { title: 'today', publish_on: 'today-1' }, '2027-01-01'),
    { title: 'today', publish_on: '2026-12-31' },
  );
});

test('the installer sends real dates of the person\'s day, not of the server\'s', async (context) => {
  const before = getUserTimezone();
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-31T20:00:00Z') });
  try {
    for (const [zone, today] of [['America/Los_Angeles', '2027-01-31'], ['Asia/Kolkata', '2027-02-01']] as const) {
      setUserTimezone(zone);
      const server = fakeServer();
      const template: AppTemplate = {
        ...getAppTemplate('content-calendar')!,
        samples: [{ collection: 'pieces', data: { title: 'today', publish_on: 'today' } }],
      };
      await installAppTemplate({ template, name: 'Plans', withSamples: true, fetch: server.fetch });
      assert.deepEqual(server.calls[1]!.body.data, { title: 'today', publish_on: today });
    }
  } finally {
    setUserTimezone(before);
  }
});

test('a starter says on which shelf it stands, and at most six stand on the first', () => {
  for (const template of APP_TEMPLATES) assert.ok(template.shelf === 'first' || template.shelf === 'more', template.key);
  const first = APP_TEMPLATES.filter((template) => template.shelf === 'first').length;
  assert.ok(first >= 1 && first <= 6, `${first} starters on the first shelf`);
  assert.deepEqual(APP_TEMPLATES.filter((template) => template.shelf === 'more').map((template) => template.key), ['shoot-planner', 'event-planner', 'user-interviews']);
});

test('every sample record is valid, and links only point at earlier samples of the linked record type', () => {
  for (const template of APP_TEMPLATES) {
    assert.ok(template.samples.length >= 3, template.key);
    const seen = new Map<string, string>();
    // A date that is typed out goes stale.
    assert.doesNotMatch(JSON.stringify(template.samples), /\d{4}-\d{2}-\d{2}/, template.key);
    for (const sample of template.samples) {
      const collection = template.manifest.collections.find((item) => item.key === sample.collection);
      assert.ok(collection, `${template.key}: ${sample.collection}`);
      const result = validateModuleRecordData(
        template.manifest, sample.collection, resolveSampleData(template.manifest, sample.collection, sample.data, '2027-02-26'),
      );
      assert.equal(result.success, true, `${template.key}: ${JSON.stringify(result)}`);
      for (const [fieldKey, refs] of Object.entries(sample.links ?? {})) {
        const field: { key: string; type: string; target_collection?: string } | undefined = collection!.fields
          .find((item) => item.key === fieldKey);
        assert.equal(field?.type, 'relation', `${template.key}: ${fieldKey}`);
        for (const ref of Array.isArray(refs) ? refs : [refs]) {
          assert.equal(seen.get(ref), field?.type === 'relation' ? field.target_collection : undefined, `${template.key}: ${ref} comes first`);
        }
      }
      if (sample.ref) seen.set(sample.ref, sample.collection);
    }
  }
});

test('a starter is renamed for the workspace with a slug and id from the name', () => {
  const template = getAppTemplate('hiring-pipeline')!;
  const manifest = buildAppTemplateManifest(template, '  Hiring – EU team  ');
  assert.equal(manifest.name, 'Hiring – EU team');
  assert.equal(manifest.slug, 'hiring-eu-team');
  assert.equal(manifest.id, 'workspace.hiring-eu-team');
  assert.equal(manifest.collections.length, template.manifest.collections.length);
  assert.equal(appTemplateSlug(''), 'my-app');
  assert.equal(appTemplateSlug('2026 Café plans'), 'app-2026-cafe-plans');
  assert.equal(appTemplateSlug('3D printing'), 'app-3d-printing');
  assert.ok(appTemplateSlug('x'.repeat(200)).length <= 44);
  assert.throws(() => buildAppTemplateManifest(template, '<b>Hiring</b>'), (error: unknown) => (
    error instanceof Error && !/\[\s*\{|\{\s*"/.test(error.message) && /name/.test(error.message)
  ));
});

type Call = { path: string; body: Record<string, unknown> };

function fakeServer(options: { takenSlugs?: string[]; failRecordAt?: number } = {}) {
  const calls: Call[] = [];
  let recordCount = 0;
  const fetch = async (path: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ path, body });
    if (path === '/api/modules/sideload') {
      if (options.takenSlugs?.includes(String(body.slug))) {
        return new Response(JSON.stringify({ error: 'An app with this id or slug is already installed', code: 'MODULE_ALREADY_INSTALLED' }), { status: 409 });
      }
      return new Response(JSON.stringify({ module: { slug: body.slug, module_id: body.id, manifest_digest: `sha256:${'a'.repeat(64)}` } }), { status: 201 });
    }
    recordCount += 1;
    if (options.failRecordAt === recordCount) {
      return new Response(JSON.stringify({ error: 'The record data is invalid', code: 'MODULE_VALIDATION_ERROR' }), { status: 400 });
    }
    return new Response(JSON.stringify({ record: { id: `record-${recordCount}` } }), { status: 201 });
  };
  return { fetch, calls };
}

test('installs as an uploaded app, retries a taken slug with -2, and seeds parents first with their links', async () => {
  const template = getAppTemplate('hiring-pipeline')!;
  const server = fakeServer({ takenSlugs: ['hiring'] });
  const result = await installAppTemplate({ template, name: 'Hiring', withSamples: true, fetch: server.fetch });
  assert.equal(result.slug, 'hiring-2');
  assert.equal(result.moduleId, 'workspace.hiring-2');
  assert.equal(result.seeded, template.samples.length);
  assert.equal(result.seedError, undefined);
  const sideloads = server.calls.filter((call) => call.path === '/api/modules/sideload');
  assert.deepEqual(sideloads.map((call) => call.body.slug), ['hiring', 'hiring-2']);
  const records = server.calls.filter((call) => call.path === '/api/modules/hiring-2/records');
  assert.equal(records.length, template.samples.length);
  assert.deepEqual(records.slice(0, 2).map((call) => call.body.collection_key), ['roles', 'roles']);
  // The roles were created as record-1 and record-2, in the order of the samples; each candidate links to their own.
  assert.deepEqual(records.slice(0, 2).map((call) => (call.body.data as { title: string }).title), ['Product designer', 'Project manager']);
  const roleOf = new Map(records.slice(2).map((call) => [(call.body.data as { name: string }).name, call.body.relations]));
  assert.deepEqual(roleOf.get('Dana W.'), { role_id: ['record-1'] });
  assert.deepEqual(roleOf.get('Riley C.'), { role_id: ['record-2'] });
  for (const call of records) {
    assert.equal(call.body.expected_manifest_digest, `sha256:${'a'.repeat(64)}`);
    assert.match(String(call.body.idempotency_key), /^template:[a-f0-9]{24}:\d+$/);
  }
});

test('a known installed slug is skipped without a refused request', async () => {
  const template = getAppTemplate('vendor-tracker')!;
  const server = fakeServer();
  const result = await installAppTemplate({
    template,
    name: 'Vendors',
    withSamples: false,
    installed: [{ slug: 'vendors', moduleId: 'workspace.vendors' } as never],
    fetch: server.fetch,
  });
  assert.equal(result.slug, 'vendors-2');
  assert.equal(server.calls.length, 1);
  assert.equal(result.seeded, 0);
});

test('a seeding failure keeps the app installed and says how far it got', async () => {
  const template = getAppTemplate('client-work')!;
  const server = fakeServer({ failRecordAt: 3 });
  const result = await installAppTemplate({ template, name: 'Sales', withSamples: true, fetch: server.fetch });
  assert.equal(result.slug, 'sales');
  assert.equal(result.seeded, 2);
  assert.equal(result.seedError, `The app is installed, but only 2 of ${template.samples.length} sample records were added. The record data is invalid.`);
});

test('an install refusal is thrown as readable text', async () => {
  const template = getAppTemplate('content-calendar')!;
  const fetch = async () => new Response(JSON.stringify({
    error: 'Only workspace owners and admins can manage apps',
    code: 'MODULE_ACCESS_DENIED',
  }), { status: 403 });
  await assert.rejects(
    () => installAppTemplate({ template, name: 'Plans', withSamples: false, fetch }),
    /^Error: Only workspace owners and admins can manage apps$/,
  );
});

test('a name that slugs to a built-in app moves on to -2, and the second install is named "<name> 2"', async () => {
  const template = getAppTemplate('client-work')!;
  const calls: Array<Record<string, unknown>> = [];
  const fetch = async (path: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push(body);
    if (body.slug === 'contacts') {
      return new Response(JSON.stringify({ error: 'The slug "contacts" belongs to Contacts, an app that ships with Deft.', code: 'MODULE_IDENTITY_RESERVED' }), { status: 409 });
    }
    return new Response(JSON.stringify({ module: { slug: body.slug, module_id: body.id, manifest_digest: `sha256:${'a'.repeat(64)}` } }), { status: 201 });
  };
  const result = await installAppTemplate({ template, name: 'Contacts', withSamples: false, fetch });
  assert.equal(result.slug, 'contacts-2');
  assert.equal(result.name, 'Contacts 2');
  assert.deepEqual(calls.map((call) => [call.slug, call.name]), [['contacts', 'Contacts'], ['contacts-2', 'Contacts 2']]);
});

test('it gives up after three refused names with a readable message', async () => {
  const template = getAppTemplate('hiring-pipeline')!;
  let count = 0;
  const fetch = async () => {
    count += 1;
    return new Response(JSON.stringify({ error: 'taken', code: 'MODULE_ALREADY_INSTALLED' }), { status: 409 });
  };
  await assert.rejects(
    () => installAppTemplate({ template, name: 'Hiring', withSamples: true, fetch }),
    /already installed\. Choose another name\./,
  );
  assert.equal(count, 3);
});

test('a first sample that fails reads "none of", and a parent without a readable id stops seeding', async () => {
  const template = getAppTemplate('hiring-pipeline')!;
  const none = fakeServer({ failRecordAt: 1 });
  const first = await installAppTemplate({ template, name: 'Hiring', withSamples: true, fetch: none.fetch });
  assert.ok(first.seedError?.startsWith(`The app is installed, but none of the ${template.samples.length} sample records were added.`));

  const unreadable = async (path: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    if (path === '/api/modules/sideload') {
      return new Response(JSON.stringify({ module: { slug: body.slug, module_id: body.id, manifest_digest: `sha256:${'a'.repeat(64)}` } }), { status: 201 });
    }
    return new Response('ok', { status: 201 });
  };
  const second = await installAppTemplate({ template, name: 'Hiring', withSamples: true, fetch: unreadable });
  assert.equal(second.seeded, 1);
  assert.ok(second.seedError?.endsWith(`only 1 of ${template.samples.length} sample records were added. The new record could not be read back.`));
});

test('an install answer without a digest keeps the app and says the samples were not added', async () => {
  const template = getAppTemplate('vendor-tracker')!;
  const fetch = async () => new Response('', { status: 201 });
  const result = await installAppTemplate({ template, name: 'Vendors', withSamples: true, fetch });
  assert.equal(result.slug, 'vendors');
  assert.equal(result.seeded, 0);
  assert.match(result.seedError ?? '', /sample records were not added/);
});

test('a dropped connection or a null answer while seeding keeps the app and reports it', async () => {
  const template = getAppTemplate('hiring-pipeline')!;
  for (const failure of ['throw', 'null'] as const) {
    let records = 0;
    const fetch = async (path: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (path === '/api/modules/sideload') {
        return new Response(JSON.stringify({ module: { slug: body.slug, module_id: body.id, manifest_digest: `sha256:${'a'.repeat(64)}` } }), { status: 201 });
      }
      records += 1;
      if (records === 2) {
        if (failure === 'throw') throw new TypeError('Failed to fetch');
        return new Response('null', { status: 201 });
      }
      return new Response(JSON.stringify({ record: { id: `record-${records}` } }), { status: 201 });
    };
    const result = await installAppTemplate({ template, name: 'Hiring', withSamples: true, fetch });
    assert.equal(result.slug, 'hiring');
    assert.ok(result.seedError, failure);
    assert.ok(result.seeded <= 2, failure);
  }
});

test('a long name with an emoji still fits after " 2", and a null install answer keeps the app', async () => {
  const template = getAppTemplate('hiring-pipeline')!;
  const name = `${'x'.repeat(77)}${String.fromCodePoint(0x1f600)}`;
  const server = fakeServer({ takenSlugs: [appTemplateSlug(name)] });
  const retried = await installAppTemplate({ template, name, withSamples: false, fetch: server.fetch });
  assert.ok(retried.name.length <= 80, `${retried.name.length}`);
  assert.ok(retried.name.endsWith(' 2'));

  for (const status of [201, 409]) {
    const fetch = async () => new Response('null', { status });
    if (status === 201) {
      const result = await installAppTemplate({ template, name: 'Hiring', withSamples: true, fetch });
      assert.equal(result.slug, 'hiring');
      assert.match(result.seedError ?? '', /sample records were not added/);
    } else {
      await assert.rejects(() => installAppTemplate({ template, name: 'Hiring', withSamples: false, fetch }), /^Error: Unable to install Hiring\./);
    }
  }
});

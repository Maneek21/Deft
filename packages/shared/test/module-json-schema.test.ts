import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import {
  MODULE_LIMITS,
  MODULE_RESERVED_FIELD_KEYS,
  ModuleFieldV2Schema,
  ModuleQueryFilterSchema,
  ModuleViewSchema,
  parseSupportedDeftModuleManifest,
} from '../src/modules.js';
import { validateJsonSchema } from './json-schema-subset.js';

const published = JSON.parse(readFileSync(new URL('../../../docs/schemas/deft.module.v1.schema.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const templates = new URL('../../../apps/web/src/lib/app-templates/', import.meta.url);
const starterFiles = readdirSync(templates).filter((name) => name.endsWith('.json') && !name.endsWith('.samples.json'));
const sampleFiles = readdirSync(templates).filter((name) => name.endsWith('.samples.json'));

function readJson(url: URL): Record<string, unknown> {
  return JSON.parse(readFileSync(url, 'utf8')) as Record<string, unknown>;
}

describe('the published app file JSON Schema', () => {
  test('accepts every starter app as written (defaulted properties are optional)', () => {
    // Every starter comes with its samples, so the two lists count each other.
    assert.ok(starterFiles.length > 0);
    assert.deepEqual(starterFiles.map((name) => name.replace(/\.json$/, '')).sort(), sampleFiles.map((name) => name.replace(/\.samples\.json$/, '')).sort());
    for (const name of starterFiles) {
      const value = readJson(new URL(name, templates));
      assert.deepEqual(validateJsonSchema(published, value), [], name);
      parseSupportedDeftModuleManifest(value);
    }
  });

  test('accepts the website guide example, which names the schema in "$schema"', () => {
    const value = readJson(new URL('./fixtures/equipment-loans.app.json', import.meta.url));
    assert.deepEqual(validateJsonSchema(published, value), []);
    parseSupportedDeftModuleManifest(value);
  });

  test('accepts bundled Contacts', () => {
    const value = readJson(new URL('../../../modules/bundled/contacts/deft.module.json', import.meta.url));
    assert.deepEqual(validateJsonSchema(published, value), []);
  });

  test('still refuses a file missing a property that is truly required, or with an unknown key', () => {
    const value = readJson(new URL('hiring-pipeline.json', templates));
    const { id: _id, ...noId } = value;
    assert.ok(validateJsonSchema(published, noId).some((problem) => problem.includes('missing required id')));
    const collections = value.collections as Array<Record<string, unknown>>;
    const fields = collections[0]!.fields as Array<Record<string, unknown>>;
    const { label: _label, ...noLabel } = fields[0]!;
    const broken = { ...value, collections: [{ ...collections[0], fields: [noLabel, ...fields.slice(1)] }, ...collections.slice(1)] };
    assert.notDeepEqual(validateJsonSchema(published, broken), []);
    assert.notDeepEqual(validateJsonSchema(published, { ...value, script: 'x' }), []);
  });

  test('a "$schema" link the schema allows is also one the parser drops (lengths in characters)', () => {
    const value = readJson(new URL('hiring-pipeline.json', templates));
    const link = String.fromCodePoint(0x1f600).repeat(2048);
    assert.deepEqual(validateJsonSchema(published, { $schema: link, ...value }), []);
    assert.equal('$schema' in parseSupportedDeftModuleManifest({ $schema: link, ...value }), false);
  });

  test('the checker refuses keywords it does not understand, even where no data reaches them', () => {
    assert.throws(() => validateJsonSchema({ $ref: '#/x' }, {}), /Unsupported JSON Schema keyword \$ref/);
    assert.throws(() => validateJsonSchema({ type: 'object', properties: { optional: { $ref: '#/x' } } }, {}), /\$ref/);
    assert.throws(() => validateJsonSchema({ type: 'array', items: { if: {} } }, []), /if/);
  });

  test('the checker treats inherited names as unknown keys and matches patterns in Unicode mode', () => {
    const value = readJson(new URL('hiring-pipeline.json', templates));
    for (const key of ['constructor', '__proto__', 'toString']) {
      const withKey = JSON.parse(JSON.stringify(value).replace(/^\{/, `{"${key}":"x",`)) as Record<string, unknown>;
      assert.ok(validateJsonSchema(published, withKey).some((problem) => problem.includes(`unknown key ${key}`)), key);
    }
    const emoji = String.fromCodePoint(0x1f600);
    assert.deepEqual(validateJsonSchema({ type: 'string', pattern: '^.$' }, emoji), []);
  });
});

describe('the app file reference people and their AI write from', () => {
  const guide = readFileSync(new URL('../../../docs/module-reference.md', import.meta.url), 'utf8');

  test('its example is an app file Deft accepts', () => {
    const example = JSON.parse(/```json\n([\s\S]*?)```/u.exec(guide)![1]!) as Record<string, unknown>;
    assert.deepEqual(validateJsonSchema(published, example), []);
    parseSupportedDeftModuleManifest(example);
  });

  test('it names every property, field type, view type, filter operator and reserved key', () => {
    const properties = new Set<string>();
    const collect = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const named = (node as { properties?: Record<string, unknown> }).properties;
      if (named) for (const key of Object.keys(named)) properties.add(key);
      Object.values(node).forEach(collect);
    };
    collect(published);
    assert.ok(properties.size > 30);
    const names = [
      ...properties,
      ...ModuleFieldV2Schema.options.map((option) => option.shape.type.value),
      ...ModuleViewSchema.options.map((option) => option.shape.type.value),
      ...ModuleQueryFilterSchema.shape.operator.options,
      ...MODULE_RESERVED_FIELD_KEYS,
    ];
    assert.deepEqual(names.filter((name) => !guide.includes(`\`${name}\``)
      && !guide.includes(`\`search.${name}\``)), []);
  });

  test('it gives the limits that refuse a file', () => {
    const said = (text: string) => assert.ok(guide.includes(text), text);
    said(`${MODULE_LIMITS.manifest_bytes / 1024} KiB`);
    said(`1–${MODULE_LIMITS.collections_per_module} record types`);
    said(`1–${MODULE_LIMITS.fields_per_collection} \`fields\``);
    said(`1–${MODULE_LIMITS.select_options_per_field} \`options\``);
    said(`up to ${MODULE_LIMITS.views_per_collection} views`);
    said(`1–${MODULE_LIMITS.fields_per_view} distinct field keys`);
    said(`1–${MODULE_LIMITS.search_fields_per_collection} distinct keys`);
    said(`up to ${MODULE_LIMITS.search_subtitle_fields} distinct keys`);
    said(`1–${MODULE_LIMITS.display_name_chars} characters`);
    said(`1–${MODULE_LIMITS.description_chars}`);
  });
});

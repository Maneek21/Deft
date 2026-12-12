import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDeftModuleManifest, moduleCollectionTitleFieldKey, projectModuleRecordSearch, projectModuleRecordDisplayTitle } from '../src/modules.js';

function manifest(fields: any[], search?: any) {
  return parseDeftModuleManifest({ schema_version: '1', id: 'test.hostile-search', slug: 'hostile-search', version: '1.0.0', name: 'Hostile register',
    collections: [{ key: 'rows', name: 'Rows', fields: fields.map(f => search?.title_field === f.key ? { ...f, required: true } : f), ...(search ? { search } : {}) }] });
}
const text = (key: string, label = key) => ({ key, label, type: 'text' });

for (const [key, label] of [['heading', 'TITLE'], ['heading', 'Name'], ['title', 'Caption'], ['name', 'Caption']]) {
  test(`title inference recognizes text ${key}/${label} after unrelated fields`, () => {
    const m = manifest([text('code'), text(key, label), { key: 'notes', label: 'Notes', type: 'long_text' }]);
    const data = { code: 'NotTheTitle', [key!]: 'RealTitle', notes: 'ConfidentialSuffix' };
    assert.equal(moduleCollectionTitleFieldKey(m.collections[0]!), key);
    assert.deepEqual(projectModuleRecordSearch(m, 'rows', data), { title: 'RealTitle', subtitle: null, text: 'RealTitle' });
    assert.equal(projectModuleRecordDisplayTitle(m, 'rows', data), 'RealTitle');
  });
}

test('a nontext name does not override the first-field fallback', () => {
  const m = manifest([text('serial'), { key: 'name', label: 'Name', type: 'number' }]);
  assert.equal(moduleCollectionTitleFieldKey(m.collections[0]!), 'serial');
  assert.deepEqual(projectModuleRecordSearch(m, 'rows', { serial: 'ZXQ-17', name: 123 }), { title: 'ZXQ-17', subtitle: null, text: 'ZXQ-17' });
});

test('empty inferred titles never fall through to confidential non-title fields', () => {
  const m = manifest([text('code'), text('name'), text('notes')]);
  for (const data of [{ code: 'SecretCode', notes: 'PrivateNote' }, { code: 'SecretCode', name: ' \t\n ', notes: 'PrivateNote' }]) {
    assert.equal(projectModuleRecordSearch(m, 'rows', data), null);
    assert.equal(projectModuleRecordDisplayTitle(m, 'rows', data), null);
  }
});

test('declared search controls both the title and searchable fields', () => {
  const m = manifest([text('name'), text('code'), text('notes')], { title_field: 'code', fields: ['code', 'notes'] });
  const data = { name: 'NeverSearchThisName', code: 'PublicCode', notes: 'DeclaredNotes' };
  assert.equal(moduleCollectionTitleFieldKey(m.collections[0]!), 'code');
  assert.equal(projectModuleRecordDisplayTitle(m, 'rows', data), 'PublicCode');
  assert.deepEqual(projectModuleRecordSearch(m, 'rows', data), { title: 'PublicCode', subtitle: null, text: 'PublicCode\nDeclaredNotes' });
});

test('invalid missing declared title is rejected instead of using an inferred name', () => {
  const m = manifest([text('name'), text('code')], { title_field: 'code', fields: ['code'] });
  assert.throws(() => projectModuleRecordDisplayTitle(m, 'rows', { name: 'InferredSecret' }), /record data is invalid/);
  assert.throws(() => projectModuleRecordSearch(m, 'rows', { name: 'InferredSecret' }), /record data is invalid/);
});

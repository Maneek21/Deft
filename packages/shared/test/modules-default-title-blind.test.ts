import assert from 'node:assert/strict';
import test from 'node:test';
import {
  moduleCollectionTitleFieldKey,
  parseDeftModuleManifest,
  projectModuleRecordDisplayTitle,
  projectModuleRecordSearch,
} from '../src/modules.js';

// Blind tests (PR #758): without a search block, a record is named and found
// by one title field only: a TEXT field keyed or labelled "title" or "name"
// (case- and whitespace-insensitive), else the first field.

type RawField = { key: string; label: string; type: string; [extra: string]: unknown };
const text = (key: string, label = key): RawField => ({ key, label, type: 'text' });
const typed = (key: string, label: string, type: string, extra: Record<string, unknown> = {}): RawField => ({ key, label, type, ...extra });

function manifest(fields: RawField[]) {
  return parseDeftModuleManifest({
    schema_version: '1', id: 'test.blind-title', slug: 'blind-title', version: '1.0.0', name: 'Blind register',
    collections: [{ key: 'rows', name: 'Rows', fields }],
  });
}
const titleKey = (fields: RawField[]) => moduleCollectionTitleFieldKey(manifest(fields).collections[0]!);

test('raw labels match "title"/"name" after trimming any whitespace and ignoring case', () => {
  for (const label of ['Title ', '  TITLE', '\tname\n', 'nAmE', ' Name ', ' title']) {
    assert.equal(
      moduleCollectionTitleFieldKey({ fields: [text('code', 'Code'), text('heading', label)] }),
      'heading',
      JSON.stringify(label),
    );
  }
});

test('labels and keys that only look like title/name do not take the title', () => {
  for (const label of ['Titles', 'Full name', 'Name:', 'Na me', 'Title 2', 'Subtitle', 'Nickname', 'T i t l e', 'title-ish']) {
    assert.equal(titleKey([text('code', 'Code'), text('other', label)]), 'code', label);
  }
  for (const key of ['titles', 'full_name', 'name_2', 'title_text', 'subtitle', 'surname']) {
    assert.equal(titleKey([text('code', 'Code'), text(key, 'Something')]), 'code', key);
  }
});

test('non-text fields keyed or labelled title/name never take the title', () => {
  const nonText: RawField[] = [
    typed('name', 'Name', 'long_text'),
    typed('title', 'Title', 'email'),
    typed('heading', 'Title', 'url'),
    typed('caption', 'Name', 'number'),
    typed('label_one', 'Title', 'date'),
    typed('flag', 'Name', 'boolean'),
    typed('pick', 'Title', 'single_select', { options: [{ value: 'a', label: 'A' }] }),
    typed('tagset', 'Name', 'tags'),
  ];
  for (const field of nonText) {
    assert.equal(titleKey([text('code', 'Code'), field]), 'code', `${field.type} ${field.key}/${field.label}`);
  }
  // And a non-text one ahead of a real text Name does not shadow it.
  assert.equal(titleKey([typed('name', 'Name', 'long_text'), text('code', 'Code'), text('alias', 'NAME')]), 'alias');
});

test('a key "name" with an unrelated label is still the title', () => {
  assert.equal(titleKey([text('code', 'Code'), text('notes_x', 'Notes'), text('name', 'Vessel')]), 'name');
  assert.equal(titleKey([text('code', 'Code'), text('title', 'Heading')]), 'title');
});

test('several alike fields: exactly one of them is the title, and it is stable', () => {
  const fields = [text('code', 'Code'), text('name', 'Name'), text('title', 'Title'), text('alias', ' name ')];
  const key = titleKey(fields);
  assert.ok(['name', 'title', 'alias'].includes(key!));
  assert.equal(titleKey(fields), key);
  const m = manifest(fields);
  const data = { code: 'NotTitleqz', name: 'NameValqz', title: 'TitleValqz', alias: 'AliasValqz' };
  const projected = projectModuleRecordSearch(m, 'rows', data)!;
  assert.equal(projected.title, data[key as keyof typeof data]);
  assert.equal(projected.text, projected.title);
  for (const other of Object.entries(data).filter(([k]) => k !== key)) {
    assert.ok(!projected.text.includes(other[1]), `searchable non-title ${other[0]}`);
  }
});

test('the search title always equals the display title, and only the title is searchable', () => {
  const opts = [{ value: 'red', label: 'Crimson Optqz' }];
  const fields = [
    text('code', 'Code'),
    typed('amount', 'Amount', 'number'),
    typed('colour', 'Colour', 'single_select', { options: opts }),
    typed('labels', 'Labels', 'tags'),
    typed('notes', 'Notes', 'long_text'),
    text('heading', 'Title'),
  ];
  const m = manifest(fields);
  const data = { code: 'CodeLeakqz', amount: 98765, colour: 'red', labels: ['TagLeakqz'], notes: 'NotesLeakqz', heading: 'Real  Title\n\tqz' };
  const projected = projectModuleRecordSearch(m, 'rows', data);
  assert.deepEqual(projected, { title: 'Real Title qz', subtitle: null, text: 'Real Title qz' });
  assert.equal(projectModuleRecordDisplayTitle(m, 'rows', data), 'Real Title qz');
  for (const leak of ['CodeLeakqz', '98765', 'Crimson', 'red', 'TagLeakqz', 'NotesLeakqz']) {
    assert.ok(!JSON.stringify(projected).includes(leak), leak);
  }
});

test('first-field fallback of a non-text type projects that field, consistently', () => {
  const opts = [{ value: 'v1', label: 'Option Label' }];
  const cases: Array<[RawField, unknown, string]> = [
    [typed('amount', 'Amount', 'number'), 42, '42'],
    [typed('colour', 'Colour', 'single_select', { options: opts }), 'v1', 'Option Label'],
  ];
  for (const [first, value, expected] of cases) {
    const m = manifest([first, typed('notes', 'Notes', 'long_text')]);
    const data = { [first.key]: value, notes: 'HiddenNotesqz' };
    assert.equal(moduleCollectionTitleFieldKey(m.collections[0]!), first.key);
    assert.deepEqual(projectModuleRecordSearch(m, 'rows', data), { title: expected, subtitle: null, text: expected });
    assert.equal(projectModuleRecordDisplayTitle(m, 'rows', data), expected);
  }
});

test('SQL/LIKE wildcards and unicode survive verbatim in the title', () => {
  const m = manifest([text('code', 'Code'), text('name', 'Name')]);
  for (const title of ["50%_off' OR 1=1 --", '\\%\\_\\\\', 'Ørkney Ünïcødé 🚢 船', 'a_b%c', '😀'.repeat(5)]) {
    const projected = projectModuleRecordSearch(m, 'rows', { code: 'x', name: title });
    assert.deepEqual(projected, { title, subtitle: null, text: title });
    assert.equal(projectModuleRecordDisplayTitle(m, 'rows', { code: 'x', name: title }), title);
  }
});

test('empty or whitespace-only titles name nothing and never fall back to another field', () => {
  const m = manifest([text('code', 'Code'), text('name', 'Name'), typed('notes', 'Notes', 'long_text')]);
  for (const name of ['', ' ', '\n\t  ', '  ']) {
    const data = { code: 'SecretCodeqz', name, notes: 'SecretNotesqz' };
    assert.equal(projectModuleRecordSearch(m, 'rows', data), null, JSON.stringify(name));
    assert.equal(projectModuleRecordDisplayTitle(m, 'rows', data), null, JSON.stringify(name));
  }
  // An absent title is the same.
  assert.equal(projectModuleRecordSearch(m, 'rows', { code: 'SecretCodeqz' }), null);
});

test('very long titles are cut to at most 200 characters, never splitting a surrogate pair, and match the display title', () => {
  const m = manifest([text('name', 'Name')]);
  for (const name of ['x'.repeat(10_000), 'a'.repeat(199) + '🚢' + 'tail', '🚢'.repeat(150), 'b'.repeat(200) + 'c']) {
    const projected = projectModuleRecordSearch(m, 'rows', { name })!;
    assert.ok(projected.title.length <= 200 && projected.title.length > 0);
    assert.ok(name.startsWith(projected.title));
    assert.ok(!/[\ud800-\udbff]$/.test(projected.title), 'lone high surrogate at the end');
    assert.equal(projected.text, projected.title);
    assert.equal(projectModuleRecordDisplayTitle(m, 'rows', { name }), projected.title);
  }
});

test('a search block overrides a text Title/Name field, even one ahead of it', () => {
  const m = parseDeftModuleManifest({
    schema_version: '1', id: 'test.blind-title', slug: 'blind-title', version: '1.0.0', name: 'Blind register',
    collections: [{ key: 'rows', name: 'Rows', fields: [text('name', 'Name'), { ...text('code', 'Code'), required: true }, text('heading', 'Title')],
      search: { title_field: 'code', fields: ['code'] } }],
  });
  assert.equal(moduleCollectionTitleFieldKey(m.collections[0]!), 'code');
  const data = { name: 'NameNotTitleqz', code: 'CodeTitleqz', heading: 'HeadingNotTitleqz' };
  assert.deepEqual(projectModuleRecordSearch(m, 'rows', data), { title: 'CodeTitleqz', subtitle: null, text: 'CodeTitleqz' });
  assert.equal(projectModuleRecordDisplayTitle(m, 'rows', data), 'CodeTitleqz');
});

test('unknown collections still throw instead of yielding a title', () => {
  const m = manifest([text('name', 'Name')]);
  assert.throws(() => projectModuleRecordSearch(m, 'nope', { name: 'x' }), /invalid|Unknown record type/);
  assert.throws(() => projectModuleRecordDisplayTitle(m, 'nope', { name: 'x' }), /invalid|Unknown record type/);
});

test('invalid record data is rejected rather than projected', () => {
  const m = manifest([text('code', 'Code'), text('name', 'Name')]);
  assert.throws(() => projectModuleRecordSearch(m, 'rows', { name: 123 }));
  assert.throws(() => projectModuleRecordSearch(m, 'rows', { name: 'ok', stray: 'SecretStrayqz' }));
});

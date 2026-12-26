import assert from 'node:assert/strict';
import test from 'node:test';
import { paletteFiles } from './palette-files';

const row = (over: object = {}) => ({
  id: 'f1', name: 'Lease.pdf', mime_type: 'application/pdf', url: '/f/f1', folder_name: 'Contracts',
  drive: { name: 'Workspace', kind: 'open', is_mine: false, owner_name: null }, ...over,
});

test('a file carries its name, its page and where it is', () => {
  assert.deepEqual(paletteFiles({ files: [row()] }), [
    { id: 'f1', name: 'Lease.pdf', mimeType: 'application/pdf', place: 'Workspace · Contracts', href: '/f/f1' },
  ]);
});

test('the place: a drive’s root, personal drives, and a folder whose drive is not named', () => {
  const place = (over: object) => paletteFiles({ files: [row(over)] })[0]!.place;
  assert.equal(place({ folder_name: null }), 'Workspace');
  assert.equal(place({ drive: null }), 'Contracts');
  assert.equal(place({ drive: null, folder_name: null }), 'Shared with you');
  const personal = { name: 'My drive', kind: 'personal', is_mine: false, owner_name: 'Asha' };
  assert.equal(place({ folder_name: null, drive: { ...personal, is_mine: true } }), 'My drive');
  assert.equal(place({ folder_name: null, drive: personal }), "Asha's drive");
});

test('rows without a name or a file page, and older answers, give nothing', () => {
  assert.deepEqual(paletteFiles({ files: [row({ url: 'https://x.test/f/1' }), row({ url: '/f/1/../x' }), row({ name: ' ' }), row({ id: 3 }), null] }), []);
  for (const data of [{}, null, { files: 'x' }]) assert.deepEqual(paletteFiles(data), []);
});

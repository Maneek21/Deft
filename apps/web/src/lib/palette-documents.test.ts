import assert from 'node:assert/strict';
import test from 'node:test';
import { paletteDocuments } from './palette-documents';

// The command palette's Documents group (Connected Documents, plan Task A2):
// GET /api/search's documents first, then the Knowledge notes group's
// documents not already listed.

const doc = (id: string, title = `Doc ${id}`, icon: string | null = null) => ({
  id, title, icon, drive_id: 'drive-1', updated_at: '2026-12-03T10:00:00.000Z', url: `/d/${id}`,
});
const note = (id: string, title = `Note ${id}`) => ({ id, title, summary: 'a summary', source_id: id, url: `/d/${id}` });

test('paletteDocuments puts the search\'s documents first, then notes not already listed, at most 8', () => {
  const data = {
    documents: [doc('d1', 'Retro notes', '📝'), doc('d2', 'Roadmap')],
    privateNotes: [note('d2', 'Roadmap'), note('n3', 'Standup')],
  };
  assert.deepEqual(paletteDocuments(data), [
    { id: 'd1', title: 'Retro notes', icon: '📝', href: '/d/d1' },
    { id: 'd2', title: 'Roadmap', icon: null, href: '/d/d2' },
    { id: 'n3', title: 'Standup', icon: null, href: '/d/n3' },
  ]);

  const many = {
    documents: ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => doc(id)),
    privateNotes: ['a', 'g', 'h', 'i', 'j'].map((id) => note(id)),
  };
  assert.deepEqual(paletteDocuments(many).map((row) => row.id), ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
  assert.deepEqual(paletteDocuments(many, 3).map((row) => row.id), ['a', 'b', 'c']);
  assert.deepEqual(paletteDocuments(many, 0), []);
});

test('a document listed twice in the documents group is listed once', () => {
  assert.deepEqual(paletteDocuments({ documents: [doc('d1'), doc('d1')] }).map((row) => row.id), ['d1']);
});

test('an empty title reads "Untitled"; a row with no id, or a link outside /d/, is dropped', () => {
  const data = {
    documents: [
      doc('d1', ''),
      doc('d2', '   '),
      { ...doc('d3'), title: null },
      { ...doc('d4'), id: '' },
      { ...doc('d5'), id: undefined },
      { ...doc('d6'), url: undefined },
      { ...doc('d7'), url: '/notes?id=d7' },
      { ...doc('d8'), url: 'https://evil.example/d/d8' },
      { ...doc('d9'), url: '//evil.example/d/d9' },
      { ...doc('d10'), url: '/d/' },
      { ...doc('d11'), url: '/d/d11/history' },
      { ...doc('d12'), url: '/d/d12?x=1' },
      null,
      'd13',
      { ...doc('d14', 'Kept', '  ') },
    ],
    privateNotes: [{ ...note('n1'), url: null }, { id: 'n2', title: 'No link' }],
  };
  assert.deepEqual(paletteDocuments(data), [
    { id: 'd1', title: 'Untitled', icon: null, href: '/d/d1' },
    { id: 'd2', title: 'Untitled', icon: null, href: '/d/d2' },
    { id: 'd3', title: 'Untitled', icon: null, href: '/d/d3' },
    { id: 'd14', title: 'Kept', icon: null, href: '/d/d14' },
  ]);
});

test('an answer with no documents group (an older API) gives the notes alone', () => {
  assert.deepEqual(paletteDocuments({ privateNotes: [note('n1', 'Standup'), note('n2', 'Retro')], notes: [] }), [
    { id: 'n1', title: 'Standup', icon: null, href: '/d/n1' },
    { id: 'n2', title: 'Retro', icon: null, href: '/d/n2' },
  ]);
});

test('an answer with neither group, or not an object, gives no documents', () => {
  assert.deepEqual(paletteDocuments({}), []);
  assert.deepEqual(paletteDocuments({ documents: 'nope', privateNotes: { id: 'x' } }), []);
  assert.deepEqual(paletteDocuments(null), []);
  assert.deepEqual(paletteDocuments(undefined), []);
  assert.deepEqual(paletteDocuments('documents'), []);
  assert.deepEqual(paletteDocuments([doc('d1')]), []);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import type { Editor, JSONContent } from '@tiptap/core';
import { liveContentOf } from './document-live-content';

// History's "Changes" follows the live editor (DOCS-UI U13, fix round 1): a cached snapshot that changes only after
// the document does, listeners told once it has been still for the delay, and nothing left listening afterwards.

function fakeEditor() {
  let json: JSONContent = { type: 'doc', content: [{ type: 'paragraph', attrs: { id: 'a' } }] };
  const handlers = new Set<(props: { transaction: { docChanged: boolean } }) => void>();
  const editor = {
    isDestroyed: false,
    getJSON: () => json,
    on: (_event: string, handler: (props: { transaction: { docChanged: boolean } }) => void) => { handlers.add(handler); return editor; },
    off: (_event: string, handler: (props: { transaction: { docChanged: boolean } }) => void) => { handlers.delete(handler); return editor; },
  };
  return {
    editor: editor as unknown as Editor,
    handlers,
    change(next: JSONContent) { json = next; for (const handler of [...handlers]) handler({ transaction: { docChanged: true } }); },
    select() { for (const handler of [...handlers]) handler({ transaction: { docChanged: false } }); },
    destroy() { editor.isDestroyed = true; },
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('read is a stable snapshot until the document changes, and listeners hear one change after a burst', async () => {
  const fake = fakeEditor();
  const live = liveContentOf(fake.editor, 20);
  const first = live.read();
  assert.equal(live.read(), first, 'the same object while nothing changed');
  let heard = 0;
  const off = live.subscribe(() => { heard += 1; });
  fake.select();
  await wait(40);
  assert.equal(heard, 0, 'a selection change is not a content change');
  assert.equal(live.read(), first);
  const next = { type: 'doc', content: [{ type: 'paragraph', attrs: { id: 'a' }, content: [{ type: 'text', text: 'Hi' }] }] };
  fake.change({ type: 'doc', content: [] });
  fake.change(next);
  assert.equal(live.read(), first, 'not before the delay');
  await wait(40);
  assert.equal(heard, 1, 'one change for the burst');
  assert.equal(live.read(), next);
  off();
  assert.equal(fake.handlers.size, 0, 'nothing listens once the last listener leaves');
});

test('a change made while nobody listens is read next time; a destroyed editor reads null', async () => {
  const fake = fakeEditor();
  const live = liveContentOf(fake.editor, 10);
  const off = live.subscribe(() => {});
  live.read();
  off();
  const next = { type: 'doc', content: [] };
  fake.change(next);
  assert.equal(live.read(), next);
  fake.destroy();
  const offAgain = live.subscribe(() => {});
  offAgain();
  assert.equal(live.read(), null);
});

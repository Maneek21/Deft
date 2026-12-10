import assert from 'node:assert/strict';
import test from 'node:test';
import type { JSONContent } from '@tiptap/core';
import { fillReadOnlyLater } from './document-read-only-fill';

const doc = (text: string): JSONContent => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const textOf = (content: JSONContent | null) => content?.content?.[0]?.content?.[0]?.text ?? null;

/** An editor that records what it was filled with, and when. */
function editor(over: { refuses?: boolean } = {}) {
  const calls: string[] = [];
  const self = {
    isDestroyed: false,
    shown: null as JSONContent | null,
    calls,
    commands: {
      setContent(content: JSONContent, options?: { emitUpdate?: boolean }) {
        assert.equal(self.isDestroyed, false, 'a destroyed editor is never filled');
        assert.deepEqual(options, { emitUpdate: false }, 'the fill announces no update');
        if (over.refuses) throw new RangeError('Unknown node type');
        calls.push(`set ${textOf(content)}`);
        self.shown = content;
        return true;
      },
      clearContent(emitUpdate?: boolean) {
        assert.equal(emitUpdate, false);
        calls.push('clear');
        self.shown = null;
        return true;
      },
    },
  };
  return self;
}

const microtask = () => new Promise<void>((resolve) => queueMicrotask(resolve));

test('the fill runs one microtask later, not inside the effect that asked for it', async () => {
  const e = editor();
  fillReadOnlyLater(e, doc('Made-up plan'));
  assert.deepEqual(e.calls, [], 'nothing is written while React is still committing');
  await microtask();
  assert.deepEqual(e.calls, ['set Made-up plan']);
});

test('a fast switch between two documents fills only the second: the first fill is cancelled before it runs', async () => {
  const e = editor();
  // React runs the first effect's cleanup, then the second effect, before any microtask.
  const cancelFirst = fillReadOnlyLater(e, doc('First document'));
  cancelFirst();
  fillReadOnlyLater(e, doc('Second document'));
  await microtask();
  assert.deepEqual(e.calls, ['set Second document'], 'the first document is never written');
  assert.equal(textOf(e.shown), 'Second document', 'no stale content');
});

test('a switch after the first fill has run leaves the second document on screen', async () => {
  const e = editor();
  const cancelFirst = fillReadOnlyLater(e, doc('First document'));
  await microtask();
  cancelFirst();
  fillReadOnlyLater(e, doc('Second document'));
  await microtask();
  assert.deepEqual(e.calls, ['set First document', 'set Second document']);
  assert.equal(textOf(e.shown), 'Second document');
});

test('an unmount before the fill runs writes nothing: cancelled, and the destroyed editor is not touched', async () => {
  const cancelled = editor();
  fillReadOnlyLater(cancelled, doc('Made-up plan'))();
  cancelled.isDestroyed = true;
  // A fill nobody cancelled still leaves a destroyed editor alone (the editor is torn down apart from the effect).
  const destroyed = editor();
  fillReadOnlyLater(destroyed, doc('Made-up plan'));
  destroyed.isDestroyed = true;
  await microtask();
  assert.deepEqual(cancelled.calls, []);
  assert.deepEqual(destroyed.calls, []);
});

test('cancelling after the fill has run does nothing, and calling it twice is safe', async () => {
  const e = editor();
  const cancel = fillReadOnlyLater(e, doc('Made-up plan'));
  await microtask();
  cancel();
  cancel();
  assert.deepEqual(e.calls, ['set Made-up plan']);
});

test('content the schema refuses leaves the editor empty, as before', async () => {
  const e = editor({ refuses: true });
  fillReadOnlyLater(e, doc('Made-up plan'));
  await microtask();
  assert.deepEqual(e.calls, ['clear']);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import * as Y from 'yjs';
import { deriveDue, markDerived, trackLiveChange, type DeriveSchedule } from '../src/collab/derive-schedule.js';

function fixture(enabled = true) {
  const doc = new Y.Doc();
  const body = doc.getXmlFragment('body');
  const line = new Y.XmlElement('paragraph');
  body.push([line]);
  const slot: DeriveSchedule = { changeCounter: 0, derivedDirty: false, deriveFailedAt: null, lastDerivedAt: Date.now() };
  doc.on('update', (_, __, ___, tr) => trackLiveChange(slot, tr, enabled ? body : null));
  const due = () => deriveDue(slot, true, 60_000);
  return { body, line, slot, due };
}

function tag(kind = 'person') {
  const node = new Y.XmlElement('nativeMention');
  node.setAttribute('kind', kind);
  node.setAttribute('id', 'ref-1');
  return node;
}

test('a new person mention reaches the next derived save once, before the minute fallback', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const { line, slot, due } = fixture();
  line.push([tag()]);
  t.mock.timers.tick(2_000);
  const onSave = due();
  if (onSave) markDerived(slot, slot.changeCounter);
  t.mock.timers.tick(58_000);
  assert.deepEqual({ onSave, atMinute: due() }, { onSave: true, atMinute: false });
});

test('ordinary edits and disabled mentions still wait for the minute fallback', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const ordinary = fixture();
  const disabled = fixture(false);
  ordinary.line.push([new Y.XmlText('@Mira'), tag('document')]);
  disabled.line.push([tag()]);
  t.mock.timers.tick(59_999);
  assert.equal(ordinary.due(), false);
  assert.equal(disabled.due(), false);
  t.mock.timers.tick(1);
  assert.equal(ordinary.due(), true);
  assert.equal(disabled.due(), true);
});

test('a mention pasted during a save stays pending until its own successful derive', () => {
  const { body, slot, due } = fixture();
  const saving = slot.changeCounter;
  const pasted = new Y.XmlElement('paragraph');
  pasted.insert(0, [tag()]);
  body.push([pasted]);
  markDerived(slot, saving);
  assert.equal(due(), true);
  const savingMention = slot.changeCounter;
  pasted.push([new Y.XmlText(' more')]);
  markDerived(slot, savingMention);
  assert.equal(due(), false);
  assert.equal(slot.derivedDirty, true);
});

test('retargeting a person tag advances the save, but typing beside it does not', () => {
  const { line, slot, due } = fixture();
  const mention = tag();
  line.push([mention]);
  markDerived(slot, slot.changeCounter);
  line.push([new Y.XmlText(' more')]);
  assert.equal(due(), false);
  mention.setAttribute('id', 'ref-2');
  assert.equal(due(), true);
  slot.deriveFailedAt = slot.changeCounter;
  assert.equal(due(), false);
});

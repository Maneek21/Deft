import assert from 'node:assert/strict';
import test from 'node:test';
import { sameKnowledgeMarks, type KnowledgeSource } from '../lib/knowledge-dot';
import { KnowledgeDotReads } from '../lib/knowledge-dot-reads';

const source = (message_id: string, page_id: string): KnowledgeSource => ({ message_id, page_id, slug: page_id, title: page_id });
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Each read waits until the test answers it. */
function harness() {
  const reads: Array<{ ids: string[]; answer: (sources: KnowledgeSource[] | null) => Promise<unknown> }> = [];
  const said: string[][] = [];
  const dots = new KnowledgeDotReads((ids) => new Promise((resolve) => reads.push({ ids, answer: (sources) => { resolve(sources); return flush(); } })),
    (sources) => said.push(sources.map((one) => `${one.message_id}:${one.page_id}`)));
  return { dots, reads, said, asked: () => reads.map((read) => read.ids.length) };
}

test('each message is asked about once; one more message is one read about it', async () => {
  const { dots, reads, said, asked } = harness();
  const room = Array.from({ length: 50 }, (_, i) => `m${i}`);
  dots.show(room);
  await reads[0]!.answer([source('m1', 'p1')]);
  dots.show([...room]);
  dots.show([...room, 'new']);
  assert.deepEqual(asked(), [50, 1]);
  await reads[1]!.answer([]);
  assert.deepEqual(said, [['m1:p1']], 'and nothing is drawn for it when it has no page');
});

test('a message that just arrived is not asked about, and the next refresh includes it', async () => {
  const { dots, reads, said } = harness();
  dots.show(['a']);
  await reads[0]!.answer([]);
  dots.arrived('live');
  dots.show(['a', 'live']);
  dots.arrived('unseen');
  assert.equal(reads.length, 1);
  dots.refresh();
  assert.deepEqual(reads[1]!.ids, ['a', 'live']);
  await reads[1]!.answer([source('live', 'p1')]);
  assert.deepEqual(said, [['live:p1']]);
});

test('messages read from the server are asked about, also together with one that just arrived', () => {
  const { dots, reads } = harness();
  dots.arrived('live');
  dots.show(['old', 'live', 'older']);
  assert.deepEqual(reads.map((read) => read.ids), [['old', 'older']]);
});

test('a notice that comes before its message has the message asked about', async () => {
  const { dots, reads, said } = harness();
  dots.notice('live');
  dots.arrived('live');
  dots.show(['live']);
  assert.deepEqual(reads.map((read) => read.ids), [['live']]);
  await reads[0]!.answer([source('live', 'p1')]);
  assert.deepEqual(said, [['live:p1']]);
});

test('a message first shown long after it arrived is asked about, and an old notice is forgotten', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { dots, reads } = harness();
  dots.arrived('reply');
  dots.notice('late');
  t.mock.timers.tick(31_000);
  dots.arrived('late');
  dots.show(['reply', 'late']);
  assert.deepEqual(reads.map((read) => read.ids), [['reply']]);
});

test('a just arrived message that goes is forgotten', () => {
  const { dots, reads } = harness();
  dots.arrived('live');
  dots.show(['a', 'live']);
  dots.show(['a']);
  dots.refresh();
  assert.deepEqual(reads.map((read) => read.ids), [['a'], ['a']]);
});

test('answers are put together, whatever order they come in', async () => {
  const { dots, reads, said } = harness();
  dots.show(['a']);
  dots.show(['a', 'b']);
  await reads[1]!.answer([source('b', 'p2')]);
  await reads[0]!.answer([source('a', 'p1')]);
  assert.deepEqual(said.at(-1)!.sort(), ['a:p1', 'b:p2']);
});

test('an older answer does not bring a removed page back, or undo a newer one', async () => {
  const { dots, reads, said } = harness();
  dots.show(['a', 'b']);
  await reads[0]!.answer([source('a', 'p1'), source('b', 'p2')]);
  dots.refresh();
  dots.dropPage('p1');
  assert.deepEqual(said.at(-1), ['b:p2'], 'at once');
  dots.refresh();
  await reads[1]!.answer([source('a', 'p1'), source('b', 'p2')]);
  assert.deepEqual(said.at(-1), ['b:p2']);
  await reads[2]!.answer([source('b', 'p3')]);
  assert.deepEqual(said.at(-1), ['b:p3']);
});

test('a read that fails keeps what is known, and is noted', async () => {
  const { dots, reads, said } = harness();
  dots.show(['a']);
  await reads[0]!.answer([source('a', 'p1')]);
  dots.refresh();
  assert.equal(dots.missed, false);
  await reads[1]!.answer(null);
  assert.equal(dots.missed, true);
  assert.deepEqual(said, [['a:p1']]);
});

test('a message that goes takes its dot along and is asked about again if it returns; a closed chat hears nothing', async () => {
  const { dots, reads, said, asked } = harness();
  dots.show(['a', 'b']);
  dots.show(['b']);
  await reads[0]!.answer([source('a', 'p1')]);
  assert.deepEqual(said, []);
  dots.show(['a', 'b']);
  assert.deepEqual(asked(), [2, 1]);
  dots.close();
  await reads[1]!.answer([source('a', 'p1')]);
  assert.deepEqual(said, []);
});

test('the dot of a message that goes is taken back, so it cannot return with the message', async () => {
  const { dots, reads, said } = harness();
  dots.show(['a', 'b']);
  await reads[0]!.answer([source('a', 'p1'), source('b', 'p2')]);
  dots.show(['b']);
  assert.deepEqual(said.at(-1), ['b:p2']);
});

test('marks that say the same are the same ones', () => {
  const mark = { slug: 'a', title: 'A', updated: false, more: 0 };
  const before = { m1: mark, m2: { ...mark, slug: 'b' } };
  assert.equal(sameKnowledgeMarks(before, { m1: { ...mark }, m2: { ...mark, slug: 'b' } }), before);
  const after = sameKnowledgeMarks(before, { m1: { ...mark }, m2: { ...mark, slug: 'c' } });
  assert.equal(after.m1, before.m1);
  assert.equal(after.m2!.slug, 'c');
  assert.deepEqual(Object.keys(sameKnowledgeMarks(before, { m1: { ...mark } })), ['m1']);
});

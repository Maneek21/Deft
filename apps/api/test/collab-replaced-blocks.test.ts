/**
 * Text typed into a block that somebody else replaces at the same time
 * (collab/replaced-blocks.ts), on plain Yjs documents: what moves and with
 * what, what doesn't, updates that arrive out of order, and the bounds on
 * memory and time. The real editor's changes, undo and random work are in
 * apps/web/src/ui-tests/shared-block-kinds-mounted.test.ts, the server in
 * collab-replaced-blocks-db.test.ts.
 *
 *   pnpm --filter @deft/api exec tsx --test test/collab-replaced-blocks.test.ts
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import * as Y from 'yjs';
import { jsonToYDoc, yDocToJson } from '@deft/doc-schema';
import { ReplacedBlocks, REMEMBERED_BYTES, type Repair, type Sender } from '../src/collab/replaced-blocks.js';

type JSONContent = Parameters<typeof jsonToYDoc>[0];
type Part = string | JSONContent;

const text = (value: string, ...marks: Array<{ type: string; attrs?: Record<string, unknown> }>): JSONContent => ({ type: 'text', text: value, ...(marks.length > 0 ? { marks } : {}) });
const block = (type: string, id: string, ...content: Part[]): JSONContent => ({ type, attrs: { id }, content: content.map((part) => (typeof part === 'string' ? text(part) : part)) });
const p = (id: string, ...content: Part[]) => block('paragraph', id, ...content);
const list = (id: string, ...items: JSONContent[]): JSONContent => ({ type: 'bulletList', attrs: { id }, content: items.map((item) => ({ type: 'listItem', content: [item] })) });
const mention = (id: string): JSONContent => ({ type: 'nativeMention', attrs: { kind: 'person', id } });

/** What a block shows: its kind, its id and its content, with `*…*` around bold text, `[…]` around a link and `@id` for a mention. */
function shown(json: JSONContent): string {
  if (json.type === 'text') {
    const marks = (json.marks ?? []).map((mark) => mark.type);
    const [open, close] = [marks.includes('bold') ? '*' : '', marks.includes('link') ? '[' : ''];
    return `${open}${close}${json.text}${close ? ']' : ''}${open}`;
  }
  if (json.type === 'hardBreak') return '↵';
  if (json.type === 'nativeMention') return `@${json.attrs!.id}`;
  const inner = (json.content ?? []).map(shown);
  const id = typeof json.attrs?.id === 'string' && json.attrs.id.length < 10 ? `#${json.attrs.id}` : '';
  return json.type === 'doc' ? inner.join(' | ') : `${json.type}${id}(${inner.join(json.content?.[0]?.type === 'text' || json.type === 'paragraph' ? '' : ', ')})`;
}

/** A server document and pages that hold a copy each. */
function open(content: JSONContent[], pages = 2) {
  const server = jsonToYDoc({ type: 'doc', content });
  const blocks = new ReplacedBlocks(server, server.getXmlFragment('default'));
  const start = Y.encodeStateAsUpdate(server);
  const docs = Array.from({ length: pages }, () => {
    const d = new Y.Doc();
    Y.applyUpdate(d, start);
    return d;
  });
  /** The server takes `update` of page `page`. */
  const take = (update: Uint8Array, page: Y.Doc, sender: Partial<Sender> = {}, allow?: (bytes: number) => boolean): Repair | null => {
    const frame = blocks.before(Y.decodeUpdate(update), { page: page.clientID, whole: false, ...sender });
    Y.applyUpdate(server, update);
    return blocks.after(frame, 'keep', allow);
  };
  return { server, blocks, docs: docs as [Y.Doc, Y.Doc, Y.Doc], take, shown: () => shown(yDocToJson(server)) };
}

const found = (d: Y.Doc, id: string): Y.XmlElement => {
  const visit = (parent: Y.XmlFragment | Y.XmlElement): Y.XmlElement | null => {
    for (const child of parent.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      const hit = child.getAttribute('id') === id ? child : visit(child);
      if (hit) return hit;
    }
    return null;
  };
  const hit = visit(d.getXmlFragment('default'));
  assert.ok(hit, `block ${id}`);
  return hit;
};
const run = (d: Y.Doc, id: string) => found(d, id).get(0) as Y.XmlText;
/** What `change` sends. */
function change(d: Y.Doc, make: () => void): Uint8Array {
  const before = Y.encodeStateVector(d);
  const sent: Uint8Array[] = [];
  const keep = (update: Uint8Array) => { sent.push(update); };
  d.on('update', keep);
  d.transact(make);
  d.off('update', keep);
  assert.equal(sent.length, 1, `one change (${before.length})`);
  return sent[0]!;
}
/** The block `id` replaced by a copy of another kind, as the editor does it. */
const replace = (d: Y.Doc, id: string, name: string) => change(d, () => {
  const old = found(d, id);
  const parent = old.parent as Y.XmlElement;
  const at = parent.toArray().indexOf(old);
  const made = new Y.XmlElement(name);
  for (const [key, value] of Object.entries(old.getAttributes())) made.setAttribute(key, value!);
  const content = old.toArray().map((child) => (child as Y.XmlText).clone());
  parent.delete(at, 1);
  made.insert(0, content);
  parent.insert(at, [made]);
});

test('text for a replaced block goes to the same place in its replacement, letter by letter, once', () => {
  const doc = open([p('a', 'one two'), p('b', 'end')]);
  const [ana, ben] = doc.docs;
  const typed = ['X', 'Y', 'Z'].map((letter, i) => change(ben, () => run(ben, 'a').insert(3 + i, letter)));
  doc.take(replace(ana, 'a', 'heading'), ana);
  for (const update of typed) assert.equal(doc.take(update, ben)!.texts[0]!.author, ben.clientID);
  assert.equal(doc.shown(), 'heading#a(oneXYZ two) | paragraph#b(end)');
  // The same updates again, as a page sends them that didn't hear they had arrived.
  for (const update of typed) doc.take(update, ben);
  doc.take(Y.encodeStateAsUpdate(ben), ben, { whole: true, seen: new Map() });
  assert.equal(doc.shown(), 'heading#a(oneXYZ two) | paragraph#b(end)');
  for (const page of [ana, ben]) {
    Y.applyUpdate(page, Y.encodeStateAsUpdate(doc.server));
    assert.deepEqual(yDocToJson(page), yDocToJson(doc.server));
  }
});

test('text the sender of a replacement didn\'t know moves along, and keeps its author', () => {
  const doc = open([p('a', 'one two')]);
  const [ana, ben] = doc.docs;
  doc.take(change(ben, () => run(ben, 'a').insert(7, ' three')), ben);
  const repair = doc.take(replace(ana, 'a', 'heading'), ana)!;
  assert.equal(doc.shown(), 'heading#a(one two three)');
  assert.deepEqual(repair.texts.map((one) => one.author), [ben.clientID]);
});

test('bold text, links, mentions and line breaks keep what they are; a code block takes them as text', () => {
  for (const [kind, expected] of [['heading', 'heading#a(one*bold*[link]@u-1↵ two)'], ['codeBlock', 'codeBlock#a(oneboldlink[[deft:person:u-1]]\n two)']] as const) {
    const doc = open([p('a', 'one two')]);
    const [ana, ben] = doc.docs;
    const typed = change(ben, () => {
      const el = found(ben, 'a');
      const t = run(ben, 'a');
      t.delete(3, 4);
      t.insert(3, 'bold', { bold: {} });
      t.insert(7, 'link', { link: { href: 'https://example.com/' } });
      const tag = new Y.XmlElement('nativeMention');
      tag.setAttribute('kind', 'person');
      tag.setAttribute('id', 'u-1');
      el.insert(1, [tag, new Y.XmlElement('hardBreak'), new Y.XmlText(' two')]);
    });
    doc.take(replace(ana, 'a', kind), ana);
    const repair = doc.take(typed, ben)!;
    assert.equal(doc.shown(), expected);
    assert.equal(repair.mentions.length, kind === 'heading' ? 2 : 0);
  }
});

test('what somebody deleted in the old block is deleted in the new one, in either order', () => {
  for (const first of ['deletion', 'replacement']) {
    const doc = open([p('a', 'one two three')]);
    const [ana, ben] = doc.docs;
    const deletion = change(ben, () => run(ben, 'a').delete(3, 4));
    const replacement = replace(ana, 'a', 'heading');
    if (first === 'deletion') doc.take(deletion, ben);
    doc.take(replacement, ana);
    if (first === 'replacement') doc.take(deletion, ben);
    assert.equal(doc.shown(), 'heading#a(one three)');
  }
});

test('two replacements of one block become one, with everybody\'s text', () => {
  const doc = open([p('a', 'one two')], 3);
  const [ana, ben, cy] = doc.docs;
  const late = change(cy, () => run(cy, 'a').insert(0, 'C '));
  change(ben, () => run(ben, 'a').insert(3, ' B'));
  const bens = Y.mergeUpdates([Y.encodeStateAsUpdate(ben), replace(ben, 'a', 'codeBlock')]);
  change(ana, () => run(ana, 'a').insert(7, ' A'));
  doc.take(Y.mergeUpdates([Y.encodeStateAsUpdate(ana), replace(ana, 'a', 'heading')]), ana);
  doc.take(bens, ben);
  doc.take(late, cy);
  assert.equal(doc.shown(), 'codeBlock#a(C one B two A)');
});

test('a deleted block stays deleted, and a copy with the same id is left alone', () => {
  const doc = open([p('a', 'one'), p('b', 'two')]);
  const [ana, ben] = doc.docs;
  const typed = change(ben, () => run(ben, 'a').insert(3, ' more'));
  assert.equal(doc.take(change(ana, () => ana.getXmlFragment('default').delete(0, 1)), ana)?.texts.length ?? 0, 0);
  doc.take(typed, ben);
  assert.equal(doc.shown(), 'paragraph#b(two)');
  doc.take(change(ana, () => ana.getXmlFragment('default').push([found(ana, 'b').clone()])), ana);
  assert.equal(doc.shown(), 'paragraph#b(two) | paragraph#b(two)');
  // Also when the original had been replaced before.
  doc.take(replace(ana, 'b', 'heading'), ana);
  doc.take(change(ana, () => ana.getXmlFragment('default').push([found(ana, 'b').clone()])), ana);
  assert.equal(doc.shown(), 'heading#b(two) | paragraph#b(two) | heading#b(two)');
});

test('a new item in a list that was replaced goes to the new list', () => {
  for (const first of ['item', 'list']) {
    const doc = open([list('l', p('a', 'one'), p('b', 'two')), p('z', 'end')]);
    const [ana, ben] = doc.docs;
    const item = change(ben, () => {
      const made = new Y.XmlElement('listItem');
      const inner = new Y.XmlElement('paragraph');
      inner.setAttribute('id', 'n');
      inner.insert(0, [new Y.XmlText('new')]);
      made.insert(0, [inner]);
      found(ben, 'l').insert(1, [made]);
    });
    const replacement = change(ana, () => {
      const old = found(ana, 'l');
      const made = new Y.XmlElement('taskList');
      made.setAttribute('id', 'l');
      made.insert(0, old.toArray().map((one) => {
        const copied = new Y.XmlElement('taskItem');
        copied.insert(0, (one as Y.XmlElement).toArray().map((child) => (child as Y.XmlElement).clone()));
        return copied;
      }));
      ana.getXmlFragment('default').delete(0, 1);
      ana.getXmlFragment('default').insert(0, [made]);
    });
    if (first === 'item') doc.take(item, ben);
    doc.take(replacement, ana);
    if (first === 'list') doc.take(item, ben);
    assert.equal(doc.shown(), 'taskList#l(taskItem(paragraph#a(one)), taskItem(paragraph#n(new)), taskItem(paragraph#b(two))) | paragraph#z(end)');
    // And what is typed in it afterwards.
    doc.take(change(ben, () => run(ben, 'n').insert(3, 'er')), ben);
    assert.match(doc.shown(), /paragraph#n\(newer\)/);
  }
});

test('an update Yjs holds back moves its text when the missing one has come', () => {
  const doc = open([p('a', 'one two')]);
  const [ana, ben] = doc.docs;
  const [first, second] = ['X', 'Y'].map((letter, i) => change(ben, () => run(ben, 'a').insert(3 + i, letter))) as [Uint8Array, Uint8Array];
  doc.take(replace(ana, 'a', 'heading'), ana);
  doc.take(second, ben);
  assert.equal(doc.shown(), 'heading#a(one two)');
  doc.take(first, ben);
  assert.equal(doc.shown(), 'heading#a(oneXY two)');
});

test('nothing moves when the document has no room for it', () => {
  const doc = open([p('a', 'one two')]);
  const [ana, ben] = doc.docs;
  const typed = change(ben, () => run(ben, 'a').insert(3, ' more'));
  doc.take(replace(ana, 'a', 'heading'), ana);
  let asked = 0;
  assert.equal(doc.take(typed, ben, {}, (bytes) => { asked = bytes; return false; }), null);
  assert.ok(asked >= 5, 'asked with a bound of what it would add');
  assert.equal(doc.shown(), 'heading#a(one two)');
});

test('a document loaded after the replacement finds the place in the returning page\'s copy', () => {
  const doc = open([p('a', 'one two'), p('b', 'end')]);
  const [ana, ben] = doc.docs;
  const typed = change(ben, () => run(ben, 'a').insert(3, ' more'));
  doc.take(replace(ana, 'a', 'heading'), ana);
  const loaded = new Y.Doc();
  Y.applyUpdate(loaded, Y.encodeStateAsUpdate(doc.server));
  const blocks = new ReplacedBlocks(loaded, loaded.getXmlFragment('default'));
  assert.equal(blocks.misses(Y.decodeUpdate(typed)), true);
  assert.equal(blocks.misses(Y.decodeUpdate(change(ana, () => run(ana, 'b').insert(0, 'the ')))), false);
  blocks.recall(ben.getXmlFragment('default'));
  assert.equal(blocks.misses(Y.decodeUpdate(typed)), false);
  const frame = blocks.before(Y.decodeUpdate(typed), { page: ben.clientID, whole: true });
  Y.applyUpdate(loaded, typed);
  blocks.after(frame, 'keep');
  assert.equal(shown(yDocToJson(loaded)), 'heading#a(one more two) | paragraph#b(end)');
});

test('a 1 MB document made one list at once keeps the text of others, in bounded time and memory', () => {
  const words = 'The quick brown fox jumps over the lazy dog near the quiet river bank today. '.repeat(6);
  const doc = open(Array.from({ length: 2_200 }, (_, i) => p(`p${i}`, `${i} ${words}`)));
  const [ana, ben] = doc.docs;
  const typed = change(ben, () => { for (const i of [0, 1_100, 2_199]) run(ben, `p${i}`).insert(0, 'NEW '); });
  const all = change(ana, () => {
    const fragment = ana.getXmlFragment('default');
    const made = new Y.XmlElement('bulletList');
    made.setAttribute('id', 'list');
    made.insert(0, fragment.toArray().map((one) => {
      const item = new Y.XmlElement('listItem');
      item.insert(0, [(one as Y.XmlElement).clone()]);
      return item;
    }));
    fragment.delete(0, fragment.length);
    fragment.insert(0, [made]);
  });
  assert.ok(all.byteLength > 1_000_000);
  doc.take(typed, ben);
  const started = performance.now();
  doc.take(all, ana);
  const took = performance.now() - started;
  const plain = new Y.Doc();
  Y.applyUpdate(plain, Y.encodeStateAsUpdate(ben));
  const json = JSON.stringify(yDocToJson(doc.server));
  assert.equal(json.split('NEW ').length - 1, 3);
  assert.ok(took < 5_000, `took ${Math.round(took)} ms`);
  assert.ok(doc.blocks.bytes <= REMEMBERED_BYTES, `remembers ${doc.blocks.bytes} bytes`);
  // A letter in it afterwards costs next to nothing.
  const again = performance.now();
  for (let i = 0; i < 100; i += 1) doc.take(change(ana, () => run(ana, 'p7').insert(0, 'x')), ana);
  assert.ok((performance.now() - again) / 100 < 50, 'a letter afterwards is quick');
});

test('replacing blocks for hours doesn\'t add up in memory', () => {
  const doc = open([p('a', 'one two three '.repeat(200)), p('b', 'end')]);
  const [ana] = doc.docs;
  for (let i = 0; i < 600; i += 1) doc.take(replace(ana, 'a', i % 2 ? 'paragraph' : 'heading'), ana);
  assert.ok(doc.blocks.bytes <= REMEMBERED_BYTES);
  assert.equal(yDocToJson(doc.server).content!.length, 2);
});

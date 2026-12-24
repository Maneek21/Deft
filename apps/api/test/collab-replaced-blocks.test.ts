/**
 * Text typed into a block that somebody else replaces at the same time
 * (collab/replaced-blocks.ts), on plain Yjs documents: what moves and with
 * what, what doesn't, updates that arrive out of order, who is credited, and the
 * bounds on memory, size and time. The real editor's changes, undo and random work are in
 * apps/web/src/ui-tests/shared-block-kinds-mounted.test.ts, the server in
 * collab-replaced-blocks-db.test.ts.
 *
 *   pnpm --filter @deft/api exec tsx --test test/collab-replaced-blocks.test.ts
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { inspect } from 'node:util';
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
function open(content: JSONContent[], pages = 2, isTaken?: (client: number) => boolean) {
  const server = jsonToYDoc({ type: 'doc', content });
  const blocks = new ReplacedBlocks(server, server.getXmlFragment('default'), isTaken);
  const start = Y.encodeStateAsUpdate(server);
  const docs = Array.from({ length: pages }, () => {
    const d = new Y.Doc();
    Y.applyUpdate(d, start);
    return d;
  });
  /** The server takes `update` of page `page`. */
  const take = (update: Uint8Array, page: Y.Doc, sender: Partial<Sender> = {}, allow?: (bytes: number) => boolean): Repair | null => {
    const frame = blocks.before(Y.decodeUpdate(update), { user: `u${docs.indexOf(page)}`, whole: false, seen: null, ...sender });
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
  for (const update of typed) assert.equal(doc.take(update, ben)!.texts[0]!.user, 'u1');
  assert.equal(doc.shown(), 'heading#a(oneXYZ two) | paragraph#b(end)');
  // The same updates again, as a page sends them that didn't hear they had arrived.
  for (const update of typed) doc.take(update, ben);
  doc.take(Y.encodeStateAsUpdate(ben), ben, { whole: true });
  assert.equal(doc.shown(), 'heading#a(oneXYZ two) | paragraph#b(end)');
  for (const page of [ana, ben]) {
    Y.applyUpdate(page, Y.encodeStateAsUpdate(doc.server));
    assert.deepEqual(yDocToJson(page), yDocToJson(doc.server));
  }
});

test('text the sender of a replacement didn\'t know moves along, credited to the person who sent it', () => {
  const doc = open([p('a', 'one two')]);
  const [ana, ben] = doc.docs;
  doc.take(change(ben, () => run(ben, 'a').insert(7, ' three')), ben);
  const repair = doc.take(replace(ana, 'a', 'heading'), ana)!;
  assert.equal(doc.shown(), 'heading#a(one two three)');
  assert.deepEqual(repair.texts.map((one) => one.user), ['u1']);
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

test('a document loaded after the replacement is as Yjs leaves it', () => {
  const doc = open([p('a', 'one two'), p('b', 'end')]);
  const [ana, ben] = doc.docs;
  const typed = change(ben, () => run(ben, 'a').insert(3, ' more'));
  doc.take(replace(ana, 'a', 'heading'), ana);
  const loaded = new Y.Doc();
  Y.applyUpdate(loaded, Y.encodeStateAsUpdate(doc.server));
  const blocks = new ReplacedBlocks(loaded, loaded.getXmlFragment('default'));
  const frame = blocks.before(Y.decodeUpdate(typed), { user: 'u1', whole: false, seen: null });
  Y.applyUpdate(loaded, typed);
  assert.equal(blocks.after(frame, 'keep'), null);
  assert.equal(shown(yDocToJson(loaded)), 'heading#a(one two) | paragraph#b(end)');
});

/** The block `id` becomes a heading, and its element the empty paragraph `next` behind it, as the editor does it with the last block. */
const useAgain = (d: Y.Doc, id: string, next: string) => change(d, () => {
  const old = found(d, id);
  const fragment = d.getXmlFragment('default');
  const made = new Y.XmlElement('heading');
  made.setAttribute('id', id);
  made.insert(0, [run(d, id).clone()]);
  old.setAttribute('id', next);
  run(d, next).delete(0, run(d, next).length);
  fragment.insert(fragment.toArray().indexOf(old), [made]);
});
const seenBy = (d: Y.Doc) => Y.decodeStateVector(Y.encodeStateVector(d));

test('text in an element that is used for another block goes to the block it was typed in when its page said what it had seen', () => {
  for (const [first, isTold] of [['text', true], ['heading', true], ['text', false], ['heading', false]] as const) {
    const doc = open([p('z', 'end'), p('a', 'test')]);
    const [ana, ben] = doc.docs;
    const typed = change(ben, () => run(ben, 'a').insert(0, 't'));
    const [ben0, ana0] = [seenBy(ben), seenBy(ana)];
    const heading = useAgain(ana, 'a', 'n');
    const sends = [() => doc.take(typed, ben, { seen: isTold ? ben0 : null }), () => doc.take(heading, ana, { seen: isTold ? ana0 : null })];
    for (const send of first === 'text' ? sends : sends.reverse()) send();
    assert.equal(doc.shown(), isTold ? 'paragraph#z(end) | heading#a(ttest) | paragraph#n()' : 'paragraph#z(end) | heading#a(test) | paragraph#n(t)');
    // Somebody who knows types in the paragraph behind it.
    Y.applyUpdate(ana, Y.encodeStateAsUpdate(doc.server));
    doc.take(change(ana, () => run(ana, 'n').insert(0, 'new')), ana, { seen: seenBy(ana) });
    assert.match(doc.shown(), /paragraph#n\(newt?\)$/);
  }
});

test('a block cut in two by one change, the first part of another kind, keeps the rest behind it', () => {
  const doc = open([p('z', 'end'), p('a', 'abc')]);
  const [ana, ben] = doc.docs;
  const added = change(ben, () => run(ben, 'a').insert(3, 'c'));
  doc.take(added, ben);
  Y.applyUpdate(ana, added);
  const seen = seenBy(ana);
  doc.take(change(ana, () => {
    const old = found(ana, 'a');
    const made = new Y.XmlElement('heading');
    made.setAttribute('id', 'a');
    made.insert(0, [new Y.XmlText('ab')]);
    old.setAttribute('id', 'n');
    run(ana, 'n').delete(0, 2);
    ana.getXmlFragment('default').insert(1, [made]);
  }), ana, { seen });
  assert.equal(doc.shown(), 'paragraph#z(end) | heading#a(ab) | paragraph#n(cc)');
});

test('words and mentions are credited to the person whose connection sent them, whatever Yjs client they carry', () => {
  const doc = open([p('a', 'one two')], 3);
  const [ana, ben, cy] = doc.docs;
  cy.clientID = ben.clientID;
  doc.take(change(ben, () => run(ben, 'a').insert(3, ' ben')), ben);
  // Cy's page goes on from the clock that Ben's has.
  Y.applyUpdate(cy, Y.encodeStateAsUpdate(ben));
  const tag = new Y.XmlElement('nativeMention');
  tag.setAttribute('kind', 'person');
  tag.setAttribute('id', 'u-1');
  doc.take(change(cy, () => { run(cy, 'a').insert(11, ' cy'); found(cy, 'a').insert(1, [tag]); }), cy);
  const repair = doc.take(replace(ana, 'a', 'heading'), ana)!;
  assert.equal(doc.shown(), 'heading#a(one ben two cy@u-1)');
  assert.deepEqual(repair.texts.map((one) => one.user), ['u1', 'u2', 'u2']);
  assert.deepEqual(repair.mentions.map((one) => one.user), ['u2']);
  // Late text too.
  Y.applyUpdate(ben, Y.encodeStateAsUpdate(cy));
  assert.equal(doc.take(change(cy, () => run(cy, 'a').insert(0, 'x')), cy)!.texts[0]!.user, 'u2');
});

test('a block taken out of a copy with the same ids, to where the block had been before, is no undo', () => {
  const doc = open([list('l', p('a', 'one')), p('b', 'st')]);
  const [ana, ben] = doc.docs;
  const both = (update: Uint8Array, from: Y.Doc) => {
    doc.take(update, from);
    for (const page of [ana, ben]) Y.applyUpdate(page, Y.encodeStateAsUpdate(doc.server));
  };
  const fragment = (d: Y.Doc) => d.getXmlFragment('default');
  /** Moves the block `b` from `from` into `to`, at `index`. */
  const move = (from: Y.XmlFragment, to: Y.XmlFragment, index: number) => {
    const old = from.toArray().find((one) => one instanceof Y.XmlElement && one.getAttribute('id') === 'b') as Y.XmlElement;
    const made = old.clone();
    from.delete(from.toArray().indexOf(old), 1);
    to.insert(index, [made]);
  };
  both(change(ana, () => move(fragment(ana), (fragment(ana).get(0) as Y.XmlElement).get(0) as Y.XmlElement, 1)), ana);
  both(change(ben, () => fragment(ben).insert(1, [(fragment(ben).get(0) as Y.XmlElement).clone()])), ben);
  both(change(ana, () => move((fragment(ana).get(1) as Y.XmlElement).get(0) as Y.XmlElement, fragment(ana), 2)), ana);
  assert.equal(doc.shown(), 'bulletList#l(listItem(paragraph#a(one), paragraph#b(st))) | bulletList#l(listItem(paragraph#a(one))) | paragraph#b(st)');
});

test('text that Yjs held back is credited to whoever sent it', () => {
  const doc = open([p('a', 'one two')], 3);
  const [ana, ben, cy] = doc.docs;
  const [first, second] = ['X', 'Y'].map((letter, i) => change(ben, () => run(ben, 'a').insert(3 + i, letter))) as [Uint8Array, Uint8Array];
  doc.take(second, ben);
  // The missing one comes from somebody else.
  doc.take(first, cy);
  const repair = doc.take(replace(ana, 'a', 'heading'), ana)!;
  assert.equal(doc.shown(), 'heading#a(oneXY two)');
  assert.deepEqual(repair.texts.map((one) => one.user), ['u2', 'u1']);
});

test('an undo keeps what others typed only for the page that made the change', () => {
  for (const isOwn of [true, false]) {
    const doc = open([p('a', 'one'), p('b', 'end')], 3);
    const [ana, ben, cy] = doc.docs;
    const undo = new Y.UndoManager(ana.getXmlFragment('default'));
    const first = replace(ana, 'a', 'heading');
    doc.take(first, ana);
    Y.applyUpdate(ben, first);
    const typed = change(ben, () => run(ben, 'a').insert(3, ' more'));
    doc.take(typed, ben);
    Y.applyUpdate(ana, typed);
    let sent: Uint8Array | null = null;
    ana.on('update', (update: Uint8Array) => { sent = update; });
    undo.undo();
    // Somebody else's connection with Ana's client id is not her page.
    doc.take(sent!, isOwn ? ana : cy);
    assert.equal(doc.shown(), `paragraph#a(one${isOwn ? ' more' : ''}) | paragraph#b(end)`);
  }
});

test('an object in a text that a mention cuts stays, once, and so does every block', () => {
  const doc = open([p('a', 'one two')]);
  const [ana, ben] = doc.docs;
  const tag = new Y.XmlElement('nativeMention');
  tag.setAttribute('kind', 'person');
  tag.setAttribute('id', 'u-1');
  const typed = change(ben, () => { run(ben, 'a').delete(3, 4); found(ben, 'a').insert(1, [tag, new Y.XmlText(' two')]); });
  const heading = replace(ana, 'a', 'heading');
  doc.take(heading, ana);
  const embed = change(ana, () => run(ana, 'a').insertEmbed(7, { a: 1 }));
  doc.take(embed, ana);
  const repair = doc.take(typed, ben)!;
  assert.equal(repair.error, null);
  const [block] = doc.server.getXmlFragment('default').toArray() as Y.XmlElement[];
  assert.equal(doc.server.getXmlFragment('default').length, 1);
  const inside = block!.toArray().map((one) => (one instanceof Y.XmlText ? one.toDelta().map((part: { insert: unknown }) => part.insert) : [(one as Y.XmlElement).nodeName])).flat();
  assert.equal(inside.filter((one) => typeof one === 'object').length, 1);
  assert.equal(inside.filter((one) => one === 'nativeMention').length, 1);
});

test('after an error in the middle no block is there twice, and what was written is credited', (t) => {
  const doc = open([p('a', 'one two')], 3);
  const [ana, ben, cy] = doc.docs;
  const late = change(cy, () => run(cy, 'a').insert(0, 'C '));
  doc.take(late, cy);
  doc.take(replace(ana, 'a', 'heading'), ana);
  Y.applyUpdate(ana, Y.encodeStateAsUpdate(doc.server));
  doc.take(change(ana, () => run(ana, 'a').insert(9, ' A', { bold: {} })), ana);
  const insert = Y.XmlText.prototype.insert;
  let calls = 0;
  t.mock.method(Y.XmlText.prototype, 'insert', function (this: Y.XmlText, ...args: Parameters<typeof insert>) {
    calls += 1;
    if (calls === 2) throw new Error('broken');
    insert.apply(this, args);
  });
  const repair = doc.take(replace(ben, 'a', 'codeBlock'), ben)!;
  t.mock.restoreAll();
  assert.ok(repair.error instanceof Error);
  assert.equal(repair.texts.length, 1);
  assert.equal(doc.server.getXmlFragment('default').length, 1);
  assert.equal(doc.blocks.bytes < 2_000, true, 'the memory starts afresh');
  // And the document goes on.
  Y.applyUpdate(ben, Y.encodeStateAsUpdate(doc.server));
  doc.take(change(ben, () => run(ben, 'a').insert(0, 'B ')), ben);
  assert.match(doc.shown(), /^codeBlock#a\(B /);
});

test('the bound that is asked for covers what is written', () => {
  const marks = { bold: {}, italic: {}, link: { href: `https://example.com/${'x'.repeat(300)}` } };
  for (const twice of [false, true]) {
    const doc = open([p('a', 'one two three')], 3);
    const [ana, ben, cy] = doc.docs;
    const made = replace(ben, 'a', 'codeBlock');
    const typed = change(cy, () => {
      for (const at of [10, 7, 3, 0]) run(cy, 'a').insert(at, '日本語 ä', marks);
      for (let i = 0; i < 3; i += 1) {
        const tag = new Y.XmlElement('nativeMention');
        tag.setAttribute('kind', 'person');
        tag.setAttribute('id', `person-${i}`);
        found(cy, 'a').insert(0, [new Y.XmlText('ü'), tag]);
      }
    });
    const [first, last] = twice ? [typed, made] : [replace(ana, 'a', 'heading'), typed];
    doc.take(first, twice ? cy : ana);
    if (twice) doc.take(replace(ana, 'a', 'heading'), ana);
    let bound = 0;
    let size = 0;
    const count = (update: Uint8Array, origin: unknown) => { if (origin === 'keep') size = update.byteLength; };
    doc.server.on('update', count);
    assert.ok(doc.take(last, twice ? ben : cy, {}, (bytes) => { bound = bytes; return true; }));
    assert.ok(size > 100 && bound >= size, `${bound} covers ${size}`);
  }
});

test('the client id for moved text is random, taken by nobody, and another one once somebody else has used it', () => {
  const asked: number[] = [];
  const doc = open([p('a', 'one two'), p('b', 'end')], 3, (client) => asked.push(client) <= 2);
  const [ana, ben, cy] = doc.docs;
  const before = new Set(doc.server.store.clients.keys());
  doc.take(replace(ana, 'a', 'heading'), ana);
  assert.equal(asked.length, 0, 'chosen when something is written');
  doc.take(change(ben, () => run(ben, 'a').insert(3, ' more')), ben);
  const own = () => [...doc.server.store.clients.keys()].filter((client) => !before.has(client) && ![ana, ben, cy].some((page) => page.clientID === client));
  const [first] = own();
  assert.equal(asked.length, 3);
  assert.equal(first, asked[2]);
  assert.ok(Math.max(...asked) > 2 ** 20);
  Y.applyUpdate(cy, Y.encodeStateAsUpdate(doc.server));
  cy.clientID = first!;
  doc.take(change(cy, () => run(cy, 'b').insert(0, 'c ')), cy);
  doc.take(change(ben, () => run(ben, 'a').insert(3, ' and')), ben);
  assert.equal(doc.shown(), 'heading#a(one and more two) | paragraph#b(c end)');
  assert.equal(own().length, 1, 'a new one');
  assert.notEqual(own()[0], first);
});

test('looking at an update changes nothing', () => {
  const doc = open([p('a', 'one two'), p('b', 'end')]);
  const [ana, ben] = doc.docs;
  doc.take(replace(ana, 'a', 'heading'), ana);
  doc.take(change(ana, () => run(ana, 'b').delete(0, 1)), ana);
  const kept = () => inspect(Object.entries(doc.blocks).filter(([key]) => key !== 'doc' && key !== 'fragment'), { depth: Infinity, maxArrayLength: Infinity });
  const before = kept();
  assert.match(before, /one two/);
  for (let i = 0; i < 5; i += 1) doc.blocks.before(Y.decodeUpdate(replace(ben, 'a', i % 2 ? 'paragraph' : 'codeBlock')), { user: 'u1', whole: false, seen: null });
  assert.equal(kept(), before);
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
  assert.ok(took < 3_000, `took ${Math.round(took)} ms`);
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

/** How long the server takes for `update`, and how long Yjs alone does. */
function timed(doc: ReturnType<typeof open>, plain: Y.Doc, update: Uint8Array, page: Y.Doc): { with: number; without: number } {
  const start = performance.now();
  Y.applyUpdate(plain, update);
  Y.decodeUpdate(update);
  const middle = performance.now();
  doc.take(update, page);
  return { with: performance.now() - middle, without: middle - start };
}

test('large updates of small pieces cost a few times what Yjs takes for them', () => {
  const many = Array.from({ length: 4_000 }, (_, i) => p(`p${i}`, `text ${i}`));
  const all = (d: Y.Doc, name: string, id: string) => change(d, () => {
    const fragment = d.getXmlFragment('default');
    fragment.delete(0, fragment.length);
    fragment.insert(0, many.map((_, i) => {
      const made = new Y.XmlElement(name);
      made.setAttribute('id', `${id}${i}`);
      made.insert(0, [new Y.XmlText(`text ${i}`)]);
      return made;
    }));
  });
  const doc = open(many, 3);
  const plain = new Y.Doc();
  Y.applyUpdate(plain, Y.encodeStateAsUpdate(doc.server));
  const [ana, ben, cy] = doc.docs;
  /** Thousands of letters, each typed on a page of its own behind the one before. */
  const chain: Uint8Array[] = [];
  for (let i = 0; i < 2_000; i += 1) {
    cy.clientID = 1_000 + i;
    chain.push(change(cy, () => run(cy, 'p7').insert(2 + i, 'x')));
  }
  const updates: Array<[string, Uint8Array, Y.Doc]> = [
    ['every block replaced', all(ana, 'heading', 'p'), ana], ['every block replaced by somebody else at once', all(ben, 'codeBlock', 'p'), ben],
    ['a chain of letters for a replaced block', Y.mergeUpdates(chain), cy],
  ];
  for (const [what, update, page] of updates) {
    const took = timed(doc, plain, update, page);
    assert.ok(took.with < 100 + 15 * took.without, `${what}: ${Math.round(took.with)} ms, ${Math.round(took.without)} ms without`);
  }
  Y.applyUpdate(ana, Y.encodeStateAsUpdate(doc.server));
  const took = timed(doc, plain, all(ana, 'paragraph', 'q'), ana);
  assert.ok(took.with < 100 + 15 * took.without, `every block deleted and others added: ${Math.round(took.with)} ms`);
  // A letter in a block that nobody replaced, afterwards.
  Y.applyUpdate(ana, Y.encodeStateAsUpdate(doc.server));
  const letters = Array.from({ length: 300 }, () => change(ana, () => run(ana, 'q9').insert(0, 'x')));
  const started = performance.now();
  for (const letter of letters) doc.take(letter, ana);
  assert.ok((performance.now() - started) / letters.length < 3, 'a letter is quick');
});

test('everything that is kept is counted and dropped at the limit', () => {
  const doc = open([p('a', 'x'), p('b', 'end')]);
  const [ana] = doc.docs;
  // Letters of thousands of pages, each deleted again.
  for (let i = 0; i < 2_500; i += 1) {
    ana.clientID = 10 + i;
    doc.take(change(ana, () => run(ana, 'b').insert(0, 'k')), ana, { user: `u${i % 7}` });
    doc.take(change(ana, () => run(ana, 'b').delete(0, 1)), ana);
  }
  assert.ok(doc.blocks.bytes > 100_000 && doc.blocks.bytes <= REMEMBERED_BYTES / 2, `keeps ${doc.blocks.bytes} bytes`);
});

test('what comes for a block that was replaced is counted too, with its attributes', () => {
  const doc = open([list('l', p('a', 'one')), p('b', 'end')]);
  const [ana, ben] = doc.docs;
  doc.take(change(ana, () => {
    const made = new Y.XmlElement('taskList');
    made.setAttribute('id', 'l');
    const item = new Y.XmlElement('taskItem');
    item.insert(0, [found(ana, 'a').clone()]);
    made.insert(0, [item]);
    ana.getXmlFragment('default').delete(0, 1);
    ana.getXmlFragment('default').insert(0, [made]);
  }), ana);
  let isDropped = false;
  for (let i = 0; i < 8 && !isDropped; i += 1) {
    const before = doc.blocks.bytes;
    doc.take(change(ben, () => {
      const item = new Y.XmlElement('listItem');
      const inner = new Y.XmlElement('paragraph');
      inner.setAttribute('id', `n${i}`);
      inner.setAttribute('textAlign', 'x'.repeat(300_000));
      item.insert(0, [inner]);
      found(ben, 'l').insert(1, [item]);
    }), ben);
    isDropped = doc.blocks.bytes < before;
    assert.ok(isDropped || doc.blocks.bytes >= before + 600_000, `${before} and then ${doc.blocks.bytes}`);
    assert.ok(doc.blocks.bytes <= REMEMBERED_BYTES);
  }
  assert.ok(isDropped, 'dropped at the limit');
});

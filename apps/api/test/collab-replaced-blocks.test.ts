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
import test, { type TestContext } from 'node:test';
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
  const docs = Array.from({ length: pages }, (_, i) => {
    const d = new Y.Doc();
    d.clientID = 2 ** 30 + i;
    Y.applyUpdate(d, start);
    return d;
  });
  /** The server takes `update` of page `page`. */
  const take = (update: Uint8Array, page: Y.Doc, sender: Partial<Sender> = {}, allow?: (bytes: number) => boolean): Repair | null => {
    const frame = blocks.before(Y.decodeUpdate(update), { user: `u${docs.indexOf(page)}`, whole: false, ...sender });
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

test('two replacements of one block both stay, and text that moved is where its page has it, once', () => {
  const doc = open([p('a', 'one two')], 3);
  const [ana, ben, cy] = doc.docs;
  const typed = change(ben, () => run(ben, 'a').insert(3, ' B'));
  const late = change(cy, () => run(cy, 'a').insert(0, 'C '));
  const heading = replace(ana, 'a', 'heading');
  doc.take(heading, ana);
  doc.take(typed, ben);
  assert.equal(doc.shown(), 'heading#a(one B two)');
  doc.take(replace(ben, 'a', 'codeBlock'), ben);
  assert.equal(doc.shown(), 'heading#a(one two) | codeBlock#a(one B two)');
  doc.take(late, cy);
  assert.equal(doc.shown(), 'heading#a(C one two) | codeBlock#a(one B two)');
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
  const frame = blocks.before(Y.decodeUpdate(typed), { user: 'u1', whole: false });
  Y.applyUpdate(loaded, typed);
  assert.equal(blocks.after(frame, 'keep'), null);
  assert.equal(shown(yDocToJson(loaded)), 'heading#a(one two) | paragraph#b(end)');
});

test('a block cut in two by one change, the first part of another kind, keeps the rest behind it', () => {
  const doc = open([p('z', 'end'), p('a', 'abc')]);
  const [ana, ben] = doc.docs;
  const added = change(ben, () => run(ben, 'a').insert(3, 'c'));
  doc.take(added, ben);
  Y.applyUpdate(ana, added);
  doc.take(change(ana, () => {
    const old = found(ana, 'a');
    const made = new Y.XmlElement('heading');
    made.setAttribute('id', 'a');
    made.insert(0, [new Y.XmlText('ab')]);
    old.setAttribute('id', 'n');
    run(ana, 'n').delete(0, 2);
    ana.getXmlFragment('default').insert(1, [made]);
  }), ana);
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

test('a block taken out of a copy with the same ids, to where the block had been before, stays taken out', () => {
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

/** A mention of `id`, or a line break. */
const tagOf = (id: string) => { const tag = new Y.XmlElement('nativeMention'); tag.setAttribute('kind', 'person'); tag.setAttribute('id', id); return tag; };
const lettersOf = (d: Y.Doc) => new Set((JSON.stringify(yDocToJson(d)).match(/[\u4e00-\u9fff]|"u-\d+"/g) ?? []));

/** Takes `last` of `page` with an error at the first, second, … write of the repair, until there is none any more. */
function failing(t: TestContext, prepare: () => { doc: ReturnType<typeof open>; last: Uint8Array; page: Y.Doc; deleted?: string }): number {
  for (let at = 1; ; at += 1) {
    const { doc, last, page, deleted = '' } = prepare();
    const plain = new Y.Doc();
    Y.applyUpdate(plain, Y.encodeStateAsUpdate(doc.server));
    const before = lettersOf(plain);
    Y.applyUpdate(plain, last);
    const stays = [...lettersOf(plain)].filter((letter) => !deleted.includes(letter));
    let calls = 0;
    let isAfter = false;
    const after = doc.blocks.after.bind(doc.blocks);
    doc.blocks.after = (...args) => { isAfter = true; try { return after(...args); } finally { isAfter = false; } };
    for (const [type, name] of [[Y.XmlText, 'insert'], [Y.XmlText, 'applyDelta'], [Y.XmlText, 'delete'], [Y.XmlFragment, 'insert'], [Y.XmlFragment, 'delete']] as const) {
      const real = (type.prototype as unknown as Record<string, (...args: unknown[]) => unknown>)[name]!;
      t.mock.method(type.prototype as unknown as Record<string, (...args: unknown[]) => unknown>, name, function (this: unknown, ...args: unknown[]) {
        if (isAfter && (calls += 1) === at) throw new Error('broken');
        return real.apply(this, args);
      });
    }
    const repair = doc.take(last, page);
    t.mock.restoreAll();
    const now = lettersOf(doc.server);
    assert.deepEqual(stays.filter((letter) => !now.has(letter)), [], `an error at write ${at} (${before.size} letters before)`);
    if (calls < at) return at - 1;
    assert.equal(calls, at, 'nothing is written after an error');
    assert.ok(repair!.error instanceof Error);
    assert.ok(doc.blocks.bytes < 3_000, 'the memory starts afresh');
    // And the document goes on.
    Y.applyUpdate(page, Y.encodeStateAsUpdate(doc.server));
    doc.take(change(page, () => page.getXmlFragment('default').push([found(page, 'z').clone()])), page);
  }
}

test('after an error at any write, what the document had is still there, and nothing more is written', (t) => {
  // Two people replace a block, with text that others typed in either.
  failing(t, () => {
    const doc = open([p('a', '一二'), p('z', 'end')], 3);
    const [ana, ben, cy] = doc.docs;
    doc.take(change(cy, () => run(cy, 'a').insert(0, '三')), cy);
    doc.take(replace(ana, 'a', 'heading'), ana);
    Y.applyUpdate(ana, Y.encodeStateAsUpdate(doc.server));
    doc.take(change(ana, () => { run(ana, 'a').insert(1, '四', { bold: {} }); run(ana, 'a').insert(0, '五'); }), ana);
    return { doc, last: replace(ben, 'a', 'codeBlock'), page: ben };
  });
  // Late text, mentions in the middle of a text, a deletion and a new item, for a list that became another one.
  const writes = failing(t, () => {
    const doc = open([list('l', p('a', '一二三四五六'), p('b', '七八九')), p('z', 'end')], 3);
    const [ana, ben] = doc.docs;
    const last = change(ben, () => {
      const el = found(ben, 'a');
      const old = run(ben, 'a');
      old.delete(4, 1);
      old.delete(2, 3);
      old.insert(2, '十', { bold: {} });
      el.insert(1, [tagOf('u-1'), new Y.XmlText('四六')]);
      (el.get(2) as Y.XmlText).insert(1, '百');
      el.insert(2, [new Y.XmlText('千'), tagOf('u-2')]);
      const item = new Y.XmlElement('listItem');
      const inner = new Y.XmlElement('paragraph');
      inner.setAttribute('id', 'n');
      inner.insert(0, [new Y.XmlText('万'), tagOf('u-3'), new Y.XmlText('丈')]);
      item.insert(0, [inner]);
      found(ben, 'l').insert(1, [item]);
    });
    doc.take(change(ana, () => {
      const made = new Y.XmlElement('orderedList');
      made.setAttribute('id', 'l');
      made.insert(0, found(ana, 'l').toArray().map((one) => (one as Y.XmlElement).clone()));
      ana.getXmlFragment('default').delete(0, 1);
      ana.getXmlFragment('default').insert(0, [made]);
    }), ana);
    return { doc, last, page: ben, deleted: '三四五六' };
  });
  assert.ok(writes >= 8, `${writes} writes`);
  // A mention that goes into the middle of a text, whose end goes behind it.
  failing(t, () => {
    const doc = open([p('a', '七'), p('z', 'end')], 3);
    const [ana, ben] = doc.docs;
    const last = change(ben, () => {
      run(ben, 'a').delete(0, 1);
      run(ben, 'a').insert(0, '一二', { italic: {} });
      found(ben, 'a').insert(1, [tagOf('u-1')]);
    });
    doc.take(replace(ana, 'a', 'heading'), ana);
    doc.take(change(ana, () => run(ana, 'a').insert(1, '三四', { bold: {} })), ana);
    return { doc, last, page: ben, deleted: '七' };
  });
});

test('a text of hundreds of pieces and line breaks moves whole', () => {
  const doc = open([p('a', 'end'), p('z', 'end')]);
  const [ana, ben] = doc.docs;
  const typed = change(ben, () => {
    const content: Array<Y.XmlText | Y.XmlElement> = [];
    for (let i = 0; i < 400; i += 1) {
      content.push(new Y.XmlText(`<${i}>`));
      if (i < 350) content.push(new Y.XmlElement('hardBreak'));
    }
    found(ben, 'a').insert(0, content);
  });
  doc.take(replace(ana, 'a', 'heading'), ana);
  Y.applyUpdate(ana, Y.encodeStateAsUpdate(doc.server));
  // Each letter of the heading is a piece of its own.
  doc.take(change(ana, () => { for (let i = 0; i < 900; i += 1) run(ana, 'a').insert(0, 'x', i % 2 ? { bold: {} } : {}); }), ana);
  const started = performance.now();
  const repair = doc.take(typed, ben);
  assert.ok(performance.now() - started < 3_000);
  assert.equal(repair?.error, null);
  const shownNow = doc.shown();
  for (let i = 0; i < 400; i += 1) assert.equal(shownNow.split(`<${i}>`).length, 2, `piece ${i}`);
  assert.equal(shownNow.split('↵').length - 1, 350);
});

test('the bound that is asked for covers what is written', () => {
  const marks = { bold: {}, italic: {}, link: { href: `https://example.com/${'x'.repeat(300)}` } };
  for (const isLast of [false, true]) {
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
    const [first, last] = isLast ? [typed, made] : [replace(ana, 'a', 'heading'), typed];
    doc.take(first, isLast ? cy : ana);
    let bound = 0;
    let size = 0;
    const count = (update: Uint8Array, origin: unknown) => { if (origin === 'keep') size = update.byteLength; };
    doc.server.on('update', count);
    assert.ok(doc.take(last, isLast ? ben : cy, {}, (bytes) => { bound = bytes; return true; }));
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
  for (let i = 0; i < 5; i += 1) doc.blocks.before(Y.decodeUpdate(replace(ben, 'a', i % 2 ? 'paragraph' : 'codeBlock')), { user: 'u1', whole: false });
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

/** An update that only deletes `ranges`, as [client, clock, len]. */
function deleting(ranges: Array<[number, number, number]>): Uint8Array {
  const bytes: number[] = [];
  const write = (value: number) => { let left = value; while (left > 127) { bytes.push(128 | (left % 128)); left = Math.floor(left / 128); } bytes.push(left); };
  const clients = new Map<number, Array<[number, number]>>();
  for (const [client, clock, len] of ranges) clients.set(client, [...(clients.get(client) ?? []), [clock, len]]);
  write(0);
  write(clients.size);
  for (const [client, list] of clients) {
    write(client);
    write(list.length);
    for (const [clock, len] of list) { write(clock); write(len); }
  }
  return Uint8Array.from(bytes);
}

test('ranges of a delete set that repeat or overlap cost and keep what joined ones do', () => {
  const pieces = () => open([p('a', 'end'), p('b', 'end')]);
  const kept = new Set<number>();
  for (const isRepeated of [false, true]) {
    const doc = pieces();
    const [ana] = doc.docs;
    for (let i = 0; i < 5_000; i += 1) run(ana, 'a').insert(0, 'k', i % 2 ? { bold: {} } : {});
    doc.take(Y.encodeStateAsUpdate(ana), ana);
    const [client, len] = [ana.clientID, Y.getState(ana.store, ana.clientID)];
    const one: [number, number, number] = [client, 0, len];
    // Whole, in halves that overlap, empty, and one by one.
    const update = deleting(isRepeated ? Array.from({ length: 20_000 }, (_, i): [number, number, number] => (i % 4 === 0 ? one : i % 4 === 1 ? [client, 0, Math.ceil(len * 0.7)] : i % 4 === 2 ? [client, Math.floor(len / 2), len - Math.floor(len / 2)] : [client, i % len, 0])) : [one]);
    const plain = new Y.Doc();
    Y.applyUpdate(plain, Y.encodeStateAsUpdate(doc.server));
    const took = timed(doc, plain, update, ana);
    assert.ok(took.with < 300 + 3 * took.without, `${Math.round(took.with)} ms, ${Math.round(took.without)} ms without`);
    assert.equal(doc.shown(), 'paragraph#a(end) | paragraph#b(end)');
    kept.add(doc.blocks.bytes);
  }
  assert.equal(kept.size, 1, 'the same memory');
});

test('text and mentions that Yjs held back are credited to who sent them when somebody else\'s update lets them in', () => {
  const doc = open([p('a', 'one two')], 3);
  const [ana, ben, cy] = doc.docs;
  // Cy types behind Ben's letter, which the server doesn't have yet.
  const first = change(ben, () => run(ben, 'a').insert(3, 'B'));
  Y.applyUpdate(cy, first);
  const second = change(cy, () => { run(cy, 'a').insert(4, 'C'); found(cy, 'a').insert(1, [tagOf('u-1')]); });
  doc.take(replace(ana, 'a', 'heading'), ana);
  doc.take(second, cy);
  const repair = doc.take(first, ben)!;
  assert.equal(doc.shown(), 'heading#a(oneBC two@u-1)');
  assert.deepEqual(repair.texts.map((one) => one.user).sort(), ['u1', 'u2', 'u2']);
  assert.deepEqual(repair.mentions.map((one) => one.user), ['u2']);
});

/** Ana and Ben with one document, each change known to both at once. */
function together(content: JSONContent[]) {
  const doc = open(content);
  const [ana, ben] = doc.docs;
  return { ...doc, ana, ben, step(update: Uint8Array, from: Y.Doc) {
    doc.take(update, from);
    for (const page of [ana, ben]) Y.applyUpdate(page, Y.encodeStateAsUpdate(doc.server), 'server');
  } };
}
const moveTo = (d: Y.Doc, id: string, index: number, first: () => void = () => {}) => change(d, () => {
  first();
  const fragment = d.getXmlFragment('default');
  const old = found(d, id);
  const made = old.clone();
  fragment.delete(fragment.toArray().indexOf(old), 1);
  fragment.insert(index, [made]);
});

test('a block moved back to where it was: what was deleted in the same change stays deleted', () => {
  const { step, ana, ben, shown: now } = together([p('a', 'plan'), p('b', 'end'), p('c', 'more')]);
  step(moveTo(ana, 'a', 1), ana);
  step(change(ben, () => run(ben, 'a').insert(4, ' - confidential')), ben);
  step(moveTo(ana, 'a', 0, () => run(ana, 'a').delete(4, 15)), ana);
  assert.equal(now(), 'paragraph#a(plan) | paragraph#b(end) | paragraph#c(more)');
});

test('an undo is a replacement like any other: what its page had seen is as Yjs leaves it, and what it had not seen moves', () => {
  for (const isSeen of [true, false]) {
    const doc = open([p('a', 'Hello world'), p('b', 'end')]);
    const [ana, ben] = doc.docs;
    const plain = new Y.Doc();
    Y.applyUpdate(plain, Y.encodeStateAsUpdate(doc.server));
    const take = (update: Uint8Array, from: Y.Doc) => { doc.take(update, from); Y.applyUpdate(plain, update); };
    const undo = new Y.UndoManager(ana.getXmlFragment('default'), { captureTimeout: 0 });
    const first = replace(ana, 'a', 'heading');
    take(first, ana);
    Y.applyUpdate(ben, first);
    const typed = change(ben, () => { run(ben, 'a').delete(5, 6); run(ben, 'a').insert(5, ' everyone'); });
    take(typed, ben);
    if (isSeen) Y.applyUpdate(ana, typed, 'server');
    let sent: Uint8Array | null = null;
    ana.on('update', (update: Uint8Array) => { sent = update; });
    undo.undo();
    take(sent!, ana);
    assert.equal(shown(yDocToJson(plain)), 'paragraph#a(Hello world) | paragraph#b(end)');
    assert.equal(doc.shown(), isSeen ? 'paragraph#a(Hello world) | paragraph#b(end)' : 'paragraph#a(Hello everyone) | paragraph#b(end)');
  }
});

test('an item that is indented and back has the words that were typed again in between', () => {
  const { step, ana, ben, shown: now } = together([list('l', p('a', 'One'), p('b', 'Hello world')), p('z', 'end')]);
  const itemOf = (block: Y.XmlElement) => {
    const item = new Y.XmlElement('listItem');
    item.insert(0, [block.clone()]);
    return item;
  };
  step(change(ana, () => {
    const items = found(ana, 'l');
    const nested = new Y.XmlElement('bulletList');
    nested.setAttribute('id', 'n');
    nested.insert(0, [itemOf(found(ana, 'b'))]);
    items.delete(1, 1);
    (items.get(0) as Y.XmlElement).insert(1, [nested]);
  }), ana);
  step(change(ben, () => run(ben, 'b').delete(5, 6)), ben);
  step(change(ana, () => run(ana, 'b').insert(5, ' world')), ana);
  step(change(ana, () => {
    const items = found(ana, 'l');
    const back = itemOf(found(ana, 'b'));
    (items.get(0) as Y.XmlElement).delete(1, 1);
    items.insert(1, [back]);
  }), ana);
  assert.equal(now(), 'bulletList#l(listItem(paragraph#a(One)), listItem(paragraph#b(Hello world))) | paragraph#z(end)');
});

test('a text that was written anew gives what moves a place, and loses nothing to what others delete in the old one', () => {
  const doc = open([p('a', 'the cat sat'), p('b', 'end')]);
  const [ana, ben] = doc.docs;
  const gone = change(ben, () => run(ben, 'a').delete(0, 7));
  const typed = change(ben, () => run(ben, 'a').insert(4, ' down'));
  doc.take(change(ana, () => {
    const made = new Y.XmlElement('heading');
    made.setAttribute('id', 'a');
    made.insert(0, [new Y.XmlText('the big cat sat')]);
    ana.getXmlFragment('default').delete(0, 1);
    ana.getXmlFragment('default').insert(0, [made]);
  }), ana);
  doc.take(gone, ben);
  assert.equal(doc.shown(), 'heading#a(the big cat sat) | paragraph#b(end)');
  doc.take(typed, ben);
  assert.equal(doc.shown(), 'heading#a(the big cat sat down) | paragraph#b(end)');
});

test('a deletion reaches the replacement when it comes with changes the server has', () => {
  const doc = open([p('a', 'one two'), p('b', 'end')]);
  const [ana, ben] = doc.docs;
  const first = change(ben, () => run(ben, 'a').insert(3, ' more'));
  const second = change(ben, () => run(ben, 'a').delete(8, 4));
  doc.take(first, ben);
  doc.take(replace(ana, 'a', 'heading'), ana);
  assert.equal(doc.shown(), 'heading#a(one more two) | paragraph#b(end)');
  const both = Y.mergeUpdates([first, second]);
  doc.take(both, ben);
  assert.equal(doc.shown(), 'heading#a(one more) | paragraph#b(end)');
  // Known as a whole: nothing changes, whatever was typed since.
  Y.applyUpdate(ana, Y.encodeStateAsUpdate(doc.server));
  doc.take(change(ana, () => run(ana, 'a').insert(8, ' two')), ana);
  assert.equal(doc.take(both, ben), null);
  assert.equal(doc.shown(), 'heading#a(one more two) | paragraph#b(end)');
});

test('text for a replaced block arrives when the same update deletes another replaced block', () => {
  const doc = open([p('a', 'Alpha'), p('b', 'Bravo'), p('c', 'Charlie')]);
  const [ana, ben] = doc.docs;
  const late = change(ben, () => {
    ben.getXmlFragment('default').delete(0, 1);
    run(ben, 'b').insert(5, ' IMPORTANT');
  });
  doc.take(replace(ana, 'a', 'heading'), ana);
  doc.take(replace(ana, 'b', 'heading'), ana);
  doc.take(late, ben);
  assert.equal(doc.shown(), 'heading#a(Alpha) | heading#b(Bravo IMPORTANT) | paragraph#c(Charlie)');
});

test('a replaced block that its page joined to another replaced one is there once, with what else was typed', () => {
  const doc = open([p('a', 'Alpha'), p('b', 'Bravo'), p('c', 'Charlie')]);
  const [ana, ben] = doc.docs;
  const late = change(ben, () => {
    ben.getXmlFragment('default').delete(1, 1);
    run(ben, 'a').insert(5, 'Bravo');
    run(ben, 'a').insert(0, 'My ');
  });
  doc.take(replace(ana, 'a', 'heading'), ana);
  doc.take(replace(ana, 'b', 'heading'), ana);
  doc.take(late, ben);
  assert.equal(doc.shown(), 'heading#a(My Alpha) | heading#b(Bravo) | paragraph#c(Charlie)');
});

test('a new item stays when words were deleted from the one before it and somebody changed that item with the list', () => {
  const doc = open([list('l', p('a', 'Hello world'), p('b', 'two')), p('z', 'end')]);
  const [ana, ben] = doc.docs;
  doc.take(change(ben, () => {
    run(ben, 'a').delete(5, 6);
    const item = new Y.XmlElement('listItem');
    const inner = new Y.XmlElement('paragraph');
    inner.setAttribute('id', 'n');
    inner.insert(0, [new Y.XmlText('Important!')]);
    item.insert(0, [inner]);
    found(ben, 'l').insert(1, [item]);
  }), ben);
  doc.take(change(ana, () => {
    const made = new Y.XmlElement('orderedList');
    made.setAttribute('id', 'l');
    made.insert(0, found(ana, 'l').toArray().map((one) => (one as Y.XmlElement).clone()));
    ana.getXmlFragment('default').delete(0, 1);
    ana.getXmlFragment('default').insert(0, [made]);
    run(ana, 'a').insert(11, '!');
  }), ana);
  assert.match(doc.shown(), /^orderedList#l\(listItem\(paragraph#a\(Hello.*!\)\), listItem\(paragraph#n\(Important!\)\), listItem\(paragraph#b\(two\)\)\)/);
});

test('mentions that arrive for a replaced block are forgotten with it, and nothing is kept without an author', () => {
  const doc = open([p('a', 'one'), p('b', 'end')]);
  const [ana, ben] = doc.docs;
  const late = change(ben, () => { for (let i = 0; i < 50; i += 1) found(ben, 'a').insert(0, [tagOf(`u-${i}`), new Y.XmlElement('hardBreak')]); });
  doc.take(replace(ana, 'a', 'heading'), ana);
  doc.take(late, ben);
  const kept = doc.blocks as unknown as { blocks: Map<string, unknown>; roots: Map<unknown, number>; forget(roots: unknown[]): void; authors: Map<number, unknown[]>; noteAuthor(client: number, clock: number, len: number, author: null): void };
  kept.forget([...kept.roots.keys()]);
  assert.deepEqual([kept.blocks.size, kept.roots.size], [0, 0]);
  const { size } = kept.authors;
  kept.noteAuthor(7, 0, 3, null);
  assert.equal(kept.authors.size, size);
});

test('what is kept has a bound when every update uses the client id of moved text, or is held back', () => {
  const doc = open([p('a', 'one'), p('b', 'end')], 3);
  const [ana, ben, cy] = doc.docs;
  const known = new Set(doc.server.store.clients.keys());
  doc.take(replace(ana, 'a', 'heading'), ana);
  for (let i = 0; i < 1_500; i += 1) {
    doc.take(change(ben, () => run(ben, 'a').insert(0, 'k')), ben);
    if (i > 300) continue;
    const own = [...doc.server.store.clients.keys()].find((client) => !known.has(client) && ![ana, ben, cy].some((page) => page.clientID === client))!;
    known.add(own);
    Y.applyUpdate(cy, Y.encodeStateAsUpdate(doc.server));
    cy.clientID = own;
    doc.take(change(cy, () => run(cy, 'b').insert(0, 'c')), cy);
  }
  for (const [key, value] of Object.entries(doc.blocks)) if (value instanceof Set) assert.ok(value.size <= 100, `${key} has ${value.size}`);
  const alone = new Y.Doc();
  alone.getText('x').insert(0, 'x');
  const before = doc.blocks.bytes;
  for (let i = 0; i < 1_200; i += 1) {
    alone.clientID = 5_000 + i;
    const first = change(alone, () => alone.getText('x').insert(0, 'x'));
    assert.ok(first);
    doc.take(change(alone, () => alone.getText('x').insert(0, 'y')), ben);
  }
  const { heldBack } = doc.blocks as unknown as { heldBack: Map<number, string> };
  assert.ok(heldBack.size > 0 && heldBack.size <= 1_000);
  assert.ok(doc.blocks.bytes >= before + heldBack.size * 50, 'and is counted');
});

test('elements outside the document\'s own content are never looked at', () => {
  const doc = open([p('a', 'one two'), p('b', 'end')]);
  const [ana, ben] = doc.docs;
  doc.take(change(ben, () => run(ben, 'a').insert(3, ' more')), ben);
  // The block goes, and one with its id comes in another part of the Yjs document.
  doc.take(change(ana, () => {
    const made = new Y.XmlElement('heading');
    made.setAttribute('id', 'a');
    made.insert(0, [new Y.XmlText('one two')]);
    ana.getXmlFragment('default').delete(0, 1);
    ana.getXmlFragment('other').insert(0, [made]);
  }), ana);
  assert.equal(((doc.server.getXmlFragment('other').get(0) as Y.XmlElement).get(0) as Y.XmlText).toString(), 'one two');
  assert.equal(doc.shown(), 'paragraph#b(end)');
});

test('a mention that became text in a code block goes as a whole, and text typed before it stands before it', () => {
  for (const at of ['start', 'middle']) {
    const doc = open([p('a', 'one'), p('b', 'end')]);
    const [ana, ben] = doc.docs;
    const tag = change(ben, () => found(ben, 'a').insert(at === 'start' ? 0 : 1, [tagOf('u-1')]));
    const typed = change(ben, () => found(ben, 'a').insert(at === 'start' ? 0 : 1, [new Y.XmlText('X')]));
    const gone = change(ben, () => found(ben, 'a').delete(at === 'start' ? 1 : 2, 1));
    doc.take(replace(ana, 'a', 'codeBlock'), ana);
    doc.take(tag, ben);
    doc.take(typed, ben);
    const name = '[[deft:person:u-1]]';
    assert.equal(doc.shown(), `codeBlock#a(${at === 'start' ? `X${name}one` : `oneX${name}`}) | paragraph#b(end)`);
    doc.take(gone, ben);
    assert.equal(doc.shown(), `codeBlock#a(${at === 'start' ? 'Xone' : 'oneX'}) | paragraph#b(end)`);
  }
});

test('an empty item put before one of a replaced list, whose element the editor uses for it, takes no text away', () => {
  const doc = open([list('l', p('a', 'one'), p('b', 'two')), p('z', 'end')]);
  const [ana, ben] = doc.docs;
  doc.take(change(ana, () => {
    const made = found(ana, 'l').clone();
    ana.getXmlFragment('default').delete(0, 1);
    ana.getXmlFragment('default').push([made]);
  }), ana);
  doc.take(change(ben, () => {
    const old = found(ben, 'a');
    const item = new Y.XmlElement('listItem');
    item.insert(0, [old.clone()]);
    old.setAttribute('id', 'n');
    old.delete(0, 1);
    found(ben, 'l').insert(1, [item]);
  }), ben);
  assert.match(doc.shown(), /paragraph#a\(one\)/);
  assert.equal(doc.shown().split('one').length, 2);
});

test('what somebody deleted in a block stays deleted when somebody who didn\'t know joins it to the one before', () => {
  const doc = open([p('a', 'Alpha '), p('b', 'one two three'), p('z', 'end')]);
  const [ana, ben] = doc.docs;
  const late = change(ben, () => run(ben, 'b').insert(13, ' four'));
  doc.take(change(ben, () => run(ben, 'b').delete(3, 4)), ben);
  doc.take(change(ana, () => {
    ana.getXmlFragment('default').delete(1, 1);
    run(ana, 'a').insert(6, 'one two three');
  }), ana);
  doc.take(late, ben);
  assert.equal(doc.shown(), 'paragraph#a(Alpha one three four) | paragraph#z(end)');
});

/** `update` of one page that deletes nothing, with all it brings twice. */
function twice(update: Uint8Array): Uint8Array {
  assert.deepEqual([update[0], update.at(-1)], [1, 0]);
  const all = update.slice(1, -1);
  return Uint8Array.from([2, ...all, ...all, 0]);
}

test('what an update brings twice is there once', () => {
  const doc = open([p('a', 'one two'), p('b', 'end')]);
  const [ana, ben] = doc.docs;
  const typed = [change(ben, () => run(ben, 'a').insert(3, ' more')), change(ben, () => run(ben, 'a').insert(8, ' and more'))];
  doc.take(replace(ana, 'a', 'heading'), ana);
  doc.take(twice(typed[0]!), ben);
  assert.equal(doc.shown(), 'heading#a(one more two) | paragraph#b(end)');
  // Now partly known.
  doc.take(twice(Y.mergeUpdates(typed)), ben);
  assert.equal(doc.shown(), 'heading#a(one more and more two) | paragraph#b(end)');
});

test('a block inside a text, which no editor makes, is not kept', () => {
  const doc = open([p('a', 'one'), p('b', 'end')]);
  const [ana, ben] = doc.docs;
  const put = (letter: string) => {
    const inner = new Y.XmlElement('blockquote');
    inner.setAttribute('id', letter.repeat(100_000));
    inner.insert(0, [new Y.XmlText(letter.repeat(100_000))]);
    found(ben, 'a').insert(1, [inner]);
  };
  doc.take(change(ben, () => put('X')), ben);
  Y.applyUpdate(ana, Y.encodeStateAsUpdate(doc.server));
  doc.take(replace(ana, 'a', 'heading'), ana);
  doc.take(change(ben, () => { put('Z'); run(ben, 'a').insert(3, ' more'); }), ben);
  const kept = inspect(Object.entries(doc.blocks).filter(([key]) => key !== 'doc' && key !== 'fragment'), { depth: Infinity, maxArrayLength: Infinity, maxStringLength: Infinity });
  assert.ok(kept.includes('one'));
  assert.ok(!/XXXX|ZZZZ/.test(kept), 'nothing of it');
  assert.ok(doc.blocks.bytes < 20_000, `${doc.blocks.bytes} bytes`);
  assert.match(doc.shown(), /^heading#a\(one more/);
});

test('a replaced block with bold words that its page joined to another replaced one is there once', () => {
  const doc = open([p('a', 'Alpha '), p('b', 'one ', text('two', { type: 'bold' }), ' three'), p('c', 'Charlie')]);
  const [ana, ben] = doc.docs;
  const late = change(ben, () => {
    ben.getXmlFragment('default').delete(1, 1);
    const to = run(ben, 'a');
    to.insert(6, 'one ', {});
    to.insert(10, 'two', { bold: {} });
    to.insert(13, ' three', { bold: null });
  });
  doc.take(replace(ana, 'a', 'heading'), ana);
  doc.take(replace(ana, 'b', 'heading'), ana);
  doc.take(late, ben);
  assert.equal(doc.shown(), 'heading#a(Alpha ) | heading#b(one *two* three) | paragraph#c(Charlie)');
});

// A document that another program wrote can hold values the editor never writes. It is read with plain values in
// their place, wherever it comes from, and what is stored stays as it is.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { JSONContent } from '@tiptap/core';
import { EditorState } from '@tiptap/pm/state';
import { tableEditing } from '@tiptap/pm/tables';
import * as Y from 'yjs';
import {
  applyJsonToYDoc, BUILT_IN_TEMPLATES, correctStrayContent, ensureBlockIds, getDocumentSchema, jsonToHtml, jsonToMarkdown, jsonToText, jsonToYDoc, markdownToJson, removeFileImageSources, templateJson, yDocToJson,
} from '../src/index';
import { normalizeJson } from '../src/convert';
import { plainBlock, plainValues } from '../src/plain-values';

type Spec = string | { type: string; attrs?: Record<string, unknown>; content?: Spec[] } | { text: string; marks: Record<string, object> };
function element(spec: Spec): Y.XmlElement | Y.XmlText {
  if (typeof spec === 'string' || 'text' in spec) {
    const text = new Y.XmlText();
    if (typeof spec === 'string') text.insert(0, spec);
    else text.insert(0, spec.text, spec.marks);
    return text;
  }
  const made = new Y.XmlElement(spec.type);
  for (const [name, value] of Object.entries(spec.attrs ?? {})) made.setAttribute(name, value as string);
  made.insert(0, (spec.content ?? []).map(element));
  return made;
}
function stored(...blocks: Spec[]): Y.Doc {
  const doc = new Y.Doc();
  doc.getXmlFragment('default').insert(0, blocks.map(element));
  return doc;
}
/** The same as JSON, as one that never was a live document. */
const asJson = (spec: Spec): JSONContent => (typeof spec === 'string' ? { type: 'text', text: spec }
  : 'text' in spec ? { type: 'text', text: spec.text, marks: Object.entries(spec.marks).map(([type, attrs]) => ({ type, attrs })) }
    : { type: spec.type, ...(spec.attrs && { attrs: spec.attrs }), ...(spec.content && { content: spec.content.map(asJson) }) });
const line = (text: string): Spec => ({ type: 'paragraph', content: [text] });
const cell = (attrs: Record<string, unknown>, text = 'x'): Spec => ({ type: 'tableCell', attrs, content: [line(text)] });
const row = (...cells: Spec[]): Spec => ({ type: 'tableRow', content: cells });
const table = (...rows: Spec[]): Spec => ({ type: 'table', content: rows });

const NOT_TEXT = [7, 0, true, {}, { a: 1 }, [], ['x']];
const NOT_WHOLE = ['', '7', 'x', -1, 0, 1.5, 1e9, true, {}, []];
/** What each value reads as when it can't be used. */
const CASES: Array<{ name: string; make: (value: unknown) => Spec; wrong: unknown[]; read: (doc: JSONContent) => unknown; plain: unknown }> = [
  { name: 'heading level', make: (level) => ({ type: 'heading', attrs: { level }, content: ['x'] }), wrong: [...NOT_WHOLE, 7], read: (doc) => doc.content![0]!.attrs!.level, plain: 1 },
  { name: 'callout emoji', make: (emoji) => ({ type: 'callout', attrs: { emoji }, content: [line('x')] }), wrong: NOT_TEXT, read: (doc) => doc.content![0]!.attrs!.emoji, plain: '💡' },
  { name: 'cell columns', make: (colspan) => table(row(cell({ colspan }))), wrong: [...NOT_WHOLE, 1001], read: (doc) => doc.content![0]!.content![0]!.content![0]!.attrs!.colspan, plain: 1 },
  { name: 'cell rows', make: (rowspan) => table(row(cell({ rowspan }))), wrong: [...NOT_WHOLE, 65_535], read: (doc) => doc.content![0]!.content![0]!.content![0]!.attrs!.rowspan, plain: 1 },
  { name: 'column width', make: (colwidth) => table(row(cell({ colwidth }))), wrong: ['x', 7, {}, ['x'], [-1], [1e9], [100, 100], []], read: (doc) => doc.content![0]!.content![0]!.content![0]!.attrs!.colwidth, plain: null },
  { name: 'link address', make: (href) => ({ type: 'paragraph', content: [{ text: 'x', marks: { link: { href } } }] }), wrong: NOT_TEXT, read: (doc) => doc.content![0]!.content![0]!.marks![0]!.attrs!.href, plain: null },
];

for (const { name, make, wrong, read, plain } of CASES) {
  test(`${name}: a value that can't be used reads as a new one's, and stays as it is stored`, () => {
    for (const value of wrong) {
      const said = `${name} ${JSON.stringify(value)?.slice(0, 40)}`;
      const blocks: Spec[] = [line('Before'), { type: 'callout', content: [make(value)] }, make(value), line('After')];
      const doc = stored(...blocks);
      const before = Y.encodeStateAsUpdate(doc);
      const json = yDocToJson(doc);
      assert.deepEqual(read({ content: [json.content![2]!] }), plain, said);
      assert.deepEqual(read(json.content![1]!), plain, `${said}, inside another block`);
      // It can be written out in every form.
      for (const text of [jsonToMarkdown(json), jsonToHtml(json), jsonToText(json)]) assert.ok(text.includes('Before') && text.includes('After') && text.length < 2000, said);
      assert.deepEqual(Y.encodeStateAsUpdate(doc), before, `${said}: nothing is written`);
      assert.deepEqual(normalizeJson({ type: 'doc', content: blocks.map(asJson) }), json, `${said}, from JSON`);
      assert.equal(jsonToMarkdown({ type: 'doc', content: blocks.map(asJson) }), jsonToMarkdown(json), `${said}, from JSON to Markdown`);
    }
  });
}

test('Markdown of stored JSON with such values is written with plain ones, at any depth', () => {
  const wide = (colspan: unknown): JSONContent => ({ type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', attrs: { colspan }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] }] }] });
  const inside = (block: JSONContent): JSONContent => ({ type: 'callout', attrs: { emoji: '💡' }, content: [block] });
  assert.equal(
    jsonToMarkdown({ type: 'doc', content: [inside(wide(10_000_000)), { type: 'heading', attrs: { level: 10_000_000 }, content: [{ type: 'text', text: 'Title' }] }] }),
    jsonToMarkdown({ type: 'doc', content: [inside(wide(1)), { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Title' }] }] }),
  );
});

test('a table whose grid is far larger than what is in it has no merged cells, and at the last one cell in each row', () => {
  const schema = getDocumentSchema();
  const editor = EditorState.create({ schema, plugins: [tableEditing({ allowTableNodeSelection: false })] });
  const spans = (json: JSONContent) => json.content!.at(-1)!.content!.map((one) => one.content!.map(({ attrs }) => [attrs!.colspan, attrs!.rowspan]));
  const read = (...rows: Spec[]) => {
    const json = yDocToJson(stored(table(...rows)));
    // Stored JSON is written to Markdown the same way.
    assert.equal(jsonToMarkdown({ type: 'doc', content: [asJson(table(...rows))] }), jsonToMarkdown(json));
    assert.equal(jsonToText(json).match(/x/g)!.length, JSON.stringify(rows).match(/"x"/g)!.length, 'every word is there');
    // An editor makes the rows of a table equally long. It has little to add.
    const { doc } = editor.apply(editor.tr.replaceWith(0, editor.doc.content.size, schema.nodeFromJSON(json).content));
    let cells = 0;
    doc.descendants((node) => { if (node.type.name === 'tableCell') cells += 1; });
    const there = JSON.stringify(rows).match(/"tableCell"/g)!.length;
    assert.ok(cells <= there + Math.max(600, 10 * (rows.length + there)), `${cells} cells`);
    return spans(json);
  };
  const alone = (attrs: Record<string, unknown>) => row(cell(attrs));
  const times = (count: number, make: () => Spec) => Array.from({ length: count }, make);
  // As in Word: a line over all of 63 columns, again and again, above a row that has them.
  assert.deepEqual(read(...times(40, () => alone({ colspan: 63 })), row(...times(63, () => cell({})))), [...new Array(40).fill([[63, 1]]), new Array(63).fill([1, 1])]);
  assert.deepEqual(read(row(cell({ colspan: 60, rowspan: 2 }), cell({}), cell({})), row(cell({}), cell({}))), [[[60, 2], [1, 1], [1, 1]], [[1, 1], [1, 1]]]);
  // A name beside four blocks, each over 40 columns and ten rows.
  assert.equal(read(row(cell({}), ...times(4, () => cell({ colspan: 40, rowspan: 10 }))), ...times(9, () => alone({}))).flat().filter(([span]) => span === 40).length, 4);
  assert.deepEqual(read(row(cell({ rowspan: 65_534 }), cell({})), alone({})), [[[1, 65_534], [1, 1]], [[1, 1]]], 'it reaches no further than the table');
  assert.deepEqual(read(alone({ colspan: 1000 }), alone({ colspan: 1000 })), [[[1, 1]], [[1, 1]]], 'columns that no cell has');
  assert.deepEqual(read(alone({ colspan: 40 }), ...times(40, () => alone({}))), new Array(41).fill([[1, 1]]), 'places that no cell has');
  assert.deepEqual(read(row(...times(12, () => cell({}))), ...times(100, () => alone({}))), [new Array(12).fill([1, 1]), ...new Array(100).fill([[1, 1]])], 'headings above rows that nobody filled in');
  assert.deepEqual(read(row(cell({}), cell({ colspan: 30, rowspan: 2 })), alone({ colspan: 30 }), ...times(9, () => alone({ colspan: 60 }))).flat(2), new Array(24).fill(1), 'a cell that runs into another one');
  assert.deepEqual(read(row(cell({}), cell({ colspan: 3, rowspan: 2 })), alone({ colspan: 3 })), [[[1, 1], [3, 2]], [[3, 1]]], 'in a small one the editor puts it right');
  assert.deepEqual(read(row(cell({}), cell({ colspan: 3, rowspan: 2 })), alone({ colspan: 3, rowspan: 9000 })), [[[1, 1], [1, 1]], [[1, 1]]], 'and one that says it reaches far below the table');
  assert.deepEqual(read(row(...times(5, () => cell({}))), alone({}), alone({})), [new Array(5).fill([1, 1]), [[1, 1]], [[1, 1]]], 'a row may be shorter');
  assert.deepEqual(read(row(...times(300, () => cell({}))), ...times(300, () => alone({}))), new Array(600).fill([[1, 1]]));
  // What is no cell counts as one and stays as it is, in stored JSON.
  const odd = (colspan: unknown): JSONContent => ({ type: 'paragraph', attrs: { colspan }, content: [{ type: 'text', text: 'x' }] });
  const rows = [alone({ colspan: 1000, rowspan: 3 }), alone({ colspan: 1000 })].map(asJson);
  const block = plainBlock({ type: 'table', content: [{ type: 'tableRow', content: [odd('x')] }, ...rows, { type: 'tableRow', content: [odd('x')] }] });
  assert.deepEqual(block.content!.map((one) => one.content![0]!.attrs!.colspan), ['x', 1, 1, 'x']);
});

test('a table is written no longer than what it holds', () => {
  const doc = (...rows: Spec[]): JSONContent => ({ type: 'doc', content: [asJson(table(...rows))] });
  const times = (count: number, make: (at: number) => Spec) => Array.from({ length: count }, (_, at) => make(at));
  // A column's width is written where there is one.
  const cols = (attrs: Record<string, unknown>) => jsonToHtml(normalizeJson(doc(row(cell(attrs))))).match(/<col[ >]/g)?.length ?? 0;
  assert.deepEqual([cols({}), cols({ colspan: 60 }), cols({ colspan: 2, colwidth: [80, 90] })], [1, 1, 2]);
  assert.match(jsonToHtml(normalizeJson(doc(row(cell({ colwidth: [80] }), cell({ colspan: 2 }), cell({ colspan: 2, colwidth: [90, 70] }))))),
    /<colgroup><col style="width: 80px;"><col style="min-width: 25px;" span="2"><col style="width: 90px;"><col style="width: 70px;"><\/colgroup>/);
  assert.deepEqual([cols({ colspan: 60, colwidth: new Array(60).fill(0) }), cols({ colspan: 60, colwidth: new Array(60).fill(9) })], [1, 1], 'far more columns than cells');
  // Every row as wide as the longest cell of each column, as TipTap has it, while that is not much.
  const short = doc(row(cell({}, 'Name'), cell({}, 'Role')), row(cell({}, 'Ada Lovelace'), cell({}, 'x')));
  assert.equal(jsonToMarkdown(short).trim(), '|              |      |\n| ------------ | ---- |\n| Name         | Role |\n| Ada Lovelace | x    |');
  const heads = row({ type: 'tableHeader', content: [line('Name')] }, { type: 'tableHeader', content: [line('Role')] });
  const long = 'word '.repeat(2000).trim();
  const uneven = doc(heads, row(cell({}, long), cell({}, 'a | b')), ...times(200, (at) => row(cell({}, `Row ${at}`), cell({}, 'x'))), row(cell({}, 'Last')));
  const written = jsonToMarkdown(uneven);
  assert.ok(written.length < 2 * long.length + 10_000, `${written.length} characters`);
  // It is the same table when it is read again.
  const plain = (json: JSONContent) => json.content!.find(({ type }) => type === 'table')!.content!.map((one) => one.content!.map((each) => [each.type, jsonToText({ type: 'doc', content: each.content })]));
  const again = plain(markdownToJson(written));
  assert.deepEqual(again.slice(0, -1), plain(uneven).slice(0, -1));
  assert.equal(again.at(-1)![0]![1], 'Last');
});

test('a table in a table is written once, and long runs of blanks not at all', () => {
  const inside = (levels: number) => Array.from({ length: levels }).reduce<JSONContent>((inner) => ({ type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [inner] }] }] }), asJson(line('Deep')));
  const written = jsonToMarkdown({ type: 'doc', content: [inside(12)] });
  assert.ok(written.includes('Deep') && written.length < 2000, `${written.length} characters`);
  const blanks = (count: number, sign: string): JSONContent => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', marks: [{ type: 'bold' }], text: `x${sign.repeat(count)}y` }] }] });
  for (const sign of [' ', '\n', '\u00a0']) {
    assert.ok(jsonToMarkdown(blanks(2000, sign)).includes('y'));
    assert.throws(() => jsonToMarkdown(blanks(30_000, sign)), /too many blanks/);
    assert.ok(jsonToText(blanks(30_000, sign)).includes('y'));
  }
});

test('a document has one window for all its blocks of HTML, and none where it needs none', () => {
  const callouts: JSONContent = { type: 'doc', content: Array.from({ length: 1500 }, () => ({ type: 'callout', attrs: { emoji: '💡' }, content: [asJson(line('Mind the step'))] })) };
  const start = performance.now();
  const before = process.memoryUsage().heapUsed;
  const written = jsonToMarkdown(callouts);
  assert.equal(written.match(/Mind the step/g)!.length, 1500);
  assert.equal(markdownToJson(written).content!.length, 1500);
  const [took, held] = [performance.now() - start, (process.memoryUsage().heapUsed - before) / 1024 / 1024];
  assert.ok(took < 5000 && held < 200, `${Math.round(took)} ms, ${Math.round(held)} MB`);
});

test('blocks in each other to any depth are read; as Markdown up to 100 levels', () => {
  const inside = (levels: number): JSONContent => ({ type: 'doc', content: [Array.from({ length: levels }).reduce<JSONContent>((inner) => ({ type: 'blockquote', content: [inner] }), asJson(line('Deep')))] });
  assert.ok(jsonToMarkdown(inside(90)).includes('Deep'));
  assert.throws(() => jsonToMarkdown(inside(400)), /too many levels/);
  assert.ok(jsonToHtml(inside(400)).includes('Deep'));
  assert.equal(jsonToText(yDocToJson(jsonToYDoc(inside(400)))), 'Deep');
});

test('a list starts with any number; letters and Roman numerals only with one they can write', () => {
  const list = (attrs: Record<string, unknown>): Spec => ({ type: 'orderedList', attrs, content: [{ type: 'listItem', content: [line('x')] }] });
  const read = (attrs: Record<string, unknown>) => {
    const json = yDocToJson(stored(line('Before'), list(attrs)));
    assert.equal(jsonToMarkdown({ type: 'doc', content: [asJson(line('Before')), asJson(list(attrs))] }), jsonToMarkdown(json));
    return [json.content![1]!.attrs!.start, json.content![1]!.attrs!.type, jsonToMarkdown(json).trim().split('\n').at(-1)];
  };
  // What somebody gets who types "20261229. x", and a list that goes on in letters.
  assert.deepEqual(read({ start: 20_261_229, type: null }), [20_261_229, null, '20261229. x']);
  assert.deepEqual(read({ start: 3, type: '1' }), [3, '1', '3. x']);
  assert.deepEqual(read({ start: -3, type: null }), [-3, null, '-3. x']);
  assert.deepEqual(read({ start: 4, type: 'i' }), [4, 'i', 'iv. x']);
  assert.deepEqual(read({ start: 27, type: 'A' }), [27, 'A', 'AA. x']);
  for (const type of ['a', 'A', 'i', 'I']) for (const start of [10_000, 2_000_000_000, -3]) assert.deepEqual(read({ start, type }), [start, null, `${start}. x`]);
  assert.deepEqual(read({ start: 0, type: 'A' }).slice(0, 2), [0, null]);
  for (const type of ['a', 'A', 'i', 'I']) for (const start of [1e12, 1.5, '7', {}, true]) assert.equal(read({ start, type })[0], 1);
  for (const type of [7, {}, ['i'], true]) assert.deepEqual(read({ start: 2, type }), [2, null, '2. x']);
});

test('a BigInt, which Yjs can hold and JSON can not, is read as text', () => {
  const json = yDocToJson(stored({ type: 'image', attrs: { src: 'https://example.test/a.png', alt: 7n } }, { type: 'heading', attrs: { level: 2n }, content: ['x'] }, { type: 'taskView', attrs: { config: { a: 7n } } }));
  assert.deepEqual(json.content!.map(({ attrs }) => attrs!.alt ?? attrs!.level ?? attrs!.config), ['7', 1, null]);
  assert.ok(jsonToHtml(json).includes('alt="7"'));
});

test('what the editor writes is read as it is, by the same objects', () => {
  const merged = { type: 'table', content: [
    { type: 'tableRow', content: [{ type: 'tableHeader', attrs: { colspan: 2, rowspan: 1, colwidth: [120, 80] }, content: [{ type: 'paragraph' }] }] },
    { type: 'tableRow', content: [{ type: 'tableCell', attrs: { colspan: 1, rowspan: 1, colwidth: null }, content: [{ type: 'paragraph' }] }, { type: 'tableCell', attrs: { colspan: 1, rowspan: 1, colwidth: [80] }, content: [{ type: 'paragraph' }] }] },
  ] };
  const link = { type: 'paragraph', content: [{ type: 'text', text: 'Deft', marks: [{ type: 'link', attrs: { href: 'https://example.test/' } }] }] };
  const headings = [1, 2, 3, 4, 5, 6].map((level) => ({ type: 'heading', attrs: { level }, content: [{ type: 'text', text: 'Title' }] }));
  const callout = { type: 'callout', attrs: { emoji: '' }, content: [{ type: 'paragraph' }] };
  for (const json of [{ type: 'doc', content: [merged, link, ...headings, callout] }, ...BUILT_IN_TEMPLATES.map(({ key }) => templateJson(key))]) {
    for (const block of json.content!) assert.equal(plainBlock(block), block);
    const canonical = normalizeJson(json);
    assert.deepEqual(yDocToJson(jsonToYDoc(canonical)), canonical);
    assert.deepEqual(normalizeJson(canonical), canonical);
  }
  const attrs = { level: 3 };
  assert.equal(plainValues('heading', attrs), attrs);
  assert.equal(plainValues('paragraph', attrs), attrs);
  assert.equal(plainValues('constructor', attrs), attrs, 'a name of every object is no block');
  assert.equal(plainValues('heading', null), null);
  assert.equal(getDocumentSchema(), getDocumentSchema());
});

test('words that stand directly in a document get a paragraph of their own, in their place', () => {
  const bold = { text: ' and bold', marks: { bold: {} } } as const;
  const doc = stored('First', line('Before'), 'Loose', line('After'), '');
  (doc.getXmlFragment('default').get(2) as Y.XmlText).insert(5, bold.text, bold.marks);
  assert.throws(() => yDocToJson(doc));
  const origins: unknown[] = [];
  doc.on('afterTransaction', (transaction: Y.Transaction) => { origins.push(transaction.origin); });
  assert.equal(correctStrayContent(doc, 'server'), 3);
  assert.deepEqual(origins, ['server'], 'one change');
  const json = yDocToJson(doc);
  assert.deepEqual(json, normalizeJson({ type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'First' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Before' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Loose and bold' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'After' }] },
    { type: 'paragraph' },
  ] }));
  assert.equal(ensureBlockIds(json).content!.length, 5);
  assert.equal(correctStrayContent(doc, 'server'), 0);
  assert.equal(correctStrayContent(jsonToYDoc(templateJson(BUILT_IN_TEMPLATES[0]!.key))), 0);
  assert.equal(origins.length, 1, 'and none where there is nothing to do');
});

test('what is neither an element nor a text goes, wherever it stands', () => {
  const kinds: Array<() => unknown> = [() => null, () => 7, () => 'x', () => true, () => ({ nodeName: 'x' }), () => ({ toDelta: 1 }), () => [1], () => new Uint8Array(3), () => new Y.Map(), () => new Y.Array(), () => new Y.XmlFragment(), () => new Y.XmlHook('x'), () => new Y.Doc()];
  for (const kind of kinds) {
    const doc = stored(line('Before'), { type: 'callout', content: [line('In'), 'loose'] }, table(row(cell({}))), line('After'));
    const [before, callout, rows] = doc.getXmlFragment('default').toArray() as Y.XmlElement[];
    const clean = Y.encodeStateVector(doc);
    const json = yDocToJson(doc);
    const places = [doc.getXmlFragment('default'), before!, callout!, rows!, rows!.get(0) as Y.XmlElement];
    for (const place of places) place.insert(1, [kind(), kind()] as Y.XmlText[]);
    // As another program sends it: the server's own document, not the one it was made in.
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    assert.throws(() => yDocToJson(copy), String(kind));
    assert.ok(correctStrayContent(copy) > 0);
    assert.deepEqual(yDocToJson(copy), json, String(kind));
    assert.equal(correctStrayContent(copy), 0);
    assert.notDeepEqual(Y.encodeStateVector(copy), clean);
  }
});

test('a large mark is not multiplied: neither by the correction, nor in the JSON of a document', () => {
  // One address over a text that is bold at every other letter: it stands once in the document, and once a piece in JSON.
  const written = (blocks: Spec[], place: (doc: Y.Doc) => Y.XmlFragment, letters: number) => {
    const doc = stored(...blocks);
    const text = new Y.XmlText();
    place(doc).insert(0, [text]);
    text.insert(0, 'a'.repeat(letters), { link: { href: `https://example.test/${'x'.repeat(100_000)}` } });
    for (let at = 0; at < letters; at += 2) text.format(at, 1, { bold: true });
    assert.ok(Y.encodeStateAsUpdate(doc).length < 150_000);
    return doc;
  };
  const loose = written([], (doc) => doc.getXmlFragment('default'), 800);
  assert.equal(correctStrayContent(loose), 1);
  assert.ok(Y.encodeStateAsUpdate(loose).length < 150_000);
  assert.equal(jsonToText(yDocToJson(loose)), 'a'.repeat(800));
  const inside = (letters: number) => written([line('Before'), { type: 'paragraph' }], (doc) => doc.getXmlFragment('default').get(1) as Y.XmlElement, letters);
  assert.equal(yDocToJson(inside(100)).content![1]!.content!.length, 100);
  assert.throws(() => yDocToJson(inside(800)), /too large to be read/);
  // The same with many small ones: each piece of a text has all that are open.
  const looks = (count: number) => {
    const doc = stored(line('x'.repeat(2000)));
    const text = (doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText;
    doc.transact(() => {
      for (let at = 0; at < count; at += 1) text.format(0, 2000, { [`comment${at}`]: { id: at } });
      for (let at = 0; at < 2000; at += 2) text.format(at, 1, { bold: true });
    });
    return doc;
  };
  const heavy = looks(2000);
  const start = performance.now();
  assert.throws(() => yDocToJson(heavy), /too large to be read/);
  assert.equal(correctStrayContent(heavy), 0);
  assert.ok(performance.now() - start < 1000);
  // An earlier version takes its place without comparing the two.
  applyJsonToYDoc(heavy, normalizeJson({ type: 'doc', content: [asJson(line('As it was'))] }));
  assert.equal(jsonToText(yDocToJson(heavy)), 'As it was');
  assert.ok(performance.now() - start < 1500);
  // A look that is over counts no more.
  const ended = stored(line('x'.repeat(2000)));
  const text = (ended.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText;
  for (let at = 0; at < 2000; at += 1) text.format(at, 1, { link: { href: `https://example.test/${'x'.repeat(500)}${at}` } });
  assert.equal(yDocToJson(ended).content![0]!.content!.length, 2000);
  // Nor does one text written a letter at a time, however many looks it has.
  const typed = stored({ type: 'paragraph', content: [{ text: 'ab', marks: { link: { href: `https://example.test/${'x'.repeat(5000)}` } } }] });
  const letters = (typed.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText;
  for (let at = 0; at < 10_000; at += 1) letters.insert(1, 'c');
  assert.equal(yDocToJson(typed).content![0]!.content!.length, 1);
});

test('what is no letter goes from a text, and its words stay', () => {
  const doc = stored(line('Before and after'), line('End'));
  const text = (doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText;
  text.insertEmbed(7, { odd: 1 });
  text.insertEmbed(8, new Y.Map());
  assert.throws(() => yDocToJson(doc));
  // Yjs lets a program put any value there.
  for (const value of [7, { a: 1 }, new Uint8Array([1]), new Y.Doc()]) Y.Array.prototype.insert.call(text as never, 3, [value]);
  assert.equal(correctStrayContent(doc), 6);
  assert.equal(jsonToText(yDocToJson(doc)), 'Before and after\n\nEnd');
});

test('thousands of such texts are corrected at once, and blocks stand in each other to any depth', () => {
  const doc = stored(...Array.from({ length: 10_000 }, (_, at) => (at % 2 ? line(`line ${at}`) : `loose ${at}`)));
  const start = performance.now();
  assert.equal(correctStrayContent(doc), 5000);
  const took = performance.now() - start;
  assert.ok(took < 3000, `${Math.round(took)} ms`);
  assert.equal(jsonToText(yDocToJson(doc)), Array.from({ length: 10_000 }, (_, at) => `${at % 2 ? 'line' : 'loose'} ${at}`).join('\n\n'));
  const deep = new Y.Doc();
  deep.transact(() => {
    let inner = deep.getXmlFragment('default') as Y.XmlFragment;
    for (let depth = 0; depth < 20_000; depth += 1) {
      const quote = new Y.XmlElement('blockquote');
      inner.insert(0, [quote]);
      inner = quote;
    }
    inner.insert(0, [7] as unknown as Y.XmlText[]);
  });
  assert.equal(correctStrayContent(deep), 1);
  assert.equal(removeFileImageSources(deep), 0);
});

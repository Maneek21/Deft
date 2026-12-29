import { Extension, type JSONContent } from '@tiptap/core';
import { Fragment, type Attrs, type Mark, type MarkType, type NodeType, type Schema } from '@tiptap/pm/model';

/** As many columns as a browser lays out for one cell. */
const MAX_COLUMNS = 1000;
/** The same for rows. */
const MAX_ROWS = 65_534;
/** The largest number a browser starts a list with. */
const MAX_START = 2_147_483_647;
/** Letters and Roman numerals begin at 1, and a large number written in them is very long. */
const MAX_LETTERED = 9999;

const isText = (value: unknown) => typeof value === 'string';
const isWhole = (from: number, to: number) => (value: unknown) => Number.isInteger(value) && (value as number) >= from && (value as number) <= to;
const isJson = (value: unknown) => {
  try {
    JSON.stringify(value);
    return true;
  } catch {
    return false; // a BigInt, which Yjs can hold
  }
};
const isWidth = (value: unknown) => typeof value === 'number' && value >= 0 && value <= 10_000;
const cell = {
  colspan: isWhole(1, MAX_COLUMNS),
  rowspan: isWhole(1, MAX_ROWS),
  colwidth: (value: unknown, { colspan = 1 }: Attrs) => value === null || (Array.isArray(value) && value.length === colspan && value.every(isWidth)),
};

/**
 * What a stored value has to be, for each one that a page or an export is
 * built from and can't do without. The editor writes nothing else. Another
 * program that may edit a document can.
 */
const FITS: Readonly<Record<string, Readonly<Record<string, (value: unknown, attrs: Attrs) => boolean>>>> = {
  heading: { level: isWhole(1, 6) },
  orderedList: {
    start: isWhole(-MAX_START, MAX_START),
    type: (value, { start }) => value === null || value === '1' || (isText(value) && isWhole(1, MAX_LETTERED)(start ?? 1)),
  },
  callout: { emoji: isText },
  tableCell: cell,
  tableHeader: cell,
  taskView: { config: isJson },
  link: { href: (value) => value === null || isText(value) },
};

/** `attrs` without the values that don't fit, so that a node or mark made from them gets what a new one has. The same object where all fit. */
export function plainValues<T extends Attrs | null | undefined>(type: string | undefined, attrs: T): T {
  const fits = type && Object.hasOwn(FITS, type) ? FITS[type]! : null;
  if (!fits || !attrs) return attrs;
  const wrong = Object.keys(fits).filter((name) => attrs[name] !== undefined && !fits[name]!(attrs[name], attrs));
  return wrong.length === 0 ? attrs : Object.fromEntries(Object.entries(attrs).filter(([name]) => !wrong.includes(name))) as T;
}

type Rows = ReadonlyArray<ReadonlyArray<Attrs | undefined>>;
/** The most columns of a table that has few cells. Word has 63, and in HTML 100 often stands for all of them. */
const MAX_COLUMNS_OF_FEW_CELLS = 100;
/** The most cells that the editor may add: so many in any table, and so many for each cell and row there is. */
const MAX_ADDED = { inAny: 600, forEach: 10 };

/**
 * Whether a table's grid is far larger than what is in it. A browser lays
 * out every place of the grid (columns by rows), and the editor writes a new
 * cell into every place that has none.
 */
function isMostlyEmpty(rows: Rows): boolean {
  const cells = rows.map((row, at) => row.map((attrs) => {
    const rowspan = (attrs?.rowspan as number) ?? 1;
    return { wide: (attrs?.colspan as number) ?? 1, high: Math.min(rowspan, rows.length - at), rowspan };
  }));
  const there = rows.length + rows.reduce((sum, row) => sum + row.length, 0);
  // A cell counts in each row that it reaches down into.
  const ending = new Array<number>(rows.length + 1).fill(0);
  let reaching = 0;
  let columns = 0;
  for (const [at, row] of cells.entries()) {
    reaching -= ending[at]!;
    for (const { wide, high } of row) {
      reaching += wide;
      ending[at + high]! += wide;
    }
    columns = Math.max(columns, reaching);
  }
  const places = columns * rows.length;
  if (places > MAX_COLUMNS_OF_FEW_CELLS * there) return true;
  const taken = new Uint8Array(places);
  let empty = places;
  // Where a cell runs into another one the editor makes it narrower, and every row longer that it says it reaches.
  let longer = 0;
  for (const [at, row] of cells.entries()) {
    let place = at * columns;
    for (const { wide, high, rowspan } of row) {
      while (taken[place]) place += 1;
      for (let down = 0; down < high; down += 1) {
        for (let along = 0; along < wide; along += 1) {
          const one = place + down * columns + along;
          if (taken[one]) longer += (wide - along) * Math.max(rowspan, rows.length);
          else empty -= 1;
          taken[one] = 1;
        }
      }
      place += wide;
    }
  }
  return empty + longer > Math.max(MAX_ADDED.inAny, MAX_ADDED.forEach * there);
}
const isCell = (type: string | undefined) => type === 'tableCell' || type === 'tableHeader';
const unmerged = (attrs: Attrs | undefined) => ({ ...attrs, colspan: 1, rowspan: 1, colwidth: null });

/** `plainValues` for a block's JSON, at any depth, and `plainRows` for a table's. The same objects where nothing changed. */
export function plainBlock(json: JSONContent): JSONContent {
  const attrs = plainValues(json.type, json.attrs);
  let content = json.content?.map(plainBlock);
  const isTooEmpty = () => isMostlyEmpty(content!.map((row) => (row.content ?? []).map((one) => (isCell(one.type) ? one.attrs : undefined))));
  if (json.type === 'table' && content && isTooEmpty()) {
    content = content.map((row) => ({ ...row, content: row.content?.map((one) => (isCell(one.type) ? { ...one, attrs: unmerged(one.attrs) } : one)) }));
    if (isTooEmpty()) content = content.flatMap((row) => (row.content ?? []).map((one) => ({ ...row, content: [one] })));
  }
  const marks = json.marks?.map((mark) => {
    const plain = plainValues(mark.type, mark.attrs);
    return plain === mark.attrs ? mark : { ...mark, attrs: plain };
  });
  if (attrs === json.attrs && !content?.some((node, at) => node !== json.content![at]) && !marks?.some((mark, at) => mark !== json.marks![at])) return json;
  return { ...json, ...(attrs && { attrs }), ...(content && { content }), ...(marks && { marks }) };
}

/** A table's rows. One that is mostly empty has no merged cells, and where that is not enough, one cell in each row. */
function plainRows(rows: Fragment): Fragment {
  const isTooEmpty = (all: Fragment) => isMostlyEmpty(all.content.map((row) => row.children.map(({ type, attrs }) => (isCell(type.name) ? attrs : undefined))));
  if (!isTooEmpty(rows)) return rows;
  const apart = Fragment.from(rows.content.map((row) => row.copy(Fragment.from(row.children.map((one) =>
    (isCell(one.type.name) ? one.type.create(unmerged(one.attrs), one.content, one.marks) : one))))));
  return isTooEmpty(apart) ? Fragment.from(apart.content.flatMap((row) => row.children.map((one) => row.copy(Fragment.from(one))))) : apart;
}

const ready = new WeakSet<Schema>();

/**
 * Makes `schema` read every document with plain values, wherever it comes
 * from (JSON, Yjs, HTML). What is stored stays as it is; an edit of that
 * block writes the plain value.
 */
export function readPlainValues(schema: Schema): Schema {
  if (ready.has(schema)) return schema;
  ready.add(schema);
  for (const type of Object.values(schema.nodes)) {
    const rows = type.name === 'table' ? plainRows : null;
    if (!rows && !Object.hasOwn(FITS, type.name)) continue;
    const content = (given: Parameters<NodeType['create']>[1]) => (rows && given ? rows(Fragment.from(given)) : given);
    const { create, createChecked, createAndFill } = type;
    type.create = (attrs, given, marks) => create.call(type, plainValues(type.name, attrs), content(given), marks);
    type.createChecked = (attrs, given, marks) => createChecked.call(type, plainValues(type.name, attrs), content(given), marks);
    type.createAndFill = (attrs, given, marks) => createAndFill.call(type, plainValues(type.name, attrs), content(given), marks);
  }
  for (const type of Object.values(schema.marks) as MarkType[]) {
    if (!Object.hasOwn(FITS, type.name)) continue;
    const { create } = type;
    type.create = (attrs): Mark => create.call(type, plainValues(type.name, attrs));
  }
  return schema;
}

/** readPlainValues for an editor, before it reads its document. */
export const PlainValues = Extension.create({
  name: 'plainValues',
  onBeforeCreate() {
    readPlainValues(this.editor.schema);
  },
});

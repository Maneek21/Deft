import type { JSONContent, MarkdownRendererHelpers } from '@tiptap/core';
import { Table as TipTapTable, renderTableToMarkdown } from '@tiptap/extension-table';
import type { DOMOutputSpec } from '@tiptap/pm/model';

type Column = [string, object];
const cells = (row: JSONContent | undefined): JSONContent[] => row?.content ?? [];

/**
 * TipTap writes every row as wide as the longest cell of each column. Whether
 * that takes more than ten times what the table holds, as one long text in a
 * long table does.
 */
function isMostlyFiller(rows: JSONContent[]): boolean {
  const widths: number[] = [];
  let held = 0;
  for (const row of rows) {
    for (const [at, cell] of cells(row).entries()) {
      const size = JSON.stringify(cell.content ?? null).length;
      held += size;
      widths[at] = Math.max(widths[at] ?? 0, size);
    }
  }
  return rows.length * widths.reduce((sum, width) => sum + width, 0) > 10 * held;
}

/** The same table, each row as long as its own cells. */
function withoutFiller(table: JSONContent, h: MarkdownRendererHelpers): string {
  const [first, ...rest] = table.content ?? [];
  const columns = rest.reduce((most, row) => Math.max(most, cells(row).length), cells(first).length);
  const write = (content: JSONContent[]) => renderTableToMarkdown({ ...table, content: [{ type: 'tableRow', content }] }, h);
  const top = write([...cells(first), ...Array.from({ length: columns - cells(first).length }, () => ({ type: 'tableCell' }))]);
  const lines = rest.map((row) => write(cells(row).map((cell) => ({ ...cell, type: 'tableCell' }))).trimEnd().split('\n').at(-1) || '|  |');
  return `${top}${lines.map((line) => `${line}\n`).join('')}`;
}

/** For a table in a cell of another one, which puts it on one line: without the blanks and dashes that line its columns up. Each level would write them twice as long. */
function onOneLine(written: string): string {
  const lines = written.replace(/ {2,}/g, ' ').split('\n');
  if (lines[2]) lines[2] = lines[2].replace(/-{4,}/g, '---');
  return lines.join('\n');
}

/** How many tables are being written as Markdown now, each in a cell of the one before. */
let writing = 0;

/** TipTap's table, written no longer than what it holds. */
export const Table = TipTapTable.extend({
  renderHTML(props) {
    const table = this.parent!(props) as unknown as [string, object, [string, object, ...Column[]], ...unknown[]];
    // TipTap writes one <col> for each column. For a cell over many columns one says it for all, where they
    // have no widths, and where the table has more than four columns for each cell.
    const isSparse = (table[2]?.length ?? 0) - 2 > 4 * props.node.children.reduce((sum, row) => sum + row.childCount, 0);
    let at = 2;
    const columns = (props.node.firstChild?.children ?? []).flatMap(({ attrs: { colspan, colwidth } }): Column[] => {
      const own = table[2].slice(at, (at += colspan)) as Column[];
      return colspan > 1 && (isSparse || !colwidth?.some(Boolean)) ? [['col', { ...own[0]![1], span: colspan }]] : own;
    });
    return [table[0], table[1], ['colgroup', {}, ...columns], ...table.slice(3)] as unknown as DOMOutputSpec;
  },
  renderMarkdown(node, h) {
    writing += 1;
    try {
      const written = isMostlyFiller(node.content ?? []) ? withoutFiller(node, h) : renderTableToMarkdown(node, h);
      return writing > 1 ? onOneLine(written) : written;
    } finally {
      writing -= 1;
    }
  },
});

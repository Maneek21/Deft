// Word puts a list on the clipboard as paragraphs that only look like one: each carries its level in its style
// ("mso-list:l0 level2 lfo1") and starts with its bullet or number as text, inside a span Word marks as its own
// ("mso-list:Ignore"). Pasted as they are, the points become lines with a dot and blanks in front. Here they become
// lists again. HTML without such a list is left untouched.

import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';

const LEVEL = /mso-list:\s*(\S+)\s+level(\d+)/i;
const MARKER = /mso-list:\s*Ignore/i;
/** "1." "a)" "iv." "(2)" "1.1." and the like. A bullet, "o" included, has no such sign after it. */
const NUMBERED = /^\(?(?:\d+(?:\.\d+)*|[a-z]{1,7})[.)]$/i;

const style = (element: Element) => element.getAttribute('style') ?? '';
const markerOf = (element: Element) => Array.from(element.querySelectorAll('span')).find((span) => MARKER.test(style(span))) ?? null;

/** The page as text again, with the styles of its head: the editor reads bold and the like from them too. */
const asHtml = (page: Document) => Array.from(page.head.querySelectorAll('style'), (one) => one.outerHTML).join('') + page.body.innerHTML;

type Point = { list: string; level: number; ordered: boolean; start: number };

function pointOf(element: Element): Point | null {
  const found = LEVEL.exec(style(element));
  const marker = markerOf(element);
  if (element.localName !== 'p' || !found || !marker) return null;
  const sign = (marker.textContent ?? '').trim();
  return { list: found[1]!, level: Number(found[2]), ordered: NUMBERED.test(sign), start: /^\(?\d+[.)]$/.test(sign) ? Number(/\d+/.exec(sign)![0]) : 1 };
}

export function listsFromWord(html: string): string {
  if (!/mso-list/i.test(html) || typeof DOMParser === 'undefined') return html;
  const page = new DOMParser().parseFromString(html, 'text/html');
  /** The lists open at this point, the outermost first, and the paragraph the next one has to follow directly. */
  let open: Array<{ element: Element; point: Point }> = [];
  let after: Element | null = null;

  for (const paragraph of Array.from(page.querySelectorAll('p'))) {
    const point = pointOf(paragraph);
    if (!point) continue;
    if (!after || paragraph.previousElementSibling !== after) open = [];
    while (open.length && open[open.length - 1]!.point.level > point.level) open.pop();
    const same = open[open.length - 1];
    if (same && same.point.level === point.level && (same.point.ordered !== point.ordered || (open.length === 1 && same.point.list !== point.list))) open.pop();

    let current = open[open.length - 1];
    if (!current || current.point.level < point.level) {
      const element = page.createElement(point.ordered ? 'ol' : 'ul');
      if (point.ordered && point.start > 1) element.setAttribute('start', String(point.start));
      const parent = current?.element.lastElementChild;
      if (parent) parent.append(element);
      else paragraph.before(element);
      current = { element, point };
      open.push(current);
    }
    markerOf(paragraph)!.remove();
    const item = page.createElement('li');
    current.element.append(item);
    item.append(paragraph);
    after = open[0]!.element;
  }
  return after ? asHtml(page) : html;
}

export const WordPaste = Extension.create({
  name: 'wordPaste',
  addProseMirrorPlugins() {
    return [new Plugin({ key: new PluginKey('wordPaste'), props: { transformPastedHTML: listsFromWord } })];
  },
});

const BLOCKS = 'p, div, br';
/** More than this in one cell, or a list, a picture or a table in it: the table only arranges a page, as in many emails. */
const LONGEST_CELL = 200;

/** The words of a cell in one line, with their formatting, also what is set on the cell itself (Excel, Google Sheets). */
function lineOf(cell: Element, page: Document): Element {
  const line = page.createElement(cell.localName === 'th' ? 'strong' : 'span');
  for (const name of ['style', 'class']) if (cell.hasAttribute(name)) line.setAttribute(name, cell.getAttribute(name)!);
  for (const block of Array.from(cell.querySelectorAll(BLOCKS))) block.replaceWith(' ', ...Array.from(block.childNodes), ' ');
  line.append(...Array.from(cell.childNodes));
  return line;
}

/**
 * For an editor that has no tables (tasks, comments, chat, notes): each row of a pasted table becomes a line, its cells
 * with a bar between them. Without this every cell would be a paragraph of its own, and nobody could tell the rows apart.
 */
export function linesFromTables(html: string): string {
  if (!/<table/i.test(html) || typeof DOMParser === 'undefined') return html;
  const page = new DOMParser().parseFromString(html, 'text/html');
  let changed = false;
  for (const table of Array.from(page.querySelectorAll('table'))) {
    const rows = Array.from(table.querySelectorAll('tr')).map((row) => Array.from(row.querySelectorAll('th, td')));
    if (table.querySelector('table, ul, ol, img, h1, h2, h3, h4, h5, h6, pre') || table.closest('td, th')) continue;
    if (!rows.some((cells) => cells.length > 1) || rows.flat().some((cell) => (cell.textContent ?? '').trim().length > LONGEST_CELL)) continue;
    const title = Array.from(table.querySelectorAll('caption')).filter((caption) => (caption.textContent ?? '').trim());
    const lines = [...title.map((caption) => [caption]), ...rows.filter((cells) => cells.some((cell) => (cell.textContent ?? '').trim()))].map((cells) => {
      const line = page.createElement('p');
      cells.forEach((cell, index) => line.append(...(index ? [' | '] : []), lineOf(cell, page)));
      return line;
    });
    table.replaceWith(...lines);
    changed = true;
  }
  return changed ? asHtml(page) : html;
}

export const TablePaste = Extension.create({
  name: 'tablePaste',
  // After the lists from Word (100): a cell with a list in it has to be known as one.
  priority: 99,
  addProseMirrorPlugins() {
    return [new Plugin({ key: new PluginKey('tablePaste'), props: { transformPastedHTML: linesFromTables } })];
  },
});

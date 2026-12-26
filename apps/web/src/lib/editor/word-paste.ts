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
  return after ? page.body.innerHTML : html;
}

export const WordPaste = Extension.create({
  name: 'wordPaste',
  addProseMirrorPlugins() {
    return [new Plugin({ key: new PluginKey('wordPaste'), props: { transformPastedHTML: listsFromWord } })];
  },
});

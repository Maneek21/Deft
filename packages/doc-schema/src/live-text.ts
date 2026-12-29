// The texts of a live document, read as Yjs holds them: letters, and a mark where a look starts and where it ends.
// By shape, so that this package needs no second copy of yjs at runtime.
import type * as Y from 'yjs';

/** Whether an item in a text is words, or where a look of them starts or ends. */
export const isTextItem = ({ content }: Y.Item): boolean => 'str' in content || 'key' in content;

/** Several times what the largest document takes as JSON (2 MB in Yjs). Only looks that are repeated for each piece of a text take more. */
export const MAX_JSON_CHARACTERS = 20_000_000;
export const TOO_LARGE = 'This document is too large to be read';

/** A text's words. Its delta has them too, with a copy of every look for each piece. */
export function plainWords(text: Y.XmlText): string {
  let words = '';
  for (let item = text._start; item; item = item.right) if (!item.deleted && 'str' in item.content) words += item.content.str as string;
  return words;
}

/** What a look takes in JSON, about. A BigInt, which Yjs can hold and JSON can not, counts as text. */
const lookSize = (value: unknown): number => (value === null ? 0
  : 100 + (JSON.stringify(value, (_name, one: unknown) => (typeof one === 'bigint' ? String(one) : one))?.length ?? 0));

/**
 * Throws where the texts of a live document would take more than
 * MAX_JSON_CHARACTERS, before anything is made of them. Yjs holds a look
 * once, from where it starts to where it ends, and every reader gets all of
 * them again for each piece of the text.
 */
export function checkTextSizes(fragment: Y.XmlFragment): void {
  let size = 0;
  const parents: Array<Y.XmlFragment | Y.XmlText> = [fragment];
  for (const parent of parents) {
    const looks = new Map<string, number>();
    let ofLooks = 0;
    let isNewPiece = true;
    for (let item = parent._start; item; item = item.right) {
      if (item.deleted) continue;
      const { type, key, value, str } = item.content as { type?: Y.XmlFragment; key?: string; value?: unknown; str?: string };
      if (type) parents.push(type);
      if (key !== undefined) {
        const taken = lookSize(value) && lookSize(value) + key.length;
        ofLooks += taken - (looks.get(key) ?? 0);
        looks.set(key, taken);
        isNewPiece = true;
      } else {
        size += (isNewPiece ? ofLooks : 0) + (str?.length ?? 0);
        isNewPiece = str === undefined;
      }
      if (size > MAX_JSON_CHARACTERS) throw new RangeError(TOO_LARGE);
    }
  }
}

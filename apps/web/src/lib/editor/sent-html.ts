import { getHTMLFromFragment } from '@tiptap/core';
import type { EditorState } from '@tiptap/pm/state';

/** The message as it is sent: without the empty lines the editor keeps at the end, such as the one after a list. */
export function sentHtml({ doc, schema }: EditorState): string {
  let sent = doc;
  while (sent.childCount > 1 && sent.lastChild!.type.name === 'paragraph' && sent.lastChild!.childCount === 0) {
    sent = sent.cut(0, sent.content.size - sent.lastChild!.nodeSize);
  }
  return getHTMLFromFragment(sent.content, schema);
}

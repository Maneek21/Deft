import { getHTMLFromFragment } from '@tiptap/core';
import { EditorState } from '@tiptap/pm/state';

/**
 * The editor makes an address a link once a space follows it. The last word of a line has none, so here each gets one
 * for a moment, before the full stop or question mark that may end the sentence.
 */
function withLastLinks({ doc, plugins }: EditorState): EditorState {
  const autolink = plugins.filter((plugin) => (plugin as unknown as { key: string }).key.startsWith('autolink$'));
  let state = EditorState.create({ doc, plugins: autolink });
  const ends: number[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    if (node.type.spec.code) return false;
    let start = 0;
    const lineEnds = (end: number) => {
      const closing = /[.,;:!?]*$/.exec(node.textBetween(start, end, undefined, ' '))![0].length;
      ends.push(pos + 1 + end - closing);
      start = end;
    };
    node.forEach((child, offset) => { if (child.type.name === 'hardBreak') lineEnds(offset); });
    lineEnds(node.content.size);
    return false;
  });
  for (const end of ends) {
    state = state.apply(state.tr.insertText(' ', end));
    state = state.apply(state.tr.delete(end, end + 1));
  }
  return state;
}

/**
 * The message as it is sent: every address in it a link, and without the empty lines the editor keeps at the end, such
 * as the one after a list.
 */
export function sentHtml(editorState: EditorState): string {
  let { doc: sent } = withLastLinks(editorState);
  while (sent.childCount > 1 && sent.lastChild!.type.name === 'paragraph' && sent.lastChild!.childCount === 0) {
    sent = sent.cut(0, sent.content.size - sent.lastChild!.nodeSize);
  }
  return getHTMLFromFragment(sent.content, sent.type.schema);
}

import type { Plugin } from '@tiptap/pm/state';
import { isComposingKey } from '@/lib/composing-key';

/** An Escape that gives up a word of an input method is not for the list, which would close at it, nor for what is around the editor. */
export function leavingComposedEscape(list: Plugin): Plugin {
  const onKeyDown = list.props.handleKeyDown;
  list.props.handleKeyDown = function handleKeyDown(view, event) {
    if (event.key === 'Escape' && isComposingKey({ nativeEvent: event })) {
      if (list.getState(view.state)?.active) event.stopPropagation();
      return false;
    }
    return onKeyDown?.call(list, view, event);
  };
  return list;
}

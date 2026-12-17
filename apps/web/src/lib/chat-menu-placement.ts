type Rect = { top: number; bottom: number; left: number; right: number };

/**
 * Place a measured menu inside the visible conversation, excluding its composer. `side` keeps the side a menu opened
 * on when it grows or shrinks: it moves within that side, it does not jump over the button. It is kept only while that
 * side still has room for the menu (or 120 px of it); when the button has moved close to the edge, the menu decides again.
 */
export function placeChatMenu(anchor: Rect, chat: Rect, viewport: Rect, desiredWidth: number, contentHeight: number, side?: 'up' | 'down') {
  const margin = 8, gap = 6;
  const topEdge = Math.max(chat.top, viewport.top) + margin;
  const bottomEdge = Math.max(topEdge, Math.min(chat.bottom, viewport.bottom) - margin);
  const leftEdge = Math.max(chat.left, viewport.left) + margin;
  const rightEdge = Math.max(leftEdge, Math.min(chat.right, viewport.right) - margin);
  const width = Math.min(desiredWidth, Math.max(0, rightEdge - leftEdge));
  const below = Math.max(0, bottomEdge - Math.max(topEdge, anchor.bottom + gap));
  const above = Math.max(0, Math.min(bottomEdge, anchor.top - gap) - topEdge);
  const keep = side !== undefined && (side === 'up' ? above : below) >= Math.min(contentHeight, 120);
  const up = keep ? side === 'up' : contentHeight > below && (contentHeight <= above || above > below);
  const maxHeight = up ? above : below;
  const height = Math.min(contentHeight, maxHeight);
  const rawTop = up ? anchor.top - gap - height : anchor.bottom + gap;
  return { width, left: Math.max(leftEdge, Math.min(anchor.right - width, rightEdge - width)),
    top: Math.max(topEdge, Math.min(rawTop, bottomEdge - height)), maxHeight, up };
}

/**
 * The corner a placed menu grows from (motion 170): its bottom when it sits above its button, else its top; and the side
 * whose edge is nearer the button's matching edge, so a menu pushed right by the conversation's edge grows from its left.
 */
export function chatMenuOrigin(anchor: Rect, menu: { top: number; left: number; width: number }): string {
  const fromLeft = Math.abs(menu.left - anchor.left), fromRight = Math.abs(menu.left + menu.width - anchor.right);
  return `${menu.top < anchor.top ? 'bottom' : 'top'} ${fromLeft < fromRight ? 'left' : 'right'}`;
}

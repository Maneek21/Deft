export const PICKER_WIDTH = 300;
export const PICKER_HEIGHT = 400;
const EDGE = 8;
const GAP = 8;

/** The picker's height: always the same, so it never grows or shrinks over its button while a person searches. */
export function pickerHeight(viewportHeight: number): number {
  return Math.min(PICKER_HEIGHT, Math.max(120, viewportHeight - 2 * EDGE));
}

export type PickerPlace = { top: number; left: number; above: boolean };

/**
 * Where the picker goes: above its button when there is room, else below, else against the screen's edge; in the
 * middle on a phone. The height is fixed, so the place stays right until the window or the button moves.
 */
export function placePicker(
  anchor: { top: number; bottom: number; left: number },
  viewport: { width: number; height: number },
): PickerPlace {
  const height = pickerHeight(viewport.height);
  if (viewport.width < 480) {
    return {
      top: Math.max(EDGE, (viewport.height - height) / 2),
      left: Math.max(EDGE, (viewport.width - Math.min(PICKER_WIDTH, viewport.width - 2 * EDGE)) / 2),
      above: false,
    };
  }
  let top = anchor.top - height - GAP;
  let above = true;
  if (top < EDGE) {
    top = anchor.bottom + GAP;
    above = false;
  }
  if (top + height > viewport.height - EDGE) {
    top = viewport.height - height - EDGE;
    above = anchor.top - height - GAP >= EDGE;
  }
  top = Math.max(EDGE, top);
  const left = Math.max(EDGE, Math.min(anchor.left, viewport.width - PICKER_WIDTH - EDGE));
  return { top, left, above };
}

// One size for the small controls inside a settings card, so a card's buttons, chips and inputs line up with each
// other and with the page's own buttons (`rounded-full px-3 py-2 text-[12px] font-medium` with a 1px border, which
// comes to 36px).
//
// - Height: 36px (`h-9`, border included) for every control, at every width.
// - Text: 12px medium for buttons and chips. An input is 12px too, but under 768px globals.css makes every input
//   16px so iOS doesn't zoom on focus. The fixed height means a 16px input is no taller than the 12px controls
//   beside it; give it a fixed width, and put inputs on their own row at phone width.
// - Inside Settings every input and select has a 40px minimum height (settings/settings.module.css). CONTROL_INPUT
//   sets its own minimum, marked important because that rule is more specific than a utility class, so a short
//   input in a card is the height of the buttons beside it and not 4px taller.
// - Shape: buttons and chips `rounded-full`, like every button (170); inputs `rounded-lg` (10px).
// For anything new use `.deft-btn`, `.deft-chip` and `.deft-input` (globals.css).
//
// These are class lists, not components: colours, borders and state stay with the control that uses them (every
// control here needs a 1px border, or the same height comes out 2px short of a bordered neighbour only where the
// height is not fixed).

const CONTROL = 'h-9 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap px-3 text-[12px] font-medium leading-none disabled:opacity-50';

/** A button the size and shape of the page's own buttons. */
export const CONTROL_BUTTON = `inline-flex rounded-full ${CONTROL}`;

/** A toggle chip: the same height and text as a button, fully rounded. */
export const CONTROL_CHIP = `inline-flex rounded-full ${CONTROL}`;

/** An icon-only button: a square of the same height. */
export const CONTROL_ICON_BUTTON = 'inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full disabled:opacity-50';

/**
 * A short input (a time, a number) the height of the buttons. Add a width where it is used. It tells the browser
 * which scheme it is in, so the browser's own parts (the clock of a time input) are drawn for the theme.
 */
export const CONTROL_INPUT = 'h-9 min-h-9! min-w-0 rounded-lg px-2 text-[12px] leading-none [color-scheme:light] dark:[color-scheme:dark] disabled:opacity-50';

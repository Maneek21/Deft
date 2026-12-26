/**
 * Whether the person types on the keyboard drawn on a touch screen, which has no Shift+Enter. A mouse or trackpad
 * stands for a real keyboard. A tablet can have a real one without either: then nothing covers its screen.
 */
export function onTouchKeyboard(): boolean {
  if (!window.matchMedia?.('(pointer: coarse)').matches || window.matchMedia('(any-pointer: fine)').matches) return false;
  const view = window.visualViewport;
  const tablet = Math.min(window.innerWidth, window.innerHeight) >= 600;
  return !tablet || !view || window.innerHeight - view.height * view.scale > 120;
}

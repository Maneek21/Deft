/**
 * A key pressed while an input method composes a word: Enter accepts the word
 * and Escape gives it up, so neither is meant for the field. Safari ends the
 * word first: the Enter that accepts it then has only this key code.
 */
export function isComposingKey(event: { nativeEvent: { isComposing: boolean; keyCode: number } }): boolean {
  return event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
}

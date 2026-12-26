// Postgres stores no U+0000 in text or JSON, so a title, a version's name or a
// comment that holds one is refused with this sentence before it is written.
import { holdsNullCharacter } from '@deft/sheet-schema';

const NULL_CHARACTER_COPY = 'This text holds the character U+0000, which can\'t be saved. Remove it and try again.';

/** The refusal of a value whose text, however deep, holds U+0000, else null. */
export function nullCharacterRefusal(value: unknown): { error: string; code: 'VALIDATION_ERROR' } | null {
  return holdsNullCharacter(value) ? { error: NULL_CHARACTER_COPY, code: 'VALIDATION_ERROR' } : null;
}

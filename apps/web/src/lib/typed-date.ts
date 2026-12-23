/** Four digits for the year, as everywhere in Deft; it also makes the browser stop taking a fifth. */
export const LAST_DATE = '9999-12-31';

/**
 * The date a date field holds once typing in it has ended: '' when it was emptied, null when it was left half typed.
 * The browser calls every step on the way a date ("2" of 2026 is the year 0002), so ask only at the end. A year of two
 * digits belongs to this century.
 */
export function typedDate(field: { value: string; validity: { badInput: boolean } }): string | null {
  if (!field.value) return field.validity.badInput ? null : '';
  const year = Number(field.value.split('-')[0]);
  if (year >= 1000) return field.value;
  return year < 100 ? `20${field.value.slice(2)}` : null;
}

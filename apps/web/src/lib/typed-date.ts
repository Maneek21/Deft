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

/**
 * A date can also be typed the way Deft writes it, "2026-12-25". A date field takes its keys in the computer's own order
 * and would make that the 20th of February 1225, so once a year and a separator are typed the field goes on as text.
 * `typed` is what the keys since the field was entered have written, null when they did more than write.
 */
export const beginsWithYear = (typed: string | null, key: string): boolean => /^[1-9]\d{3}$/.test(typed ?? '') && /^[-/.]$/.test(key);

export function typedWith(typed: string | null, key: string): string | null {
  if (/^(Arrow|Backspace|Delete)/.test(key)) return null;
  return typed !== null && /^[\d\-/.]$/.test(key) ? typed + key : typed;
}

/** The date in a text written year first ("2026-12-25", "2026/7/1"), or null when it is not one whole date. */
export function yearFirstDate(text: string): string | null {
  const [, year, month, day] = /^\s*(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\s*$/.exec(text) ?? [];
  if (!year || !month || !day) return null;
  const date = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  const time = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(time.getTime()) && time.toISOString().startsWith(date) ? date : null;
}

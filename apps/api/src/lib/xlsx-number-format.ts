// What an Excel number format says about a value: a date, a currency, percent, decimals.
import type { CurrencyCode, DateFormat } from '@deft/sheet-schema';

export type NumberFormat = {
  date?: 'date' | 'datetime' | 'time' | 'duration';
  dateFormat?: DateFormat;
  percent?: boolean;
  currency?: CurrencyCode;
  thousands?: boolean;
  /** Decimal places, when the format fixes them. */
  decimals?: number;
  /** A code of this many digits, filled up with zeros at the front. */
  zeros?: number;
};

/** Excel's built-in formats, which a file names by number only. */
const BUILT_IN: Record<number, string> = {
  1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 5: '$#,##0', 6: '$#,##0', 7: '$#,##0.00', 8: '$#,##0.00', 9: '0%', 10: '0.00%', 11: '0.00E+00',
  12: '# ?/?', 13: '# ??/??', 14: 'yyyy-mm-dd', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 18: 'h:mm AM/PM', 19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss', 22: 'yyyy-mm-dd h:mm',
  27: 'yyyy-mm', 28: 'yyyy-mm-dd', 29: 'yyyy-mm-dd', 30: 'yyyy-mm-dd', 31: 'yyyy-mm-dd', 32: 'h:mm', 33: 'h:mm:ss', 34: 'h:mm', 35: 'h:mm:ss', 36: 'yyyy-mm',
  37: '#,##0', 38: '#,##0', 39: '#,##0.00', 40: '#,##0.00', 41: '#,##0', 42: '$#,##0', 43: '#,##0.00', 44: '$#,##0.00', 45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mm:ss.0', 48: '##0.0E+0',
  50: 'yyyy-mm', 51: 'yyyy-mm-dd', 52: 'yyyy-mm', 53: 'yyyy-mm-dd', 54: 'yyyy-mm-dd', 55: 'h:mm', 56: 'h:mm:ss', 57: 'yyyy-mm', 58: 'yyyy-mm-dd',
};

const CODES = new Set<string>(['USD', 'EUR', 'GBP', 'INR', 'JPY', 'CAD', 'AUD']);
const DOLLARS: Record<string, CurrencyCode> = { '': 'USD', US: 'USD', C: 'CAD', CA: 'CAD', A: 'AUD', AU: 'AUD' };
const DOLLAR_PLACES: Record<string, CurrencyCode> = {
  '': 'USD', '409': 'USD', 'en-us': 'USD', '1009': 'CAD', c0c: 'CAD', 'en-ca': 'CAD', 'fr-ca': 'CAD', c09: 'AUD', 'en-au': 'AUD',
};

/** The currency a sheet has for this format, or none. */
function currencyOf(section: string): CurrencyCode | undefined {
  // [$€-407]: a sign and the place it is written for, which tells the yen from the yuan and one dollar from another.
  const tagged = /\[\$([^\]-]+)(?:-([^\]]*))?\]/.exec(section);
  const place = (tagged?.[2] ?? '').toLowerCase().split(',')[0]!.replace(/^0+(?=.)/, '');
  const text = tagged ? tagged[1]! : section.replace(/\[[^\]]*\]/g, '').replace(/["\\]/g, '');
  const code = /[A-Z]{3}/.exec(text)?.[0];
  if (code && CODES.has(code)) return code as CurrencyCode;
  const dollar = /([A-Z]*)\$/.exec(text);
  if (dollar) return dollar[1] ? DOLLARS[dollar[1]] : DOLLAR_PLACES[place];
  if (text.includes('€')) return 'EUR';
  if (text.includes('£')) return ['', '809', 'en-gb'].includes(place) ? 'GBP' : undefined;
  if (text.includes('₹')) return 'INR';
  if (/[¥￥]/.test(text)) return ['', '411', 'ja-jp'].includes(place) ? 'JPY' : undefined;
  return undefined;
}

/** A date or time: nothing but parts of one, and no place for a digit except the fraction of a second. */
function isDatePattern(pattern: string): boolean {
  const rest = pattern.replace(/s\.0+/gi, 's').replace(/AM\/PM|A\/P/gi, '')
    // The years and eras of other calendars (ggge, bbbb, B2yyyy).
    .replace(/\b(?:g{0,3}e{1,4}|g{1,3}|b{2,4}|b[12](?=[ymd]))/gi, '');
  return /[ymdhs]/i.test(rest) && !/[#?0]/.test(rest) && !/[^\W\dymdhs_]/i.test(rest);
}

export function numberFormat(id: number, code?: string): NumberFormat {
  const section = (code ?? BUILT_IN[id] ?? 'General').split(';')[0]!;
  if (/^general$/i.test(section.trim())) return {};
  // What is left is the pattern itself: no quoted or escaped text, padding, colours or conditions.
  const unquoted = section.replace(/"[^"]*"|\\.|[_*]./g, '');
  if (/\[(?:h+|m+|s+)\]/i.test(unquoted)) return { date: 'duration' };
  const pattern = unquoted.replace(/\[[^\]]*\]/g, '');
  if (isDatePattern(pattern)) {
    const time = /[hs]/i.test(pattern);
    const day = /[yd]/i.test(pattern) || !time;
    if (!day) return { date: 'time' };
    const plain = pattern.trim().toLowerCase();
    const dateFormat: DateFormat = /^m{1,2}\/d{1,2}\/y{2,4}$/.test(plain) ? 'MM/DD/YYYY'
      : /^mmm d{1,2},? y{2,4}$/.test(plain) ? 'MMM D, YYYY' : 'YYYY-MM-DD';
    return { date: time ? 'datetime' : 'date', dateFormat };
  }
  if (pattern.includes('%')) return { percent: true };
  const digits = pattern.trim();
  if (/^0{2,}$/.test(digits) && digits === section) return { zeros: digits.length };
  // Scientific, fractions and amounts in thousands or millions: the number itself is kept, shown in full.
  if (/E[+-]|\?\/|[0#?],+(?![0#?])|@/i.test(pattern) || !/[0#?]/.test(pattern)) return {};
  const currency = currencyOf(section);
  const decimals = /\.([0#?]*)/.exec(pattern)?.[1] ?? '';
  return {
    ...(currency ? { currency } : {}),
    ...(/[0#?],[0#?]/.test(pattern) ? { thousands: true } : {}),
    ...(/#/.test(decimals) ? {} : { decimals: Math.min(8, decimals.length) }),
  };
}

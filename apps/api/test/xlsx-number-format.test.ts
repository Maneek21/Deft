/** Which Excel number formats are dates and times, and which are amounts with letters in them. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { numberFormat } from '../src/lib/xlsx-number-format.js';

const kind = (code: string) => { const f = numberFormat(164, code); return f.date ?? f.currency ?? 'number'; };

const FORMATS: Array<[code: string, kind: string]> = [
  // Amounts: a currency a sheet has, one it doesn't have, and units.
  ['USD #,##0.00', 'USD'], ['#,##0.00 USD', 'USD'], ['CAD #,##0', 'CAD'], ['AUD 0.00', 'AUD'], ['"USD" #,##0.00', 'USD'],
  ['CHF #,##0.00', 'number'], ['SEK 0', 'number'], ['SGD #,##0.00', 'number'], ['#,##0.00 "SEK"', 'number'], ['[$SGD] #,##0.00', 'number'],
  ['[$SEK-41D] #,##0', 'number'], ['HKD ???0', 'number'],
  ['#,##0 days', 'number'], ['0.00 ms', 'number'], ['0 "days"', 'number'], ['0\\ \\h', 'number'], ['0 h', 'number'], ['0.0 "km/h"', 'number'],
  ['# ?/?', 'number'], ['0.00E+00', 'number'], ['"[h]" 0', 'number'], ['"[mm]" #,##0', 'number'], ['\\d0', 'number'], ['"a day: "0', 'number'],
  ['General "days"', 'number'], ['_d#,##0_d', 'number'], ['[Red]#,##0', 'number'], ['0.0', 'number'],
  // Dates.
  ['yyyy-mm-dd', 'date'], ['mmddyy', 'date'], ['d. mmmm yyyy', 'date'], ['[$-409]mmm d, yyyy;@', 'date'], ['[$-F800]dddd, mmmm dd, yyyy', 'date'],
  ['[$-407]d. mmmm yyyy', 'date'], ['mmm-yy', 'date'], ['m/d', 'date'], ['MM/DD/YYYY', 'date'], ['"week of" d mmm', 'date'], ['yyyy\\-mm\\-dd', 'date'],
  ['yyyy"年"m"月"d"日"', 'date'], ['yyyy年m月d日', 'date'], ['[$-411]ggge"年"m"月"d"日"', 'date'], ['[$-41E]d mmm bbbb', 'date'], ['B2dd/mm/yyyy', 'date'],
  // Times, and both.
  ['hhmmss', 'time'], ['h:mm AM/PM', 'time'], ['h:mm a/p', 'time'], ['mm:ss.0', 'time'], ['hh:mm:ss.000', 'time'], ['h "h" mm "min"', 'time'],
  ['yyyy-mm-dd h:mm', 'datetime'], ['[$-409]m/d/yy h:mm AM/PM;@', 'datetime'], ['yyyy-mm-dd"T"hh:mm:ss.000', 'datetime'],
  // Durations.
  ['[h]:mm', 'duration'], ['[mm]:ss', 'duration'], ['[$-409][h]:mm:ss', 'duration'], ['[h] "hours"', 'duration'], ['[ss].00', 'duration'],
];

test('letters in an amount do not make it a date, and dates and times stay what they are', () => {
  assert.deepEqual(FORMATS.map(([code]) => [code, kind(code)]), FORMATS);
});

test('an amount with letters keeps its decimals and separators', () => {
  assert.deepEqual(numberFormat(164, 'USD #,##0.00'), { currency: 'USD', thousands: true, decimals: 2 });
  assert.deepEqual(numberFormat(164, 'SEK 0'), { decimals: 0 });
  assert.deepEqual(numberFormat(164, '0.00 ms'), { decimals: 2 });
});

test('the place of a currency is the same with and without leading zeros', () => {
  for (const [code, currency] of [
    ['[$$-0409]#,##0', 'USD'], ['[$$-00000409]#,##0', 'USD'], ['[$£-0809]#,##0', 'GBP'], ['[$¥-0411]#,##0', 'JPY'], ['[$$-0C09]#,##0', 'AUD'], ['[$$-0c0c]#,##0', 'CAD'],
    ['[$¥-0804]#,##0', undefined],
  ] as const) assert.equal(numberFormat(164, code).currency, currency, code);
});

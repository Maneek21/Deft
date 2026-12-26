import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  excelSerialToUtcDate,
  formatComputedValue,
  formatExcelDate,
  formatNumberValue,
  parseIsoDateToSerial,
  parseUserInputToRaw,
  ymdToExcelSerial,
  type ColumnMeta,
} from '../src/index.js';

describe('format helpers', () => {
  it('roundtrips ISO dates and Excel serial numbers in UTC', () => {
    const serial = parseIsoDateToSerial('2026-12-07');
    assert.ok(serial !== null);
    assert.equal(serial, ymdToExcelSerial(2026, 12, 7));
    assert.equal(formatExcelDate(serial, 'YYYY-MM-DD'), '2026-12-07');
    assert.equal(formatExcelDate(serial, 'MMM D, YYYY'), 'Dec 7, 2026');
    assert.equal(formatExcelDate(serial, 'MM/DD/YYYY'), '12/07/2026');
    assert.equal(excelSerialToUtcDate(serial).toISOString().slice(0, 10), '2026-12-07');
    assert.equal(parseIsoDateToSerial('2026-02-30'), null);
  });

  it('formats numbers and currencies cleanly', () => {
    assert.equal(formatNumberValue(1234567.89, { currency: 'USD', decimals: 2 }), '$1,234,567.89');
    assert.equal(formatNumberValue(-42.5, { currency: 'EUR', decimals: 2 }), '-€42.50');
    assert.equal(formatNumberValue(-0, { decimals: 2 }), '0.00');
    const jpyCol: ColumnMeta = { name: 'JPY', type: 'currency', width: 120, format: { currency: 'JPY' } };
    assert.equal(formatComputedValue({ t: 'number', v: 1500, d: '' }, jpyCol), '¥1,500');
  });

  it('resolves select column labels and checkboxes', () => {
    const selectCol: ColumnMeta = {
      name: 'Status',
      type: 'select',
      width: 120,
      options: [
        { id: 'opt1', label: 'In Progress', color: 'blue' },
        { id: 'opt2', label: 'Done', color: 'green' },
      ],
    };
    assert.equal(formatComputedValue({ t: 'string', v: 'opt1', d: '' }, selectCol), 'In Progress');
    assert.equal(parseUserInputToRaw('in progress', selectCol), 'opt1');

    const checkCol: ColumnMeta = { name: 'Flag', type: 'checkbox', width: 80 };
    assert.equal(parseUserInputToRaw('yes', checkCol), true);
    assert.equal(parseUserInputToRaw('false', checkCol), false);
    assert.equal(formatComputedValue({ t: 'boolean', v: true, d: '' }, checkCol), 'TRUE');
  });

  it('parses numeric, percentage, and text user input according to column type', () => {
    assert.equal(parseUserInputToRaw('$1,250.50'), 1250.5);
    assert.equal(parseUserInputToRaw('25%'), 0.25);
    for (const [text, value] of [
      ['-$100', -100], ['+€5', 5], ['$-100', -100], ['-CA$1,250.50', -1250.5], ['A$3', 3], ['-₹50%', -0.5],
      ['--$1', '--$1'], ['-$-1', '-$-1'], ['-$', '-$'], ['$', '$'],
    ] as const) assert.equal(parseUserInputToRaw(text), value, text);
    assert.equal(parseUserInputToRaw('-$100', { name: 'T', type: 'text', width: 100 }), '-$100');
    assert.equal(parseUserInputToRaw('=SUM(A1:A5)'), '=SUM(A1:A5)');
    assert.equal(parseUserInputToRaw(''), null);
    const textCol: ColumnMeta = { name: 'Zip', type: 'text', width: 100 };
    assert.equal(parseUserInputToRaw('00123', textCol), '00123');
  });
});

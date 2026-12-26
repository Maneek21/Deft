// Column value formatting and Excel-compatible UTC date serial conversion.
import type { CellRawValue, ColumnMeta, ComputedCellValue, CurrencyCode, DateFormat } from './types.js';

const MS_PER_DAY = 86_400_000;
/** Standard spreadsheet serial date epoch (1899-12-30 UTC, matching Excel/Sheets for post-1900 dates). */
export const EXCEL_EPOCH_UTC_MS = Date.UTC(1899, 11, 30);
/** Minimum supported Excel serial date (61 = 1900-03-01 UTC; avoids Excel's 1900-02-29 Lotus 1-2-3 leap-year bug). */
export const MIN_EXCEL_SERIAL = 61;

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

const CURRENCY_SYMBOL: Record<CurrencyCode, string> = {
  USD: '$',
  EUR: '€',
  GBP: '£',
  INR: '₹',
  JPY: '¥',
  CAD: 'CA$',
  AUD: 'A$',
};

/** Converts a UTC year/month(1-12)/day(1-31) to an Excel serial day number. */
export function ymdToExcelSerial(year: number, month: number, day: number): number {
  const ms = Date.UTC(year, month - 1, day);
  return Math.floor((ms - EXCEL_EPOCH_UTC_MS) / MS_PER_DAY);
}

/** Converts a JS Date (in UTC) to an Excel serial number (with fractional time if `withTime`). */
export function dateToExcelSerial(date: Date, withTime = false): number {
  const diff = (date.getTime() - EXCEL_EPOCH_UTC_MS) / MS_PER_DAY;
  return withTime ? diff : Math.floor(diff);
}

const clocks = new Map<string, Intl.DateTimeFormat>();

/** A Date whose UTC fields read what a clock in `timeZone` shows at `at`. `at` itself for a zone nobody knows. */
export function clockIn(at: Date, timeZone: string): Date {
  let clock = clocks.get(timeZone);
  if (!clock) {
    try {
      clock = new Intl.DateTimeFormat('en-US', {
        timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
      });
    } catch {
      return at;
    }
    clocks.set(timeZone, clock);
  }
  const part = Object.fromEntries(clock.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
  return new Date(Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!, part.second!, at.getUTCMilliseconds()));
}

/** Converts an Excel serial number back to a UTC Date (clamping fractional ms inside the UTC day). */
export function excelSerialToUtcDate(serial: number): Date {
  const wholeDays = Math.floor(serial);
  const fracMs = Math.min(MS_PER_DAY - 1, Math.max(0, Math.round((serial - wholeDays) * MS_PER_DAY)));
  return new Date(EXCEL_EPOCH_UTC_MS + wholeDays * MS_PER_DAY + fracMs);
}

const ISO_DATE_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;

/** Parses an ISO date string `YYYY-MM-DD` to an Excel serial number, or null if invalid. */
export function parseIsoDateToSerial(text: string): number | null {
  const m = ISO_DATE_RE.exec(text.trim());
  if (!m) return null;
  const year = Number.parseInt(m[1]!, 10);
  const month = Number.parseInt(m[2]!, 10);
  const day = Number.parseInt(m[3]!, 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) return null;
  return ymdToExcelSerial(year, month, day);
}

export function formatExcelDate(serial: number, format: DateFormat = 'YYYY-MM-DD'): string {
  if (!Number.isFinite(serial)) return '';
  const d = excelSerialToUtcDate(Math.floor(serial));
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const mm = String(m).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  if (format === 'MMM D, YYYY') return `${MONTH_SHORT[m - 1]} ${day}, ${y}`;
  if (format === 'MM/DD/YYYY') return `${mm}/${dd}/${y}`;
  return `${y}-${mm}-${dd}`;
}

export function formatNumberValue(
  value: number,
  options: { decimals?: number; thousands?: boolean; currency?: CurrencyCode } = {},
): string {
  if (!Number.isFinite(value)) return '#NUM!';
  const normalized = Object.is(value, -0) ? 0 : value;
  const negative = normalized < 0;
  const abs = Math.abs(normalized);
  const decimals = options.decimals;
  const fixed = decimals !== undefined ? abs.toFixed(decimals) : String(Number(abs.toPrecision(12)));
  const [intPart, fracPart] = fixed.split('.');
  const groupedInt = options.thousands !== false
    ? intPart!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    : intPart!;
  const numStr = fracPart !== undefined ? `${groupedInt}.${fracPart}` : groupedInt;
  const prefix = options.currency ? CURRENCY_SYMBOL[options.currency] : '';
  return negative ? `-${prefix}${numStr}` : `${prefix}${numStr}`;
}

/** Formats an evaluated cell value according to its column metadata. */
export function formatComputedValue(val: ComputedCellValue, col?: ColumnMeta): string {
  if (val.t === 'empty') return '';
  if (val.t === 'error') return val.e;
  if (val.t === 'boolean') return val.v ? 'TRUE' : 'FALSE';

  const type = col?.type ?? 'auto';

  if (type === 'select' && col?.options) {
    const rawStr = val.t === 'string' ? val.v : String(val.v);
    const opt = col.options.find((o) => o.id === rawStr || o.label === rawStr);
    return opt ? opt.label : rawStr;
  }

  if (type === 'checkbox') {
    if (val.t === 'string') {
      const lower = val.v.trim().toLowerCase();
      if (lower === 'true' || lower === '1' || lower === 'yes') return 'TRUE';
      if (lower === 'false' || lower === '0' || lower === 'no') return 'FALSE';
      return val.v;
    }
    return val.v !== 0 ? 'TRUE' : 'FALSE';
  }

  if (type === 'date') {
    if (val.t === 'number') return formatExcelDate(val.v, col?.format?.dateFormat ?? 'YYYY-MM-DD');
    if (val.t === 'string') {
      const serial = parseIsoDateToSerial(val.v);
      return serial !== null ? formatExcelDate(serial, col?.format?.dateFormat ?? 'YYYY-MM-DD') : val.v;
    }
  }

  if (val.t === 'number') {
    if (type === 'currency') {
      const cur = col?.format?.currency ?? 'USD';
      const decimals = col?.format?.decimals ?? (cur === 'JPY' ? 0 : 2);
      return formatNumberValue(val.v, { currency: cur, decimals, thousands: col?.format?.thousands ?? true });
    }
    if (type === 'number') {
      return formatNumberValue(val.v, { decimals: col?.format?.decimals, thousands: col?.format?.thousands ?? true });
    }
    if (type === 'text') return String(Object.is(val.v, -0) ? 0 : val.v);
    // auto
    const n = Object.is(val.v, -0) ? 0 : val.v;
    return String(Number(n.toPrecision(12)));
  }

  return val.v;
}

/** Parses interactive user input text into a canonical raw cell primitive (or null for empty). */
export function parseUserInputToRaw(input: string, col?: ColumnMeta): CellRawValue | null {
  if (input === '') return null;
  // Reversible leading-apostrophe literal escape (spec §1.3): preserve as-is, never coerce.
  if (input.startsWith("'")) return input;
  const type = col?.type ?? 'auto';
  if (input.startsWith('=')) return type === 'text' ? `'${input}` : input;
  const trimmed = input.trim();
  if (trimmed === '') return input; // preserve intentional whitespace-only string if user typed spaces

  if (type === 'text') return input;

  if (type === 'checkbox') {
    const lower = trimmed.toLowerCase();
    if (lower === 'true' || lower === 'yes' || lower === '1') return true;
    if (lower === 'false' || lower === 'no' || lower === '0') return false;
    return input;
  }

  if (type === 'select' && col?.options) {
    const match = col.options.find((o) => o.id === trimmed || o.label.toLowerCase() === trimmed.toLowerCase());
    return match ? match.id : trimmed;
  }

  if (type === 'date') {
    const serial = parseIsoDateToSerial(trimmed);
    return serial !== null ? trimmed : input;
  }

  if (type === 'number' || type === 'currency' || type === 'auto') {
    const lower = trimmed.toLowerCase();
    if (type === 'auto' && lower === 'true') return true;
    if (type === 'auto' && lower === 'false') return false;
    // Strip optional leading currency symbol, also behind a sign, & thousands commas for numeric input
    const cleaned = trimmed.replace(/^([+-]?)(?:[$€£₹¥]|CA\$|A\$)/, '$1').replace(/,/g, '');
    if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(cleaned)) {
      const n = Number(cleaned);
      if (Number.isFinite(n)) return n;
    }
    if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)%$/.test(cleaned)) {
      const n = Number(cleaned.slice(0, -1)) / 100;
      if (Number.isFinite(n)) return n;
    }
  }

  return input;
}

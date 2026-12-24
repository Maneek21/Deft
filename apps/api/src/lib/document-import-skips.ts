// What a zip import leaves out, and the words for it. The worker names every
// file it could not turn into a doc (`SkippedImportFile`) and, for a doc it
// did make, what the file held that a doc has no place for (`ImportFileNote`).
import type { DocxLosses } from './impex-zip.js';

const SKIP_TEXT = {
  spreadsheet: 'Excel or other spreadsheet file',
  presentation: 'PowerPoint or other presentation file',
  pdf: 'PDF file',
  csv: 'CSV file',
  picture: 'Picture on its own, not used in a doc',
  picture_format: 'Kind of picture Deft does not import',
  picture_limit: 'Over the limit for pictures in one import (150 pictures, 50 MB)',
  other_text: 'Not saved as .docx',
  nested_zip: 'Zip inside the zip',
  other: 'Kind of file Deft does not import',
  damaged: 'Damaged, or not what its name says',
  password: 'Protected by a password, or saved in an old Word format',
  too_big: 'Too big',
  too_slow: 'Took too long to read',
  total_too_big: 'Over the limit for the whole zip once unpacked (150 MB)',
  unsafe: 'Holds code Deft does not open',
  too_deep: 'More than 20 folders deep',
  same_name: 'Another file in the zip has the same name',
} as const;

export type ImportSkipReason = keyof typeof SKIP_TEXT;

export type SkippedImportFile = {
  /** The path inside the zip. */
  name: string;
  reason: ImportSkipReason;
  /** The reason in words. */
  detail: string;
};

export type ImportFileNote = { name: string; detail: string };

export const skippedFile = (name: string, reason: ImportSkipReason): SkippedImportFile => ({ name, reason, detail: SKIP_TEXT[reason] });

const REASON_BY_EXTENSION: ReadonlyMap<string, ImportSkipReason> = new Map(Object.entries({
  spreadsheet: ['.xlsx', '.xls', '.xlsm', '.xlsb', '.xltx', '.ods', '.numbers', '.tsv'],
  presentation: ['.pptx', '.ppt', '.pptm', '.ppsx', '.potx', '.odp', '.key'],
  pdf: ['.pdf'],
  csv: ['.csv'],
  picture_format: ['.svg', '.bmp', '.tif', '.tiff', '.heic', '.heif', '.avif', '.ico', '.emf', '.wmf', '.psd'],
  other_text: ['.doc', '.docm', '.dotx', '.dot', '.rtf', '.odt', '.pages', '.txt'],
  nested_zip: ['.zip'],
} satisfies Partial<Record<ImportSkipReason, string[]>>).flatMap(([reason, extensions]) => extensions.map((ext) => [ext, reason as ImportSkipReason] as const)));

/** Why a file that is no page and no picture is left out, from its extension. */
export const skipReasonForExtension = (ext: string): ImportSkipReason => REASON_BY_EXTENSION.get(ext) ?? 'other';

/** Why a file that should have become a doc did not, from the refusal's code; an unknown error is a damaged file. */
export function skipReasonForCode(code: unknown): ImportSkipReason {
  switch (code) {
    case 'ENCRYPTED_ARCHIVE': return 'password';
    case 'DUPLICATE_ARCHIVE_ENTRY': return 'same_name';
    case 'IMPORT_TOTAL_TOO_LARGE': return 'total_too_big';
    case 'UNSAFE_XML': case 'UNSAFE_ARCHIVE': case 'PATH_TRAVERSAL': case 'INVALID_ARCHIVE_PATH': return 'unsafe';
    case 'ARCHIVE_ENTRY_TOO_LARGE': case 'ARCHIVE_TOO_LARGE': case 'ZIP_BOMB_DETECTED': case 'TOO_MANY_ENTRIES': case 'TOO_LARGE': return 'too_big';
    default: return 'damaged';
  }
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

function listInWords(items: string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/** "Left out: 2 comments and 1 drawing", or null when nothing was. */
export function lostInWords(lost: DocxLosses, pictures: number): string | null {
  const items = [
    lost.comments && plural(lost.comments, 'comment', 'comments'),
    lost.drawings && plural(lost.drawings, 'drawing', 'drawings'),
    lost.equations && plural(lost.equations, 'equation', 'equations'),
    pictures && plural(pictures, 'picture', 'pictures'),
    lost.headersOrFooters && plural(lost.headersOrFooters, 'header or footer', 'headers or footers'),
  ].filter((item): item is string => typeof item === 'string');
  return items.length > 0 ? `Left out: ${listInWords(items)}` : null;
}

/** Why nothing in a zip became a doc: each reason once, with up to three names. */
export function nothingImportedMessage(skipped: readonly SkippedImportFile[]): string {
  if (skipped.length === 0) return 'Nothing was imported: the zip has no files in it.';
  const names = new Map<string, string[]>();
  for (const file of skipped) names.set(file.detail, [...(names.get(file.detail) ?? []), file.name]);
  const reasons = [...names].map(([detail, files]) => {
    const shown = files.slice(0, 3).map((name) => `“${name.length > 80 ? `…${name.slice(-79)}` : name}”`).join(', ');
    return `${detail}: ${shown}${files.length > 3 ? ` and ${files.length - 3} more` : ''}.`;
  });
  return `Nothing was imported. The zip has no Word (.docx), Markdown (.md) or HTML (.html) file that could be read. ${reasons.join(' ')}`;
}

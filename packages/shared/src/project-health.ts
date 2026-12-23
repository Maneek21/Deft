import { nativeMentionChipsToTokens, nativeMentionTokensToText } from './native-mentions';
import { htmlToText } from './rich-text';

/** How a project is doing, in one word. */
export const PROJECT_HEALTH = ['on_track', 'at_risk', 'off_track'] as const;
export type ProjectHealth = (typeof PROJECT_HEALTH)[number];
export const PROJECT_HEALTH_LABELS: Readonly<Record<ProjectHealth, string>> = {
  on_track: 'On track', at_risk: 'At risk', off_track: 'Off track',
};

/** The longest note on a project update, counted as it reads: formatting and links' addresses do not count. */
export const MAX_PROJECT_NOTE_LENGTH = 2_000;
/** The longest note as it is stored, with its formatting. */
export const MAX_PROJECT_NOTE_HTML_LENGTH = 40_000;
export const PROJECT_NOTE_TOO_LONG_ERROR = `Note is too long (${MAX_PROJECT_NOTE_LENGTH.toLocaleString('en-US')} characters max).`;

/** What a note says, as plain lines, each mention still as its token. */
export function projectNoteTokens(note: string): string {
  return htmlToText(nativeMentionChipsToTokens(note), { blockSeparator: '\n', keepTypeArguments: true }).replace(/\n{3,}/g, '\n\n').trim();
}

/** What a note says, each mention as its kind ("@Person"). */
export function projectNoteText(note: string): string {
  return nativeMentionTokensToText(projectNoteTokens(note), () => undefined);
}

export function isProjectNoteTooLong(note: string): boolean {
  return note.length > MAX_PROJECT_NOTE_HTML_LENGTH || projectNoteText(note).length > MAX_PROJECT_NOTE_LENGTH;
}

/** After this many days an update is old, and is shown so. */
export const PROJECT_UPDATE_OLD_AFTER_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days since an update was posted. A correction does not make it newer. */
export function projectUpdateAgeDays(createdAt: string | Date, now = Date.now()): number {
  return Math.max(0, Math.floor((now - new Date(createdAt).getTime()) / DAY_MS));
}

// The daily history retention pass (spec 5.6; plan Task S5). Stub: the implementation lands in the next commit.
import type { JobData } from '../types.js';

export const DOCUMENT_HISTORY_RETENTION_JOB = 'document-history-retention';
/** Automatic versions younger than this are all kept. */
export const HISTORY_FULL_DAYS = 90;
/** Each document's history cap (sum of size_bytes). */
export const HISTORY_MAX_BYTES = 20 * 1024 * 1024;

export function documentHistoryRetentionKey(_day: Date): string {
  throw new Error('not implemented');
}

export function nextDocumentHistoryRetentionRun(_now: Date): Date {
  throw new Error('not implemented');
}

export async function ensureDocumentHistoryRetention(_now = new Date()): Promise<void> {
  throw new Error('not implemented');
}

export async function thinHistory(_now: Date, _opts: { orgId?: string; batchSize?: number; maxBatches?: number } = {}): Promise<{ removedVersions: number }> {
  throw new Error('not implemented');
}

export async function handleDocumentHistoryRetention(_job: JobData): Promise<void> {
  throw new Error('not implemented');
}

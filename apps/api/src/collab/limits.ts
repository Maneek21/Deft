// Live-editing limits (spec 5.4; plan Task F7). R1 checks each number with a
// load test. Tests lower them with setCollabLimitsForTest.
import * as Y from 'yjs';

export type CollabLimits = {
  /** Documents loaded (or reserved for loading) in this process at once. */
  maxLoadedDocuments: number;
  /** The most the memory estimate (encoded bytes × the heap factor, summed, copies included) may reach; the last GROWTH_ROOM of it is not for opening documents. */
  memoryBudgetBytes: number;
  /** A document's encoded live state at which `deft_meta.size_warning` turns on. */
  docWarnBytes: number;
  /** A document's encoded live state may not grow past this (deletions always pass). */
  docMaxBytes: number;
  /** Live connections (and connections still authenticating) to one document. */
  maxConnectionsPerDocument: number;
  /** How long a document stays loaded after its last connection leaves. */
  unloadAfterMs: number;
};

function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const COLLAB_LIMITS: CollabLimits = {
  maxLoadedDocuments: positiveIntEnv('DEFT_COLLAB_MAX_LOADED_DOCUMENTS', 40),
  memoryBudgetBytes: positiveIntEnv('DEFT_COLLAB_MEMORY_BUDGET_BYTES', 104_857_600),
  docWarnBytes: 1_048_576,
  docMaxBytes: 2_097_152,
  maxConnectionsPerDocument: 25,
  unloadAfterMs: 30_000,
};

/**
 * Heap bytes a loaded document costs per byte of its encoded Yjs state.
 * Measured 26 Nov 2026 on Node 24.14 with yjs 13.6.33: the heap growth
 * (process.memoryUsage().heapUsed after two forced collections) of applying
 * an encoded state to a fresh Y.Doc that stays referenced, the median of five
 * loads each:
 * - a document built in one go from JSON (headings and paragraphs):
 *   1.06 MB encoded → 8.66×, 2.12 MB → 8.28×;
 * - a document typed by three people over time (small inserts at scattered
 *   places, some deletions): 1.12 MB → 12.94×, 2.16 MB → 12.65×.
 * The constant takes the edited case, rounded up. R1 checks it under load.
 */
export const HEAP_FACTOR = 13;

/**
 * Heap bytes a loaded spreadsheet costs per byte of its encoded Yjs state,
 * with the derived snapshot kept beside it. Measured 24 Dec 2026 on Node
 * 22.24 with yjs 13.6.33 at 40,000 cells: 14.5× (text, numbers and formulas),
 * 15.4× (numbers), 14.7× (typed by three people in random order, a fifth of
 * the cells overwritten). A copy made to check or write a sheet is counted
 * on its own, while it exists.
 */
export const SHEET_HEAP_FACTOR = 16;

/** The least a document counts in the memory estimate until it has loaded (never more than the largest document would). */
export const MIN_RESERVED_BYTES = 1024 * 1024;

/**
 * What a document that has no stored live state yet may encode to, per byte
 * of its stored JSON. Measured 24 Dec 2026: 0.85–0.95 for text, 1.22–1.36 for sheets.
 */
export const UNSTORED_STATE_FACTOR = 1.5;

/** The share of the memory budget kept for documents already open to grow into: no document is opened into it. */
export const GROWTH_ROOM = 0.15;

/** A WebSocket frame larger than this is refused by the socket itself (close 1009). */
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;

/** One client's awareness state (cursor, name, colour) larger than this is dropped, not re-broadcast. */
export const AWARENESS_STATE_MAX_BYTES = 16 * 1024;

/**
 * The awareness client ids one connection may hold states for: the first it
 * uses. An editor tab has one; states under any other id are dropped.
 */
export const AWARENESS_CLIENTS_PER_CONNECTION = 2;

/** The awareness states one frame may carry, in total; states past it are dropped. */
export const AWARENESS_FRAME_MAX_BYTES = 16 * 1024;

/** Whether live editing is on: `DEFT_DOCUMENTS_LIVE=off` is the emergency switch. */
export function liveEditingEnabled(): boolean {
  return process.env.DEFT_DOCUMENTS_LIVE !== 'off';
}

/** Lowers (or raises) limits for a test; the returned function restores the previous values. */
export function setCollabLimitsForTest(p: Partial<CollabLimits>): () => void {
  const previous = { ...COLLAB_LIMITS };
  Object.assign(COLLAB_LIMITS, p);
  return () => { Object.assign(COLLAB_LIMITS, previous); };
}

/**
 * Close codes for /collab. A client refused with `busy` or `crowded` shows the
 * read-only view from REST and tries again every 15 s; `liveOff` carries the
 * reason `paused` or `live_off`.
 */
export const COLLAB_CLOSE = {
  unauthenticated: 4401, forbidden: 4403, notFound: 4404, roleChanged: 4409,
  tooLarge: 4413, busy: 4429, crowded: 4430, liveOff: 4503,
} as const;

export type CollabCloseCode = keyof typeof COLLAB_CLOSE;

/** The byte length of a document's encoded Yjs state: the size every cap is measured in. */
export function encodedStateBytes(doc: Y.Doc): number {
  return Y.encodeStateAsUpdate(doc).byteLength;
}

/**
 * The size cap: a change is accepted when the document's encoded state after
 * it is within docMaxBytes, or no larger than before, so a document over the
 * cap can always shrink (deletions, splitting it up).
 */
export function withinSizeCap(beforeBytes: number, afterBytes: number): boolean {
  return afterBytes <= COLLAB_LIMITS.docMaxBytes || afterBytes <= beforeBytes;
}

/**
 * Below this projected size (the current approximate size plus the update's
 * own length) an update is accepted without measuring: 90% of docMaxBytes
 * (1.8 MB of 2 MB), which leaves room for the few bytes merging can add.
 */
export function fastAcceptBelowBytes(): number {
  return Math.floor(COLLAB_LIMITS.docMaxBytes * 0.9);
}

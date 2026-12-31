/**
 * Shared encodeStateWithSizeWarning wrapper for document-state-saved-db and its
 * child process: compares every call byte for byte against the two-step encode,
 * size-notice mark, and re-encode sequence.
 */
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import * as Y from 'yjs';
import { COLLAB_LIMITS } from '../../src/collab/limits.js';

const SIZE_WARNING_MAP = 'deft_meta';

export type EncodeCall = {
  hadNoticeBefore: boolean;
  hasNoticeAfter: boolean;
  state: Uint8Array;
  expectedBytes: number;
};

export const encodeCalls: EncodeCall[] = [];
export const mismatches: string[] = [];

type Observer = (call: EncodeCall, mismatch: string | null) => void;
let observer: Observer | null = null;

export function setEncodeCallObserver(fn: Observer | null): void {
  observer = fn;
}

export function resetCalls(): void {
  encodeCalls.length = 0;
  mismatches.length = 0;
}

export function assertWrapperClean(label: string, list: string[] = mismatches): void {
  assert.deepEqual(list, [], `${label}: wrapper observed mismatch against two-step encoding`);
}

function firstDiffOffset(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.byteLength, b.byteLength);
  for (let i = 0; i < len; i += 1) if (a[i] !== b[i]) return i;
  return len;
}

const actualSizeWarning = await import('../../src/collab/size-warning.js');
export const { hasSizeWarning } = actualSizeWarning;

function twoStepEncode(copy: Y.Doc): { state: Uint8Array; hasNotice: boolean } {
  const first = Y.encodeStateAsUpdate(copy);
  const meta = copy.getMap(SIZE_WARNING_MAP);
  if (first.byteLength >= COLLAB_LIMITS.docWarnBytes && meta.get('size_warning') !== true) {
    copy.transact(() => meta.set('size_warning', true), actualSizeWarning.SYSTEM_ORIGIN);
  }
  return { state: Y.encodeStateAsUpdate(copy), hasNotice: meta.get('size_warning') === true };
}

export function wrappedEncodeStateWithSizeWarning(doc: Y.Doc): Uint8Array {
  const hadNoticeBefore = hasSizeWarning(doc);
  const copy = new Y.Doc();
  let actual: Uint8Array;
  try {
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    copy.clientID = doc.clientID;
    actual = actualSizeWarning.encodeStateWithSizeWarning(doc);
    const hasNoticeAfter = hasSizeWarning(doc);
    const expected = twoStepEncode(copy);
    const equal = Buffer.from(actual).equals(Buffer.from(expected.state));
    const callNo = encodeCalls.length + 1;
    const call: EncodeCall = { hadNoticeBefore, hasNoticeAfter, state: new Uint8Array(actual), expectedBytes: expected.state.byteLength };
    encodeCalls.push(call);
    let mismatch: string | null = null;
    if (!equal || hasNoticeAfter !== expected.hasNotice) {
      const diffAt = equal ? -1 : firstDiffOffset(actual, expected.state);
      mismatch = `call #${callNo}: encoded ${actual.byteLength} bytes (notice ${hadNoticeBefore} -> ${hasNoticeAfter}) `
        + `differs from two-step ${expected.state.byteLength} bytes (notice -> ${expected.hasNotice}) at byte ${diffAt}`;
      mismatches.push(mismatch);
    }
    observer?.(call, mismatch);
  } finally {
    copy.destroy();
  }
  return actual;
}

mock.module(new URL('../../src/collab/size-warning.js', import.meta.url).href, {
  namedExports: { ...actualSizeWarning, encodeStateWithSizeWarning: wrappedEncodeStateWithSizeWarning },
});

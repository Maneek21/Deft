// Saving a task's description without losing anybody's words. A save names the version the text was based on. When only
// other parts of the task changed since, it is sent again with the new version. When the description itself changed, the
// save stops: the caller shows both texts and the person chooses.
import { taskDescriptionBlocks, taskDescriptionHtml } from '@deft/shared/rich-text';
import { readChatDraft, writeChatDraft } from './chat-drafts';
import { projectDeletedText } from './deleted-project';
import { pausedResponseMessage } from './paused-notice';

/** A description as the server held it, and when. */
export type SavedDescription = { description: string | null; updated_at: string; project_deleted?: boolean };
export type DescriptionSaveResult =
  | { kind: 'saved'; task: Record<string, unknown> & SavedDescription }
  | { kind: 'changed'; other: SavedDescription };

/** Changes to the rest of the task that may slip in between, one after another, before the save gives up. */
const SAVE_TRIES = 5;

/** Refused for good, with the server's own sentence: sending the same words again would not help. */
export class DescriptionRefused extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

export const sameDescription = (a: string | null | undefined, b: string | null | undefined) =>
  (a ?? '') === (b ?? '') || taskDescriptionHtml(a) === taskDescriptionHtml(b);

export async function saveTaskDescription(
  patch: (body: { description: string; expected_updated_at?: string }) => Promise<Response>,
  base: SavedDescription | undefined,
  html: string,
): Promise<DescriptionSaveResult> {
  let version = base?.updated_at;
  for (let tries = 0; tries < SAVE_TRIES; tries += 1) {
    const response = await patch({ description: html, ...(version ? { expected_updated_at: version } : {}) });
    if (response.ok) return { kind: 'saved', task: await response.json() };
    if (response.status === 403 || response.status === 404) {
      throw new DescriptionRefused('This task is no longer available.', response.status);
    }
    const paused = await pausedResponseMessage(response);
    if (paused) throw Object.assign(new Error(paused), { code: 'PAUSED' });
    const refusal = response.status === 409 ? await response.json().catch(() => null) : null;
    const projectDeleted = projectDeletedText(refusal);
    if (projectDeleted) throw new DescriptionRefused(projectDeleted);
    const current = refusal?.code === 'TASK_STALE' ? refusal.current_task : null;
    if (!current) break;
    // An earlier try arrived and only its answer was lost.
    if (sameDescription(current.description, html)) return { kind: 'saved', task: current };
    if (!sameDescription(current.description, base?.description)) return { kind: 'changed', other: { description: current.description, updated_at: current.updated_at } };
    version = current.updated_at;
  }
  throw new Error('Description could not be saved. Try again.');
}

/** Whether two versions hold the same blocks, each the same number of times, and only the order differs. */
export function onlyOrderDiffers(mine: string, other: string): boolean {
  const left = taskDescriptionBlocks(mine), right = taskDescriptionBlocks(other);
  if (left.length !== right.length || left.every((block, at) => block === right[at])) return false;
  const counts = new Map<string, number>();
  for (const block of left) counts.set(block, (counts.get(block) ?? 0) + 1);
  return right.every((block) => {
    const more = counts.get(block) ?? 0;
    counts.set(block, more - 1);
    return more > 0;
  });
}

// Keep both versions in order, sharing the longest common subsequence of whole
// blocks. Matching the first available blank line can duplicate everything before it.
export function combineDescriptions(_base: string, mine: string, other: string): string {
  const left = taskDescriptionBlocks(mine);
  const right = taskDescriptionBlocks(other);
  let start = 0, a = left.length, b = right.length;
  while (start < a && start < b && left[start] === right[start]) start++;
  while (a > start && b > start && left[a - 1] === right[b - 1]) { a--; b--; }

  const rows = a - start, cols = b - start;
  const result = left.slice(0, start);
  let i = 0, j = 0;
  // Bound the comparison table to 2 MiB, including its empty row and column.
  const stride = cols + 1;
  if (rows && cols && (rows + 1) * stride <= 1_048_576) {
    const lengths = new Uint16Array((rows + 1) * stride);
    for (let x = rows - 1; x >= 0; x--) {
      for (let y = cols - 1; y >= 0; y--) {
        const at = x * stride + y;
        lengths[at] = left[start + x] === right[start + y]
          ? 1 + lengths[at + stride + 1]!
          : Math.max(lengths[at + stride]!, lengths[at + 1]!);
      }
    }
    while (i < rows && j < cols) {
      const at = i * stride + j;
      if (left[start + i] === right[start + j]) {
        result.push(left[start + i++]!);
        j++;
      } else if (lengths[at + stride]! >= lengths[at + 1]!) {
        result.push(left[start + i++]!);
      } else {
        result.push(right[start + j++]!);
      }
    }
  } else if (rows && cols) {
    // For much larger edits, match in linear space. Skip only extra occurrences
    // on either side. If the order conflicts, preserve both remaining sections.
    const extra = new Map<string, number>();
    const count = (block: string) => extra.get(block) ?? 0;
    for (let x = start; x < a; x++) extra.set(left[x]!, count(left[x]!) + 1);
    for (let y = start; y < b; y++) extra.set(right[y]!, count(right[y]!) - 1);
    while (i < rows && j < cols) {
      const mine = left[start + i]!, theirs = right[start + j]!;
      if (mine === theirs) {
        result.push(mine);
        i++;
        j++;
      } else if (count(mine) > 0) {
        result.push(mine);
        extra.set(mine, count(mine) - 1);
        i++;
      } else if (count(theirs) < 0) {
        result.push(theirs);
        extra.set(theirs, count(theirs) + 1);
        j++;
      } else break;
    }
  }
  return result.concat(left.slice(start + i, a), right.slice(start + j)).join('');
}

// What was typed and is not on the server yet stays in this browser tab, beside the chat drafts and under their rules
// (whose they are, when they go), so closing the panel loses nothing.
const DRAFT_MAX_BYTES = 1024 * 1024;
export type DescriptionDraft = { html: string; base: SavedDescription; refusal?: string; useMine?: boolean };

export function keepDescriptionDraft(key: string | null, html: string, base: SavedDescription | undefined, refusal?: string, useMine?: boolean): void {
  if (base) writeChatDraft(key, { type: 'doc', attrs: { html, refusal, useMine, base: { description: base.description, updated_at: base.updated_at } } }, DRAFT_MAX_BYTES);
}

export function keptDescriptionDraft(key: string | null): DescriptionDraft | null {
  const kept = readChatDraft(key)?.attrs as Partial<DescriptionDraft> | undefined;
  return typeof kept?.html === 'string' && typeof kept.base?.updated_at === 'string' ? kept as DescriptionDraft : null;
}

export function dropDescriptionDraft(key: string | null): void {
  writeChatDraft(key, null);
}

/** `html` is on the server. Words typed since then stay kept, now based on it. */
export function settleDescriptionDraft(key: string | null, html: string, saved: SavedDescription | undefined): void {
  const kept = keptDescriptionDraft(key);
  if (kept?.refusal) return;
  if (!kept || kept.html === html) dropDescriptionDraft(key);
  else keepDescriptionDraft(key, kept.html, saved);
}

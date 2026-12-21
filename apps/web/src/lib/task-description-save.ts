// Saving a task's description without losing anybody's words. A save names the version the text was based on. When only
// other parts of the task changed since, it is sent again with the new version. When the description itself changed, the
// save stops: the caller shows both texts and the person chooses.
import { readChatDraft, writeChatDraft } from './chat-drafts';
import { projectDeletedText } from './deleted-project';

/** A description as the server held it, and when. */
export type SavedDescription = { description: string | null; updated_at: string };
export type DescriptionSaveResult =
  | { kind: 'saved'; task: Record<string, unknown> & SavedDescription }
  | { kind: 'changed'; other: SavedDescription };

/** Changes to the rest of the task that may slip in between, one after another, before the save gives up. */
const SAVE_TRIES = 5;

/** Refused for good, with the server's own sentence: sending the same words again would not help. */
export class DescriptionRefused extends Error {}

export const sameDescription = (a: string | null | undefined, b: string | null | undefined) => (a ?? '') === (b ?? '');

export async function saveTaskDescription(
  patch: (body: { description: string; expected_updated_at?: string }) => Promise<Response>,
  base: SavedDescription | undefined,
  html: string,
): Promise<DescriptionSaveResult> {
  let version = base?.updated_at;
  for (let tries = 0; tries < SAVE_TRIES; tries += 1) {
    const response = await patch({ description: html, ...(version ? { expected_updated_at: version } : {}) });
    if (response.ok) return { kind: 'saved', task: await response.json() };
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
  throw new Error('Description could not be saved. Retry before notifying.');
}

/**
 * Both texts in one: the other version, with every part of mine that it does not hold put after the part it followed in
 * my text. A part I did not write, one that was there before we both began, is not brought back when they removed it.
 */
export function combineDescriptions(base: string, mine: string, other: string): string {
  const parts = (html: string) => Array.from(new DOMParser().parseFromString(html, 'text/html').body.children, (part) => part.outerHTML);
  const before = new Set(parts(base));
  const combined = parts(other);
  let at = 0;
  for (const part of parts(mine)) {
    const held = combined.indexOf(part);
    if (held >= 0) at = held + 1;
    else if (!before.has(part) && part !== '<p></p>') combined.splice(at++, 0, part);
  }
  return combined.join('');
}

// What was typed and is not on the server yet stays in this browser tab, beside the chat drafts and under their rules
// (whose they are, when they go), so closing the panel loses nothing.
const DRAFT_MAX_BYTES = 1024 * 1024;
export type DescriptionDraft = { html: string; base: SavedDescription };

export function keepDescriptionDraft(key: string | null, html: string, base: SavedDescription | undefined): void {
  if (base) writeChatDraft(key, { type: 'doc', attrs: { html, base: { description: base.description, updated_at: base.updated_at } } }, DRAFT_MAX_BYTES);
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
  if (!kept || kept.html === html) dropDescriptionDraft(key);
  else keepDescriptionDraft(key, kept.html, saved);
}

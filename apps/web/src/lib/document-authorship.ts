// Who wrote what in a document (S6), named for this viewer. S5's routes
// answer ids only (GET /api/documents/:id/authors, and each compare change's
// `credited`); every name comes from the viewer's members list (`names`,
// which the people rule already filtered). An id not in it is never looked
// up: it reads as "A collaborator", the label carets and agent highlights
// use. An agent's edit reads as the person who asked, via the agent.

import { collaboratorName, HIDDEN_COLLABORATOR } from '@/lib/collab-people';
import { formatRelative } from '@/lib/time';

/** Who wrote a block: the person, and the agent when an agent wrote it for them. Ids only. */
export type BlockWriter = { user_id: string | null; agent_user_id: string | null };
export type BlockAuthor = { created_by: BlockWriter | null; last_by: BlockWriter; last_at: string };

/** A writer as the viewer reads them, and whether an agent made the edit. */
export function writerName(writer: BlockWriter | null | undefined, names: ReadonlyMap<string, string>): { text: string; agent: boolean } {
  const person = writer?.user_id ?? null;
  const agent = writer?.agent_user_id ?? null;
  if (agent && person && agent !== person) return { text: `${collaboratorName(names, person)} via ${collaboratorName(names, agent)}`, agent: true };
  if (agent) return { text: collaboratorName(names, agent), agent: true };
  if (person) return { text: collaboratorName(names, person), agent: false };
  return { text: HIDDEN_COLLABORATOR, agent: false };
}

/** The same writer: the same person and the same agent, by id (two hidden people both read "A collaborator"). */
const sameWriter = (a: BlockWriter, b: BlockWriter) =>
  (a.user_id ?? null) === (b.user_id ?? null) && (a.agent_user_id ?? null) === (b.agent_user_id ?? null);

/**
 * The hover line for a block. The time is when the block was last written, so it sits beside whoever wrote it last
 * (6b final review M1): "Written by {creator} · Last changed by {last}, {time}", or "Written by {name}, {time}" when
 * the writer also changed it last. A block from before authorship was kept (no `created_by`) reads
 * "Last changed by {name}, {time}".
 */
export function authorshipLine(author: BlockAuthor, names: ReadonlyMap<string, string>, relative: (iso: string) => string = formatRelative): string {
  const time = relative(author.last_at);
  const last = writerName(author.last_by, names).text;
  if (!author.created_by) return `Last changed by ${last}, ${time}`;
  const created = writerName(author.created_by, names).text;
  if (sameWriter(author.created_by, author.last_by)) return `Written by ${created}, ${time}`;
  return `Written by ${created} · Last changed by ${last}, ${time}`;
}

/** The distinct writers credited with a change, in order, each named once. */
export function creditedNames(credited: readonly BlockWriter[], names: ReadonlyMap<string, string>): Array<{ text: string; agent: boolean }> {
  const seen = new Set<string>();
  const out: Array<{ text: string; agent: boolean }> = [];
  for (const credit of credited) {
    const named = writerName(credit, names);
    if (seen.has(named.text)) continue;
    seen.add(named.text);
    out.push(named);
  }
  return out;
}

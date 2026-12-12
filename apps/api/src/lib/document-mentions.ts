// Mentions in document bodies (spec 5.5 "Mentions"; plan Task S3). Behind
// DEFT_NATIVE_MENTIONS_ENABLED: with it off, nothing here reads, writes or
// queues anything.
//
// A document is a native-mention source (`source_kind 'document'`). Its
// references are its `nativeMention` nodes (lib/native-mentions.ts,
// documentMentionContent), never text that merely looks like a token.
//
// - After every derived store (F7's stored listeners) whose content holds a
//   mention, or held one before, the document's reference state is
//   reconciled: `native_reference_states` then lists what it mentions, which
//   feeds each mentioned document's "Mentioned in" list.
// - When someone it mentions hasn't been told yet, or someone told is no
//   longer mentioned, the publication job is queued as the store's author
//   (who publishes; each notice names who put the tag in, below): its
//   first editor (the one with the most updates); else, for a store
//   holding only Defty's write, the person who asked; else, for a store
//   holding only an employee's write, that employee as its own user (the
//   first in the event's `agentUserIds`; a write names one), as S1's employee
//   comments are (fix round 1). A guest author queues it too (G1, the owner's
//   ruling of 4 Dec 2026): a guest's mention in a document tells the person
//   only when they can open the document AND the guest can already see them
//   (the people rule for guests); anyone else is told nothing. A document
//   body is the only source besides chat a guest publishes from
//   (publishNativeMentions). Publication tells each newly mentioned person
//   once (`published_person_ids`), only someone who can open the document
//   (F3, nativeSourceAccessSql) and whom the author can see (the people
//   rule), never the author and never an agent; the delivery is one
//   `document_mention` notification (native-mentions.ts,
//   deliverDocumentMention). The author isn't told, but someone told stays
//   told whoever saves next, so editors taking turns never tell each other
//   twice. Removing a mention and adding it back in a later store tells them
//   again, as for chat.
// - Each person's tag records who put it in (169), since one store holds
//   several people's edits: the live server's credit for the tag
//   (`mentionCredits`), else, for a store that carries none, its only
//   contributor. The notice comes from them, in this store or a later one; a
//   tag whose author isn't known is announced without a name, and someone who
//   tags themselves is told nothing.
// - A created document is reconciled, and the people it mentions from the
//   start count as told: a copy, a template or an import is not news.
//   A deleted or restored document is reconciled, so its references drop out
//   and come back.
//
// A direct SQL write to `documents` is not scanned (controller ruling 1).
// Comment mentions are told by lib/document-comments.ts (S1), never here.
// Task keys in documents are F15's (lib/document-cross-references.ts).
import { and, eq, inArray, sql } from 'drizzle-orm';
import { documents } from '@deft/db/documents';
import { agentEmployees, orgMembers, users } from '@deft/db/schema';
import { nativeReferenceStates } from '@deft/db/schema';
import { onDocumentStored, type DocumentStoredEvent } from '../collab/persistence.js';
import { db } from './db.js';
import { onDocumentEvent, type DocumentLifecycleEvent } from './document-events.js';
import { documentMentionContent, nativeContentHash, nativeMentionsEnabled, reconcileNativeMentions } from './native-mentions.js';
import { enqueue, QUEUE_NAMES } from './queues.js';
import type { NativeMentionRef } from '@deft/shared';

const personIds = (refs: Array<Pick<NativeMentionRef, 'resource_type' | 'resource_id'>>): string[] =>
  refs.filter((ref) => ref.resource_type === 'person').map((ref) => ref.resource_id);

async function hasState(orgId: string, documentId: string): Promise<boolean> {
  const [state] = await db.select({ id: nativeReferenceStates.id }).from(nativeReferenceStates).where(and(
    eq(nativeReferenceStates.org_id, orgId), eq(nativeReferenceStates.source_kind, 'document'), eq(nativeReferenceStates.source_id, documentId),
  )).limit(1);
  return Boolean(state);
}

type Author = { userId: string; employeeId?: string };

/**
 * Who a store's mentions are published as (the header), or null: the first
 * editor, else Defty's asker, else the employee whose write it holds. A
 * guest is an author (G1): publication then tells only the people the guest
 * can see. An inactive member, Defty's own user or an inactive employee is
 * null: publication would refuse them.
 */
async function storeAuthor(e: DocumentStoredEvent): Promise<Author | null> {
  const person = e.editorIds[0] ?? e.askerIds[0];
  if (person) {
    const [member] = await db.select({ id: orgMembers.id }).from(orgMembers).innerJoin(users, eq(users.id, orgMembers.user_id))
      .where(and(eq(orgMembers.org_id, e.orgId), eq(orgMembers.user_id, person), eq(orgMembers.is_active, true), eq(users.kind, 'human')))
      .limit(1);
    return member ? { userId: person } : null;
  }
  const agentUserId = e.agentUserIds[0];
  if (!agentUserId) return null;
  const [employee] = await db.select({ id: agentEmployees.id }).from(agentEmployees)
    .innerJoin(users, and(eq(users.id, agentEmployees.user_id), eq(users.agent_employee_id, agentEmployees.id)))
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, agentEmployees.org_id), eq(orgMembers.is_active, true)))
    .where(and(eq(agentEmployees.org_id, e.orgId), eq(agentEmployees.user_id, agentUserId),
      eq(agentEmployees.is_active, true), eq(agentEmployees.is_deleted, false)))
    .limit(1);
  return employee ? { userId: agentUserId, employeeId: employee.id } : null;
}

/**
 * Who put each person's tag in, for the tags this store brought (the header): the person, or the employee whose own
 * write it was. Undefined where it can't be known: never a guess.
 */
function tagAuthors(e: DocumentStoredEvent): (personId: string) => string | undefined {
  const credits = e.mentionCredits;
  if (credits) {
    return (personId) => {
      const credit = Object.hasOwn(credits, personId) ? credits[personId] : undefined;
      return credit?.userId ?? credit?.agentUserId ?? undefined;
    };
  }
  // Defty writes for the person who asked, so its own user isn't another contributor.
  const contributors = new Set([...e.editorIds, ...e.askerIds, ...(e.askerIds.length > 0 ? [] : e.agentUserIds)]);
  const [only] = contributors;
  return () => (contributors.size === 1 ? only : undefined);
}

/** A derived store: reconciles the document's references and queues the publication when the people mentioned changed. */
export async function scanStoredDocumentMentions(e: DocumentStoredEvent): Promise<void> {
  if (e.kind === 'spreadsheet') return;
  if (!nativeMentionsEnabled()) return;
  if (!documentMentionContent(e.json) && !documentMentionContent(e.previousJson) && !(await hasState(e.orgId, e.documentId))) return;
  const source = { kind: 'document' as const, id: e.documentId };
  const reconciled = await reconcileNativeMentions(e.orgId, source, { previous: documentMentionContent(e.previousJson), addedBy: tagAuthors(e) });
  // Over the reference limit the document is quarantined (no references) and nobody is told.
  if (!reconciled || reconciled.quarantined) return;
  // A later store is already in place: its own run says who put in the tags only it holds.
  if (reconciled.current.content !== documentMentionContent(e.json)) return;
  const author = await storeAuthor(e);
  if (!author) return;
  // As publication counts it: someone told stays told, and the publisher isn't told of a tag nobody is known to have put in.
  const mentioned = personIds(reconciled.refs);
  const told = reconciled.state.published_person_ids;
  const known = new Set(reconciled.state.current_refs.filter((ref) => ref.added_by).map((ref) => ref.resource_id));
  const untold = mentioned.filter((id) => !told.includes(id) && (known.has(id) || id !== author.userId));
  if (untold.length === 0 && told.every((id) => mentioned.includes(id))) return;
  await enqueue(QUEUE_NAMES.AGENT_JOBS, 'native-mention-publish', {
    orgId: e.orgId, actorUserId: author.userId, source, contentHash: nativeContentHash(reconciled.current.content),
    ...(author.employeeId ? { actorEmployeeId: author.employeeId } : {}),
  }, { orgId: e.orgId, dedupeKey: `native-publish:document:${e.documentId}:${e.revision}`, maxAttempts: 5 });
}

/** Created, deleted and restored documents: their references follow (the header). */
export async function reconcileDocumentLifecycle(e: DocumentLifecycleEvent): Promise<void> {
  if (!nativeMentionsEnabled() || !['created', 'deleted', 'restored'].includes(e.type)) return;
  const candidates = await db.select({ id: documents.id }).from(documents).where(and(
    eq(documents.org_id, e.orgId), inArray(documents.id, e.documentIds),
    sql`(${documents.content_text} LIKE '%[[deft:%' OR EXISTS (SELECT 1 FROM native_reference_states lifecycle_state
      WHERE lifecycle_state.org_id = ${documents.org_id} AND lifecycle_state.source_kind = 'document'
        AND lifecycle_state.source_id = ${documents.id}))`,
  ));
  for (const { id } of candidates) {
    const reconciled = await reconcileNativeMentions(e.orgId, { kind: 'document', id });
    if (e.type !== 'created' || !reconciled || reconciled.state.publication_revision !== 0) continue;
    const present = personIds(reconciled.refs);
    if (present.length === 0) continue;
    await db.update(nativeReferenceStates).set({ published_person_ids: present, updated_at: new Date() }).where(and(
      eq(nativeReferenceStates.id, reconciled.state.id), eq(nativeReferenceStates.org_id, e.orgId),
      eq(nativeReferenceStates.publication_revision, 0),
    ));
  }
}

/** Starts both listeners (server.ts, next to the cross-reference listeners); returns the stop. */
export function startDocumentMentions(): () => void {
  const offStored = onDocumentStored(scanStoredDocumentMentions);
  const offLifecycle = onDocumentEvent(reconcileDocumentLifecycle);
  return () => {
    offStored();
    offLifecycle();
  };
}

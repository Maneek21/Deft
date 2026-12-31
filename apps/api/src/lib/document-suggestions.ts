// Agent edit suggestions (spec 5.7; plan Task M6, with the 25 Nov consult's
// changes): an agent's edit to a document that waits for the person who
// asked, who reviews it block by block, applies some or all of it, or
// rejects it. Where an edit lands is M5's (lib/document-edit-landing.ts);
// M7 wires the tools, and calls proposeDocumentEdit in the transaction that
// stores the `edit_document` action.
//
// A suggestion (document_suggestions, upgrade .156) belongs to one pending
// `edit_document` agent action. It keeps the document's content when it was
// proposed (base_json, read live: pending live edits included, never the
// lagging content_json) and its revision (base_revision), the operations
// (M4's DocumentEditOp), the content they give (proposed_json, with the new
// blocks' ids seeded by the action id, as the edit engine seeds them) and
// the top-level blocks they change. The action's params name the
// suggestion (`suggestion_id`) and never carry document text (rule C4).
//
// Who sees what (the 13 Nov rule and the consult): only the asker reviews,
// applies or rejects, with no owner or admin fallback; anyone else who can
// open the document gets 403 NOT_REQUESTER, anyone who can't a 404. The list
// shows everyone who can view the document how many suggestions wait and for
// whom: { pending, asker_name }, the name through the people-visibility
// rules ("A collaborator" for someone hidden from the viewer). base_json and
// proposed_json are read only for the asker, by reviewSuggestion; no audit
// or log line carries them.
//
// Conflicts: a changed block conflicts when its hash in the current document
// differs from its hash in base_json (a block the edit adds never does). The
// asker may apply a conflicted block anyway: they chose, and it replaces
// what is there now. Applying uses the reviewed result block by block, never
// the operations replayed (fix round 2): a chosen block the proposal has
// replaces the current one, or, when someone has deleted it since, goes back
// after its previous sibling in the proposal (M4's undo placement, the end
// when that neighbour isn't there or coming); a chosen block the proposal
// deletes is deleted, or counts as applied when it is already gone.
//
// A list the edit changes in several points can be taken point by point
// (@deft/doc-schema/list-points, the same rules in the review): the asker then
// names points in place of the list's block id, while the list hasn't changed
// since: the write checks that on the document as it is then (REVISION_CHANGED
// otherwise, and nothing is written), also when every point is named. The proposal applied holds the list with those
// points only, and `applied_block_ids` keeps the points, so the outcome is partial; every point is the list itself.
//
// Applying, from the document (POST /api/documents/:id/suggestions/:sid/apply
// { block_ids, revision }) or from the chat card, the Inbox or MCP, goes
// through the approval resolver's approveAction (lib/agent-approval-
// resolver.ts) as the asker. It holds the action's approval lease for the
// whole approval and, under it, after the reviewer rule and the source
// rooms, prepareSuggestionForApproval makes one atomic claim: pending to
// 'applying' with the blocks chosen (every block, from the card) and the
// revision they were reviewed at (the suggestion's own, from the card), only
// while the document is still at it. The claim carries a new claim token,
// and every later write by that request (putting the claim back, the
// executor's outcome, a failure's cancellation) matches it, so a request
// whose claim was taken over, or whose lease was lost, changes nothing (409
// SUGGESTION_ALREADY_RESOLVING). Only the lease holder claims: the claim is
// written on the lease's own connection, the session holding the lock, so it
// commits only while that lock is held (fix round 3). A request that loses
// the race waits for the lease (at most 10 s on the apply path) and then
// finds the action decided. A claim is taken over only once it is older than
// two minutes with its action still pending, and only by a request holding
// the lease. A moved document is 409 REVISION_CHANGED from the review, or
// REVIEW_IN_DOCUMENT from the card, which sends the asker to the review. A
// claim whose approval stops short goes back to pending before the lease is
// released.
//
// The executor (executeDocumentEditAction, the `edit_document` case of
// executeAction; moved here from M7) applies the claimed blocks with M4's
// engine (applyDocumentEditDirect with only the selected blocks), so the
// result is a direct edit of those blocks: the same `agent` version and
// credit, highlight, audit and undo. It writes through writeDocument with
// expectedRevision = reviewed_revision (rule C2) and reason 'suggestion',
// which a suggest-only drive allows. Before writing it checks again that the
// asker can still edit the document and, for an action from a chat, still
// keeps that chat (requesterKeepsSourceRoomsSql). The outcome commits with
// the content: 'accepted' when every changed block was applied, otherwise
// 'partially_accepted'. A document that moved on between the check and the
// write (REVISION_CHANGED), a busy live server (BUSY) or a claim that no
// longer carries this approval's token leaves the action pending again (the
// resolver reopens it, and puts back only a claim of its own); any other
// failure closes the suggestion ('cancelled') with the approval's error.
//
// Every terminal path calls syncSuggestionWithAction in its own transaction:
// approval (the executor), rejection (rejectAction), the 14-day expiry
// (expireStaleSuggestions), the room rule (lost-room-action-cancellation.ts)
// and access loss (cancelLostDocumentSuggestionsInTx, registered with
// onAccessLossInTx, so it runs in every access-loss transaction: chat member
// removed, workspace access ended, shares and drive members removed or
// lowered, documents moved or deleted). The 24-hour approval TTL
// (lib/attention-maintenance.ts) leaves `edit_document` actions alone.
//
// The daily job (workers/handlers/document-suggestion-expiry.ts) expires
// suggestions pending for 14 days: the action is closed as the room rule
// closes actions, and a `named` version note "Defty's suggestion from {date}
// expired without review" ({date} as d MMM yyyy, UTC) records it without
// changing the content. It also sweeps suggestions whose asker lost edit by a
// path no hook covers, and puts back in step a suggestion whose action ended
// some other way.
//
// The asker is told (Connected Documents A5). The transaction that closes a
// workspace's expired actions also queues one `document-suggestion-expired-
// notice` job (workers/handlers/document-suggestion-expired-notice.ts) with
// a reference to each asker's notice: a rollback queues nothing, and a commit
// always has its job. The expiry never sends a notice itself. The job sends
// each asker a `system` notification (subtype EXPIRED_SUGGESTION_SUBTYPE),
// titled with the document's current title, and only while the asker can
// open the document. lib/attention.ts makes it a `document` item, so it leaves
// their list, their count and the Inbox once they can't. Each notice has its
// own dedupe key and is written under an advisory lock on it, so a job that
// runs again, or twice at once, tells nobody twice. A database failure fails
// the job, and its retry delivers the notices already stored too.
import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, lte, sql, type SQL } from 'drizzle-orm';
import * as Y from 'yjs';
import { agentActions, agentEmployees, notifications, users } from '@deft/db/schema';
import { documents, documentSuggestions, documentVersions, type DocumentSuggestionStatus } from '@deft/db/documents';
import { blockHash, topLevelBlocks } from '@deft/doc-schema';
import { blockOfChange, listPointChanges, listWithPoints } from '@deft/doc-schema/list-points';
import { deriveContent, type JSONContent } from '../collab/persistence.js';
import { readCurrentDocument } from '../collab/server.js';
import type { ApprovalResolverResult } from './agent-approval-resolver.js';
import { loadActionRequesterIds, requesterActionColumns, type RequesterActionRow } from './agent-action-requester.js';
import { resolveAttentionBySource, syncNotificationToAttention } from './attention.js';
import { db, writeUnderDbAdvisoryLease, type DbAdvisoryLease } from './db.js';
import { sheetsEnabled } from './sheets-flag.js';
import { DEFTY_EMAIL } from './defty-identity.js';
import { documentRoleFor, roleAtLeast, visibleDocumentCondition } from './document-access.js';
import { emitVisibleNotifications } from './notification-delivery.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import { asStoredNotificationType, EXPIRED_SUGGESTION_SUBTYPE } from './notification-types.js';
import { enqueue, QUEUE_NAMES } from './queues.js';
import { DOCUMENT_ACCESS_LOST_RESOLUTION, onAccessLossInTx, type DocumentAccessChange } from './document-access-change.js';
import { applyDocumentEditDirect, applyOpsToJson, CHANGED_SINCE_READ_COPY, DocumentEditRefused, type DocumentEditOp } from './document-edit.js';
import {
  applySheetEditDirect,
  applySheetOpsToSnapshot,
  applySheetSuggestionProposal,
  cellHash,
  colMetaHash,
  colStateHash,
  expandSheetSelectionClosure,
  isSheetSuggestionPayload,
  parseSheetEditOps,
  rowCellsHash,
  SheetEditRefused,
  shownValue,
  type SheetEditOp,
  type SheetSuggestionEntryV1,
  type SheetSuggestionPayloadV1,
} from './sheet-edit.js';
import { readCurrentSheet } from './sheets.js';
import { cellKey, colIndexToLetter } from '@deft/sheet-schema';
import { createVersionInTx, HIDDEN_PERSON_NAME, isGuest } from './document-versions.js';
import { DocumentRefusal } from './documents.js';
import { DocumentWriteRefused } from './document-writer.js';
import { requesterKeepsSourceRoomsSql } from './module-action-visibility.js';
import { actionAskerAuthoritySql, ASKER_LOST_ACCESS_REASON, askerAuthoritySql, currentAgentActionSourceAuthoritySql } from './agent-channel-authority.js';
import { canSeePerson, peopleViewer, visiblePersonIds } from './people-visibility.js';
import { knownAppName } from './person-app-name.js';
import { markWorkIntentsExpiredForActions } from './work-intents.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Tx;
type SuggestionRow = typeof documentSuggestions.$inferSelect;

/** The agent action a suggestion belongs to (M7's tool). */
export const DOCUMENT_EDIT_ACTION = 'edit_document';
/**
 * The source of an edit_document action made over MCP (M8): an agent
 * employee's (its agent_employee_id set), or a person's own call with their
 * personal token or OAuth client (none). A person's own edit is written and
 * suggested as themselves: their MCP client has no user of its own.
 */
export const MCP_EDIT_SOURCE = 'mcp';

/** True for a person's own MCP edit (M8): source `mcp` and no employee. */
function isPersonOwnEdit(action: { source: string | null; agent_employee_id: string | null }): boolean {
  return action.source === MCP_EDIT_SOURCE && action.agent_employee_id === null;
}
/** A suggestion nobody reviews expires after this long. */
export const SUGGESTION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** Recorded on an action whose suggestion expired. Names nobody and quotes nothing. */
export const SUGGESTION_EXPIRED_REASON = 'Expired: nobody reviewed this suggestion within 14 days';
/** Recorded on an action cancelled because the person who asked can no longer edit the document. */
export const SUGGESTION_ACCESS_LOST_REASON = 'Cancelled: the person who asked can no longer edit this document';
/** M8 fix round 1 (I6): recorded when the agent employee that made the edit can no longer edit the document. */
export const SUGGESTION_AGENT_ACCESS_LOST_REASON = 'Cancelled: the agent that made this edit can no longer edit this document';
/** M8 fix round 1 (I6): a refusal at the write that neither the asker's nor the agent's role explains. Names nobody. */
export const SUGGESTION_NO_LONGER_ALLOWED_REASON = 'Cancelled: this edit is no longer allowed on this document';
/** M8 fix round 1 (I1 b): an agent employee's edit whose request (its work item) was cancelled. */
export const SUGGESTION_WORK_ITEM_CANCELLED_REASON = 'Cancelled: the request this edit answered was cancelled';
/** M8 fix round 1 (I1 b): an agent employee's edit whose source can no longer be read by the agent or the person who asked. */
export const SUGGESTION_SOURCE_LOST_REASON = 'Cancelled: the conversation or task this edit answered can no longer be read';
/**
 * A claim older than this whose approval never started was left by a request
 * that ended: the next approval of the action may take it over, and the daily
 * repair puts it back. Both write on their lease's own connection (fix round
 * 3), so only a writer that really holds the lease takes a claim over; age
 * alone never lets a request that lost its lease overwrite the holder's claim.
 */
const STALE_CLAIM_MS = 2 * 60 * 1000;
/** How long an apply from the document review waits for the action's approval lease. */
let applyLeaseWaitMs = 10_000;
export function suggestionApplyLeaseWaitMs(): number { return applyLeaseWaitMs; }
/** Test seam: the apply path's lease deadline. */
export function _setSuggestionApplyLeaseWaitForTest(ms: number): void { applyLeaseWaitMs = ms; }
/** Test seam: awaited inside preparation, after the lease check and just before the claim's write. */
let claimPauseForTest: ((actionId: string) => Promise<void>) | null = null;
export function _setSuggestionClaimPauseForTest(hook: ((actionId: string) => Promise<void>) | null): void { claimPauseForTest = hook; }
/**
 * Test seam (M8 fix round 3, R2): awaited in a chat-exception direct edit
 * once its early ownership check has passed, before its write
 * (`passed_early_check`), and when its ownership check inside the write
 * refuses it (`refused_in_write`).
 */
let directEditOwnershipHookForTest: ((stage: 'passed_early_check' | 'refused_in_write', documentId: string) => Promise<void>) | null = null;
export function _setDirectEditOwnershipHookForTest(
  hook: ((stage: 'passed_early_check' | 'refused_in_write', documentId: string) => Promise<void>) | null,
): void { directEditOwnershipHookForTest = hook; }
/** Test seam (M8 consult S-F2): awaited in a suggestion's apply after its checks, before its write waits for the document. */
let suggestionApplyBeforeWriteHookForTest: ((actionId: string) => Promise<void>) | null = null;
export function _setSuggestionApplyBeforeWriteHookForTest(hook: ((actionId: string) => Promise<void>) | null): void {
  suggestionApplyBeforeWriteHookForTest = hook;
}
/** Test seam (M8 consult confirm S-F2): awaited inside an employee suggestion's apply write, just before its checks there. */
let suggestionApplyInWriteHookForTest: ((actionId: string) => Promise<void>) | null = null;
export function _setSuggestionApplyInWriteHookForTest(hook: ((actionId: string) => Promise<void>) | null): void {
  suggestionApplyInWriteHookForTest = hook;
}
/** Rows handled per transaction by the daily passes; the next day takes the rest. */
const BATCH = 500;

const OPEN_STATUSES: DocumentSuggestionStatus[] = ['pending', 'applying'];

// ---------------------------------------------------------------------------
// Refusals (routes/documents.ts answers them with their status and code)

const notFound = () => new DocumentRefusal(404, 'NOT_FOUND', 'Suggestion not found');
const notRequester = () => new DocumentRefusal(403, 'NOT_REQUESTER', NOT_REQUESTER_MESSAGE);
const resolving = () => new DocumentRefusal(409, 'SUGGESTION_ALREADY_RESOLVING', 'This suggestion is already being applied, or has been settled');
const invalidBlocks = () => new DocumentRefusal(400, 'VALIDATION_ERROR', 'Choose changes from this suggestion');

const REVIEW_IN_DOCUMENT_MESSAGE = 'The document changed since this suggestion was made. Review it in the document.';
const REVISION_CHANGED_MESSAGE = 'The document changed since you reviewed this suggestion. Review it again.';
const NOTHING_TO_APPLY_MESSAGE = 'None of the changes you chose can be applied any more. Review the suggestion again.';
const RESOLVING_MESSAGE = 'This suggestion is already being applied, or has been settled';

/** Why approving an edit suggestion stopped before anything changed; the action is still pending. */
export type SuggestionApprovalCode = 'REVIEW_IN_DOCUMENT' | 'REVISION_CHANGED' | 'SUGGESTION_ALREADY_RESOLVING' | 'NOTHING_TO_APPLY' | 'BUSY' | 'FEATURE_DISABLED';
export type SuggestionApprovalRefusal = { code: SuggestionApprovalCode; message: string };

const SUGGESTION_APPROVAL_CODES: ReadonlySet<string> = new Set<SuggestionApprovalCode>([
  'REVIEW_IN_DOCUMENT', 'REVISION_CHANGED', 'SUGGESTION_ALREADY_RESOLVING', 'NOTHING_TO_APPLY', 'BUSY', 'FEATURE_DISABLED',
]);

/** True for the codes above: the routes answer them with 409 (503 for BUSY). */
export function isSuggestionApprovalCode(code: string): code is SuggestionApprovalCode {
  return SUGGESTION_APPROVAL_CODES.has(code);
}

// ---------------------------------------------------------------------------
// Content

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The document's current content with block ids, as a store derives it (the live state when loaded); null when missing or outside the schema. */
async function currentContent(x: Executor, orgId: string, documentId: string): Promise<JSONContent | null> {
  const state = await readCurrentDocument(documentId, orgId, x);
  if (!state) return null;
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    return deriveContent(doc).json;
  } catch {
    return null;
  } finally {
    doc.destroy();
  }
}

/** The top-level blocks of `json` by id. */
function blocksById(json: unknown): Map<string, JSONContent> {
  if (!isRecord(json)) return new Map();
  return new Map(topLevelBlocks(json as JSONContent).map((block) => [block.id, block.node]));
}

/** `ops` when every entry is a well-formed operation (M4's DocumentEditOp, with what the agent read), else VALIDATION_ERROR. */
function checkedOps(ops: unknown): DocumentEditOp[] {
  const fail = () => new DocumentRefusal(400, 'VALIDATION_ERROR', 'The edit holds an operation that is not valid');
  if (!Array.isArray(ops) || ops.length === 0) throw fail();
  return ops.map((op): DocumentEditOp => {
    if (!isRecord(op)) throw fail();
    const kind = op.op;
    const blockId = typeof op.block_id === 'string' && op.block_id.length > 0 ? op.block_id : null;
    const markdown = typeof op.markdown === 'string' ? op.markdown : null;
    const read = op.read === undefined ? {} : { read: op.read as JSONContent | null };
    if (kind === 'append' && markdown !== null) return { op: 'append', markdown };
    if (kind === 'delete' && blockId !== null) return { op: 'delete', block_id: blockId, ...read };
    if (kind === 'replace' && blockId !== null && markdown !== null) return { op: 'replace', block_id: blockId, markdown, ...read };
    if (kind === 'insert_after' && blockId !== null && markdown !== null) return { op: 'insert_after', block_id: blockId, markdown };
    throw fail();
  });
}

/**
 * The asker's choice as claimed: a list named itself is the whole block,
 * whatever points stand beside it. Null when it names something this
 * suggestion doesn't change.
 */
function chosenChanges(s: { changed_block_ids: string[]; base_json: unknown; proposed_json: unknown }, chosen: ReadonlySet<string>): string[] | null {
  const points = [...chosen].filter((id) => blockOfChange(id) !== id);
  if ([...chosen].some((id) => !s.changed_block_ids.includes(blockOfChange(id)))) return null;
  if (points.length === 0) return s.changed_block_ids.filter((id) => chosen.has(id));
  const base = blocksById(s.base_json);
  const proposed = blocksById(s.proposed_json);
  const out: string[] = [];
  for (const id of s.changed_block_ids) {
    const mine = points.filter((point) => blockOfChange(point) === id);
    const all = mine.length > 0 ? listPointChanges(id, base.get(id), proposed.get(id))?.map((change) => change.id) ?? [] : [];
    if (mine.some((point) => !all.includes(point))) return null;
    if (chosen.has(id)) out.push(id);
    else out.push(...mine);
  }
  return out;
}

/** What was applied, as it is stored: a list whose every point was chosen by its own id. */
function appliedChanges(s: { base_json: unknown; proposed_json: unknown }, selected: readonly string[]): string[] {
  const base = blocksById(s.base_json);
  const proposed = blocksById(s.proposed_json);
  const whole = new Set([...listsInPart(selected)].filter((id) =>
    listPointChanges(id, base.get(id), proposed.get(id))?.every((change) => selected.includes(change.id))));
  return [...new Set(selected.map((id) => (whole.has(blockOfChange(id)) ? blockOfChange(id) : id)))];
}

/** The lists chosen point by point. */
const listsInPart = (selected: readonly string[]) => new Set(selected.filter((id) => blockOfChange(id) !== id).map(blockOfChange));

/** The proposal with each list that was chosen point by point holding only its chosen points. */
function proposalWithPoints(s: { base_json: unknown; proposed_json: unknown }, selected: readonly string[]): JSONContent {
  const proposed = s.proposed_json as JSONContent;
  const inPart = listsInPart(selected);
  if (inPart.size === 0) return proposed;
  const base = blocksById(s.base_json);
  const chosen = new Set(selected);
  return { ...proposed, content: (proposed.content ?? []).map((node) => {
    const id = node.attrs?.id as string | undefined;
    const was = id === undefined ? undefined : base.get(id);
    return id !== undefined && was && inPart.has(id) ? listWithPoints(id, was, node, chosen) ?? was : node;
  }) };
}

function summaryOf(params: unknown): string {
  return isRecord(params) && typeof params.summary === 'string' ? params.summary.trim() : '';
}

/** The app a person's own edit came through, or null. */
const appNameOf = (params: unknown) => (isRecord(params) ? knownAppName(params.app_name) : null);

// ---------------------------------------------------------------------------
// Proposing

/**
 * Stores the agent's operations as a suggestion of the pending
 * `edit_document` action `actionId`, in the caller's transaction (M7: the
 * one that stores the action): the current content as the base, at its
 * revision, and the content the operations give. The asker needs edit on the
 * document (M5 refuses an edit for someone who can't make it). An operation
 * naming a block that isn't there refuses the whole suggestion
 * (DocumentEditRefused, BLOCK_NOT_FOUND), as a direct edit does. The action's
 * params gain `suggestion_id`. What changed since the agent read the document
 * stays in the proposal; where both changed the same words it shows the
 * agent's text, for the asker to compare with the document's.
 */
export async function proposeDocumentEdit(tx: Tx, i: { orgId: string; documentId: string; actionId: string; askerId: string;
  agentUserId: string; ops: DocumentEditOp[] }): Promise<{ suggestionId: string }> {
  const readOps = checkedOps(i.ops);
  // Stored without what the agent read.
  const ops = readOps.map((op) => {
    const { read: _read, ...plain } = op as DocumentEditOp & { read?: unknown };
    return plain as DocumentEditOp;
  });
  const [action] = await tx.select({
    action: agentActions.action, status: agentActions.approval_status, params: agentActions.params,
    source: agentActions.source, agent_employee_id: agentActions.agent_employee_id, user_id: agentActions.user_id,
  }).from(agentActions).where(and(eq(agentActions.id, i.actionId), eq(agentActions.org_id, i.orgId))).limit(1).for('update');
  if (!action || action.action !== DOCUMENT_EDIT_ACTION || action.status !== 'pending') {
    throw new DocumentRefusal(409, 'INVALID_STATE', 'This edit is not waiting for review');
  }
  const params = isRecord(action.params) ? action.params : {};
  if (params.document_id !== undefined && params.document_id !== i.documentId) {
    throw new DocumentRefusal(400, 'VALIDATION_ERROR', 'The edit names another document');
  }
  const [agent] = await tx.select({ kind: users.kind }).from(users).where(eq(users.id, i.agentUserId)).limit(1);
  // M8: a person's own MCP edit is suggested to themselves (their client has no user of its own).
  const ownSuggestion = isPersonOwnEdit(action) && agent?.kind === 'human' && i.agentUserId === i.askerId && action.user_id === i.askerId;
  if (agent?.kind !== 'agent' && !ownSuggestion) throw new DocumentRefusal(400, 'VALIDATION_ERROR', 'Only an agent suggests edits');
  const role = await documentRoleFor(i.askerId, i.orgId, i.documentId, tx);
  if (!role) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  if (!roleAtLeast(role, 'edit')) throw new DocumentRefusal(403, 'FORBIDDEN_ROLE', 'Suggesting an edit needs can edit');

  // The revision first: content read after it is at least as new, so a later store only ever sends the asker to review.
  const [doc] = await tx.select({ revision: documents.revision, kind: documents.kind }).from(documents)
    .where(and(eq(documents.id, i.documentId), eq(documents.org_id, i.orgId), eq(documents.is_deleted, false))).limit(1);
  if (!doc) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  if (doc.kind === 'spreadsheet') throw new DocumentRefusal(400, 'WRONG_DOCUMENT_KIND', 'Use write_sheet_cells to edit a spreadsheet');
  const base = await currentContent(tx, i.orgId, i.documentId);
  if (!base) throw new DocumentWriteRefused('INVALID_CONTENT');
  const merged = applyOpsToJson(base, readOps, { idSeed: i.actionId });
  const preview = merged.conflictBlockIds.length > 0 ? applyOpsToJson(base, ops, { idSeed: i.actionId }) : merged;
  if (preview.missingBlockIds.length > 0) throw new DocumentEditRefused('BLOCK_NOT_FOUND', preview.missingBlockIds);
  if (preview.changedBlockIds.length === 0) throw new DocumentRefusal(400, 'VALIDATION_ERROR', 'The edit changes nothing');

  const [created] = await tx.insert(documentSuggestions).values({
    org_id: i.orgId,
    document_id: i.documentId,
    action_id: i.actionId,
    asker_user_id: i.askerId,
    agent_user_id: i.agentUserId,
    base_json: base,
    base_revision: doc.revision,
    ops,
    proposed_json: preview.json,
    changed_block_ids: preview.changedBlockIds,
  }).returning({ id: documentSuggestions.id });
  await tx.update(agentActions)
    .set({ params: { ...params, document_id: i.documentId, suggestion_id: created!.id }, updated_at: new Date() })
    .where(and(eq(agentActions.id, i.actionId), eq(agentActions.org_id, i.orgId)));
  return { suggestionId: created!.id };
}

/**
 * Proposes a spreadsheet edit suggestion under `agent_actions { action: 'edit_document' }`
 * (spec §8.2). Stores a compact `{ format: 'sheet.v1', ... }` payload in `document_suggestions`
 * while `agent_actions.params` keeps only `{ document_id, summary, suggestion_id }` (zero cell text).
 */
export async function proposeSheetEdit(tx: Tx, i: {
  orgId: string;
  documentId: string;
  actionId: string;
  askerId: string;
  agentUserId: string;
  ops: readonly SheetEditOp[];
}): Promise<{ suggestionId: string }> {
  if (!sheetsEnabled()) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  const ops = parseSheetEditOps(i.ops);
  const [action] = await tx.select({
    action: agentActions.action, status: agentActions.approval_status, params: agentActions.params,
    source: agentActions.source, agent_employee_id: agentActions.agent_employee_id, user_id: agentActions.user_id,
  }).from(agentActions).where(and(eq(agentActions.id, i.actionId), eq(agentActions.org_id, i.orgId))).limit(1).for('update');
  if (!action || action.action !== DOCUMENT_EDIT_ACTION || action.status !== 'pending') {
    throw new DocumentRefusal(409, 'INVALID_STATE', 'This edit is not waiting for review');
  }
  const params = isRecord(action.params) ? action.params : {};
  if (params.document_id !== undefined && params.document_id !== i.documentId) {
    throw new DocumentRefusal(400, 'VALIDATION_ERROR', 'The edit names another document');
  }
  const [agent] = await tx.select({ kind: users.kind }).from(users).where(eq(users.id, i.agentUserId)).limit(1);
  const ownSuggestion = isPersonOwnEdit(action) && agent?.kind === 'human' && i.agentUserId === i.askerId && action.user_id === i.askerId;
  if (agent?.kind !== 'agent' && !ownSuggestion) throw new DocumentRefusal(400, 'VALIDATION_ERROR', 'Only an agent suggests edits');
  const role = await documentRoleFor(i.askerId, i.orgId, i.documentId, tx);
  if (!role) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  if (!roleAtLeast(role, 'edit')) throw new DocumentRefusal(403, 'FORBIDDEN_ROLE', 'Suggesting an edit needs can edit');

  const [doc] = await tx.select({ revision: documents.revision, kind: documents.kind }).from(documents)
    .where(and(eq(documents.id, i.documentId), eq(documents.org_id, i.orgId), eq(documents.is_deleted, false))).limit(1);
  if (!doc) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  if (doc.kind !== 'spreadsheet') throw new DocumentRefusal(400, 'WRONG_DOCUMENT_KIND', 'This document is not a spreadsheet');

  const sheet = await readCurrentSheet(i.orgId, i.documentId, tx);
  if (!sheet) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  const applied = applySheetOpsToSnapshot(sheet.snapshot, ops, i.actionId, sheet.timeZone);
  if (applied.changedKeys.length === 0) throw new DocumentRefusal(400, 'VALIDATION_ERROR', 'The edit changes nothing');

  const [created] = await tx.insert(documentSuggestions).values({
    org_id: i.orgId,
    document_id: i.documentId,
    action_id: i.actionId,
    asker_user_id: i.askerId,
    agent_user_id: i.agentUserId,
    base_json: { format: 'sheet.v1', side: 'base', revision: doc.revision },
    base_revision: doc.revision,
    ops,
    proposed_json: applied.suggestionPayload,
    changed_block_ids: applied.changedKeys,
  }).returning({ id: documentSuggestions.id });
  await tx.update(agentActions)
    .set({ params: { ...params, document_id: i.documentId, suggestion_id: created!.id }, updated_at: new Date() })
    .where(and(eq(agentActions.id, i.actionId), eq(agentActions.org_id, i.orgId)));
  return { suggestionId: created!.id };
}

// ---------------------------------------------------------------------------
// Status

/**
 * Settles the suggestion of agent action `actionId` with its action's
 * outcome, in the caller's transaction (every terminal path calls it):
 * 'approved' after the executor applied its blocks ('accepted' when every
 * changed block was applied, else 'partially_accepted'), 'rejected',
 * 'expired' or 'cancelled'. Only an open suggestion changes; approval and
 * rejection are the asker's, so they are recorded as resolved by the asker.
 * The claim token is cleared.
 *
 * `claimToken`: a write by the request that claimed the suggestion (its
 * approval, or that approval failing) changes it only while it still carries
 * that token (fix round 2, I1); a request whose claim was taken over changes
 * nothing. The other terminal paths (rejection, expiry, the room rule, lost
 * access, recovery of an interrupted approval) are decisions about the
 * action itself and settle the suggestion whoever holds the claim.
 */
export async function syncSuggestionWithAction(tx: Tx, actionId: string, status: 'approved' | 'rejected' | 'expired' | 'cancelled',
  claimToken?: string): Promise<void> {
  const now = new Date();
  const owned = claimToken === undefined ? undefined : eq(documentSuggestions.claim_token, claimToken);
  if (status === 'approved') {
    await tx.update(documentSuggestions).set({
      status: sql<DocumentSuggestionStatus>`CASE WHEN ${documentSuggestions.applied_block_ids} @> ${documentSuggestions.changed_block_ids}
        THEN 'accepted' ELSE 'partially_accepted' END`,
      claim_token: null,
      resolved_at: now,
      resolved_by: sql<string>`${documentSuggestions.asker_user_id}`,
      updated_at: now,
    }).where(and(eq(documentSuggestions.action_id, actionId), eq(documentSuggestions.status, 'applying'), owned));
    return;
  }
  await tx.update(documentSuggestions).set({
    status,
    claim_token: null,
    resolved_at: now,
    resolved_by: status === 'rejected' ? sql<string>`${documentSuggestions.asker_user_id}` : null,
    updated_at: now,
  }).where(and(eq(documentSuggestions.action_id, actionId), inArray(documentSuggestions.status, OPEN_STATUSES), owned));
}

/** Bulk sibling of `syncSuggestionWithAction` for terminal closes of many actions in one statement. */
export async function syncSuggestionsWithActions(
  tx: Tx,
  actionIds: readonly string[],
  status: 'rejected' | 'expired' | 'cancelled',
): Promise<void> {
  if (actionIds.length === 0) return;
  const now = new Date();
  await tx.update(documentSuggestions).set({
    status,
    claim_token: null,
    resolved_at: now,
    resolved_by: status === 'rejected' ? sql<string>`${documentSuggestions.asker_user_id}` : null,
    updated_at: now,
  }).where(and(inArray(documentSuggestions.action_id, [...actionIds]), inArray(documentSuggestions.status, OPEN_STATUSES)));
}

/**
 * The claim `claimToken` back to pending, its choice and token dropped, while
 * its action is still pending (its approval never started): only the
 * request that made the claim does this, with its own token (fix round 2,
 * I1). A claim another request has since taken over is left alone.
 */
export async function releaseSuggestionClaimInTx(x: Executor, actionId: string, claimToken: string): Promise<void> {
  await x.execute(sql`UPDATE document_suggestions claimed
    SET status = 'pending', claim_token = NULL, selected_block_ids = NULL, reviewed_revision = NULL, updated_at = now()
    WHERE claimed.action_id = ${actionId} AND claimed.status = 'applying' AND claimed.claim_token = ${claimToken}
      AND EXISTS (SELECT 1 FROM agent_actions claim_action
        WHERE claim_action.id = claimed.action_id AND claim_action.org_id = claimed.org_id AND claim_action.approval_status = 'pending')`);
}

/**
 * A claim left by a request that ended (older than STALE_CLAIM_MS, its
 * action still pending) back to pending: the daily repair, on the action's
 * approval lease's own connection (writeUnderDbAdvisoryLease, fix round 3).
 */
async function releaseStaleClaimInTx(x: Executor, actionId: string): Promise<void> {
  await x.execute(sql`UPDATE document_suggestions stale
    SET status = 'pending', claim_token = NULL, selected_block_ids = NULL, reviewed_revision = NULL, updated_at = now()
    WHERE stale.action_id = ${actionId} AND stale.status = 'applying'
      AND stale.updated_at < now() - (${STALE_CLAIM_MS} * interval '1 millisecond')
      AND EXISTS (SELECT 1 FROM agent_actions stale_action
        WHERE stale_action.id = stale.action_id AND stale_action.org_id = stale.org_id AND stale_action.approval_status = 'pending')`);
}

/**
 * What the asker chose in the document review (applySuggestion): the blocks
 * (each one the suggestion changes, in its order) and the revision the review
 * was read at, or the suggestion's own when the apply named none
 * (`fromReview` false).
 */
export type SuggestionClaim = { selectedBlockIds: string[]; reviewedRevision: number; fromReview: boolean };

/** prepareSuggestionForApproval's answer: this request's claim token, or why it has none (no refusal: no suggestion). */
export type SuggestionClaimResult = { claimToken: string | null; refusal?: undefined } | { claimToken: null; refusal: SuggestionApprovalRefusal };

/**
 * Claims an `edit_document` action's suggestion for this approval, with a
 * new claim token that every later write by this request must match
 * (releaseSuggestionClaimInTx, syncSuggestionWithAction, the executor). The
 * approval resolver runs it under the action's approval `lease`, after the
 * reviewer rule and as late as it can before claiming the action (fix rounds
 * 1 and 2, I1). The claim is written on the lease's own connection
 * (writeUnderDbAdvisoryLease, fix round 3), so it commits only while this
 * request really holds the lease: a request that loses the race, or loses
 * its lease at any point before the write commits, never changes the row
 * and gets SUGGESTION_ALREADY_RESOLVING.
 *
 * With `request` (the document review) the claim takes the asker's blocks
 * and the revision they reviewed; without (the chat card, the Inbox, MCP) it
 * takes every block at the revision the suggestion was made on, which is
 * what the card showed. One statement claims it only while it is pending, or
 * holds a claim left by a request that ended (older than STALE_CLAIM_MS, its
 * action still pending), and only while the document is still at that
 * revision. Otherwise nothing changes and the answer is REVISION_CHANGED (the
 * review) or REVIEW_IN_DOCUMENT (the card), or SUGGESTION_ALREADY_RESOLVING
 * while another request holds a live claim or once it is settled. An action
 * with no suggestion goes on unclaimed, and the executor answers it.
 */
export async function prepareSuggestionForApproval(orgId: string, actionId: string, request: SuggestionClaim | null,
  lease: DbAdvisoryLease): Promise<SuggestionClaimResult> {
  const [s] = await db.select({
    id: documentSuggestions.id, documentId: documentSuggestions.document_id, changed: documentSuggestions.changed_block_ids, baseRevision: documentSuggestions.base_revision,
  }).from(documentSuggestions).where(and(eq(documentSuggestions.action_id, actionId), eq(documentSuggestions.org_id, orgId))).limit(1);
  if (!s) return { claimToken: null };
  if (!sheetsEnabled()) {
    const [docKind] = await db.select({ kind: documents.kind }).from(documents)
      .where(and(eq(documents.id, s.documentId), eq(documents.org_id, orgId))).limit(1);
    if (docKind?.kind === 'spreadsheet') {
      return { claimToken: null, refusal: suggestionRetryRefusal('FEATURE_DISABLED', request?.fromReview === true) };
    }
  }
  const selected = request ? [...new Set(request.selectedBlockIds)].filter((id) => s.changed.includes(blockOfChange(id)))
    .sort((a, b) => s.changed.indexOf(blockOfChange(a)) - s.changed.indexOf(blockOfChange(b))) : s.changed;
  if (request && (selected.length === 0 || selected.length !== new Set(request.selectedBlockIds).size)) {
    return { claimToken: null, refusal: { code: 'NOTHING_TO_APPLY', message: NOTHING_TO_APPLY_MESSAGE } };
  }
  const revision = request ? request.reviewedRevision : s.baseRevision;
  const claimToken = randomUUID();
  if (claimPauseForTest) await claimPauseForTest(actionId);
  // Written on the lease's own connection (fix round 3): it commits only while
  // this request's session, and so its lock, is alive. A request whose lease
  // was lost at any point before the commit claims nothing, whatever it checked earlier.
  const written = await writeUnderDbAdvisoryLease(lease, (tx) => tx.update(documentSuggestions)
    .set({ status: 'applying', claim_token: claimToken, selected_block_ids: selected, reviewed_revision: revision, updated_at: new Date() })
    .where(and(
      eq(documentSuggestions.id, s.id),
      sql`(${documentSuggestions.status} = 'pending' OR (${documentSuggestions.status} = 'applying'
        AND ${documentSuggestions.updated_at} < now() - (${STALE_CLAIM_MS} * interval '1 millisecond')
        AND EXISTS (SELECT 1 FROM ${agentActions} WHERE ${agentActions.id} = ${documentSuggestions.action_id}
          AND ${agentActions.org_id} = ${documentSuggestions.org_id} AND ${agentActions.approval_status} = 'pending')))`,
      sql`EXISTS (SELECT 1 FROM ${documents} WHERE ${documents.org_id} = ${documentSuggestions.org_id}
        AND ${documents.id} = ${documentSuggestions.document_id} AND NOT ${documents.is_deleted} AND ${documents.revision} = ${revision})`,
    ))
    .returning({ id: documentSuggestions.id }));
  if (!written.held) return { claimToken: null, refusal: { code: 'SUGGESTION_ALREADY_RESOLVING', message: RESOLVING_MESSAGE } };
  if (written.value.length > 0) return { claimToken };
  const [after] = await db.select({ status: documentSuggestions.status }).from(documentSuggestions)
    .where(eq(documentSuggestions.id, s.id)).limit(1);
  return {
    claimToken: null,
    refusal: after?.status === 'pending'
      ? suggestionRetryRefusal('REVISION_CHANGED', request?.fromReview === true)
      : { code: 'SUGGESTION_ALREADY_RESOLVING', message: RESOLVING_MESSAGE },
  };
}

/**
 * The executor's failures after which the action and the suggestion go back
 * to pending (the resolver reopens them): nothing was written.
 */
const RETRY_KEY = 'suggestion_retry';
/** SUGGESTION_ALREADY_RESOLVING: the suggestion no longer carries this request's claim token. */
export type RetryCode = 'REVISION_CHANGED' | 'BUSY' | 'NOTHING_TO_APPLY' | 'SUGGESTION_ALREADY_RESOLVING' | 'FEATURE_DISABLED';

/** The executor's retry code in an approval's parsed result, or null. */
export function suggestionRetryOf(parsedResult: unknown): RetryCode | null {
  const inner = isRecord(parsedResult) && isRecord(parsedResult.result) ? parsedResult.result : null;
  const code = inner?.[RETRY_KEY];
  return code === 'REVISION_CHANGED' || code === 'BUSY' || code === 'NOTHING_TO_APPLY' || code === 'SUGGESTION_ALREADY_RESOLVING' || code === 'FEATURE_DISABLED' ? code : null;
}

/** How a reopened approval answers: a review in the document is read again; anything else is sent to that review. */
export function suggestionRetryRefusal(code: RetryCode, fromReview: boolean): SuggestionApprovalRefusal {
  if (code === 'BUSY') return { code: 'BUSY', message: 'Documents are busy right now. Try again in a moment.' };
  if (code === 'NOTHING_TO_APPLY') return { code: 'NOTHING_TO_APPLY', message: NOTHING_TO_APPLY_MESSAGE };
  if (code === 'SUGGESTION_ALREADY_RESOLVING') return { code: 'SUGGESTION_ALREADY_RESOLVING', message: RESOLVING_MESSAGE };
  if (code === 'FEATURE_DISABLED') return { code: 'FEATURE_DISABLED', message: 'Spreadsheets are currently disabled' };
  return fromReview
    ? { code: 'REVISION_CHANGED', message: REVISION_CHANGED_MESSAGE }
    : { code: 'REVIEW_IN_DOCUMENT', message: REVIEW_IN_DOCUMENT_MESSAGE };
}

// ---------------------------------------------------------------------------
// The executor

type ExecutorOutcome =
  | { success: true; result: { document_id: string; suggestion_id: string; status: DocumentSuggestionStatus; applied_block_ids: string[]; version_id: string } }
  | { success: true; result: { document_id: string; landing: 'direct'; changed_block_ids: string[]; version_id: string } }
  | { success: false; result: Record<string, unknown> | null; error: string };

/** Closes the suggestion after a failure the asker can't retry, while it carries this request's claim; the approval records the error. */
async function cancelAfterFailure(actionId: string, claimToken: string, error: string): Promise<ExecutorOutcome> {
  await db.transaction((tx) => syncSuggestionWithAction(tx, actionId, 'cancelled', claimToken));
  return { success: false, result: null, error };
}

const retry = (code: RetryCode, error: string): ExecutorOutcome => ({ success: false, result: { [RETRY_KEY]: code }, error });

/**
 * The `edit_document` executor (executeAction, lib/agent-actions.ts): applies
 * the action's suggestion claimed by this approval (`claimToken`, from the
 * resolver; the header). A suggestion that no longer carries the token was
 * taken over: nothing is written, and the approval reopens. Returns
 * references only: the document, the suggestion, its outcome, the blocks
 * applied and the agent version.
 *
 * `direct` (M7): the chat exception's direct edit (lib/agent-runner.ts,
 * executeActionDirect with source `document_edit_exception`). Its operations
 * come only from that call, never from the action's params, which hold
 * { document_id, summary } (rule C4); `recheck` decides the landing again
 * inside the write (fix round 1, I4). An action that has a suggestion is
 * never applied this way.
 */
export async function executeDocumentEditAction(i: { orgId: string; actionId: string; claimToken?: string; direct?: DirectDocumentEdit }): Promise<ExecutorOutcome> {
  const [s] = await db.select().from(documentSuggestions)
    .where(and(eq(documentSuggestions.action_id, i.actionId), eq(documentSuggestions.org_id, i.orgId))).limit(1);
  if (!s) {
    if (i.direct) return executeDirectDocumentEdit(i.orgId, i.actionId, i.direct);
    return { success: false, result: null, error: 'This edit has no suggestion to apply' };
  }
  if (i.direct) return { success: false, result: null, error: 'This edit is waiting as a suggestion' };
  const token = i.claimToken;
  if (!token || s.status !== 'applying' || s.claim_token !== token || !s.selected_block_ids?.length || s.reviewed_revision === null) {
    return retry('SUGGESTION_ALREADY_RESOLVING', RESOLVING_MESSAGE);
  }
  if (!sheetsEnabled()) {
    const [docKind] = await db.select({ kind: documents.kind }).from(documents)
      .where(and(eq(documents.id, s.document_id), eq(documents.org_id, i.orgId))).limit(1);
    if (docKind?.kind === 'spreadsheet') {
      return retry('FEATURE_DISABLED', 'Spreadsheets are currently disabled');
    }
  }
  // Checked again at execution (consult): the asker still edits the document, and keeps the chat the action came from.
  if (!roleAtLeast(await documentRoleFor(s.asker_user_id, i.orgId, s.document_id), 'edit')) {
    return cancelAfterFailure(i.actionId, token, SUGGESTION_ACCESS_LOST_REASON);
  }
  const [action] = await db.select({ params: agentActions.params, agent_employee_id: agentActions.agent_employee_id }).from(agentActions)
    .where(and(eq(agentActions.id, i.actionId), eq(agentActions.org_id, i.orgId), requesterKeepsSourceRoomsSql())).limit(1);
  if (!action) return cancelAfterFailure(i.actionId, token, 'Cancelled: the person who asked no longer has access to the conversation this came from');
  // M8 fix round 1 (I1 b): an agent employee's edit, applied only while its source authorizes it and its work item isn't cancelled, and the employee still edits.
  if (action.agent_employee_id) {
    const refusal = await employeeSuggestionRefusal(i.orgId, i.actionId, action.agent_employee_id, action.params, s);
    if (refusal) return cancelAfterFailure(i.actionId, token, refusal);
  }
  if (suggestionApplyBeforeWriteHookForTest) await suggestionApplyBeforeWriteHookForTest(i.actionId);

  try {
    const applied = isSheetSuggestionPayload(s.proposed_json)
      ? await (async () => {
          const res = await applySheetSuggestionProposal({
            orgId: i.orgId,
            documentId: s.document_id,
            agentUserId: s.agent_user_id,
            askerId: s.asker_user_id,
            appName: appNameOf(action.params),
            actionId: i.actionId,
            summary: summaryOf(action.params),
            payload: s.proposed_json as SheetSuggestionPayloadV1,
            selectedKeys: s.selected_block_ids!,
            expectedRevision: s.reviewed_revision!,
            ...(action.agent_employee_id ? {
              beforeWrite: async (tx: Tx) => {
                if (suggestionApplyInWriteHookForTest) await suggestionApplyInWriteHookForTest(i.actionId);
                const refusal = await employeeSuggestionRefusal(i.orgId, i.actionId, action.agent_employee_id!, action.params, s, tx, true);
                if (refusal) throw new EmployeeSuggestionRefusedInWrite(refusal);
              },
            } : {}),
            inTransaction: async (tx, edit) => {
              const [claimed] = await tx.update(documentSuggestions)
                .set({ applied_block_ids: edit.changedKeys, updated_at: new Date() })
                .where(and(eq(documentSuggestions.id, s.id), eq(documentSuggestions.status, 'applying'), eq(documentSuggestions.claim_token, token)))
                .returning({ id: documentSuggestions.id });
              if (!claimed) throw new SuggestionNoLongerClaimed();
              await syncSuggestionWithAction(tx, i.actionId, 'approved', token);
            },
          });
          return { changedBlockIds: res.changedKeys, versionId: res.versionId };
        })()
      : await applyDocumentEditDirect({
          orgId: i.orgId, documentId: s.document_id, agentUserId: s.agent_user_id, askerId: s.asker_user_id, appName: appNameOf(action.params), actionId: i.actionId,
          ops: checkedOps(s.ops), summary: summaryOf(action.params), selectedBlockIds: [...new Set(s.selected_block_ids.map(blockOfChange))],
        }, {
          reason: 'suggestion',
          expectedRevision: s.reviewed_revision,
          // The reviewed result, block by block, never the operations replayed (fix round 2, N1).
          fromProposal: proposalWithPoints(s, s.selected_block_ids),
          // A list by its points is made from the base, so it goes in only while the document's list is still that.
          unchangedBlocks: new Map([...blocksById(s.base_json)].filter(([id]) => listsInPart(s.selected_block_ids!).has(id))),
          ...(action.agent_employee_id ? {
            beforeWrite: async (tx: Tx) => {
              if (suggestionApplyInWriteHookForTest) await suggestionApplyInWriteHookForTest(i.actionId);
              const refusal = await employeeSuggestionRefusal(i.orgId, i.actionId, action.agent_employee_id!, action.params, s, tx, true);
              if (refusal) throw new EmployeeSuggestionRefusedInWrite(refusal);
            },
          } : {}),
          // The outcome commits with the content, or neither does, and only under this request's claim.
          inTransaction: async (tx, edit) => {
            const [claimed] = await tx.update(documentSuggestions)
              .set({ applied_block_ids: appliedChanges(s, s.selected_block_ids!).filter((id) => edit.changedBlockIds.includes(blockOfChange(id))), updated_at: new Date() })
              .where(and(eq(documentSuggestions.id, s.id), eq(documentSuggestions.status, 'applying'), eq(documentSuggestions.claim_token, token)))
              .returning({ id: documentSuggestions.id });
            if (!claimed) throw new SuggestionNoLongerClaimed();
            await syncSuggestionWithAction(tx, i.actionId, 'approved', token);
          },
        });
    const [done] = await db.select({ status: documentSuggestions.status, applied: documentSuggestions.applied_block_ids })
      .from(documentSuggestions).where(eq(documentSuggestions.id, s.id)).limit(1);
    return {
      success: true,
      result: {
        document_id: s.document_id, suggestion_id: s.id, status: done?.status ?? 'accepted',
        applied_block_ids: done?.applied ?? applied.changedBlockIds, version_id: applied.versionId,
      },
    };
  } catch (error) {
    if (error instanceof DocumentWriteRefused && error.code === 'REVISION_CHANGED') return retry('REVISION_CHANGED', REVISION_CHANGED_MESSAGE);
    if (error instanceof DocumentWriteRefused && error.code === 'BUSY') return retry('BUSY', 'Documents are busy right now. Try again in a moment.');
    if (error instanceof DocumentEditRefused) return retry('NOTHING_TO_APPLY', NOTHING_TO_APPLY_MESSAGE);
    if (error instanceof SheetEditRefused && error.code === 'NOTHING_TO_APPLY') return retry('NOTHING_TO_APPLY', NOTHING_TO_APPLY_MESSAGE);
    if (error instanceof SheetEditRefused) return cancelAfterFailure(i.actionId, token, error.message);
    if (error instanceof SuggestionNoLongerClaimed) return retry('SUGGESTION_ALREADY_RESOLVING', RESOLVING_MESSAGE);
    if (error instanceof EmployeeSuggestionRefusedInWrite) return cancelAfterFailure(i.actionId, token, error.reason);
    if (error instanceof DocumentWriteRefused && error.code === 'FORBIDDEN') {
      return cancelAfterFailure(i.actionId, token, await forbiddenReason(i.orgId, s, action.agent_employee_id !== null));
    }
    if (error instanceof DocumentWriteRefused) return cancelAfterFailure(i.actionId, token, error.message);
    await cancelAfterFailure(i.actionId, token, 'failed');
    throw error;
  }
}

/**
 * M8 fix round 1 (I6): who lost the right the writer refused an applied
 * suggestion for: the person who asked, else the agent employee that made it
 * (`employeeEdit`), else nobody named.
 */
async function forbiddenReason(orgId: string, s: SuggestionRow, employeeEdit: boolean): Promise<string> {
  if (!roleAtLeast(await documentRoleFor(s.asker_user_id, orgId, s.document_id), 'edit')) return SUGGESTION_ACCESS_LOST_REASON;
  if (employeeEdit && !roleAtLeast(await documentRoleFor(s.agent_user_id, orgId, s.document_id), 'edit')) return SUGGESTION_AGENT_ACCESS_LOST_REASON;
  return SUGGESTION_NO_LONGER_ALLOWED_REASON;
}

/**
 * M8 fix round 1 (I1 b): why an agent employee's suggestion can't be applied
 * now, or null. Its source must still authorize it (the source-authority
 * check, for the employee and with the asker as reader); the work item it
 * answers (`params.work_item_id`) must not have been cancelled explicitly:
 * rejected, closed with the outcome `cancelled`, or its channel event
 * cancelled (one that completed, the employee's normal end of a turn, doesn't
 * block: the asker's own approval is the authority to apply; M8 consult
 * confirm C1: nor does the attention sweep's TTL `expired`, the 24-hour age
 * bound on the agent's own calls, not a cancellation); and the employee must
 * still edit the document (the writer checks it again).
 */
async function employeeSuggestionRefusal(orgId: string, actionId: string, employeeId: string, params: unknown, s: SuggestionRow,
  executor: Tx | typeof db = db, holdWorkItem = false): Promise<string | null> {
  const [current] = await executor.select({ id: agentActions.id }).from(agentActions).where(and(
    eq(agentActions.id, actionId), eq(agentActions.org_id, orgId),
    currentAgentActionSourceAuthoritySql('agent_actions', sql`${s.asker_user_id}`),
  )).limit(1);
  if (!current) return SUGGESTION_SOURCE_LOST_REASON;
  if (holdWorkItem) {
    // Follow the shared lock order (agent -> events -> actions): holding the
    // agent row FOR SHARE serializes with an access change before checking the
    // asker's current access inside the write transaction.
    await executor.execute(sql`SELECT id FROM agent_employees WHERE id = ${employeeId} AND org_id = ${orgId} FOR SHARE`);
  }
  const workItemId = isRecord(params) && typeof params.work_item_id === 'string' ? params.work_item_id : null;
  if (!workItemId || await workItemCancelled(orgId, employeeId, workItemId, executor, holdWorkItem)) return SUGGESTION_WORK_ITEM_CANCELLED_REASON;
  const [askerAllowed] = await executor.select({ id: agentActions.id }).from(agentActions).where(and(
    eq(agentActions.id, actionId), eq(agentActions.org_id, orgId),
    actionAskerAuthoritySql('agent_actions'),
    sql`(EXISTS (SELECT 1 FROM agent_actions work_item
        WHERE work_item.id = ${workItemId} AND work_item.org_id = ${orgId} AND work_item.agent_employee_id = ${employeeId}
          AND ${actionAskerAuthoritySql('work_item')})
      OR EXISTS (SELECT 1 FROM agent_channel_events work_event
        WHERE work_event.id = ${workItemId} AND work_event.org_id = ${orgId} AND work_event.agent_employee_id = ${employeeId}
          AND work_event.kind IN ('message.created', 'task.assigned', 'task.commented', 'document.commented')
          AND ${askerAuthoritySql(sql`work_event.id`)}))`,
  )).limit(1);
  if (!askerAllowed) return ASKER_LOST_ACCESS_REASON;
  if (!roleAtLeast(await documentRoleFor(s.agent_user_id, orgId, s.document_id, executor), 'edit')) return SUGGESTION_AGENT_ACCESS_LOST_REASON;
  return null;
}

/** Thrown inside the apply's write (M8 consult S-F2) when the employee's checks, made again there, refuse it: the write rolls back. */
class EmployeeSuggestionRefusedInWrite extends Error {
  constructor(readonly reason: string) { super('the employee suggestion is no longer allowed'); }
}

/**
 * True when the employee's work item is gone, isn't one, or was cancelled
 * explicitly (employeeSuggestionRefusal): rejected, settled with the outcome
 * `cancelled`, or one of its Agent Channel events cancelled. M8 consult
 * confirm C1: the attention sweep's TTL `expired` is not a cancellation (the
 * 24-hour bound is on the agent's own calls, lib/mcp-tools/documents.ts; a
 * lost source room is the source-authority check's), and neither is a
 * completed work item (I1).
 *
 * `hold` (M8 consult S-F2, inside the apply's write): the work item's events,
 * then its row, are read FOR SHARE and held until the write commits. A
 * cancellation in flight is waited for and then seen; one that comes later
 * waits for the commit. The order is the events (by id), then the work item:
 * the order an acknowledgement (routes/agent-channel.ts), a cancelled lease
 * (lib/agent-work-lease.ts) and work stopped by an access change
 * (lib/agent-stopped-work.ts) take them in, each in one transaction.
 */
async function workItemCancelled(orgId: string, employeeId: string, workItemId: string, executor: Tx | typeof db = db, hold = false): Promise<boolean> {
  const lock = hold ? sql` FOR SHARE` : sql``;
  const events = await executor.execute(sql`SELECT work_event.id, work_event.kind, work_event.status, work_event.payload->>'pending_action_id' AS pending_action_id
    FROM agent_channel_events work_event
    WHERE work_event.org_id = ${orgId} AND work_event.agent_employee_id = ${employeeId}
      AND (work_event.id = ${workItemId}
        OR work_event.payload->>'pending_action_id' = ${workItemId}
        OR work_event.id = (SELECT linked.channel_event_id
          FROM agent_actions linked WHERE linked.id = ${workItemId} AND linked.org_id = ${orgId} AND linked.agent_employee_id = ${employeeId}))
    ORDER BY work_event.id${lock}`);
  const eventRows = events.rows as Array<{ id?: unknown; kind?: unknown; status?: unknown; pending_action_id?: unknown }>;
  if (eventRows.some((event) => event.status === 'cancelled')) return true;
  const directEvent = eventRows.find((event) =>
    event.id === workItemId
    && typeof event.kind === 'string'
    && ['message.created', 'task.assigned', 'task.commented', 'document.commented'].includes(event.kind),
  );
  const actionLookupId = directEvent && typeof directEvent.pending_action_id === 'string' && directEvent.pending_action_id.trim()
    ? directEvent.pending_action_id.trim()
    : workItemId;
  const item = await executor.execute(sql`SELECT
      (work_item.approval_status = 'rejected' OR coalesce(work_item.result->>'work_outcome', '') = 'cancelled') AS cancelled
    FROM agent_actions work_item
    WHERE work_item.id = ${actionLookupId} AND work_item.org_id = ${orgId} AND work_item.agent_employee_id = ${employeeId}
      AND work_item.action IN ('chat_mention', 'task_assigned')
    LIMIT 1${lock}`);
  const row = item.rows[0] as { cancelled?: unknown } | undefined;
  if (row) return row.cancelled !== false;
  return !directEvent;
}

/** Thrown inside the write when the suggestion stopped being claimed (it was cancelled meanwhile): the write rolls back. */
class SuggestionNoLongerClaimed extends Error {
  constructor() { super('the suggestion is no longer claimed'); }
}

/** The agent an edit_document action writes as: its employee's own user, or Defty's (canonical) user. */
async function editingAgentUserId(orgId: string, agentEmployeeId: string | null): Promise<string | null> {
  if (agentEmployeeId) {
    const [employee] = await db.select({ user_id: agentEmployees.user_id }).from(agentEmployees)
      .where(and(eq(agentEmployees.id, agentEmployeeId), eq(agentEmployees.org_id, orgId))).limit(1);
    return employee?.user_id ?? null;
  }
  const [defty] = await db.select({ id: users.id }).from(users).where(and(eq(users.email, DEFTY_EMAIL), eq(users.kind, 'agent'))).limit(1);
  return defty?.id ?? null;
}

/** Where a direct edit lands when it is decided again inside the write (M7's chatEditLandingInTx). */
export type DirectEditLanding = { landing: 'direct' | 'suggest' | 'refuse'; reason: string; error?: string };

/** The chat exception's direct edit, as the runner hands it to the executor (never stored). */
export type DirectDocumentEdit = {
  ops: DocumentEditOp[];
  /** Spreadsheet edit operations (when editing a spreadsheet via `write_sheet_cells` / `sheet_write_cells`). */
  sheetOps?: SheetEditOp[];
  /** Decides the landing again in the write's transaction, with the document row locked (fix round 1, I4). */
  recheck: (tx: Tx) => Promise<DirectEditLanding>;
  /**
   * The call this edit is for (its tool_use id), which must still own the
   * action (`agent_actions.tool_use_id`, consult confirm 2, S-F3): the write
   * and every outcome stamped on the action go on only while it does.
   */
  owner: string;
  /** Called once the edit is in, with its blocks as the agent wrote them (lib/document-agent-reads.ts). */
  onWritten?: (agentBlocks: ReadonlyMap<string, JSONContent>) => void;
};

/** A direct edit whose call no longer owns its action (consult confirm 2, S-F3): another call for the same request took it over, and nothing was written. */
export const DIRECT_EDIT_NOT_OWNED = 'Not written: a newer request for this edit took it over';

/** Thrown inside the write when this call no longer owns the action: the write rolls back. */
class NoLongerOwned extends Error {
  constructor() { super('the edit belongs to another call now'); }
}

/** The marker a direct edit's outcome carries when it was queued as a suggestion instead. */
export const DIRECT_EDIT_SUGGESTED = 'Queued as a suggestion: where this edit lands changed before it was written';

/** A direct edit whose request ended before its write (M7 consult O-F2: the recheck's `cancelled` landing): nothing was written. */
export const DIRECT_EDIT_CANCELLED = 'Cancelled: the request ended before this edit was written';

/** The error a landing decided again inside the write gives when it refuses. */
function recheckRefusal(landing: DirectEditLanding): string {
  if (landing.reason === 'cancelled') return DIRECT_EDIT_CANCELLED;
  if (landing.reason === 'stopped' && landing.error) return landing.error;
  return landing.reason === 'unprompted' ? 'Nobody asked for this edit, so I can only comment' : 'You can only comment on this document';
}

/**
 * M8 fix round 1 (I3): a refusal decided inside the write (or in a
 * suggestion's own transaction) as the action records it: the same
 * `{ landing: 'refuse', reply }` result a refusal decided before the write
 * records (agent-document-write-tools.ts settleRefusedClaim), so a retry of
 * the same request may take the claim over and decide again, and its reply.
 */
function refusalOutcome(landing: DirectEditLanding): { success: false; result: Record<string, unknown>; error: string } {
  const error = recheckRefusal(landing);
  return { success: false, result: { landing: 'refuse', reply: { landing: 'refuse', reason: landing.reason, error } }, error };
}

/** What an agent is told when people changed the words its edit changes, or a block it deletes. */
export function changedSinceReadReply(blockIds: string[]): Record<string, unknown> {
  return { error: CHANGED_SINCE_READ_COPY, code: 'CHANGED_SINCE_READ', block_ids: blockIds };
}

/** True for a refusal outcome (refusalOutcome). */
export function isRefusalResult(result: unknown): result is { landing: 'refuse'; reply: Record<string, unknown> } {
  return isRecord(result) && result.landing === 'refuse' && isRecord(result.reply);
}

/**
 * Consult confirm 2 (S-F3): the chat exception's claim, decided a suggestion
 * before anything was written, becomes that suggestion (the same action,
 * pending, which only its asker reviews), only while `direct.owner` still
 * owns it; nothing is written. The outcome is executeDirectDocumentEdit's:
 * DIRECT_EDIT_SUGGESTED with the suggestion's id, DIRECT_EDIT_NOT_OWNED, or
 * a failure stamped on the action.
 */
export async function suggestOwnedDirectEdit(orgId: string, actionId: string, direct: DirectDocumentEdit, landing: DirectEditLanding): Promise<ExecutorOutcome> {
  return executeDirectDocumentEdit(orgId, actionId, direct, landing);
}

/** Thrown inside the write when the landing decided again is no longer direct: the write rolls back. */
class NoLongerDirect extends Error {
  constructor(readonly landing: DirectEditLanding) { super('the edit no longer lands direct'); }
}

/**
 * The chat exception's direct edit (M7): M4's applyDocumentEditDirect with the
 * call's own operations, as the action's agent for the person who asked (the
 * writer checks their edit role again, and refuses a drive set to
 * suggestions only). Checked first, as an approved suggestion is: the asker
 * still keeps the chat the action came from. Inside the write, with the
 * document locked and after the writer's checks, the landing is decided
 * again (`recheck`: the workspace's and the employee's trust read now, the
 * asker's role, setting and the drive): when it is no longer direct nothing
 * is written, and the same action becomes a pending suggestion (fix round 1,
 * I4). The outcome is stamped on the action, references only; the version,
 * credit, highlight, audit and undo are M4's. Consult confirm 2 (S-F3): the
 * write, the suggestion and every stamp go on only while the action is
 * approved, unexecuted and still owned by this call (`direct.owner`, checked
 * with the row locked inside the write); a call that lost it writes and
 * stamps nothing (DIRECT_EDIT_NOT_OWNED), and a request that ended gives its
 * claim up for a retry instead of settling it.
 */
async function executeDirectDocumentEdit(orgId: string, actionId: string, direct: DirectDocumentEdit, suggestNow?: DirectEditLanding): Promise<ExecutorOutcome> {
  const ops = direct.ops;
  // Consult confirm 2 (S-F3): the action as long as it is approved, unexecuted and still this call's.
  const owned = () => and(eq(agentActions.id, actionId), eq(agentActions.org_id, orgId), eq(agentActions.approval_status, 'approved'),
    sql`${agentActions.executed_at} IS NULL`, eq(agentActions.tool_use_id, direct.owner));
  const lockOwned = async (tx: Tx): Promise<boolean> => (await tx.select({ id: agentActions.id }).from(agentActions).where(owned()).for('update')).length > 0;
  const notOwned: ExecutorOutcome = { success: false, result: null, error: DIRECT_EDIT_NOT_OWNED };
  // Stamped only while this call owns the action: a call that lost it stamps nothing.
  const settle = async (outcome: ExecutorOutcome): Promise<ExecutorOutcome> => {
    await db.update(agentActions).set(outcome.success
      ? { result: outcome.result, after_state: { document_id: outcome.result.document_id, version_id: outcome.result.version_id }, executed_at: new Date() }
      // M8 fix round 1 (I3): a refusal keeps its `{ landing: 'refuse', reply }` result, as one decided before the write does.
      : { error: outcome.error.slice(0, 2_000), executed_at: new Date(), ...(isRefusalResult(outcome.result) ? { result: outcome.result } : {}) })
      .where(owned());
    return outcome;
  };
  const failed = (error: string): Promise<ExecutorOutcome> => settle({ success: false, result: null, error });
  // A request that ended gives its claim up (consult confirm 2, S-F3): approved and unwritten, with no
  // owner, for a retry of the same request. An action with no request key has no retry, so it settles.
  const released = async (): Promise<ExecutorOutcome> => {
    const [given] = await db.update(agentActions).set({ tool_use_id: null, updated_at: new Date() })
      .where(and(owned(), sql`${agentActions.runtime_request_key} IS NOT NULL`)).returning({ id: agentActions.id });
    return given ? { success: false, result: null, error: DIRECT_EDIT_CANCELLED } : failed(DIRECT_EDIT_CANCELLED);
  };
  const refusedOrReleased = (landing: DirectEditLanding): Promise<ExecutorOutcome> => (landing.reason === 'cancelled' ? released() : settle(refusalOutcome(landing)));
  const [action] = await db.select({
    user_id: agentActions.user_id, params: agentActions.params, agent_employee_id: agentActions.agent_employee_id, source: agentActions.source,
  }).from(agentActions).where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, orgId), requesterKeepsSourceRoomsSql())).limit(1);
  if (!action) return failed('Cancelled: the person who asked no longer has access to the conversation this came from');
  const params = isRecord(action.params) ? action.params : {};
  const documentId = typeof params.document_id === 'string' ? params.document_id : '';
  // M8: a person's own MCP edit is written as themselves, at their own request.
  const agentUserId = isPersonOwnEdit(action) ? action.user_id : await editingAgentUserId(orgId, action.agent_employee_id);
  if (!documentId || !agentUserId) return failed('This edit has no document to apply to');
  // M8 fix round 2 (CI on T7), its claim corrected in fix round 3 (R2, the caller's ruling): the early
  // ownership check. A call whose claim another call of the request has taken over refuses here when the
  // takeover is already visible, before it queues for the document. Otherwise (taken over after this read)
  // it goes on to the write, so it may wait for the document behind at most one write by the new owner
  // (while that write holds the claim row no other call can take the claim over, consult C2), bounded by
  // that write and the writer's own limits (the pool's statement_timeout and
  // idle_in_transaction_session_timeout); then its ownership check inside its own write refuses it, with
  // nothing written. Consult C2 promises no wait inside the claim transaction only. No lock is added for
  // this: locking the action row before the document's in-process writer lock, while the writer takes
  // that lock and then the row, would be a cycle Postgres can't detect.
  const [stillOwned] = await db.select({ id: agentActions.id }).from(agentActions).where(owned()).limit(1);
  if (!stillOwned) return notOwned;
  if (directEditOwnershipHookForTest) await directEditOwnershipHookForTest('passed_early_check', documentId);
  // Decided a suggestion before any write (consult confirm 2, S-F3): the same action becomes it.
  if (suggestNow) return asSuggestion(suggestNow);
  try {
    const applied = direct.sheetOps
      ? await (async () => {
          const res = await applySheetEditDirect({
            orgId,
            documentId,
            agentUserId,
            askerId: action.user_id,
            appName: appNameOf(params),
            actionId,
            ops: parseSheetEditOps(direct.sheetOps),
            summary: summaryOf(params),
            beforeWrite: async (tx) => {
              if (!(await lockOwned(tx))) throw new NoLongerOwned();
              const landing = await direct.recheck(tx);
              if (landing.landing !== 'direct') throw new NoLongerDirect(landing);
            },
          });
          return { changedBlockIds: res.changedKeys, versionId: res.versionId };
        })()
      : await applyDocumentEditDirect({
          orgId, documentId, agentUserId, askerId: action.user_id, appName: appNameOf(params), actionId, ops: checkedOps(ops), summary: summaryOf(params),
        }, {
          beforeAppliedCheck: async (tx) => {
            if (!(await lockOwned(tx))) throw new NoLongerOwned();
          },
          beforeWrite: async (tx) => {
            const landing = await direct.recheck(tx);
            if (landing.landing !== 'direct') throw new NoLongerDirect(landing);
          },
          onWritten: direct.onWritten,
        });
    return settle({ success: true, result: { document_id: documentId, landing: 'direct', changed_block_ids: applied.changedBlockIds, version_id: applied.versionId } });
  } catch (error) {
    if (error instanceof NoLongerOwned) {
      if (directEditOwnershipHookForTest) await directEditOwnershipHookForTest('refused_in_write', documentId);
      return notOwned;
    }
    if (error instanceof NoLongerDirect) {
      if (error.landing.landing === 'refuse') return refusedOrReleased(error.landing);
      return asSuggestion(error.landing);
    }
    // A refusal, so the same request may be made again once the agent has read the document.
    if (error instanceof DocumentEditRefused && error.code === 'CHANGED_SINCE_READ') {
      return settle({ success: false, result: { landing: 'refuse', reply: changedSinceReadReply(error.blockIds) }, error: CHANGED_SINCE_READ_COPY });
    }
    if (error instanceof DocumentEditRefused) return failed('Some blocks this edit names are not in the document');
    if (error instanceof SheetEditRefused) return failed(error.message);
    // The writer refuses a drive set to suggestions only (and an asker who
    // lost their edit role) before `recheck` runs. Decided again, a landing
    // that is now a suggestion becomes one, as a trust downgrade does (fix
    // round 2, I4); one that refuses keeps the refusal.
    if (error instanceof DocumentWriteRefused && error.code === 'FORBIDDEN') return asSuggestion(null);
    if (error instanceof DocumentWriteRefused || error instanceof DocumentRefusal) return failed(error.message);
    throw error;
  }

  /**
   * Nothing was written: the same action waits as a suggestion only its asker
   * reviews, in one transaction with the action set back to pending. The
   * landing is decided again in that transaction first (M8 fix round 1, I1
   * a: also when `known`, whose landing is kept unless it now refuses). With
   * no `known` landing (the writer refused), anything but a suggestion is the
   * refusal.
   */
  async function asSuggestion(known: DirectEditLanding | null): Promise<ExecutorOutcome> {
    const refused: { landing: DirectEditLanding | null; notOwned: boolean } = { landing: null, notOwned: false };
    try {
      const queued = await db.transaction(async (tx) => {
        // Consult confirm 2 (S-F3): the action locked, and still this call's, or nothing is queued.
        if (!(await lockOwned(tx))) { refused.notOwned = true; return null; }
        // M8 fix round 1 (I1 a): everything is checked again in this transaction, also when the landing is
        // already known (an employee's work item, its edit role, the asker's, the source); only a refusal
        // changes a known landing, never a direct one.
        const rechecked = await direct.recheck(tx);
        if (rechecked.landing === 'refuse') { refused.landing = rechecked; return null; }
        const landing = known ?? rechecked;
        if (landing.landing !== 'suggest') { refused.landing = landing; return null; }
        const [back] = await tx.update(agentActions)
          .set({ approval_status: 'pending', approved_at: null, approved_by_user_id: null, updated_at: new Date() })
          .where(owned())
          .returning({ id: agentActions.id });
        if (!back) throw new DocumentRefusal(409, 'INVALID_STATE', 'This edit is no longer waiting to be written');
        const { suggestionId } = direct.sheetOps
          ? await proposeSheetEdit(tx, { orgId, documentId, actionId, askerId: action!.user_id, agentUserId: agentUserId!, ops: direct.sheetOps })
          : await proposeDocumentEdit(tx, { orgId, documentId, actionId, askerId: action!.user_id, agentUserId: agentUserId!, ops });
        return { reason: landing.reason, suggestionId };
      });
      if (!queued && refused.notOwned) return notOwned;
      if (!queued) return refusedOrReleased(refused.landing ?? { landing: 'refuse', reason: 'asker_cannot_edit' });
      return { success: false, result: { landing: 'suggest', reason: queued.reason, suggestion_id: queued.suggestionId }, error: DIRECT_EDIT_SUGGESTED };
    } catch (proposeError) {
      if (proposeError instanceof DocumentEditRefused) return failed('Some blocks this edit names are not in the document');
      if (proposeError instanceof SheetEditRefused) return failed(proposeError.message);
      if (proposeError instanceof DocumentRefusal || proposeError instanceof DocumentWriteRefused) return failed(proposeError.message);
      throw proposeError;
    }
  }
}

// ---------------------------------------------------------------------------
// Reading, applying and rejecting (routes/documents.ts)

/**
 * The suggestion when `userId` may act on it: 404 when there is none (in
 * their workspace, on `documentId` when given) or they can't open its
 * document; 403 NOT_REQUESTER for anyone but the person who asked.
 */
async function askersSuggestion(i: { orgId: string; suggestionId: string; userId: string; documentId?: string }): Promise<SuggestionRow> {
  const [row] = await db.select().from(documentSuggestions)
    .where(and(eq(documentSuggestions.id, i.suggestionId), eq(documentSuggestions.org_id, i.orgId))).limit(1);
  if (!row || (i.documentId !== undefined && row.document_id !== i.documentId)) throw notFound();
  if (!sheetsEnabled()) {
    const [docKind] = await db.select({ kind: documents.kind }).from(documents)
      .where(and(eq(documents.id, row.document_id), eq(documents.org_id, i.orgId))).limit(1);
    if (docKind?.kind === 'spreadsheet') throw notFound();
  }
  if (!(await documentRoleFor(i.userId, i.orgId, row.document_id))) throw notFound();
  if (row.asker_user_id !== i.userId) throw notRequester();
  return row;
}

/** The refusal every review path gives someone other than the asker who can open the document. */
export const NOT_REQUESTER_MESSAGE = 'Only the person who asked for this edit can review it';

/**
 * How a review path that isn't the document routes (the chat card, the Inbox,
 * MCP, the resolver) refuses `userId` on action `actionId` (fix round 1):
 * 'NOT_REQUESTER' (403) when it is an edit suggestion someone else asked for
 * and `userId` can open its document; 'NOT_FOUND' (404) when they can't, so
 * nothing about it is told; null when it is no edit suggestion, or theirs.
 */
export async function suggestionReviewerRefusal(orgId: string, actionId: string, userId: string): Promise<'NOT_REQUESTER' | 'NOT_FOUND' | null> {
  const [action] = await db.select({ action: agentActions.action }).from(agentActions)
    .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, orgId))).limit(1);
  if (action?.action !== DOCUMENT_EDIT_ACTION) return null;
  const [s] = await db.select({ documentId: documentSuggestions.document_id, asker: documentSuggestions.asker_user_id })
    .from(documentSuggestions).where(and(eq(documentSuggestions.action_id, actionId), eq(documentSuggestions.org_id, orgId))).limit(1);
  if (!s || s.asker === userId) return null;
  return (await documentRoleFor(userId, orgId, s.documentId)) ? 'NOT_REQUESTER' : 'NOT_FOUND';
}

/** Each person's name as `viewerId` may read it (the people-visibility rules), "A collaborator" for someone hidden. */
async function namesFor(orgId: string, viewerId: string, ids: readonly string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (ids.length === 0) return names;
  const visible = await visiblePersonIds(await peopleViewer(orgId, viewerId));
  const rows = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, [...new Set(ids)]));
  const byId = new Map(rows.map((row) => [row.id, row.name]));
  for (const id of ids) names.set(id, canSeePerson(visible, id) ? byId.get(id) ?? HIDDEN_PERSON_NAME : HIDDEN_PERSON_NAME);
  return names;
}

/** An open suggestion whose action has ended some other way shows that ending until the daily repair settles it. */
function shownStatus(status: DocumentSuggestionStatus, actionStatus: string | null): DocumentSuggestionStatus {
  if (!OPEN_STATUSES.includes(status)) return status;
  if (actionStatus === 'rejected') return 'rejected';
  if (actionStatus === 'expired' || actionStatus === null) return 'cancelled';
  return status;
}

export type SuggestionSummary = {
  id: string; status: DocumentSuggestionStatus; summary: string; created_at: Date; expires_at: Date; block_count: number;
  /** The agent that made it, by id only (M9): the asker's page names it through their own members list. */
  agent_user_id: string;
  /** On a suggestion made through the asker's own app: that app's name, or null when it has none. Absent on an agent's. */
  app_name?: string | null;
};
export type SuggestionList = {
  /** The caller's own pending suggestions on the document, oldest first. */
  mine: SuggestionSummary[];
  /** Everyone else's, counted per person: no content, no ids. */
  others: Array<{ pending: number; asker_name: string }>;
};

/**
 * The pending suggestions on a document, for anyone who can open it (404
 * otherwise): the caller's own in full, and everyone else's only as how many
 * wait for whom (the header). People hidden from the caller are counted
 * together as "A collaborator".
 */
export async function listDocumentSuggestions(i: { orgId: string; documentId: string; userId: string }): Promise<SuggestionList> {
  if (!sheetsEnabled()) {
    const [docKind] = await db.select({ kind: documents.kind }).from(documents)
      .where(and(eq(documents.id, i.documentId), eq(documents.org_id, i.orgId))).limit(1);
    if (docKind?.kind === 'spreadsheet') throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  }
  if (!(await documentRoleFor(i.userId, i.orgId, i.documentId))) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  const rows = await db.select({
    id: documentSuggestions.id, asker: documentSuggestions.asker_user_id, created_at: documentSuggestions.created_at,
    changed: documentSuggestions.changed_block_ids, params: agentActions.params, agent: documentSuggestions.agent_user_id,
  }).from(documentSuggestions)
    .innerJoin(agentActions, and(eq(agentActions.id, documentSuggestions.action_id), eq(agentActions.org_id, documentSuggestions.org_id)))
    .where(and(
      eq(documentSuggestions.org_id, i.orgId), eq(documentSuggestions.document_id, i.documentId),
      eq(documentSuggestions.status, 'pending'), eq(agentActions.approval_status, 'pending'),
    ))
    .orderBy(asc(documentSuggestions.created_at), asc(documentSuggestions.id));
  const mine = rows.filter((row) => row.asker === i.userId).map((row) => ({
    id: row.id, status: 'pending' as const, summary: summaryOf(row.params), created_at: row.created_at,
    expires_at: new Date(row.created_at.getTime() + SUGGESTION_TTL_MS), block_count: row.changed.length, agent_user_id: row.agent,
    ...(row.agent === row.asker ? { app_name: appNameOf(row.params) } : {}),
  }));
  const theirs = rows.filter((row) => row.asker !== i.userId);
  const names = await namesFor(i.orgId, i.userId, theirs.map((row) => row.asker));
  const groups = new Map<string, { pending: number; asker_name: string }>();
  for (const row of theirs) {
    const name = names.get(row.asker) ?? HIDDEN_PERSON_NAME;
    // Everyone hidden is one group, so the list doesn't tell how many hidden people there are.
    const key = name === HIDDEN_PERSON_NAME ? '' : row.asker;
    const group = groups.get(key) ?? { pending: 0, asker_name: name };
    group.pending += 1;
    groups.set(key, group);
  }
  return { mine, others: [...groups.values()] };
}

export type SuggestionReview = { id: string; status: string; asker: { id: string; name: string };
  blocks: Array<{ block_id: string; before: JSONContent | null; after: JSONContent | null; conflict: boolean;
    /** The block just before it in the proposed document, by id only; null when it is first, or for a removed block. */
    previous_block_id: string | null }> };

/**
 * The block before each block in the proposed document, by id, as
 * applyProposalToJson reads it: a block's first place, and null for the
 * first block (or one before it with no id).
 */
function previousInProposed(proposed: unknown): Map<string, string | null> {
  const content: unknown = isRecord(proposed) ? proposed.content : undefined;
  const nodes = Array.isArray(content) ? content : [];
  const idAt = (at: number): string | null => {
    const node: unknown = nodes[at];
    const attrs: unknown = isRecord(node) ? node.attrs : undefined;
    return isRecord(attrs) && typeof attrs.id === 'string' ? attrs.id : null;
  };
  const previous = new Map<string, string | null>();
  nodes.forEach((_, at) => {
    const id = idAt(at);
    if (id !== null && !previous.has(id)) previous.set(id, at > 0 ? idAt(at - 1) : null);
  });
  return previous;
}

/**
 * The suggestion in full, for the person who asked (404 and 403 as
 * askersSuggestion): each changed block as it was when proposed (`before`,
 * null for an added one) and as the edit makes it (`after`, null for a
 * deleted one), whether it changed since (`conflict`) and the block before
 * it in the proposed document (`previous_block_id`, an id only: applying puts
 * a block the document doesn't have after it, and the review's preview does
 * the same through proposalOrder), with the document revision the review was
 * read at: applying passes it back. A guest sees only the current document
 * (G2), so for a guest `before` is the block as it is now (null when it is
 * gone), never the stored base when that differs; `conflict` still says it
 * changed. Once the suggestion is settled its proposal is history too, so a
 * guest's `after` is then the block as it is now as well.
 */
export async function reviewSuggestion(i: { orgId: string; suggestionId: string; userId: string; documentId?: string }): Promise<SuggestionReview & {
  revision: number; summary: string; created_at: Date; expires_at: Date;
}> {
  const row = await askersSuggestion(i);
  const [action] = await db.select({ status: agentActions.approval_status, params: agentActions.params }).from(agentActions)
    .where(and(eq(agentActions.id, row.action_id), eq(agentActions.org_id, i.orgId))).limit(1);
  const [asker] = await db.select({ name: users.name }).from(users).where(eq(users.id, row.asker_user_id)).limit(1);
  // The revision first, then the content: the content is at least as new as the revision the asker applies at.
  const [doc] = await db.select({ revision: documents.revision }).from(documents)
    .where(and(eq(documents.id, row.document_id), eq(documents.org_id, i.orgId))).limit(1);
  const guest = await isGuest(db, i.orgId, i.userId);
  const settled = row.status !== 'pending';

  if (isSheetSuggestionPayload(row.proposed_json)) {
    const payload = row.proposed_json;
    const sheet = await readCurrentSheet(i.orgId, row.document_id);
    const liveSnap = sheet?.snapshot ?? null;
    const liveComp = sheet?.computed ?? null;
    const paragraph = (text: string): JSONContent => ({ type: 'paragraph', content: [{ type: 'text', text }] });

    const liveRowLabel = (rowId: string): string | null => {
      if (!liveSnap) return null;
      const idx = liveSnap.rows.indexOf(rowId);
      return idx >= 0 ? `Row ${idx + 1}` : null;
    };
    const liveColLabel = (colId: string): string | null => {
      if (!liveSnap) return null;
      const idx = liveSnap.cols.indexOf(colId);
      if (idx < 0) return null;
      const name = liveSnap.colMeta[colId]?.name;
      return `Column ${colIndexToLetter(idx)}${name ? ` (${name})` : ''}`;
    };

    const blocks = payload.changedKeys.map((key) => {
      const entry: SheetSuggestionEntryV1 | undefined = payload.entries[key];
      if (!entry) {
        return { block_id: key, before: null, after: null, conflict: false, previous_block_id: null };
      }
      if (entry.kind === 'cell') {
        const ck = cellKey(entry.rowId, entry.colId);
        const liveExists = Boolean(liveSnap && liveSnap.rows.includes(entry.rowId) && liveSnap.cols.includes(entry.colId));
        const liveRaw = liveExists ? (liveSnap!.cells[ck] ?? null) : null;
        const liveDisp = liveExists ? (liveComp ? shownValue(liveComp, ck) : '') : '';
        const conflict = entry.baseHash !== cellHash(liveRaw);
        // G2 guest redaction: guests NEVER receive historical base_json values/displays or settled after values.
        const beforeText = guest
          ? (liveRaw !== null ? `${entry.cellRef}: ${liveDisp}` : null)
          : (entry.beforeRaw !== null ? `${entry.cellRef}: ${entry.beforeDisplay}` : null);
        const afterText = guest && settled
          ? (liveRaw !== null ? `${entry.cellRef}: ${liveDisp}` : null)
          : (entry.afterRaw !== null ? `${entry.cellRef}: ${entry.afterDisplay}` : null);
        return {
          block_id: key,
          before: beforeText !== null ? paragraph(beforeText) : null,
          after: afterText !== null ? paragraph(afterText) : null,
          conflict,
          previous_block_id: null,
        };
      }
      if (entry.kind === 'row_add') {
        const liveLabel = liveRowLabel(entry.rowId);
        return {
          block_id: key,
          before: null,
          after: guest && settled ? (liveLabel ? paragraph(liveLabel) : null) : paragraph(`Add ${entry.label}`),
          conflict: false,
          previous_block_id: null,
        };
      }
      if (entry.kind === 'row_del') {
        const liveLabel = liveRowLabel(entry.rowId);
        const liveHas = liveLabel !== null;
        const conflict = !liveSnap || !liveHas || rowCellsHash(entry.rowId, liveSnap) !== entry.baseRowHash;
        return {
          block_id: key,
          before: guest ? (liveLabel ? paragraph(liveLabel) : null) : paragraph(`Delete ${entry.label}`),
          after: null,
          conflict,
          previous_block_id: null,
        };
      }
      if (entry.kind === 'col_add') {
        const liveLabel = liveColLabel(entry.colId);
        return {
          block_id: key,
          before: null,
          after: guest && settled ? (liveLabel ? paragraph(liveLabel) : null) : paragraph(`Add ${entry.label}`),
          conflict: false,
          previous_block_id: null,
        };
      }
      if (entry.kind === 'col_del') {
        const liveLabel = liveColLabel(entry.colId);
        const liveHas = liveLabel !== null;
        const conflict = !liveSnap || !liveHas || colStateHash(entry.colId, liveSnap) !== entry.baseColHash;
        return {
          block_id: key,
          before: guest ? (liveLabel ? paragraph(liveLabel) : null) : paragraph(`Delete ${entry.label}`),
          after: null,
          conflict,
          previous_block_id: null,
        };
      }
      // col_meta
      const liveMeta = liveSnap?.colMeta[entry.colId] ?? null;
      const liveHeading = liveColLabel(entry.colId);
      const conflict = !liveSnap || !liveSnap.cols.includes(entry.colId) || colMetaHash(liveMeta) !== entry.baseHash;
      const describeMeta = (heading: string, m: typeof liveMeta) => (m ? `${heading}: ${m.name || '(unnamed)'} (${m.type})` : null);
      const beforeStr = guest ? (liveHeading ? describeMeta(liveHeading, liveMeta) : null) : describeMeta(entry.label, entry.beforeMeta);
      const afterStr = guest && settled ? (liveHeading ? describeMeta(liveHeading, liveMeta) : null) : describeMeta(entry.label, entry.afterMeta);
      return {
        block_id: key,
        before: beforeStr ? paragraph(beforeStr) : null,
        after: afterStr ? paragraph(afterStr) : null,
        conflict,
        previous_block_id: null,
      };
    });

    return {
      id: row.id,
      status: shownStatus(row.status, action?.status ?? null),
      asker: { id: row.asker_user_id, name: asker?.name ?? HIDDEN_PERSON_NAME },
      blocks,
      revision: doc?.revision ?? 0,
      summary: summaryOf(action?.params),
      created_at: row.created_at,
      expires_at: new Date(row.created_at.getTime() + SUGGESTION_TTL_MS),
    };
  }

  const current = blocksById(await currentContent(db, i.orgId, row.document_id));
  const base = blocksById(row.base_json);
  const proposed = blocksById(row.proposed_json);
  const previous = previousInProposed(row.proposed_json);
  const blocks = row.changed_block_ids.map((id) => {
    const before = base.get(id) ?? null;
    const now = current.get(id);
    const after = proposed.get(id) ?? null;
    return {
      block_id: id,
      // G2: a guest gets the block as it is now, not as it was (an added block has none either way).
      before: guest && before !== null ? now ?? null : before,
      after: guest && settled && after !== null ? now ?? null : after,
      conflict: before !== null && (now ? blockHash(now) : null) !== blockHash(before),
      previous_block_id: after === null ? null : previous.get(id) ?? null,
    };
  });
  return {
    id: row.id,
    status: shownStatus(row.status, action?.status ?? null),
    asker: { id: row.asker_user_id, name: asker?.name ?? HIDDEN_PERSON_NAME },
    blocks,
    revision: doc?.revision ?? 0,
    summary: summaryOf(action?.params),
    created_at: row.created_at,
    expires_at: new Date(row.created_at.getTime() + SUGGESTION_TTL_MS),
  };
}

/** The approval resolver's answer as a refusal of the route: the action stayed pending, or was settled by someone else. */
async function refusalOf(result: ApprovalResolverResult, row: SuggestionRow): Promise<Error> {
  if (result.status !== 'error') return resolving();
  // Only the verified asker with current document access reaches this point.
  // Expiry can race the decision, or predate the suggestion repair job.
  if (result.code === 'NOT_FOUND' || result.code === 'FORBIDDEN' || result.code === 'NOT_AUTHORIZED') {
    const [action] = await db.select({ approval_status: agentActions.approval_status }).from(agentActions)
      .where(and(eq(agentActions.org_id, row.org_id), eq(agentActions.id, row.action_id))).limit(1);
    if (action?.approval_status === 'expired') return resolving();
  }
  // These codes also cover reviewer checks and internal diagnostics. Only
  // the employee policy check supplies a message intended for this review.
  if ('employeeRefusal' in result && result.employeeRefusal) {
    return new DocumentRefusal(result.code === 'FORBIDDEN' ? 403 : 409, result.code, result.message);
  }
  switch (result.code) {
    case 'REVIEW_IN_DOCUMENT': return new DocumentRefusal(409, 'REVIEW_IN_DOCUMENT', REVIEW_IN_DOCUMENT_MESSAGE);
    case 'REVISION_CHANGED': return new DocumentRefusal(409, 'REVISION_CHANGED', REVISION_CHANGED_MESSAGE);
    case 'NOTHING_TO_APPLY': return new DocumentRefusal(409, 'NOTHING_TO_APPLY', NOTHING_TO_APPLY_MESSAGE);
    case 'BUSY': return new DocumentWriteRefused('BUSY');
    case 'NOT_REQUESTER': return notRequester();
    case 'EMPLOYEE_MISSING':
    case 'INVALID_STATE': return new DocumentRefusal(409, result.code, 'This edit cannot be applied right now');
    case 'NOT_AUTHORIZED':
    case 'FORBIDDEN': return new DocumentRefusal(403, 'FORBIDDEN', 'You can no longer act on this suggestion');
    case 'NOT_FOUND':
    case 'FEATURE_DISABLED': return notFound();
    case 'EXECUTE_FAILED': return new DocumentRefusal(409, 'SUGGESTION_NOT_APPLIED', 'This suggestion could not be applied, so it was closed. Ask again for a new one.');
    default: return resolving();
  }
}

/**
 * Applies the changes `blockIds` (each a block the suggestion changes, or a point of a list it changes, or 'all')
 * of the asker's suggestion, as reviewed at `revision` (the review's; when
 * left out, the revision the suggestion was made on, as the card does),
 * through approveAction (the header): the resolver claims the suggestion with
 * this choice while it holds the action's approval lease, so this request
 * never writes the row itself. 409 SUGGESTION_ALREADY_RESOLVING when another
 * apply or a decision came first; 409 REVISION_CHANGED (or
 * REVIEW_IN_DOCUMENT without `revision`) when the document has moved, with
 * the suggestion pending. Returns the outcome, the blocks applied and the
 * agent version.
 */
export async function applySuggestion(i: { orgId: string; suggestionId: string; userId: string; blockIds: string[] | 'all';
  revision?: number; documentId?: string }): Promise<{ status: 'accepted' | 'partially_accepted'; appliedBlockIds: string[]; versionId: string }> {
  const row = await askersSuggestion(i);
  // 'applying' goes on to the lease, which tells a live claim (409) from one a request left behind.
  if (row.status !== 'pending' && row.status !== 'applying') throw resolving();
  const chosen = i.blockIds === 'all' ? new Set(row.changed_block_ids) : new Set(i.blockIds);
  const sheet = isSheetSuggestionPayload(row.proposed_json) ? row.proposed_json : null;
  if (chosen.size === 0 || (sheet && [...chosen].some((id) => !row.changed_block_ids.includes(id)))) throw invalidBlocks();
  const selected = sheet ? expandSheetSelectionClosure(sheet, [...chosen]) : chosenChanges(row, chosen);
  if (!selected) throw invalidBlocks();

  const { approveAction } = await import('./agent-approval-resolver.js');
  const result = await approveAction(row.action_id, i.userId, {
    suggestionClaim: { selectedBlockIds: selected, reviewedRevision: i.revision ?? row.base_revision, fromReview: i.revision !== undefined },
  });
  if (result.status === 'approved' && !result.decidedElsewhere) {
    const [done] = await db.select({ status: documentSuggestions.status, applied: documentSuggestions.applied_block_ids })
      .from(documentSuggestions).where(eq(documentSuggestions.id, row.id)).limit(1);
    const [version] = await db.select({ id: documentVersions.id }).from(documentVersions).where(and(
      eq(documentVersions.org_id, i.orgId), eq(documentVersions.document_id, row.document_id), eq(documentVersions.kind, 'agent'),
      eq(documentVersions.action_id, row.action_id),
    )).limit(1);
    const status = done?.status;
    if ((status === 'accepted' || status === 'partially_accepted') && version) {
      try {
        await resolveAttentionBySource({
          orgId: i.orgId, sourceType: 'agent_action', sourceId: row.action_id, resolution: 'approved', actorUserId: i.userId,
        });
      } catch {
        // The edit is committed. Approval recovery can finish resolving the item.
        console.error('[document-suggestions] resolving an accepted suggestion\'s attention item failed');
      }
      return { status, appliedBlockIds: done?.applied ?? [], versionId: version.id };
    }
    throw resolving();
  }
  throw await refusalOf(result, row);
}

/** Rejects the asker's pending suggestion through rejectAction (404 and 403 as askersSuggestion; 409 once it is settled). */
export async function rejectSuggestion(i: { orgId: string; suggestionId: string; userId: string; documentId?: string }): Promise<void> {
  const row = await askersSuggestion(i);
  if (row.status !== 'pending') throw resolving();
  const { rejectAction } = await import('./agent-approval-resolver.js');
  const result = await rejectAction(row.action_id, i.userId);
  if (result.status === 'rejected' && !result.decidedElsewhere) return;
  throw await refusalOf(result, row);
}

// ---------------------------------------------------------------------------
// Closing without a decision: access loss, expiry, repair

/** Closes each pending action and its suggestion in `tx`, the room rule's way; returns the ids closed. */
async function closeActionsInTx(tx: Tx, orgId: string, rows: Array<{ actionId: string; params: unknown }>, reason: string,
  outcome: 'expired' | 'cancelled'): Promise<string[]> {
  if (rows.length === 0) return [];
  // The work intent reads the params, so it closes first.
  await markWorkIntentsExpiredForActions({ orgId, actions: rows.map((row) => ({ id: row.actionId, params: row.params })), reason }, tx);
  const closed: string[] = [];
  for (const row of rows) {
    const [done] = await tx.update(agentActions)
      .set({ approval_status: 'expired', error: reason, updated_at: new Date() })
      .where(and(eq(agentActions.id, row.actionId), eq(agentActions.org_id, orgId), eq(agentActions.approval_status, 'pending')))
      .returning({ id: agentActions.id });
    if (!done) continue;
    await syncSuggestionWithAction(tx, row.actionId, outcome);
    closed.push(done.id);
  }
  return closed;
}

type LossScope = { orgId: string; userIds?: readonly string[]; documentIds?: readonly string[]; driveId?: string };

async function cancelLostInScope(tx: Tx, scope: LossScope): Promise<string[]> {
  if (scope.userIds?.length === 0 || scope.documentIds?.length === 0) return [];
  // The actions are locked first, as the room rule and the approval claims lock them: exactly one of a loss and a claim wins.
  const rows = await tx.select({
    actionId: agentActions.id, params: agentActions.params, documentId: documentSuggestions.document_id, askerId: documentSuggestions.asker_user_id,
    kind: documents.kind,
  }).from(agentActions)
    .innerJoin(documentSuggestions, and(eq(documentSuggestions.action_id, agentActions.id), eq(documentSuggestions.org_id, agentActions.org_id)))
    .innerJoin(documents, and(eq(documents.org_id, documentSuggestions.org_id), eq(documents.id, documentSuggestions.document_id)))
    .where(and(
      eq(agentActions.org_id, scope.orgId), eq(agentActions.action, DOCUMENT_EDIT_ACTION), eq(agentActions.approval_status, 'pending'),
      inArray(documentSuggestions.status, OPEN_STATUSES),
      scope.userIds ? inArray(documentSuggestions.asker_user_id, [...scope.userIds]) : undefined,
      // One typed array: a large folder's subtree would pass PostgreSQL's limit on binds as one bind per id.
      scope.documentIds ? sql`${documentSuggestions.document_id} = ANY(${sql.param([...scope.documentIds])}::text[])` : undefined,
      scope.driveId ? eq(documents.drive_id, scope.driveId) : undefined,
    ))
    .orderBy(agentActions.id)
    .for('update', { of: agentActions });
  const lost: Array<{ actionId: string; params: unknown }> = [];
  // While spreadsheets are switched off nobody's role on one can be read (lib/document-access-sql.ts): a switch that is
  // off isn't a lost grant, so their suggestions are left pending. They can't be applied meanwhile (FEATURE_DISABLED),
  // and the sweep after the switch is on again cancels those whose asker did lose edit in between.
  const sheetsOff = !sheetsEnabled();
  const candidates = sheetsOff ? rows.filter((row) => row.kind !== 'spreadsheet') : rows;
  const byAsker = new Map<string, string[]>();
  for (const row of candidates) {
    let list = byAsker.get(row.askerId);
    if (!list) {
      list = [];
      byAsker.set(row.askerId, list);
    }
    list.push(row.documentId);
  }
  const editable = new Set<string>();
  for (const [askerId, docIds] of byAsker) {
    const uniqueDocIds = [...new Set(docIds)];
    // Read in this transaction, after the change: the hook sees it.
    const allowed = await tx.select({ id: documents.id }).from(documents)
      .where(and(
        sql`${documents.id} = ANY(${sql.param(uniqueDocIds)}::text[])`,
        visibleDocumentCondition(askerId, scope.orgId, 'edit'),
      ));
    for (const row of allowed) editable.add(`${askerId}\0${row.id}`);
  }
  for (const row of candidates) {
    if (!editable.has(`${row.askerId}\0${row.documentId}`)) lost.push(row);
  }
  return closeActionsInTx(tx, scope.orgId, lost, SUGGESTION_ACCESS_LOST_REASON, 'cancelled');
}

/**
 * Cancels, in the caller's transaction and after its access change, the open
 * suggestions in `scope` whose asker can no longer edit their document, with
 * their actions (closed with SUGGESTION_ACCESS_LOST_REASON). Returns the
 * action ids; pass them to finishLostDocumentCancellations after the commit.
 */
export async function cancelLostDocumentSuggestionsInTx(tx: Tx, scope: { orgId: string; userId?: string; documentId?: string; driveId?: string }): Promise<string[]> {
  return cancelLostInScope(tx, {
    orgId: scope.orgId,
    userIds: scope.userId !== undefined ? [scope.userId] : undefined,
    documentIds: scope.documentId !== undefined ? [scope.documentId] : undefined,
    driveId: scope.driveId,
  });
}

/** After the commit: the cancelled actions' attention items resolve. Never throws. */
export async function finishLostDocumentCancellations(orgId: string, actionIds: readonly string[]): Promise<void> {
  for (const actionId of actionIds) {
    try {
      await resolveAttentionBySource({ orgId, sourceType: 'agent_action', sourceId: actionId, resolution: DOCUMENT_ACCESS_LOST_RESOLUTION });
    } catch {
      console.error('[document-suggestions] resolving a cancelled suggestion\'s attention items failed');
    }
  }
}

// Every access loss (rule C3) runs this in its own transaction; finishAccessLoss resolves the attention items after the commit.
onAccessLossInTx((tx: Tx, change: DocumentAccessChange) => cancelLostInScope(tx, {
  orgId: change.orgId, userIds: change.userIds, documentIds: change.documentIds, driveId: change.driveId,
}));

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** "Defty's suggestion from 27 Nov 2026 expired without review": the version note of an expired suggestion (UTC date). */
export function expiredSuggestionNote(createdAt: Date, byDefty: boolean): string {
  const date = `${createdAt.getUTCDate()} ${MONTHS[createdAt.getUTCMonth()]} ${createdAt.getUTCFullYear()}`;
  return `${byDefty ? 'Defty\'s' : 'An agent\'s'} suggestion from ${date} expired without review`;
}

export { EXPIRED_SUGGESTION_SUBTYPE };

/** The job that tells a workspace's askers their suggestions expired (workers/handlers/document-suggestion-expired-notice.ts). */
export const EXPIRED_NOTICE_JOB = 'document-suggestion-expired-notice';

/**
 * One asker to tell that an agent's suggestion expired, as references only:
 * the job's data never carries a title or text.
 */
export type ExpiredSuggestionNotice = { actionId: string; suggestionId: string | null; documentId: string; askerId: string; byDefty: boolean };

/** The notice's title and body: the document's title, or "Untitled". */
export function expiredSuggestionNotice(title: string, byDefty: boolean): { title: string; body: string } {
  return {
    title: `Suggested edit expired: ${title.trim() || 'Untitled'}`,
    body: `${byDefty ? 'Defty\'s' : 'An agent\'s'} suggestion wasn't reviewed within 14 days. The document is unchanged.`,
  };
}

/** The notice's dedupe key, for its attention item and its own resend check: one per action and asker. */
export function expiredSuggestionNoticeKey(notice: Pick<ExpiredSuggestionNotice, 'actionId' | 'askerId'>): string {
  return `document_suggestion_expired:${notice.actionId}:${notice.askerId}`;
}

type ExpiredRow = {
  actionId: string; params: unknown; suggestionId: string | null; documentId: string | null; askerId: string | null;
  agentEmail: string | null; agentKind: string | null; requester: RequesterActionRow;
};

/**
 * The notices for the actions `rows` closed, in `tx`. With a suggestion: its
 * asker and document, and Defty's when its agent is Defty (as the version
 * note says). Without one: the action's requester (loadActionRequesterIds,
 * on `tx`), `params.document_id`, and Defty's when no employee made it and it
 * isn't an MCP call. No document, no notice.
 */
async function expiredNoticesInTx(tx: Tx, rows: readonly ExpiredRow[]): Promise<ExpiredSuggestionNotice[]> {
  const requesters = await loadActionRequesterIds(rows.filter((row) => row.suggestionId === null).map((row) => row.requester), tx);
  return rows.flatMap((row): ExpiredSuggestionNotice[] => {
    if (row.suggestionId !== null) {
      if (!row.documentId || !row.askerId) return [];
      return [{
        actionId: row.actionId, suggestionId: row.suggestionId, documentId: row.documentId, askerId: row.askerId,
        byDefty: row.agentEmail === DEFTY_EMAIL && row.agentKind === 'agent',
      }];
    }
    const documentId = isRecord(row.params) && typeof row.params.document_id === 'string' && row.params.document_id.length > 0
      ? row.params.document_id : null;
    if (!documentId) return [];
    return [{
      actionId: row.actionId, suggestionId: null, documentId, askerId: requesters.get(row.actionId) ?? row.requester.user_id,
      byDefty: row.requester.agent_employee_id === null && row.requester.source !== MCP_EDIT_SOURCE,
    }];
  });
}

/**
 * Expires the suggestions pending for 14 days at `now` (the header): each
 * action is closed (SUGGESTION_EXPIRED_REASON), the suggestion marked
 * 'expired', and a `named` version holding the current content records it.
 * A pending `edit_document` action that has no suggestion expires too. Each
 * workspace's transaction queues the job that tells the askers (the header).
 * Returns how many actions closed.
 */
export async function expireStaleSuggestions(now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - SUGGESTION_TTL_MS);
  // 14 days or more (the tester's exactly-14-days case): an action expires once; a second pass finds it no longer pending.
  const stale = and(eq(agentActions.action, DOCUMENT_EDIT_ACTION), eq(agentActions.approval_status, 'pending'), lte(agentActions.created_at, cutoff));
  const orgs = await db.selectDistinct({ orgId: agentActions.org_id }).from(agentActions).where(stale).limit(100);
  let count = 0;
  for (const { orgId } of orgs) {
    const closed = await db.transaction(async (tx) => {
      const rows = await tx.select({
        actionId: agentActions.id, params: agentActions.params, suggestionId: documentSuggestions.id, documentId: documentSuggestions.document_id,
        askerId: documentSuggestions.asker_user_id, suggestedAt: documentSuggestions.created_at, status: documentSuggestions.status,
        agentEmail: users.email, agentKind: users.kind, requester: requesterActionColumns,
      }).from(agentActions)
        .leftJoin(documentSuggestions, and(eq(documentSuggestions.action_id, agentActions.id), eq(documentSuggestions.org_id, agentActions.org_id)))
        .leftJoin(users, eq(users.id, documentSuggestions.agent_user_id))
        .where(and(eq(agentActions.org_id, orgId), stale))
        .orderBy(agentActions.id)
        .limit(BATCH)
        .for('update', { of: agentActions });
      // A suggestion being applied right now is left to its approval.
      const due = rows.filter((row) => row.status === null || row.status === 'pending');
      const ids = await closeActionsInTx(tx, orgId, due, SUGGESTION_EXPIRED_REASON, 'expired');
      const expired = new Set(ids);
      const closedRows = due.filter((row) => expired.has(row.actionId));
      // Queued with the closing, before the versions: it commits or rolls back with them. Keyed by this
      // transaction's first action, which closes only once, so the key is never used for a second run (rule C1).
      const notices = await expiredNoticesInTx(tx, closedRows);
      if (notices.length > 0) {
        await enqueue(QUEUE_NAMES.SCHEDULED_JOBS, EXPIRED_NOTICE_JOB, { orgId, notices }, {
          orgId, dedupeKey: `${EXPIRED_NOTICE_JOB}:${orgId}:${notices[0]!.actionId}`, executor: tx,
        });
      }
      for (const row of closedRows) {
        if (!row.documentId || !row.suggestedAt) continue;
        await createVersionInTx(tx, {
          orgId, documentId: row.documentId, kind: 'named', createdBy: null,
          name: expiredSuggestionNote(row.suggestedAt, row.agentEmail === DEFTY_EMAIL && row.agentKind === 'agent'),
        });
      }
      return ids;
    });
    for (const actionId of closed) {
      try {
        await resolveAttentionBySource({ orgId, sourceType: 'agent_action', sourceId: actionId, resolution: 'expired' });
      } catch {
        console.error('[document-suggestions] resolving an expired suggestion\'s attention items failed');
      }
    }
    count += closed.length;
  }
  return count;
}

/**
 * Tells each asker in `notices` that their suggestion expired (the job the
 * expiry queues; the header): one `system` notification, subtype
 * EXPIRED_SUGGESTION_SUBTYPE, through createNotificationIfAllowed, linking
 * the document.
 *
 * Each notice is written in its own transaction, under an advisory lock on
 * its dedupe key: a delivery of the job running alongside this one waits,
 * then finds the notice stored, so an asker never gets two. The title is the
 * document's current one, read only where the asker can open the live
 * document; otherwise nothing is sent. Each stored notice is then projected
 * to attention, and all of them get their live event.
 *
 * Throws on a database failure, the projection's and the live event's
 * included, so the queue runs the job again. That run finds the notices
 * already stored and doesn't write them again, but projects and delivers them
 * again with the rest. Both are safe to repeat: the projection keeps one
 * attention event per notification, and a client gets the same notification
 * id again.
 */
export async function tellAskersSuggestionsExpired(orgId: string, notices: readonly ExpiredSuggestionNotice[]): Promise<void> {
  const stored: Array<typeof notifications.$inferSelect> = [];
  for (const notice of notices) {
    const key = expiredSuggestionNoticeKey(notice);
    const notification = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
      const [sent] = await tx.select().from(notifications).where(and(
        eq(notifications.org_id, orgId), eq(notifications.user_id, notice.askerId),
        sql`${notifications.metadata}->>'attention_dedupe_key' = ${key}`,
      )).limit(1);
      if (sent) return sent;
      const [doc] = await tx.select({ title: documents.title }).from(documents)
        .where(and(eq(documents.id, notice.documentId), visibleDocumentCondition(notice.askerId, orgId))).limit(1);
      if (!doc) return null;
      const text = expiredSuggestionNotice(doc.title, notice.byDefty);
      // On this transaction's connection: the projection follows the commit.
      return createNotificationIfAllowed({
        org_id: orgId,
        user_id: notice.askerId,
        // Its own type since B4; A5 stored `system` with this subtype, and attention.ts maps both the same way.
        type: asStoredNotificationType('document_suggestion_expired'),
        title: text.title,
        body: text.body,
        link: `/d/${notice.documentId}`,
        metadata: {
          subtype: EXPIRED_SUGGESTION_SUBTYPE, document_id: notice.documentId, action_id: notice.actionId,
          suggestion_id: notice.suggestionId, attention_dedupe_key: key,
        },
      }, {}, tx);
    });
    if (!notification) continue;
    await syncNotificationToAttention(notification);
    stored.push(notification);
  }
  if (stored.length === 0) return;
  await emitVisibleNotifications(stored.map((row) => ({ id: row.id, org_id: row.org_id, user_id: row.user_id })));
}

/** The sweep behind the access-loss hook: open suggestions whose asker lost edit by a path no hook covers. Returns the actions closed. */
export async function cancelLostDocumentSuggestions(): Promise<number> {
  const orgs = await db.selectDistinct({ orgId: documentSuggestions.org_id }).from(documentSuggestions)
    .where(inArray(documentSuggestions.status, OPEN_STATUSES)).limit(100);
  let count = 0;
  for (const { orgId } of orgs) {
    const ids = await db.transaction((tx) => cancelLostInScope(tx, { orgId }));
    await finishLostDocumentCancellations(orgId, ids);
    count += ids.length;
  }
  return count;
}

/**
 * Puts open suggestions back in step with their actions (bounded), each
 * under its action's approval lease, skipped while someone holds it: a claim
 * whose approval never started, older than STALE_CLAIM_MS, goes back to
 * pending; one whose action was rejected is 'rejected'; one whose action
 * expired, or was approved and ran without applying it, is 'cancelled'.
 */
export async function repairSuggestions(now: Date): Promise<void> {
  const staleClaim = new Date(now.getTime() - STALE_CLAIM_MS);
  const rows = await db.select({ actionId: documentSuggestions.action_id, actionStatus: agentActions.approval_status })
    .from(documentSuggestions)
    .innerJoin(agentActions, and(eq(agentActions.id, documentSuggestions.action_id), eq(agentActions.org_id, documentSuggestions.org_id)))
    .where(and(inArray(documentSuggestions.status, OPEN_STATUSES), outOfStepSql(staleClaim)))
    .orderBy(asc(documentSuggestions.created_at))
    .limit(BATCH);
  if (rows.length === 0) return;
  // Loaded when needed: the lease module imports the executor's module, which imports this one.
  const { tryWithApprovalLease } = await import('./agent-action-execution-lease.js');
  for (const row of rows) {
    await tryWithApprovalLease(row.actionId, { acquireTimeoutMs: 250 }, async (lease) => {
      if (row.actionStatus === 'pending') {
        // On the lease's own connection, as a claim is: a repair that lost its lease releases nothing.
        await writeUnderDbAdvisoryLease(lease, (tx) => releaseStaleClaimInTx(tx, row.actionId));
        return;
      }
      const outcome = row.actionStatus === 'rejected' ? 'rejected' : 'cancelled';
      await db.transaction((tx) => syncSuggestionWithAction(tx, row.actionId, outcome));
    });
  }
}

/** An open suggestion out of step with its action (repairSuggestions). An approval that applied it settled it in its own write. */
function outOfStepSql(staleClaim: Date): SQL {
  return sql`(
    (${documentSuggestions.status} = 'applying' AND ${agentActions.approval_status} = 'pending' AND ${documentSuggestions.updated_at} < ${staleClaim})
    OR ${agentActions.approval_status} IN ('rejected', 'expired')
    OR (${agentActions.approval_status} = 'approved' AND ${agentActions.executed_at} IS NOT NULL)
  )`;
}

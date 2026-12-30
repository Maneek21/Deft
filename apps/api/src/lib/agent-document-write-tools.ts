// Defty's document write tools (spec 5.7; plan Task M7, with the 25 Nov
// consult's changes): create_document and edit_document, and the one chat
// exception to "Defty's chat writes wait for approval".
//
// create_document { title, markdown?, drive_id?, folder_id?, parent_document_id? },
// tier quick, is an ordinary registered write: from chat it waits for the
// one-click approval card like every other Defty chat write. Approved, it
// creates the document as the person who asked (createDocumentInTx: in the
// drive, folder or under the page named, else their My drive, with F5's role
// checks), from the Markdown, with any image the Markdown names linked when
// that person may link it and shown as the placeholder otherwise (F15's
// note-tool-images rule). Its stored params then name the document and keep
// neither the title nor the Markdown (rule C4).
//
// edit_document { document_id, ops, summary, mode? }, tier quick, is decided
// here when Defty calls it in a chat (decideDocumentEdit, called by the
// runner, lib/agent-runner.ts):
// - an agent employee's call is refused (EMPLOYEE_EDITS_VIA_MCP, fix round
//   2): this path edits for an asker only as Defty; an employee edits
//   through its own MCP connection, with its own access (M8);
// - background work (heartbeats, triggers, any run with nobody asking)
//   refuses it as `unprompted`, before anything else is read;
// - the asker must be able to open the document (else DOCUMENT_NOT_FOUND,
//   telling nothing of it);
// - then M5's decideEditLanding (lib/document-edit-landing.ts) decides, with
//   the trust level (the workspace's, orgs.trust_level; for an agent
//   employee, the lower of that and its own), the asker's role, the drive,
//   the asker's setting, whether another person has the document open,
//   whether a guest can open it (not for a person's own call), the model's `mode`
//   (requestOverride: it can only lower the landing) and the asker's own
//   triggering message (askerMessageText, passed by the caller: never
//   document text, a tool result or the model's arguments);
// - a call isDestructiveAction classes destructive never goes straight in
//   (chatEditLanding);
// - the operations are checked against the document as it is now (pending
//   live edits included), so a block id that isn't there is the model's to
//   correct before anything is stored.
// The runner then applies a direct edit at once (executeActionDirect, source
// `document_edit_exception`, and M4's applyDocumentEditDirect through the
// executor in lib/document-suggestions.ts), queues a suggestion as a pending
// action (persistAgentReplyWithActions calls M6's proposeDocumentEdit in the
// same transaction), or answers the refusal. The action's params are only
// { document_id, summary, suggestion_id?, work_item_id? }: the operations
// live in the suggestion, or in the agent version's edit_details (rule C4).
//
// M8 (lib/mcp-tools/documents.ts): the same claim, decision and write run an
// edit_document call made over MCP (runMcpDocumentEditCall), on an EditPath:
// - a person's own call (personEditPath): they are the asker, so their own
//   setting decides, and their `mode: 'direct'` never goes above it;
// - an agent employee's call for the person its work item came from
//   (employeeEditPath): the employee must open and edit the document itself
//   (its own grants), the asker must too, the trust is the lower of the
//   workspace's, the employee's and its credential's, and the work item must
//   still authorize the edit inside the write.
// Their actions have source `mcp` (a person's: no agent_employee_id).
import { createHash, randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import * as Y from 'yjs';
import { agentActions, agentEmployees, orgs } from '@deft/db/schema';
import { documents, documentSuggestions, documentVersions, drives } from '@deft/db/documents';
import { blockHash, EMPTY_DOCUMENT, markdownToJson } from '@deft/doc-schema';
import { deriveContent, type JSONContent } from '../collab/persistence.js';
import { topLevelBlockIds } from '../collab/block-ids.js';
import { readCurrentDocument, readFromLiveDocument } from '../collab/server.js';
import type { executeAction as ExecuteActionFn, executeActionDirect as ExecuteActionDirectFn } from './agent-actions.js';
import { isDestructiveAction, type TrustLevel } from './agent-approval.js';
import { getActiveAgentToolPolicy, stoppedAgentMessage } from './agent-tool-policy.js';
import { logAuditEvent } from './audit.js';
import { db } from './db.js';
import {
  documentsVisibleToAudience, sharedAudience, SHARED_CONVERSATION_EDIT_REFUSAL, SHARED_CONVERSATION_READ_UNAVAILABLE, type DeftyAudience,
} from './defty-audience.js';
import { createDocumentInputForStorage, editDocumentInputForStorage, storableRef } from './document-audience.js';
import { documentRoleFor, roleAtLeast } from './document-access.js';
import { deftyReader, withAgentRead } from './document-agent-reads.js';
import { applyOpsToJson, type DocumentEditOp } from './document-edit.js';
import {
  agentEditModeFor, decideEditLanding, guestCanOpenDocument, otherHumansOpen, type EditLanding, type EditLandingInput,
} from './document-edit-landing.js';
import {
  changedSinceReadReply, DIRECT_EDIT_CANCELLED, DIRECT_EDIT_NOT_OWNED, DIRECT_EDIT_SUGGESTED, DOCUMENT_EDIT_ACTION, isRefusalResult, MCP_EDIT_SOURCE, suggestOwnedDirectEdit,
} from './document-suggestions.js';
import { ownerOfPersonalAccount } from './agent-owner-rule.js';
import { createDocumentInTx, createPlaceRefusal, DocumentRefusal } from './documents.js';
import { lockActorInTx } from './drive-locks.js';
import { createNoteDocumentInTx, deftyUserId } from './legacy-notes.js';
import { linkToolImagesInTx, ToolImageChanged, toolImages } from './note-tool-images.js';
import { knownAppName } from './person-app-name.js';
import { buildInitialSpreadsheetFromToolParams, WRITE_SHEET_CELLS_TOOL } from './sheet-agent-tools.js';
import { applySheetOpsToSnapshot, INVALID_SHEET_OPS_COPY, parseSheetEditOps, SheetEditRefused, type SheetEditOp } from './sheet-edit.js';
import { nullCharacterRefusal } from './null-character.js';
import { readCurrentSheet } from './sheets.js';
import { sheetsEnabled } from './sheets-flag.js';

export { DOCUMENT_EDIT_ACTION, editDocumentInputForStorage, createDocumentInputForStorage };

/** The agent action that creates a document (or spreadsheet). */
export const CREATE_DOCUMENT_ACTION = 'create_document';
/** The Defty tool name for spreadsheet edits (stored in `agent_actions` under `DOCUMENT_EDIT_ACTION`). */
export const WRITE_SHEET_CELLS_ACTION = WRITE_SHEET_CELLS_TOOL;

/** The refusal copy the model is given (plain English, shown to the asker). */
export const EDIT_REFUSAL_COPY = {
  asker_cannot_edit: 'You can only comment on this document',
  unprompted: 'Nobody asked for this edit, so I can only comment',
  /** M8: an agent employee that can open the document but not edit it, with its own access. */
  agent_cannot_edit: 'You can only comment on this document',
} as const;

/** A stopped employee cannot queue a creation or a comment, even for human review. */
export class DocumentWriteStopped extends Error {}

/** An agent employee's edit_document call on Defty's chat path (fix round 2): its edits go through its own connection. */
export const EMPLOYEE_EDIT_REFUSAL = 'This agent edits documents through its own connection, not on someone\'s behalf.';

/** An edit whose `read_id` is unknown, too old, or of another document. */
const READ_NOT_KEPT_COPY = 'The read this edit names is no longer kept. Read the document again, then send the edit with the new read_id.';
/** An edit that replaces or deletes, with no read of the document to compare it with. */
const NOT_READ_COPY = 'This edit does not say which version of the document it was made from, so people\'s newer words could be lost. Read the document again, then send the edit with the read_id you get.';

/** The most operations one edit may carry. */
const MAX_EDIT_OPS = 200;
/** The longest summary kept (it names the agent version). */
const MAX_SUMMARY = 300;

const isRecord = (value: unknown): value is Record<string, any> => typeof value === 'object' && value !== null && !Array.isArray(value);

// ---------------------------------------------------------------------------
// Trust

const TRUST_RANK: Record<TrustLevel, number> = { conservative: 0, standard: 1, autonomous: 2 };

/** A stored trust level, or Conservative for anything that isn't one (fail closed). */
function trustOf(value: unknown): TrustLevel {
  return typeof value === 'string' && Object.hasOwn(TRUST_RANK, value) ? value as TrustLevel : 'conservative';
}

/** The lower of the levels given (controller ruling 1: an employee gets the lower of the workspace's and its own). */
export function lowerTrustLevel(...levels: unknown[]): TrustLevel {
  return levels.map(trustOf).reduce((low, level) => (TRUST_RANK[level] < TRUST_RANK[low] ? level : low), 'autonomous' as TrustLevel);
}

/**
 * The trust level the chat exception reads: the workspace's (Defty), or the
 * lower of the workspace's and the employee's own. An employee that isn't
 * active counts as Conservative.
 */
export async function documentEditTrustLevel(orgId: string, agentEmployeeId?: string | null): Promise<TrustLevel> {
  const [org] = await db.select({ trust_level: orgs.trust_level }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
  if (!agentEmployeeId) return lowerTrustLevel(org?.trust_level);
  const policy = await getActiveAgentToolPolicy(orgId, agentEmployeeId);
  return policy ? lowerTrustLevel(org?.trust_level, policy.trustLevel) : 'conservative';
}

// ---------------------------------------------------------------------------
// The landing

/**
 * M5's landings, plus a direct landing lowered because the call is
 * destructive (controller ruling 2), and M8's refusals for an employee's own
 * access and its work item.
 */
export type ChatEditLanding = EditLanding | { landing: 'suggest'; reason: 'destructive_call' }
  | { landing: 'refuse'; reason: 'agent_cannot_edit' };

/**
 * Where an edit_document call in a chat lands: M5's decideEditLanding, except
 * that a call isDestructiveAction classes destructive (`params`, the call's
 * own arguments) never goes straight in. Pure.
 */
export function chatEditLanding(input: EditLandingInput, params: unknown): ChatEditLanding {
  const landing = decideEditLanding(input);
  if (landing.landing === 'direct' && isDestructiveAction(DOCUMENT_EDIT_ACTION, params)) return { landing: 'suggest', reason: 'destructive_call' };
  return landing;
}

/**
 * Rule 4a's answer for the landing: whether a guest can open the document,
 * asked for the edits of Defty and of every agent employee. A person's own
 * call lands as their own setting says.
 */
async function guestCanOpenForAgent(
  i: { orgId: string; personOwnCall?: boolean }, documentId: string, reader?: Tx,
): Promise<boolean> {
  if (i.personOwnCall === true) return false;
  return guestCanOpenDocument(i.orgId, documentId, reader);
}

// ---------------------------------------------------------------------------
// The call

/** `readId`: the read the edit was made from (`read_id`, lib/document-agent-reads.ts), when the call names one. */
export type EditDocumentCall = { documentId: string; ops: DocumentEditOp[]; summary: string; mode: unknown; readId: string | null };
export type WriteSheetCellsCall = { documentId: string; ops: SheetEditOp[]; summary: string; mode: unknown };

/** The operations when every entry is one of M4's DocumentEditOp shapes, else null. */
function editOpsOf(value: unknown): DocumentEditOp[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_EDIT_OPS) return null;
  const ops: DocumentEditOp[] = [];
  for (const op of value) {
    if (!isRecord(op)) return null;
    const blockId = typeof op.block_id === 'string' && op.block_id.length > 0 ? op.block_id : null;
    const markdown = typeof op.markdown === 'string' ? op.markdown : null;
    if (op.op === 'append' && markdown !== null) ops.push({ op: 'append', markdown });
    else if (op.op === 'delete' && blockId !== null) ops.push({ op: 'delete', block_id: blockId });
    else if ((op.op === 'replace' || op.op === 'insert_after') && blockId !== null && markdown !== null) ops.push({ op: op.op, block_id: blockId, markdown });
    else return null;
  }
  return ops;
}

/** The model's edit_document arguments, checked: null when they aren't a well-formed call. */
export function parseEditDocumentInput(input: unknown): EditDocumentCall | null {
  if (!isRecord(input)) return null;
  const documentId = typeof input.document_id === 'string' ? input.document_id.trim() : '';
  const summary = typeof input.summary === 'string' ? input.summary.trim().slice(0, MAX_SUMMARY) : '';
  const ops = editOpsOf(input.ops);
  if (!documentId || !summary || !ops) return null;
  const readId = typeof input.read_id === 'string' && input.read_id.trim() ? input.read_id.trim() : null;
  return { documentId, ops, summary, mode: input.mode, readId };
}

/** Why the arguments of a write_sheet_cells / sheet_write_cells call are refused: the short reason where there is one. */
export function sheetCellsRefusal(input: unknown): { error: string; code: string } {
  try {
    if (isRecord(input) && Array.isArray(input.ops)) parseSheetEditOps(input.ops);
  } catch (error) {
    if (error instanceof SheetEditRefused && error.message !== INVALID_SHEET_OPS_COPY) {
      return { error: error.message, code: error.code === 'SHEET_LIMIT_EXCEEDED' ? error.code : 'VALIDATION_ERROR' };
    }
  }
  return {
    error: 'A spreadsheet edit needs document_id, a summary, and valid sheet operations (set_cells, insert_rows, delete_rows, insert_cols, delete_cols, or set_column).',
    code: 'VALIDATION_ERROR',
  };
}

/** The model's write_sheet_cells / sheet_write_cells arguments, checked: null when malformed. */
export function parseWriteSheetCellsInput(input: unknown): WriteSheetCellsCall | null {
  if (!isRecord(input)) return null;
  const documentId = typeof input.document_id === 'string' ? input.document_id.trim() : '';
  const summary = typeof input.summary === 'string' ? input.summary.trim().slice(0, MAX_SUMMARY) : '';
  if (!documentId || !summary) return null;
  try {
    const ops = parseSheetEditOps(input.ops);
    return { documentId, ops, summary, mode: input.mode };
  } catch {
    return null;
  }
}

/**
 * What an edit_document action's params are (rule C4): the document and the
 * summary, the suggestion once made, and (M8, consult change "binding") the
 * work item an employee's edit answers. Ids only, never document text.
 */
export function documentEditActionParams(params: unknown): { document_id: string; summary: string; suggestion_id?: string; work_item_id?: string; app_name?: string } {
  const record = isRecord(params) ? params : {};
  const suggestionId = storableRef(record.suggestion_id);
  const workItemId = storableRef(record.work_item_id);
  const appName = knownAppName(record.app_name);
  return {
    document_id: storableRef(record.document_id) ?? '',
    summary: typeof record.summary === 'string' ? record.summary.trim().slice(0, MAX_SUMMARY) : '',
    ...(suggestionId ? { suggestion_id: suggestionId } : {}),
    ...(workItemId ? { work_item_id: workItemId } : {}),
    ...(appName ? { app_name: appName } : {}),
  };
}

/** M8 fix round 1 (I4): the document's top-level block ids now (pending live edits included), or null. */
export async function liveDocumentBlockIds(orgId: string, documentId: string): Promise<string[] | null> {
  const json = await liveDocumentJson(orgId, documentId);
  if (!json) return null;
  return (json.content ?? []).map((node) => (typeof node.attrs?.id === 'string' ? node.attrs.id : null)).filter((id): id is string => id !== null);
}

/**
 * M8 consult O-F2: the document as a call starts: its stored revision, read
 * with its live content (pending live edits included), that content's block
 * ids and a hash of it (each top-level block's id and content). A
 * note_update without an idempotency_key keys its request on these with the
 * content it asks for, so a retry from the same state is the same request,
 * and the same content asked for from any other state (A, B, then A again)
 * is a new one.
 */
export async function liveDocumentState(orgId: string, documentId: string): Promise<
  { revision: number; json: JSONContent; blockIds: string[]; contentHash: string } | null
> {
  const [row] = await db.select({ revision: documents.revision }).from(documents)
    .where(and(eq(documents.id, documentId), eq(documents.org_id, orgId), eq(documents.is_deleted, false))).limit(1);
  if (!row) return null;
  const json = await liveDocumentJson(orgId, documentId);
  if (!json) return null;
  const nodes = json.content ?? [];
  const blockIds = nodes.map((node) => (typeof node.attrs?.id === 'string' ? node.attrs.id : null)).filter((id): id is string => id !== null);
  const contentHash = createHash('sha256')
    .update(nodes.map((node) => `${typeof node.attrs?.id === 'string' ? node.attrs.id : ''}:${blockHash(node)}`).join('\u0000'))
    .digest('hex');
  return { revision: row.revision, json, blockIds, contentHash };
}

/**
 * liveDocumentState's `blockIds`, or null where it is null. Read from the
 * ids alone when they can tell (topLevelBlockIds): from the live copy when
 * the document is open here, else from its stored state.
 */
export async function liveBlockIds(orgId: string, documentId: string): Promise<Set<string> | null> {
  const [row] = await db.select({ id: documents.id }).from(documents)
    .where(and(eq(documents.id, documentId), eq(documents.org_id, orgId), eq(documents.is_deleted, false))).limit(1);
  if (!row) return null;
  const live = readFromLiveDocument(documentId, orgId, ({ document }) => ({ ids: topLevelBlockIds(document) }));
  if (live?.ids) return live.ids;
  if (!live) {
    const stored = await readCurrentDocument(documentId, orgId);
    if (!stored) return null;
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, stored);
      const ids = topLevelBlockIds(doc);
      if (ids) return ids;
    } catch {
      return null;
    } finally {
      doc.destroy();
    }
  }
  const state = await liveDocumentState(orgId, documentId);
  return state ? new Set(state.blockIds) : null;
}

/** M8 consult O-F2: true when the edit `input` would leave `json`'s content as it is (block by block, ids aside). */
export function editLeavesContent(json: JSONContent, input: unknown): boolean {
  const call = parseEditDocumentInput(input);
  if (!call) return false;
  const preview = applyOpsToJson(json, call.ops);
  if (preview.missingBlockIds.length > 0) return false;
  const before = (json.content ?? []).map((node) => blockHash(node));
  const after = (preview.json.content ?? []).map((node) => blockHash(node));
  return before.length === after.length && before.every((hash, index) => hash === after[index]);
}

/** The document's current content with block ids (pending live edits included), or null. */
async function liveDocumentJson(orgId: string, documentId: string): Promise<JSONContent | null> {
  const state = await readCurrentDocument(documentId, orgId);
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

/**
 * The model's `mode`, as M5's requestOverride: null when it sent none,
 * 'direct' only when it sent exactly that, and 'suggest' for anything else
 * ("Suggest", "suggest ", a number: consult O-F7), so a lowering the model
 * meant in another form still lowers.
 */
function requestOverrideOf(mode: unknown): EditLandingInput['requestOverride'] {
  if (mode === undefined || mode === null) return null;
  return mode === 'direct' ? 'direct' : 'suggest';
}

/**
 * A person's own MCP call (M8, controller ruling 1): the call is their own
 * instruction, so the landing follows their own setting, with no phrase
 * needed. Their `mode: 'direct'` never goes above that setting (it reads as
 * no request); any other mode lowers, as the model's does.
 */
function personRequestOverrideOf(mode: unknown): EditLandingInput['requestOverride'] {
  if (mode === undefined || mode === null || mode === 'direct') return null;
  return 'suggest';
}

export type DocumentEditDecision =
  /** A tool error for the model; nothing is stored. */
  | { kind: 'refuse'; reply: Record<string, unknown> }
  | {
    kind: 'direct' | 'suggest';
    landing: Exclude<ChatEditLanding, { landing: 'refuse' }>;
    /** Its operations carry what the agent read (lib/document-edit.ts, `read`). */
    call: EditDocumentCall;
    /** Tells the agent's read what this edit wrote, once it is in. */
    onWritten: (agentBlocks: ReadonlyMap<string, JSONContent>) => void;
    title: string;
    /** The action's params (rule C4). */
    actionParams: { document_id: string; summary: string };
  };

export type SheetEditDecision =
  | { kind: 'refuse'; reply: Record<string, unknown> }
  | {
    kind: 'direct' | 'suggest';
    landing: Exclude<ChatEditLanding, { landing: 'refuse' }>;
    call: WriteSheetCellsCall;
    title: string;
    actionParams: { document_id: string; summary: string };
  };

const refusal = (reason: keyof typeof EDIT_REFUSAL_COPY): DocumentEditDecision => ({
  kind: 'refuse', reply: { landing: 'refuse', reason, error: EDIT_REFUSAL_COPY[reason] },
});

/**
 * Decides an edit_document call Defty made for `askerId` (the header). In the
 * order: background work is refused (`unprompted`); the call must be
 * well-formed; the asker must be able to open the document; M5's landing,
 * lowered for a destructive call; and the operations must name blocks the
 * document has now and change something.
 *
 * M8: with `agentUserId` (an agent employee's own user), the agent must open
 * the document (else DOCUMENT_NOT_FOUND, telling nothing of it) and edit it
 * (else `agent_cannot_edit`) with its own grants, before anything else; an
 * asker who can't open it is then `asker_cannot_edit`. `trustCeiling` lowers
 * the trust read (the employee's credential); `personOwnCall` reads the
 * mode as a person's own (personRequestOverrideOf). `reader` is who the
 * document was read for (lib/document-agent-reads.ts): what people changed
 * since is kept, and an edit to the same words is refused.
 */
export async function decideDocumentEdit(i: {
  orgId: string; askerId: string; agentEmployeeId?: string | null; background: boolean; input: unknown; askerMessageText: string | null;
  agentUserId?: string | null; trustCeiling?: TrustLevel | null; personOwnCall?: boolean; reader?: string;
}): Promise<DocumentEditDecision> {
  if (i.background) return refusal('unprompted');
  const call = parseEditDocumentInput(i.input);
  if (!call) {
    return { kind: 'refuse', reply: {
      error: 'An edit needs document_id, a summary and one to 200 operations: replace, insert_after or delete name a block_id, and replace, insert_after and append carry markdown.',
      code: 'VALIDATION_ERROR',
    } };
  }
  const notFound: DocumentEditDecision = { kind: 'refuse', reply: { error: 'Document not found', code: 'DOCUMENT_NOT_FOUND' } };
  if (i.agentUserId) {
    const agentRole = await documentRoleFor(i.agentUserId, i.orgId, call.documentId);
    if (!agentRole) return notFound;
    if (!roleAtLeast(agentRole, 'edit')) return refusal('agent_cannot_edit');
  }
  const role = await documentRoleFor(i.askerId, i.orgId, call.documentId);
  if (!role && !i.agentUserId) return notFound;
  const [doc] = await db.select({
    title: documents.title, docKind: documents.kind, kind: drives.kind, owner: drives.owner_user_id, suggestOnly: drives.agent_suggest_only,
  }).from(documents)
    .innerJoin(drives, and(eq(drives.id, documents.drive_id), eq(drives.org_id, documents.org_id)))
    .where(and(eq(documents.id, call.documentId), eq(documents.org_id, i.orgId), eq(documents.is_deleted, false)))
    .limit(1);
  if (!doc) return notFound;
  if (doc.docKind === 'spreadsheet') {
    if (!sheetsEnabled()) return notFound;
    return {
      kind: 'refuse',
      reply: {
        error: 'This item is a spreadsheet. Use write_sheet_cells (or sheet_write_cells over MCP) instead.',
        code: 'WRONG_DOCUMENT_KIND',
      },
    };
  }

  const [trustLevel, mode, othersOpen, guestCanOpen] = await Promise.all([
    documentEditTrustLevel(i.orgId, i.agentEmployeeId),
    agentEditModeFor(i.orgId, i.askerId),
    otherHumansOpen({ orgId: i.orgId, documentId: call.documentId, askerId: i.askerId }),
    guestCanOpenForAgent(i, call.documentId),
  ]);
  const landing = chatEditLanding({
    trustLevel: i.trustCeiling ? lowerTrustLevel(trustLevel, i.trustCeiling) : trustLevel,
    askerId: i.askerId,
    askerRole: role,
    drive: { kind: doc.kind, ownerUserId: doc.owner, agentSuggestOnly: doc.suggestOnly },
    mode,
    requestOverride: i.personOwnCall ? personRequestOverrideOf(call.mode) : requestOverrideOf(call.mode),
    askerMessageText: typeof i.askerMessageText === 'string' ? i.askerMessageText : null,
    otherHumansOpen: othersOpen,
    guestCanOpen,
  }, i.input);
  if (landing.landing === 'refuse') return refusal(landing.reason);

  const content = await liveDocumentJson(i.orgId, call.documentId);
  if (!content) return { kind: 'refuse', reply: { error: 'This document can\'t be edited right now', code: 'INVALID_CONTENT' } };
  const read = withAgentRead({
    reader: i.reader ?? deftyReader(i.askerId, null), orgId: i.orgId, documentId: call.documentId, readId: call.readId, ops: call.ops,
  });
  if (!read) return { kind: 'refuse', reply: { error: call.readId === null ? NOT_READ_COPY : READ_NOT_KEPT_COPY, code: 'READ_AGAIN' } };
  const preview = applyOpsToJson(content, read.ops);
  if (preview.missingBlockIds.length > 0) {
    return { kind: 'refuse', reply: {
      error: 'Some blocks this edit names are not in the document. Read it again for the current block ids.',
      code: 'BLOCK_NOT_FOUND', block_ids: preview.missingBlockIds,
    } };
  }
  if (preview.conflictBlockIds.length > 0) return { kind: 'refuse', reply: changedSinceReadReply(preview.conflictBlockIds) };
  if (preview.changedBlockIds.length === 0) return { kind: 'refuse', reply: { error: 'This edit changes nothing', code: 'VALIDATION_ERROR' } };
  return {
    kind: landing.landing, landing, call: { ...call, ops: read.ops }, onWritten: read.wrote, title: doc.title,
    actionParams: { document_id: call.documentId, summary: call.summary },
  };
}

/**
 * Decides a `write_sheet_cells` / `sheet_write_cells` call through the exact
 * same landing rules as `decideDocumentEdit` (spec §8.1).
 */
export async function decideSheetEdit(i: {
  orgId: string; askerId: string; agentEmployeeId?: string | null; background: boolean; input: unknown; askerMessageText: string | null;
  agentUserId?: string | null; trustCeiling?: TrustLevel | null; personOwnCall?: boolean;
}): Promise<SheetEditDecision> {
  if (i.background) return refusal('unprompted') as SheetEditDecision;
  const call = parseWriteSheetCellsInput(i.input);
  if (!call) return { kind: 'refuse', reply: sheetCellsRefusal(i.input) };
  const notFound: SheetEditDecision = { kind: 'refuse', reply: { error: 'Spreadsheet not found', code: 'DOCUMENT_NOT_FOUND' } };
  if (i.agentUserId) {
    const agentRole = await documentRoleFor(i.agentUserId, i.orgId, call.documentId);
    if (!agentRole) return notFound;
    if (!roleAtLeast(agentRole, 'edit')) return refusal('agent_cannot_edit') as SheetEditDecision;
  }
  const role = await documentRoleFor(i.askerId, i.orgId, call.documentId);
  if (!role && !i.agentUserId) return notFound;
  const [doc] = await db.select({
    title: documents.title, docKind: documents.kind, kind: drives.kind, owner: drives.owner_user_id, suggestOnly: drives.agent_suggest_only,
  }).from(documents)
    .innerJoin(drives, and(eq(drives.id, documents.drive_id), eq(drives.org_id, documents.org_id)))
    .where(and(eq(documents.id, call.documentId), eq(documents.org_id, i.orgId), eq(documents.is_deleted, false)))
    .limit(1);
  if (!doc) return notFound;
  if (doc.docKind !== 'spreadsheet') {
    return {
      kind: 'refuse',
      reply: {
        error: 'This item is a document, not a spreadsheet. Use edit_document (or document_edit over MCP) instead.',
        code: 'WRONG_DOCUMENT_KIND',
      },
    };
  }
  if (!sheetsEnabled()) return notFound;

  const [trustLevel, mode, othersOpen, guestCanOpen] = await Promise.all([
    documentEditTrustLevel(i.orgId, i.agentEmployeeId),
    agentEditModeFor(i.orgId, i.askerId),
    otherHumansOpen({ orgId: i.orgId, documentId: call.documentId, askerId: i.askerId }),
    guestCanOpenForAgent(i, call.documentId),
  ]);
  const landing = chatEditLanding({
    trustLevel: i.trustCeiling ? lowerTrustLevel(trustLevel, i.trustCeiling) : trustLevel,
    askerId: i.askerId,
    askerRole: role,
    drive: { kind: doc.kind, ownerUserId: doc.owner, agentSuggestOnly: doc.suggestOnly },
    mode,
    requestOverride: i.personOwnCall ? personRequestOverrideOf(call.mode) : requestOverrideOf(call.mode),
    askerMessageText: typeof i.askerMessageText === 'string' ? i.askerMessageText : null,
    otherHumansOpen: othersOpen,
    guestCanOpen,
  }, i.input);
  if (landing.landing === 'refuse') return refusal(landing.reason) as SheetEditDecision;

  const current = await readCurrentSheet(i.orgId, call.documentId);
  if (!current) return { kind: 'refuse', reply: { error: 'This spreadsheet can\'t be edited right now', code: 'INVALID_CONTENT' } };
  try {
    applySheetOpsToSnapshot(current.snapshot, call.ops, 'preview', current.timeZone, { computeDisplay: false });
  } catch (error) {
    if (error instanceof SheetEditRefused) {
      return { kind: 'refuse', reply: { error: error.message, code: error.code } };
    }
    throw error;
  }
  return {
    kind: landing.landing, landing, call, title: doc.title,
    actionParams: { document_id: call.documentId, summary: call.summary },
  };
}

/** Why an edit waits as a suggestion although the person's setting may say otherwise. */
const SUGGESTED_BECAUSE: Readonly<Record<string, string>> = {
  conservative_trust: 'because this workspace\'s trust level lets no agent change a document by itself',
  drive_suggest_only: 'because this drive takes suggestions only from agents',
  guest_can_open: 'because a guest can open this document',
  others_open: 'because someone else has the document open now',
};

/** What the model is told where an edit landed: the brief's outcome, with the document named (held to the room's audience by the runner). */
export function documentEditReply(
  decision: Extract<DocumentEditDecision, { kind: 'direct' | 'suggest' }> | Extract<SheetEditDecision, { kind: 'direct' | 'suggest' }>,
  actionId?: string,
): Record<string, unknown> {
  return {
    document_id: decision.call.documentId,
    title: decision.title,
    url: `/d/${decision.call.documentId}`,
    landing: decision.landing.landing,
    reason: decision.landing.reason,
    ...(decision.landing.landing === 'suggest' && Object.hasOwn(SUGGESTED_BECAUSE, decision.landing.reason)
      ? { tell_the_person: `This waits as a suggestion for them to review, ${SUGGESTED_BECAUSE[decision.landing.reason]}.` } : {}),
    ...(decision.landing.landing === 'direct' && actionId ? { undo: { action_id: actionId } } : {}),
  };
}

/**
 * Closes a direct edit's action that came back waiting for approval (an
 * employee whose own trust was lowered between the decision and the write):
 * a pending edit_document action with no suggestion could never be applied,
 * so it expires (and gives up its request key) and a suggestion is queued instead.
 */
export async function expireUnsuggestedEditAction(orgId: string, actionId: string): Promise<void> {
  await db.update(agentActions)
    .set({ approval_status: 'expired', error: 'Superseded: this edit was queued as a suggestion', runtime_request_key: null, updated_at: new Date() })
    .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, orgId), eq(agentActions.approval_status, 'pending')));
}

// ---------------------------------------------------------------------------
// The landing decided again inside the write (fix round 1, I4)

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

let recheckHookForTest: ((documentId: string) => Promise<void>) | null = null;
/** Test seam: awaited inside the write, before the landing is decided again. */
export function _setDirectEditRecheckHookForTest(hook: ((documentId: string) => Promise<void>) | null): void {
  recheckHookForTest = hook;
}

let beforeDirectWriteHookForTest: ((documentId: string) => Promise<void>) | null = null;
/** Test seam (fix round 2, I4): awaited after a direct edit is decided, before its write starts. */
export function _setBeforeDirectEditWriteHookForTest(hook: ((documentId: string) => Promise<void>) | null): void {
  beforeDirectWriteHookForTest = hook;
}

/**
 * chatEditLanding again, read in the write's transaction `tx` (the document
 * row locked, after the writer's checks): the workspace's trust and, for an
 * employee, the lower of that and its own, read now; the asker's role,
 * setting and the drive, read now; whether another person is in the document;
 * whether a guest can open it (not for a person's own call); and the same request (the
 * model's mode, the asker's own message, the call). A downgrade that
 * committed before this read leaves the edit a suggestion; one that commits
 * after it orders after the edit.
 */
export async function chatEditLandingInTx(tx: Tx, i: {
  orgId: string; askerId: string; agentEmployeeId?: string | null; documentId: string; params: unknown;
  requestOverride: EditLandingInput['requestOverride']; askerMessageText: string | null;
  /** M8: the agent employee's own user, which must still edit the document. */
  agentUserId?: string | null;
  /** M8: lowers the trust read (the employee's credential). */
  trustCeiling?: TrustLevel | null;
  /** M8: a person's own call. Any other is an agent's, which rule 4a holds to suggestions. */
  personOwnCall?: boolean;
  /** M8: the employee's work item still authorizes the edit (read in this transaction); false refuses as unprompted. */
  stillAuthorized?: ((tx: Tx) => Promise<boolean>) | null;
}): Promise<ChatEditLanding | { landing: 'refuse'; reason: 'stopped'; error: string }> {
  if (recheckHookForTest) await recheckHookForTest(i.documentId);
  if (i.stillAuthorized && !(await i.stillAuthorized(tx))) return { landing: 'refuse', reason: 'unprompted' };
  if (i.agentUserId && !roleAtLeast(await documentRoleFor(i.agentUserId, i.orgId, i.documentId, tx), 'edit')) {
    return { landing: 'refuse', reason: 'agent_cannot_edit' };
  }
  const role = await documentRoleFor(i.askerId, i.orgId, i.documentId, tx);
  const [doc] = await tx.select({ kind: drives.kind, owner: drives.owner_user_id, suggestOnly: drives.agent_suggest_only }).from(documents)
    .innerJoin(drives, and(eq(drives.id, documents.drive_id), eq(drives.org_id, documents.org_id)))
    .where(and(eq(documents.id, i.documentId), eq(documents.org_id, i.orgId), eq(documents.is_deleted, false))).limit(1);
  if (!doc || !role) return { landing: 'refuse', reason: 'asker_cannot_edit' };
  const [org] = await tx.select({ trust_level: orgs.trust_level }).from(orgs).where(eq(orgs.id, i.orgId)).limit(1);
  let trustLevel = lowerTrustLevel(org?.trust_level);
  if (i.agentEmployeeId) {
    const [employee] = await tx.select({
      trust_level: agentEmployees.trust_level, unhealthy: agentEmployees.unhealthy, reason: agentEmployees.unhealthy_reason,
    }).from(agentEmployees).where(and(
      eq(agentEmployees.id, i.agentEmployeeId), eq(agentEmployees.org_id, i.orgId), eq(agentEmployees.is_active, true), eq(agentEmployees.is_deleted, false),
    )).limit(1).for('share');
    if (!employee) return { landing: 'refuse', reason: 'agent_cannot_edit' };
    if (employee.unhealthy) return { landing: 'refuse', reason: 'stopped', error: stoppedAgentMessage(employee.reason) };
    trustLevel = lowerTrustLevel(trustLevel, employee.trust_level);
  }
  if (i.trustCeiling) trustLevel = lowerTrustLevel(trustLevel, i.trustCeiling);
  return chatEditLanding({
    trustLevel,
    askerId: i.askerId,
    askerRole: role,
    drive: { kind: doc.kind, ownerUserId: doc.owner, agentSuggestOnly: doc.suggestOnly },
    mode: await agentEditModeFor(i.orgId, i.askerId, tx),
    requestOverride: i.requestOverride,
    askerMessageText: i.askerMessageText,
    otherHumansOpen: await otherHumansOpen({ orgId: i.orgId, documentId: i.documentId, askerId: i.askerId }, tx),
    guestCanOpen: await guestCanOpenForAgent(i, i.documentId, tx),
  }, i.params);
}

// ---------------------------------------------------------------------------
// One edit per request (fix round 1, I5)

/**
 * The key of one edit (consult O-F5): the triggering message, the document
 * and the operations (canonical JSON), hashed. A redelivered job runs the
 * model again and gets new tool_use ids, so the key never names them: the
 * same edit of the same document for the same message finds the action it
 * already made, and two different edits in one turn stay two. Stored as the
 * direct action's runtime_request_key (the column plans and runtime actions
 * use for the same purpose). Null without a triggering message (only chat
 * has one) or a well-formed call.
 */
export function documentEditRequestKey(orgId: string, messageId: string | null | undefined, input: unknown): string | null {
  const call = parseEditDocumentInput(input);
  if (!messageId || !call) return null;
  const ops = canonicalOps(call);
  return `document-edit:${createHash('sha256').update(`${orgId}\u0000${messageId}\u0000${call.documentId}\u0000${ops}`).digest('hex')}`;
}

/** The operations of a well-formed call as canonical JSON (the request keys hash them). */
function canonicalOps(call: EditDocumentCall): string {
  return JSON.stringify(call.ops.map((op) => ('block_id' in op ? { op: op.op, block_id: op.block_id, ...('markdown' in op ? { markdown: op.markdown } : {}) }
    : { op: op.op, markdown: op.markdown })));
}

/**
 * M8: the key of one edit request made over MCP, as documentEditRequestKey is
 * for chat: `scope` names who asks and the request (a person, their client
 * and their idempotency key; an employee and its work item), with the
 * document and the operations, hashed. Null without a well-formed call.
 */
export function mcpDocumentEditRequestKey(orgId: string, scope: readonly string[], input: unknown): string | null {
  const call = parseEditDocumentInput(input);
  if (!call) return null;
  const parts = [orgId, 'mcp', ...scope, call.documentId, canonicalOps(call)];
  return `document-edit:${createHash('sha256').update(parts.join('\u0000')).digest('hex')}`;
}

export function sheetEditRequestKey(orgId: string, messageId: string | null | undefined, input: unknown): string | null {
  const call = parseWriteSheetCellsInput(input);
  if (!messageId || !call) return null;
  return `sheet-edit:${createHash('sha256').update(`${orgId}\u0000${messageId}\u0000${call.documentId}\u0000${JSON.stringify(call.ops)}`).digest('hex')}`;
}

export function mcpSheetEditRequestKey(orgId: string, scope: readonly string[], input: unknown): string | null {
  const call = parseWriteSheetCellsInput(input);
  if (!call) return null;
  const parts = [orgId, 'mcp', ...scope, call.documentId, JSON.stringify(call.ops)];
  return `sheet-edit:${createHash('sha256').update(parts.join('\u0000')).digest('hex')}`;
}

// ---------------------------------------------------------------------------
// Who makes an edit (M8)

/**
 * How one edit request is claimed, decided and written. Defty's chat
 * exception when a call carries none (defaultEditPath); an MCP call's is
 * personEditPath or employeeEditPath.
 */
export type EditPath = {
  /** agent_actions.source of this path's own edit actions (its claims). */
  source: string;
  /** The employee whose edit this is (its actions' agent_employee_id), or null. */
  agentEmployeeId: string | null;
  /** An employee's own user: it must open and edit the document itself, before and inside the write. */
  agentUserId: string | null;
  /** Lowers every trust read (an employee's credential). */
  trustCeiling: TrustLevel | null;
  /** A stopped employee can only read a previous result. */
  replayOnly?: string;
  /** A person's own call: their mode is read by personRequestOverrideOf. */
  personOwnCall: boolean;
  /** The app a person's own call came through (person-app-name.ts), named beside the edit. */
  appName?: string | null;
  /** What the claim row is bound to: the work item's message and channel event, and its id (params.work_item_id). */
  binding: { messageId: string | null; channelEventId: string | null; workItemId: string | null };
  /** The work item still authorizes the edit, read in the write's transaction (consult change, source authority). */
  stillAuthorized: ((tx: Tx) => Promise<boolean>) | null;
};

/** Defty's chat exception: its own source, no employee, bound to the triggering message. */
function defaultEditPath(i: { sourceMessageId?: string }): EditPath {
  return {
    source: DOCUMENT_EDIT_EXCEPTION_SOURCE, agentEmployeeId: null, agentUserId: null, trustCeiling: null, personOwnCall: false,
    binding: { messageId: i.sourceMessageId ?? null, channelEventId: null, workItemId: null }, stillAuthorized: null,
  };
}

/** M8: a person's own MCP call. They are the asker; the agent version is credited to them, through their own client. */
export function personEditPath(appName: string | null = null): EditPath {
  return {
    source: MCP_EDIT_SOURCE, agentEmployeeId: null, agentUserId: null, trustCeiling: null, personOwnCall: true, appName,
    binding: { messageId: null, channelEventId: null, workItemId: null }, stillAuthorized: null,
  };
}

/** M8: an agent employee's MCP call for the person its work item came from. */
export function employeeEditPath(i: {
  employeeId: string; employeeUserId: string; trustCeiling: TrustLevel;
  workItem: { id: string; messageId: string | null; channelEventId: string | null };
  stillAuthorized: (tx: Tx) => Promise<boolean>;
}): EditPath {
  return {
    source: MCP_EDIT_SOURCE, agentEmployeeId: i.employeeId, agentUserId: i.employeeUserId, trustCeiling: i.trustCeiling, personOwnCall: false,
    binding: { messageId: i.workItem.messageId, channelEventId: i.workItem.channelEventId, workItemId: i.workItem.id },
    stillAuthorized: i.stillAuthorized,
  };
}

/** The path a call runs on. */
function pathOf(i: EditCall): EditPath {
  return i.path ?? defaultEditPath(i);
}

type PriorEdit = {
  id: string; approval_status: string; executed_at: Date | null; error: string | null; params: unknown; result: unknown; approved_by_user_id: string | null;
};

/** The fields a claim and a prior edit are read with. */
const PRIOR_EDIT_FIELDS = {
  id: agentActions.id, approval_status: agentActions.approval_status, executed_at: agentActions.executed_at,
  error: agentActions.error, params: agentActions.params, result: agentActions.result, approved_by_user_id: agentActions.approved_by_user_id,
};

/**
 * The edit path's own action for this request (source document_edit_exception
 * for the chat exception, consult O-F6; `mcp` for an MCP call, M8), if there
 * is one.
 */
async function priorDocumentEdit(orgId: string, agentEmployeeId: string | null, key: string, reader: Pick<typeof db, 'select'> = db,
  source: string = DOCUMENT_EDIT_EXCEPTION_SOURCE): Promise<PriorEdit | null> {
  const [row] = await reader.select(PRIOR_EDIT_FIELDS).from(agentActions).where(and(
    eq(agentActions.org_id, orgId),
    agentEmployeeId ? eq(agentActions.agent_employee_id, agentEmployeeId) : isNull(agentActions.agent_employee_id),
    eq(agentActions.runtime_request_key, key),
    eq(agentActions.action, DOCUMENT_EDIT_ACTION),
    eq(agentActions.source, source),
  )).orderBy(asc(agentActions.created_at)).limit(1);
  return row ?? null;
}

/** The source of the chat exception's own edit actions. */
export const DOCUMENT_EDIT_EXCEPTION_SOURCE = 'document_edit_exception';

/** Consult O-F2: the request ended (its timeout, or its job lost the queue lease) before the edit was made. */
export const EDIT_CANCELLED = { error: 'The request ended before this edit was made, so nothing changed', code: 'CANCELLED' } as const;

// ---------------------------------------------------------------------------
// The call, as the runner makes it

/** What the runner does with an edit_document call. */
export type DocumentEditOutcome = {
  /** What the model is told (the runner holds it to the room's audience). */
  reply: Record<string, unknown>;
  failed: boolean;
  /** For the run's executed actions: a refusal, or an edit applied or attempted. */
  executed?: { actionId: string | null; success: boolean };
  /** A suggestion to queue: persist makes it from `params.ops`, or links `existingActionId`, whose suggestion exists. */
  pending?: { params: Record<string, unknown>; existingActionId?: string };
  /**
   * Set only by runDocumentEditCall's shared-conversation gate (M-R4): the
   * runner then ends the turn with SHARED_CONVERSATION_EDIT_REFUSAL, as #642
   * ends it for a read the audience gate refused.
   */
  sharedConversationRefused?: true;
};

type DirectResult = { actionId: string; success: boolean; result?: unknown; error?: string; requiresApproval?: boolean };

/**
 * Runs one edit_document call Defty made in a chat (the header): background
 * work is refused, and so is a request that has ended (`abortSignal`,
 * consult O-F2: checked before the decision, before the write and inside
 * it); then, under a transaction-scoped lock on the request key (the
 * message, the document and the operations: consult O-F5, O-F8), the chat
 * exception's own action for this request is reused (fix round 1, I5: its
 * outcome answered again after the asker's access is checked, or an edit
 * that never finished taken over and written again through the same checks;
 * one a person approved is never touched, consult O-F6), or made as this
 * call's claim; then the edit is decided, and a direct one written under the
 * claim with its landing decided again inside the write (I4), only while
 * this call still owns it (consult confirm 2, S-F3). With no request key, a
 * direct edit is a new action through `executeDirect`. The executors are
 * passed in (lib/agent-actions.ts imports this module).
 */
export async function runDocumentEditCall(i: {
  orgId: string; askerId: string; agentEmployeeId?: string; background: boolean; input: unknown; askerMessageText: string | null;
  conversationId: string | null; sourceMessageId?: string; toolUseId: string;
  executeDirect: typeof ExecuteActionDirectFn; executeExisting: typeof ExecuteActionFn;
  /** The request's own signal (agent-reply's timeout, or its job's lost lease): once it fires, nothing is written (consult O-F2). */
  abortSignal?: AbortSignal;
  /**
   * The conversation's readers, worked out once for the turn
   * (defty-audience.ts). In a shared conversation the edit runs only on a
   * document every reader can open (#629 merge, M-R4).
   */
  audience?: DeftyAudience | null;
}): Promise<DocumentEditOutcome> {
  // Fix round 2: this path edits for an asker only as Defty. An agent employee
  // edits documents through its own MCP connection, with its own access (M8):
  // here it neither writes nor queues a suggestion on anyone's behalf.
  if (i.agentEmployeeId) {
    return { reply: { error: EMPLOYEE_EDIT_REFUSAL, code: 'EMPLOYEE_EDITS_VIA_MCP' }, failed: true, executed: { actionId: null, success: false } };
  }
  if (i.background) {
    const refused = refusal('unprompted') as Extract<DocumentEditDecision, { kind: 'refuse' }>;
    return { reply: refused.reply, failed: true, executed: { actionId: null, success: false } };
  }
  if (i.abortSignal?.aborted) return cancelledEdit();
  // #629 merge (M-R4): an edit's preview and reply give the model the
  // document's text, and everyone in a shared conversation reads the model's
  // answer. So there it runs only on a document every reader can open;
  // otherwise it is refused before anything is claimed, decided, written or
  // suggested, and no action row is kept. A 1:1 DM with Defty isn't shared.
  if (sharedAudience(i.audience)) {
    const documentId = isRecord(i.input) ? storableRef(i.input.document_id) : null;
    const everyoneOpens = documentId ? await documentsVisibleToAudience(i.audience, [documentId]) : new Set<string>();
    if (!documentId || !everyoneOpens.has(documentId)) {
      return {
        reply: { error: SHARED_CONVERSATION_EDIT_REFUSAL, code: SHARED_CONVERSATION_READ_UNAVAILABLE },
        failed: true, executed: { actionId: null, success: false }, sharedConversationRefused: true,
      };
    }
  }
  const key = documentEditRequestKey(i.orgId, i.sourceMessageId, i.input);
  if (!key) return decideAndRunEdit(i, null, null);
  return decideAndRunEdit(i, key, await claimEditRequest(i, key));
}

/** A call on one edit path: runDocumentEditCall's input, with the path (M8; Defty's chat exception when absent) and optional `sheetMode`. */
type EditCall = Parameters<typeof runDocumentEditCall>[0] & {
  path?: EditPath; sheetMode?: true;
  /** Who the document was read for (lib/document-agent-reads.ts); Defty in this conversation when absent. */
  reader?: string;
};

/**
 * Runs one `write_sheet_cells` call Defty made in a chat through the exact
 * same shared-conversation gate, claim, landing, recheck, and Undo/Suggest
 * machinery as `runDocumentEditCall`.
 */
export async function runSheetEditCall(i: Parameters<typeof runDocumentEditCall>[0]): Promise<DocumentEditOutcome> {
  if (i.agentEmployeeId) {
    return { reply: { error: EMPLOYEE_EDIT_REFUSAL, code: 'EMPLOYEE_EDITS_VIA_MCP' }, failed: true, executed: { actionId: null, success: false } };
  }
  if (i.background) {
    const refused = refusal('unprompted') as Extract<DocumentEditDecision, { kind: 'refuse' }>;
    return { reply: refused.reply, failed: true, executed: { actionId: null, success: false } };
  }
  if (i.abortSignal?.aborted) return cancelledEdit();
  if (sharedAudience(i.audience)) {
    const documentId = isRecord(i.input) ? storableRef(i.input.document_id) : null;
    const everyoneOpens = documentId ? await documentsVisibleToAudience(i.audience, [documentId]) : new Set<string>();
    if (!documentId || !everyoneOpens.has(documentId)) {
      return {
        reply: { error: SHARED_CONVERSATION_EDIT_REFUSAL, code: SHARED_CONVERSATION_READ_UNAVAILABLE },
        failed: true, executed: { actionId: null, success: false }, sharedConversationRefused: true,
      };
    }
  }
  const call: EditCall = { ...i, sheetMode: true };
  const key = sheetEditRequestKey(i.orgId, i.sourceMessageId, i.input);
  if (!key) return decideAndRunEdit(call, null, null);
  return decideAndRunEdit(call, key, await claimEditRequest(call, key));
}

async function runMcpEdit(call: EditCall, key: string): Promise<DocumentEditOutcome> {
  const path = pathOf(call);
  if (path.replayOnly) {
    const prior = await priorDocumentEdit(call.orgId, path.agentEmployeeId, key, db, path.source);
    if (prior && !takeable(prior) && !retakeable(prior)) return replayPriorEdit(call, prior);
    return { reply: { landing: 'refuse', reason: 'stopped', error: path.replayOnly }, failed: true };
  }
  return decideAndRunEdit(call, key, await claimEditRequest(call, key));
}

export async function runMcpSheetEditCall(i: {
  orgId: string; askerId: string; input: unknown; askerMessageText: string | null; key: string; path: EditPath;
  executeDirect: typeof ExecuteActionDirectFn; executeExisting: typeof ExecuteActionFn;
}): Promise<DocumentEditOutcome> {
  const call: EditCall = {
    orgId: i.orgId, askerId: i.askerId, ...(i.path.agentEmployeeId ? { agentEmployeeId: i.path.agentEmployeeId } : {}), background: false,
    input: i.input, askerMessageText: i.askerMessageText, conversationId: null, toolUseId: `mcp:${randomUUID()}`,
    executeDirect: i.executeDirect, executeExisting: i.executeExisting, path: i.path, sheetMode: true,
  };
  return runMcpEdit(call, i.key);
}

/**
 * M8: an edit_document call made over MCP (lib/mcp-tools/documents.ts), by a
 * person for themselves or by an agent employee for the person its work item
 * came from (`path`), for `askerId`. Retries of one request (`key`,
 * mcpDocumentEditRequestKey) reuse its claim and outcome, as a chat request's
 * do (M4's already-applied check, M7's owned claims); each call owns the
 * claim under its own id. The asker's own words are `askerMessageText`: an
 * employee's work item's source message, never the employee's text or
 * arguments; null for a person, whose call is their own instruction.
 */
export async function runMcpDocumentEditCall(i: {
  orgId: string; askerId: string; input: unknown; askerMessageText: string | null; key: string; path: EditPath;
  /** Who the document was read for (lib/document-agent-reads.ts). */
  reader: string;
  executeDirect: typeof ExecuteActionDirectFn; executeExisting: typeof ExecuteActionFn;
}): Promise<DocumentEditOutcome> {
  const call: EditCall = {
    orgId: i.orgId, askerId: i.askerId, ...(i.path.agentEmployeeId ? { agentEmployeeId: i.path.agentEmployeeId } : {}), background: false,
    input: i.input, askerMessageText: i.askerMessageText, conversationId: null, toolUseId: `mcp:${randomUUID()}`,
    executeDirect: i.executeDirect, executeExisting: i.executeExisting, path: i.path, reader: i.reader,
  };
  return runMcpEdit(call, i.key);
}

const cancelledEdit = (): DocumentEditOutcome => ({ reply: { ...EDIT_CANCELLED }, failed: true, executed: { actionId: null, success: false } });

/**
 * What the claim found: an action of this request that is answered, or that
 * a person approved (`prior`, replayed); or the claim this call owns now
 * (`owned`: one it just made, or, `reused`, one an earlier call of the same
 * request left unfinished, or settled with a refusal, that this call took
 * over); or (`busy`) a claim another call of the request is writing under
 * right now (consult C2: answered EDIT_TAKEN_OVER, never waited for).
 */
type EditRequestClaim = { prior: PriorEdit | null; owned: PriorEdit | null; reused: boolean; busy?: boolean };

/** An unfinished claim another call of the same request may take over: approved, unexecuted, and approved by no person (consult O-F6). */
const takeable = (prior: PriorEdit): boolean => prior.approval_status === 'approved' && prior.executed_at === null && prior.approved_by_user_id === null;

/**
 * Consult C1 (M8): a claim settled with a refusal wrote nothing, so a retry of
 * the same request takes it over and decides again (the asker may have been
 * given access since, or the document changed), rather than replaying it.
 */
const retakeable = (prior: PriorEdit): boolean => prior.approval_status === 'approved' && prior.executed_at !== null
  && prior.approved_by_user_id === null && isRecord(prior.result) && prior.result.landing === 'refuse';

/**
 * The claim rows a call may take over, in SQL: takeable or retakeable, of
 * this path's source; a refused one only while it has no agent version and
 * no suggestion (nothing was written or queued under it).
 */
const claimableSql = (orgId: string, actionId: string, source: string) => and(
  eq(agentActions.id, actionId), eq(agentActions.org_id, orgId), eq(agentActions.approval_status, 'approved'),
  isNull(agentActions.approved_by_user_id), eq(agentActions.source, source),
  sql`(${agentActions.executed_at} IS NULL OR (${agentActions.result}->>'landing' = 'refuse'
    AND NOT EXISTS (SELECT 1 FROM document_versions claim_version WHERE claim_version.org_id = ${agentActions.org_id}
      AND claim_version.action_id = ${agentActions.id})
    AND NOT EXISTS (SELECT 1 FROM document_suggestions claim_suggestion WHERE claim_suggestion.org_id = ${agentActions.org_id}
      AND claim_suggestion.action_id = ${agentActions.id})))`,
);

/** The claim while `toolUseId` owns it: the path's own, approved, unexecuted, approved by no person (consult confirm 2, S-F3). */
const ownedClaim = (orgId: string, actionId: string, toolUseId: string, source: string = DOCUMENT_EDIT_EXCEPTION_SOURCE) => and(
  eq(agentActions.id, actionId), eq(agentActions.org_id, orgId), eq(agentActions.approval_status, 'approved'), isNull(agentActions.executed_at),
  isNull(agentActions.approved_by_user_id), eq(agentActions.source, source), eq(agentActions.tool_use_id, toolUseId),
);

/**
 * One request at a time per key (consult O-F8, confirm C1): a short
 * transaction on the ordinary pool, holding pg_advisory_xact_lock on the key
 * only around the check for this request's action and the insert of one.
 * The action row is the claim: it commits here, and the decision and the
 * write run after, with no transaction held. The claim is owned (consult
 * confirm 2, S-F3): its `tool_use_id` names the call that owns it, and each
 * delivery of a request has its own (consult O-F5). A later call of the same
 * request takes an unfinished claim over by writing its own id there; from
 * then on the earlier call's write, suggestion and stamps find the claim
 * isn't theirs and do nothing. An answered action is replayed; one settled
 * with a refusal is taken over and decided again (consult C1, M8).
 *
 * Consult C2 (M8): the claim row is taken with FOR UPDATE SKIP LOCKED. A call
 * writing under it holds that row (the executor locks it inside the write),
 * so a later call of the request finds it busy and answers EDIT_TAKEN_OVER
 * at once, never waiting inside this transaction for the write to end.
 * That promise is the busy call's, in this transaction (M8 fix round 3, R2,
 * the caller's ruling). The call a takeover displaces (its claim taken while
 * it was deciding, or on its way to the write) refuses at the executor's
 * early ownership check when the takeover is already visible there;
 * otherwise it may wait for the document behind at most one write by the
 * new owner, bounded by that write and the writer's own limits, and then
 * its ownership check inside its own write refuses it, with nothing written
 * (executeDirectDocumentEdit, lib/document-suggestions.ts).
 */
async function claimEditRequest(i: EditCall, key: string): Promise<EditRequestClaim> {
  const call = i.sheetMode ? parseWriteSheetCellsInput(i.input)! : parseEditDocumentInput(i.input)!;
  const path = pathOf(i);
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-document-edit:${key}`}, 0))`);
    const prior = await priorDocumentEdit(i.orgId, path.agentEmployeeId, key, tx, path.source);
    if (prior && (takeable(prior) || retakeable(prior))) {
      const [free] = await tx.select({ id: agentActions.id }).from(agentActions)
        .where(claimableSql(i.orgId, prior.id, path.source)).for('update', { skipLocked: true });
      if (!free) {
        // Locked by a write in flight (still claimable), or settled meanwhile (replayed).
        const now = (await priorDocumentEdit(i.orgId, path.agentEmployeeId, key, tx, path.source)) ?? prior;
        return takeable(now) || retakeable(now) ? { prior: null, owned: null, reused: false, busy: true } : { prior: now, owned: null, reused: false };
      }
      // Held: this call takes it over, cleared of any refusal it was settled with.
      const [owned] = await tx.update(agentActions)
        .set({ tool_use_id: i.toolUseId, executed_at: null, error: null, result: null, updated_at: new Date() })
        .where(claimableSql(i.orgId, prior.id, path.source))
        .returning(PRIOR_EDIT_FIELDS);
      if (owned) return { prior: null, owned, reused: true };
      return { prior: (await priorDocumentEdit(i.orgId, path.agentEmployeeId, key, tx, path.source)) ?? prior, owned: null, reused: false };
    }
    if (prior) return { prior, owned: null, reused: false };
    const [claimed] = await tx.insert(agentActions).values({
      org_id: i.orgId,
      user_id: i.askerId,
      conversation_id: i.conversationId,
      action: DOCUMENT_EDIT_ACTION,
      params: documentEditActionParams({ document_id: call.documentId, summary: call.summary, work_item_id: path.binding.workItemId, app_name: path.appName }),
      approval_tier: 'quick',
      approval_status: 'approved',
      approved_at: new Date(),
      source: path.source,
      ...(path.agentEmployeeId ? { agent_employee_id: path.agentEmployeeId } : {}),
      ...(path.binding.messageId ? { message_id: path.binding.messageId } : {}),
      ...(path.binding.channelEventId ? { channel_event_id: path.binding.channelEventId } : {}),
      tool_use_id: i.toolUseId,
      runtime_request_key: key,
    }).returning(PRIOR_EDIT_FIELDS);
    return { prior: null, owned: claimed!, reused: false };
  });
}

/**
 * A request that ended gives its claim up (consult confirm 2, S-F3): its
 * owner mark cleared, the claim left approved and unwritten for a retry of
 * the same request; only while this call still owns it. Never deleted.
 */
async function releaseClaim(i: EditCall, claim: PriorEdit | null): Promise<void> {
  if (!claim) return;
  await db.update(agentActions).set({ tool_use_id: null, updated_at: new Date() }).where(ownedClaim(i.orgId, claim.id, i.toolUseId, pathOf(i).source));
}

/**
 * A refusal settles this call's claim with it (consult confirm 2, S-F3):
 * executed, the refusal's copy as its error and the model's reply as its
 * result (no document text: a code, block ids and fixed copy). Only while
 * this call still owns the claim. A retry of the same request takes it over
 * and decides again (consult C1, claimEditRequest).
 */
async function settleRefusedClaim(i: EditCall, claim: PriorEdit | null, reply: Record<string, unknown>): Promise<void> {
  if (!claim) return;
  await db.update(agentActions).set({
    executed_at: new Date(), error: (typeof reply.error === 'string' ? reply.error : 'The edit was refused').slice(0, 2_000),
    result: { landing: 'refuse', reply }, updated_at: new Date(),
  }).where(ownedClaim(i.orgId, claim.id, i.toolUseId, pathOf(i).source));
}

/** What a call that lost its claim to a later call of the same request answers: nothing was written (consult confirm 2, S-F3). */
const takenOverEdit = (): DocumentEditOutcome => ({
  reply: { error: 'A newer request for this message is making this edit, so nothing was written here', code: 'EDIT_TAKEN_OVER' },
  failed: true, executed: { actionId: null, success: false },
});

/** Consult C2 (M8): what a call answers when another call of the same request is writing under its claim now. */
const busyEdit = (): DocumentEditOutcome => ({
  reply: { error: 'Another call for this request is making this edit right now, so nothing was written here', code: 'EDIT_TAKEN_OVER' },
  failed: true, executed: { actionId: null, success: false },
});

/**
 * What an action this request made already did (fix round 2, I5), whatever
 * was recorded on the action itself: its agent version (the edit was
 * written), or its suggestion (it was queued as one).
 */
async function priorEditApplied(orgId: string, actionId: string): Promise<
  | { kind: 'version'; documentId: string; versionId: string; changedBlockIds: string[] }
  | { kind: 'suggestion' }
  | null
> {
  const [version] = await db.select({ id: documentVersions.id, document_id: documentVersions.document_id, edit_details: documentVersions.edit_details })
    .from(documentVersions)
    .where(and(eq(documentVersions.org_id, orgId), eq(documentVersions.kind, 'agent'), eq(documentVersions.action_id, actionId)))
    .limit(1);
  if (version) {
    const details: unknown = version.edit_details;
    const ids: unknown[] = isRecord(details) && Array.isArray(details.changed_block_ids) ? details.changed_block_ids : [];
    return { kind: 'version', documentId: version.document_id, versionId: version.id, changedBlockIds: ids.filter((id): id is string => typeof id === 'string') };
  }
  const [suggestion] = await db.select({ id: documentSuggestions.id }).from(documentSuggestions)
    .where(and(eq(documentSuggestions.org_id, orgId), eq(documentSuggestions.action_id, actionId))).limit(1);
  return suggestion ? { kind: 'suggestion' } : null;
}

/**
 * Settles an approved action this request made whose outcome was never
 * recorded (the job died between the write and its settlement), from what it
 * did: written, the outcome the executor would have stamped (and its
 * receipt); queued as a suggestion, pending again. Returns the action as now.
 */
async function settleAppliedPriorEdit(
  i: EditCall, key: string, prior: PriorEdit, applied: NonNullable<Awaited<ReturnType<typeof priorEditApplied>>>,
): Promise<PriorEdit> {
  const path = pathOf(i);
  // Consult O-F6: only the path's own direct action, which no person approved.
  const unsettled = and(eq(agentActions.id, prior.id), eq(agentActions.org_id, i.orgId), eq(agentActions.approval_status, 'approved'), isNull(agentActions.executed_at),
    eq(agentActions.source, path.source), isNull(agentActions.approved_by_user_id));
  if (applied.kind === 'suggestion') {
    await db.update(agentActions).set({ approval_status: 'pending', approved_at: null, approved_by_user_id: null, updated_at: new Date() }).where(unsettled);
  } else {
    const result = { document_id: applied.documentId, landing: 'direct', changed_block_ids: applied.changedBlockIds, version_id: applied.versionId };
    const [settled] = await db.update(agentActions)
      .set({ result, after_state: { document_id: applied.documentId, version_id: applied.versionId }, executed_at: new Date(), updated_at: new Date() })
      .where(unsettled).returning({ id: agentActions.id });
    if (settled) {
      const { recordDirectActionReceipt } = await import('./direct-action-receipt.js');
      await recordDirectActionReceipt({
        actionId: prior.id, orgId: i.orgId, userId: i.askerId, action: DOCUMENT_EDIT_ACTION, agentEmployeeId: path.agentEmployeeId,
        outcome: { success: true, result },
      });
    }
  }
  return (await priorDocumentEdit(i.orgId, path.agentEmployeeId, key, db, path.source)) ?? prior;
}

async function decideAndRunEdit(i: EditCall, key: string | null, found: EditRequestClaim | null): Promise<DocumentEditOutcome> {
  const path = pathOf(i);
  // Consult C2 (M8): another call of this request is writing under the claim now.
  if (found?.busy) return busyEdit();
  // Consult confirm 2 (S-F3): the claim this call owns (made now, or taken
  // over from an earlier call of the same request), never deleted: a request
  // that ends gives it up, a refusal settles it, a suggestion becomes it.
  const own = found?.owned ?? null;
  if (i.abortSignal?.aborted) { await releaseClaim(i, own); return cancelledEdit(); }
  // A request already answered, or an action a person approved (its
  // suggestion, accepted and being applied, or applied: consult O-F6): its
  // outcome, never a second edit.
  if (found?.prior) return replayPriorEdit(i, found.prior);
  if (own && found?.reused) {
    // Fix round 2 (I5): an action this request made that already wrote (or
    // queued) its edit is answered and settled from that, before anything is
    // previewed or decided again: no second preview, landing or suggestion.
    const applied = await priorEditApplied(i.orgId, own.id);
    if (applied) return replayPriorEdit(i, await settleAppliedPriorEdit(i, key!, own, applied));
  }

  const decision = i.sheetMode
    ? await decideSheetEdit({
      orgId: i.orgId, askerId: i.askerId, agentEmployeeId: path.agentEmployeeId, background: false, input: i.input, askerMessageText: i.askerMessageText,
      agentUserId: path.agentUserId, trustCeiling: path.trustCeiling, personOwnCall: path.personOwnCall,
    })
    : await decideDocumentEdit({
      reader: i.reader ?? deftyReader(i.askerId, i.conversationId),
      orgId: i.orgId, askerId: i.askerId, agentEmployeeId: path.agentEmployeeId, background: false, input: i.input, askerMessageText: i.askerMessageText,
      agentUserId: path.agentUserId, trustCeiling: path.trustCeiling, personOwnCall: path.personOwnCall,
    });
  // Confirm 2 (S-F3): a refusal settles the claim with it; a retry decides again (consult C1).
  if (decision.kind === 'refuse') { await settleRefusedClaim(i, own, decision.reply); return { reply: decision.reply, failed: true, executed: { actionId: null, success: false } }; }
  if (i.abortSignal?.aborted) { await releaseClaim(i, own); return cancelledEdit(); }
  const queue = (landing: Exclude<ChatEditLanding, { landing: 'refuse' }>, existingActionId?: string): DocumentEditOutcome => ({
    reply: documentEditReply({ ...decision, kind: 'suggest', landing } as Extract<DocumentEditDecision, { kind: 'suggest' }> | Extract<SheetEditDecision, { kind: 'suggest' }>),
    failed: false,
    pending: {
      params: i.sheetMode
        ? { ...decision.actionParams, sheetOps: decision.call.ops }
        : { ...decision.actionParams, ops: decision.call.ops },
      ...(existingActionId ? { existingActionId } : {}),
    },
  });

  // Consult O-F2: inside the write too, a request that has ended writes nothing.
  const recheck = async (tx: Tx): Promise<Awaited<ReturnType<typeof chatEditLandingInTx>> | { landing: 'refuse'; reason: 'cancelled' }> => (i.abortSignal?.aborted
    ? { landing: 'refuse', reason: 'cancelled' }
    : chatEditLandingInTx(tx, {
      orgId: i.orgId, askerId: i.askerId, agentEmployeeId: path.agentEmployeeId, documentId: decision.call.documentId, params: i.input,
      requestOverride: path.personOwnCall ? personRequestOverrideOf(decision.call.mode) : requestOverrideOf(decision.call.mode),
      askerMessageText: i.askerMessageText,
      agentUserId: path.agentUserId, trustCeiling: path.trustCeiling, personOwnCall: path.personOwnCall, stillAuthorized: path.stillAuthorized,
    }));
  // Confirm 2 (S-F3): the writer goes on only while this call owns its action.
  const documentEdit = i.sheetMode
    ? { ops: [] as DocumentEditOp[], sheetOps: decision.call.ops as SheetEditOp[], recheck, owner: i.toolUseId }
    : { ops: decision.call.ops as DocumentEditOp[], recheck, owner: i.toolUseId, ...('onWritten' in decision ? { onWritten: decision.onWritten } : {}) };
  if (decision.kind === 'suggest') {
    // With no request key, the suggestion is made with the reply, as before.
    if (!own) return queue(decision.landing);
    // Confirm 2 (S-F3): the claim becomes the suggestion (its action, pending), never a second action.
    const suggested = await suggestOwnedDirectEdit(i.orgId, own.id, documentEdit, decision.landing);
    if (!suggested.success && suggested.error === DIRECT_EDIT_SUGGESTED) return queue(decision.landing, own.id);
    if (!suggested.success && suggested.error === DIRECT_EDIT_NOT_OWNED) return takenOverEdit();
    // M8 fix round 1 (I3): refused in the suggestion's own transaction, recorded as a refusal (a retry decides again).
    if (!suggested.success && isRefusalResult(suggested.result)) return { reply: suggested.result.reply, failed: true, executed: { actionId: null, success: false } };
    return {
      reply: { error: suggested.success ? 'The edit could not be queued' : suggested.error, code: 'EDIT_FAILED' },
      failed: true, executed: { actionId: own.id, success: false },
    };
  }
  if (beforeDirectWriteHookForTest) await beforeDirectWriteHookForTest(decision.call.documentId);
  // This call's claim is written under its action (the writer's
  // already-applied check makes a second write of it none), with its
  // direct-action receipt as executeActionDirect gives one; with no request
  // key, a new action.
  const direct: DirectResult = own
    ? await writeUnderAction(i, own.id, decision.actionParams, documentEdit)
    : await i.executeDirect(DOCUMENT_EDIT_ACTION, decision.actionParams, i.orgId, i.askerId, i.conversationId, 'quick', {
      agentEmployeeId: path.agentEmployeeId ?? undefined,
      source: 'document_edit_exception',
      ...(i.sourceMessageId ? { messageId: i.sourceMessageId } : {}),
      toolUseId: i.toolUseId,
      ...(key ? { runtimeRequestKey: key } : {}),
      documentEdit,
    });
  if (direct.requiresApproval) {
    // The employee's own trust was lowered meanwhile: a suggestion instead.
    await expireUnsuggestedEditAction(i.orgId, direct.actionId);
    return queue({ landing: 'suggest', reason: 'conservative_trust' });
  }
  if (direct.success) {
    // Written: decided direct inside the write, whatever the earlier decision said.
    const written = decision.kind === 'direct' ? decision : { ...decision, kind: 'direct' as const, landing: { landing: 'direct', reason: 'mode_direct' } as const };
    return { reply: documentEditReply(written, direct.actionId), failed: false, executed: { actionId: direct.actionId, success: true } };
  }
  if (direct.error === DIRECT_EDIT_NOT_OWNED) return takenOverEdit();
  if (direct.error === DIRECT_EDIT_CANCELLED) return { reply: { ...EDIT_CANCELLED }, failed: true, executed: { actionId: direct.actionId, success: false } };
  // M8 fix round 1 (I3): refused inside the write, recorded as a refusal decided before it is (a retry decides again).
  if (isRefusalResult(direct.result)) return { reply: direct.result.reply, failed: true, executed: { actionId: null, success: false } };
  if (direct.error === DIRECT_EDIT_SUGGESTED) {
    // Decided again inside the write: no longer direct, so the same action now waits as a suggestion.
    const reason = isRecord(direct.result) && typeof direct.result.reason === 'string' ? direct.result.reason : 'conservative_trust';
    return queue({ landing: 'suggest', reason } as Exclude<ChatEditLanding, { landing: 'refuse' }>, direct.actionId);
  }
  return {
    reply: { error: direct.error ?? 'The edit could not be applied', code: 'EDIT_FAILED' },
    failed: true,
    executed: { actionId: direct.actionId, success: false },
  };
}

/** Writes an edit under an action that already exists (this call's claim, or an unfinished one), then its receipt (confirm C1). */
async function writeUnderAction(
  i: EditCall, actionId: string, params: Record<string, unknown>, documentEdit: Record<string, unknown>,
): Promise<DirectResult> {
  const agentEmployeeId = pathOf(i).agentEmployeeId;
  const outcome = await i.executeExisting(actionId, DOCUMENT_EDIT_ACTION, params, i.orgId, i.askerId,
    { ...(agentEmployeeId ? { agentEmployeeId } : {}), documentEdit } as never);
  // Confirm 2 (S-F3): no receipt for an edit not made here: the claim was taken over, or given up for a retry.
  // M8 fix round 1 (I3): nor for a refusal, which a retry may take over and decide again.
  if (outcome.error === DIRECT_EDIT_NOT_OWNED || outcome.error === DIRECT_EDIT_CANCELLED || isRefusalResult(outcome.result)) return { actionId, ...outcome };
  const { recordDirectActionReceipt } = await import('./direct-action-receipt.js');
  await recordDirectActionReceipt({ actionId, orgId: i.orgId, userId: i.askerId, action: DOCUMENT_EDIT_ACTION, agentEmployeeId, outcome });
  return { actionId, ...outcome };
}

/**
 * The outcome of an action this request already made (I5), told again only
 * while the asker can still open the document (and, M8, the employee making
 * it): applied (with its undo id), failed, waiting as a suggestion (linked
 * to this reply), or settled.
 */
async function replayPriorEdit(i: EditCall, prior: PriorEdit): Promise<DocumentEditOutcome> {
  const params = documentEditActionParams(prior.params);
  const notFound: DocumentEditOutcome = { reply: { error: 'Document not found', code: 'DOCUMENT_NOT_FOUND' }, failed: true };
  if (!params.document_id || !(await documentRoleFor(i.askerId, i.orgId, params.document_id))) return notFound;
  const agentUserId = pathOf(i).agentUserId;
  if (agentUserId && !(await documentRoleFor(agentUserId, i.orgId, params.document_id))) return notFound;
  const [doc] = await db.select({ title: documents.title }).from(documents)
    .where(and(eq(documents.id, params.document_id), eq(documents.org_id, i.orgId), eq(documents.is_deleted, false))).limit(1);
  if (!doc) return notFound;
  const named = { document_id: params.document_id, title: doc.title, url: `/d/${params.document_id}` };
  // Consult O-F6: a suggestion the person accepted is theirs, never told as a direct edit.
  if (prior.approved_by_user_id !== null) return { reply: { ...named, landing: 'suggest', reason: 'already_suggested' }, failed: false };
  // Confirm 2 (S-F3): a claim settled with its refusal is that refusal again.
  const refused = isRecord(prior.result) && prior.result.landing === 'refuse' && isRecord(prior.result.reply) ? prior.result.reply : null;
  if (prior.approval_status === 'approved' && prior.executed_at !== null && refused) {
    return { reply: refused, failed: true, executed: { actionId: null, success: false } };
  }
  if (prior.approval_status === 'approved' && !prior.error) {
    return { reply: { ...named, landing: 'direct', reason: 'already_applied', undo: { action_id: prior.id } }, failed: false,
      executed: { actionId: prior.id, success: true } };
  }
  if (prior.approval_status === 'approved') {
    return { reply: { error: prior.error ?? 'The edit could not be applied', code: 'EDIT_FAILED' }, failed: true, executed: { actionId: prior.id, success: false } };
  }
  if (prior.approval_status === 'pending') {
    if (i.sheetMode) {
      const sheetOps = parseWriteSheetCellsInput(i.input)?.ops;
      return {
        reply: { ...named, landing: 'suggest', reason: 'already_suggested' },
        failed: false,
        ...(sheetOps ? { pending: { params: { ...params, sheetOps }, existingActionId: prior.id } } : {}),
      };
    }
    const ops = parseEditDocumentInput(i.input)?.ops;
    return {
      reply: { ...named, landing: 'suggest', reason: 'already_suggested' },
      failed: false,
      ...(ops ? { pending: { params: { ...params, ops }, existingActionId: prior.id } } : {}),
    };
  }
  return { reply: { error: 'This edit was already settled', code: 'EDIT_ALREADY_SETTLED' }, failed: true };
}

// ---------------------------------------------------------------------------
// What a request already did, when its reply can't come from the run (consult O-F3)

/** The chat exception's edits a request made, as a reply that doesn't come from the run tells them. */
export type TriggerChatEdits = {
  /** One line per edit, for the room: no title or text of the document. */
  lines: string[];
  /** The edits that went straight in, for the reply's run record (references only). */
  executed: Array<{ actionId: string; action: typeof DOCUMENT_EDIT_ACTION; params: Record<string, unknown>; success: true; result: Record<string, unknown> }>;
  /** The edits that wait as a suggestion (one decided again inside its write), to link to the reply: its card and Inbox item. */
  pending: Array<{ action: typeof DOCUMENT_EDIT_ACTION; params: Record<string, unknown>; existing_action_id: string; edit_request_message_id: string; tool_use_id: string | null; approval_tier: 'quick' }>;
};

/** The line a reply gives for an edit that went straight in (with its undo id) and for one waiting as a suggestion. */
export const TRIGGER_EDIT_DIRECT_LINE = (actionId: string) => `Before this stopped, one document edit went straight in. You can undo it (edit ${actionId}).`;
export const TRIGGER_EDIT_SUGGESTED_LINE = 'One document edit is waiting as a suggestion for you to review.';

/**
 * The chat exception's edits that `askerId`'s triggering message(s) made
 * (source document_edit_exception, `message_id` the trigger), for a reply
 * that replaces the run's own (the runner failed or timed out, or the room's
 * audience changed: consult O-F3; or, #642 merge review C1, the run's reply
 * is a fixed shared-conversation refusal). An edit that went straight in is told
 * with its undo id; one decided again inside its write and left as a
 * suggestion is linked to the reply. Nothing names the document.
 */
export async function chatEditsOfTrigger(orgId: string, askerId: string, triggerMessageIds: readonly string[]): Promise<TriggerChatEdits> {
  const ids = [...new Set(triggerMessageIds.filter(Boolean))];
  const found: TriggerChatEdits = { lines: [], executed: [], pending: [] };
  if (ids.length === 0) return found;
  const rows = await db.select({
    id: agentActions.id, approval_status: agentActions.approval_status, executed_at: agentActions.executed_at, error: agentActions.error,
    params: agentActions.params, result: agentActions.result, tool_use_id: agentActions.tool_use_id, message_id: agentActions.message_id,
  }).from(agentActions).where(and(
    eq(agentActions.org_id, orgId), eq(agentActions.user_id, askerId), inArray(agentActions.message_id, ids),
    eq(agentActions.action, DOCUMENT_EDIT_ACTION), eq(agentActions.source, DOCUMENT_EDIT_EXCEPTION_SOURCE), isNull(agentActions.agent_employee_id),
  )).orderBy(asc(agentActions.created_at));
  for (const row of rows) {
    const params = documentEditActionParams(row.params);
    if (row.approval_status === 'approved' && row.executed_at !== null && !row.error) {
      found.lines.push(TRIGGER_EDIT_DIRECT_LINE(row.id));
      const result = isRecord(row.result) ? row.result : {};
      found.executed.push({
        actionId: row.id, action: DOCUMENT_EDIT_ACTION, params: { document_id: params.document_id }, success: true,
        result: { document_id: params.document_id, landing: 'direct', ...(typeof result.version_id === 'string' ? { version_id: result.version_id } : {}), undo: { action_id: row.id } },
      });
    } else if (row.approval_status === 'pending' && row.message_id) {
      found.lines.push(TRIGGER_EDIT_SUGGESTED_LINE);
      found.pending.push({
        action: DOCUMENT_EDIT_ACTION, params, existing_action_id: row.id, edit_request_message_id: row.message_id,
        tool_use_id: row.tool_use_id, approval_tier: 'quick',
      });
    }
  }
  return found;
}

/** An edit that went straight in, as a reply's metadata keeps it (`document_edits`): references only, no text. */
export type DocumentEditRef = { action_id: string; document_id: string; landing: 'direct' };

/**
 * The direct edits among a run's executed actions (or chatEditsOfTrigger's),
 * as a reply's `document_edits` (M9 carry-forward 4): the action id to undo,
 * the document and the landing, from each edit's stored result, never from
 * the reply's text. Defty's own reply, a failed run's and the
 * audience-changed reply all carry them, so the web shows Undo on each. The
 * key is run detail (agent-message-run-details.ts): only the action's
 * audience receives it.
 */
export function directDocumentEditRefs(
  executed: ReadonlyArray<{ action?: unknown; success?: unknown; result?: unknown }>,
): DocumentEditRef[] {
  const refs = new Map<string, DocumentEditRef>();
  for (const action of executed) {
    if (action.action !== DOCUMENT_EDIT_ACTION || action.success !== true || !isRecord(action.result)) continue;
    const result = action.result;
    const actionId = isRecord(result.undo) ? storableRef(result.undo.action_id) : null;
    const documentId = storableRef(result.document_id);
    if (result.landing !== 'direct' || !actionId || !documentId) continue;
    refs.set(actionId, { action_id: actionId, document_id: documentId, landing: 'direct' });
  }
  return [...refs.values()];
}

// ---------------------------------------------------------------------------
// create_document's executor (lib/agent-actions.ts)

type CreateOutcome = { success: true; result: { document_id: string; url: string } } | { success: false; result: { terminal_refusal: true } | null; error: string };

/**
 * Why create_document's params can't be used, asked before the request is stored
 * (it may wait for approval, and U+0000 can't be stored at all). Null when
 * nothing here speaks against them.
 */
export function createDocumentParamsRefusal(params: Record<string, any>): { error: string; code: string } | null {
  if (params.kind === 'spreadsheet') {
    const built = buildInitialSpreadsheetFromToolParams(params);
    if (!built.ok) return { error: built.error, code: built.code };
  }
  return nullCharacterRefusal(params);
}

const optionalId = (value: unknown): string | undefined | null =>
  value === undefined || value === null || value === '' ? undefined : typeof value === 'string' ? value : null;

/** The Markdown as a document; empty Markdown is an empty document. */
function markdownDocument(markdown: string): JSONContent {
  return markdown.trim() ? markdownToJson(markdown) as JSONContent : structuredClone(EMPTY_DOCUMENT) as JSONContent;
}

/** The owner of a member's own agent may not create where it did. The transaction that made the document ends with it. */
class OwnerMayNotCreate extends DocumentRefusal {}

/**
 * When `creatorId` is a member's own agent: `lock` holds its owner's rows,
 * first, as every drive write takes them, and `check` asks, once the document
 * is made and under the drive's lock, whether its owner, read then, may create
 * in that very place. For everyone else both do nothing.
 */
async function ownerMayCreateToo(orgId: string, creatorId: string) {
  const listed = await ownerOfPersonalAccount(db, orgId, creatorId);
  return {
    lock: async (tx: Tx) => { if (listed) await lockActorInTx(tx, { id: listed, org_id: orgId }); },
    check: async (tx: Tx, made: typeof documents.$inferSelect) => {
      const ownerId = await ownerOfPersonalAccount(tx, orgId, creatorId);
      if (ownerId === undefined) return;
      const place = { orgId, driveId: made.drive_id, folderId: made.folder_id, parentDocumentId: made.parent_document_id };
      const refused = ownerId === null || ownerId !== listed
        ? `${made.parent_document_id ? 'Document' : 'Drive'} not found` : await createPlaceRefusal(tx, { ...place, userId: ownerId });
      if (refused) throw new OwnerMayNotCreate(404, 'NOT_FOUND', refused);
    },
  };
}

/**
 * Creates an approved create_document action's document (the header) as
 * `creatorId` (Defty's asker, or an agent's own user), then records the
 * action with references only: its result `{ document_id, url }`, and its
 * params without the title or the Markdown. Audits the action id.
 */
/**
 * A new document from create_document's params, as `creatorId` (the header:
 * F5's role checks in createDocumentInTx, F15's image rule): its id, or the
 * refusal (a message for the caller: no SQL). Used by the action's executor
 * and by a person's own MCP document_create (M8).
 */
export async function createDocumentFromParams(i: {
  orgId: string; creatorId: string; params: Record<string, any>;
  /** M8 fix round 1 (I4): the content as a document (note_create's HTML or Markdown), in place of params.markdown. */
  json?: JSONContent;
  /**
   * M8 fix round 2 (I4 a), internal only (no tool's schema has it): where a
   * workspace or chat note goes, F15's placement in the same transaction:
   * `org` in the Shared notes drive, in the creator's folder, shared with
   * them to edit; `space` shared with that chat (view), the creator a member
   * of it. Not with drive_id, folder_id or parent_document_id.
   */
  placement?: { kind: 'org' } | { kind: 'space'; spaceId: string };
  /** M8 fix round 2 (I4 a), internal only: the document's icon, set in the same transaction. */
  icon?: string | null;
}): Promise<
  { ok: true; documentId: string } | { ok: false; error: string; code: string; ownerRefused?: true }
> {
  const title = typeof i.params.title === 'string' ? i.params.title.trim() : '';
  if (!title) return { ok: false, error: 'title is required', code: 'VALIDATION_ERROR' };
  const requestedKind = i.params.kind === undefined || i.params.kind === null || i.params.kind === ''
    ? 'document'
    : i.params.kind;
  if (requestedKind !== 'document' && requestedKind !== 'spreadsheet') {
    return { ok: false, error: 'kind must be "document" or "spreadsheet"', code: 'VALIDATION_ERROR' };
  }
  if (i.params.markdown !== undefined && i.params.markdown !== null && typeof i.params.markdown !== 'string') {
    return { ok: false, error: 'markdown must be text', code: 'VALIDATION_ERROR' };
  }
  const driveId = optionalId(i.params.drive_id);
  const folderId = optionalId(i.params.folder_id);
  const parentDocumentId = optionalId(i.params.parent_document_id);
  if (driveId === null || folderId === null || parentDocumentId === null) return { ok: false, error: 'Invalid action target', code: 'VALIDATION_ERROR' };
  if (i.placement && (driveId || folderId || parentDocumentId)) {
    return { ok: false, error: 'A placed document takes no drive, folder or parent page', code: 'VALIDATION_ERROR' };
  }
  const owner = await ownerMayCreateToo(i.orgId, i.creatorId);
  if (requestedKind === 'spreadsheet') {
    if (i.placement) return { ok: false, error: 'Spreadsheets cannot be created as placed notes', code: 'VALIDATION_ERROR' };
    if (typeof i.params.markdown === 'string' && i.params.markdown.trim().length > 0) {
      return { ok: false, error: 'Spreadsheets do not accept markdown; use columns and initial_rows instead', code: 'VALIDATION_ERROR' };
    }
    const built = buildInitialSpreadsheetFromToolParams(i.params);
    if (!built.ok) return built;
    try {
      const { document, finish } = await db.transaction(async (tx) => {
        await owner.lock(tx);
        const created = await createDocumentInTx(tx, {
          orgId: i.orgId,
          userId: i.creatorId,
          kind: 'spreadsheet',
          title,
          sheet: built.snapshot,
          driveId,
          folderId,
          parentDocumentId,
        });
        if (i.icon) {
          await tx.update(documents).set({ icon: i.icon }).where(and(eq(documents.id, created.document.id), eq(documents.org_id, i.orgId)));
        }
        await owner.check(tx, created.document);
        return created;
      });
      await finish();
      return { ok: true, documentId: document.id };
    } catch (error) {
      if (error instanceof OwnerMayNotCreate) return { ok: false, error: error.message, code: error.code, ownerRefused: true };
      if (error instanceof DocumentRefusal) return { ok: false, error: error.message, code: error.code };
      throw error;
    }
  }
  const json = i.json ?? markdownDocument(typeof i.params.markdown === 'string' ? i.params.markdown : '');
  try {
    const { document, finish } = await db.transaction(async (tx) => {
      await owner.lock(tx);
      // A workspace or chat placement: F15's placement code, which reads and links the images by the same rule and
      // creates through the same creator (createDocumentInTx), in this transaction.
      if (i.placement) {
        return createNoteDocumentInTx(tx, {
          orgId: i.orgId, userId: i.creatorId, title, json, icon: i.icon ?? null,
          visibility: i.placement.kind, spaceId: i.placement.kind === 'space' ? i.placement.spaceId : null,
        });
      }
      // The images the creator may show, read first; linked once the document exists (F15's rule).
      const images = await toolImages(tx, { orgId: i.orgId, uploaderId: i.creatorId, documentId: null, json });
      const created = await createDocumentInTx(tx, {
        orgId: i.orgId, userId: i.creatorId, title, json: images.json, driveId, folderId, parentDocumentId,
      });
      await linkToolImagesInTx(tx, { orgId: i.orgId, uploaderId: i.creatorId, documentId: created.document.id, fileIds: images.link });
      if (i.icon) {
        await tx.update(documents).set({ icon: i.icon }).where(and(eq(documents.id, created.document.id), eq(documents.org_id, i.orgId)));
      }
      await owner.check(tx, created.document);
      return created;
    });
    await finish();
    return { ok: true, documentId: document.id };
  } catch (error) {
    if (error instanceof OwnerMayNotCreate) return { ok: false, error: error.message, code: error.code, ownerRefused: true };
    if (error instanceof DocumentRefusal) return { ok: false, error: error.message, code: error.code };
    if (error instanceof ToolImageChanged) return { ok: false, error: error.message, code: 'IMAGE_CHANGED' };
    throw error;
  }
}

export async function createAgentDocument(i: {
  orgId: string; actionId: string; creatorId: string; agentEmployeeId?: string | null; params: Record<string, any>;
}): Promise<CreateOutcome> {
  const created = await createDocumentFromParams({ orgId: i.orgId, creatorId: i.creatorId, params: i.params });
  // The owner's refusal is final; any other one leaves the proposal to be approved again.
  if (!created.ok) return { success: false, result: created.ownerRefused ? { terminal_refusal: true } : null, error: created.error };
  const documentId = created.documentId;

  const result = { document_id: documentId, url: `/d/${documentId}` };
  await db.update(agentActions).set({
    result,
    after_state: { document_id: documentId },
    // The title and the Markdown are the document's now, read through its own access (rule C4).
    params: createDocumentInputForStorage(i.params, documentId) as Record<string, unknown>,
    executed_at: new Date(),
  }).where(and(eq(agentActions.id, i.actionId), eq(agentActions.org_id, i.orgId)));
  const agentUserId = i.agentEmployeeId
    ? (await db.select({ user_id: agentEmployees.user_id }).from(agentEmployees)
      .where(and(eq(agentEmployees.id, i.agentEmployeeId), eq(agentEmployees.org_id, i.orgId))).limit(1))[0]?.user_id ?? i.creatorId
    : (await deftyUserId()) ?? i.creatorId;
  await logAuditEvent({
    orgId: i.orgId, actorType: 'agent', actorId: agentUserId, action: CREATE_DOCUMENT_ACTION, entityType: 'document', entityId: documentId,
    metadata: { action_id: i.actionId },
  });
  return { success: true, result };
}

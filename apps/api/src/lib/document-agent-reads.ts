// What each agent read of a document, so an edit it sends later can be told
// from what people changed meanwhile (lib/document-edit.ts, `read`).
//
// A read is kept for its reader: a person's MCP client, an agent employee, or
// Defty in one conversation. The tools return its id (`read_id`), and an edit
// that names it is compared with that read. One that doesn't is compared with
// the reader's last read of the document. With neither, nobody can tell what
// people wrote meanwhile, so an edit that replaces or deletes is refused; one
// that only adds is not. After a direct edit the read holds what the
// agent wrote, never the words people added to it, so its next edit is
// compared rightly too.
//
// Kept in this process only (the app runs as one), oldest dropped first. A
// read no longer kept refuses the edit: the agent reads again.
import { randomUUID } from 'node:crypto';
import { topLevelBlocks } from '@deft/doc-schema';
import type { JSONContent } from '../collab/persistence.js';
import type { DocumentEditOp } from './document-edit.js';

type AgentRead = {
  key: string;
  /** Each block's JSON text by id: a compact copy nothing else can change. */
  blocks: Map<string, string>;
  chars: number;
};

const MAX_READS = 2_000;
const MAX_CHARS = 32_000_000;

const reads = new Map<string, AgentRead>();
const lastRead = new Map<string, string>();
let totalChars = 0;

export const deftyReader = (askerId: string, conversationId: string | null | undefined) => `defty:${askerId}:${conversationId ?? ''}`;
export const personReader = (userId: string, client: string) => `person:${userId}:${client}`;
export const employeeReader = (employeeId: string) => `employee:${employeeId}`;

const keyOf = (reader: string, orgId: string, documentId: string) => JSON.stringify([orgId, documentId, reader]);

function forget(readId: string): void {
  const read = reads.get(readId);
  if (!read) return;
  reads.delete(readId);
  totalChars -= read.chars;
  if (lastRead.get(read.key) === readId) lastRead.delete(read.key);
}

/** Keeps `json`, the document as `reader` is given it; returns the read's id. */
export function rememberDocumentRead(reader: string, orgId: string, documentId: string, json: JSONContent): string {
  const blocks = new Map(topLevelBlocks(json).map((block) => [block.id, JSON.stringify(block.node)]));
  let chars = 0;
  for (const text of blocks.values()) chars += text.length;
  const readId = randomUUID();
  const key = keyOf(reader, orgId, documentId);
  reads.set(readId, { key, blocks, chars });
  lastRead.set(key, readId);
  totalChars += chars;
  for (const oldest of reads.keys()) {
    if (oldest === readId || (reads.size <= MAX_READS && totalChars <= MAX_CHARS)) break;
    forget(oldest);
  }
  return readId;
}

/**
 * The operations with each block as the agent read it: in the read `readId`
 * names, else the reader's last one. Null when `readId` names no read of this
 * document that is kept for this reader, or when it names none, none is kept
 * and an operation replaces or deletes a block. `wrote` updates that read once the edit is in.
 */
export function withAgentRead(i: { reader: string; orgId: string; documentId: string; readId: string | null; ops: DocumentEditOp[] }):
  { ops: DocumentEditOp[]; wrote: (agentBlocks: ReadonlyMap<string, JSONContent>) => void } | null {
  const key = keyOf(i.reader, i.orgId, i.documentId);
  const readId = i.readId ?? lastRead.get(key);
  const read = readId === undefined ? undefined : reads.get(readId);
  if (i.readId !== null && read?.key !== key) return null;
  if (!read && i.ops.some((op) => op.op === 'replace' || op.op === 'delete')) return null;
  const blockRead = (id: string): JSONContent | null => {
    const text = read?.blocks.get(id);
    return text === undefined ? null : JSON.parse(text) as JSONContent;
  };
  return {
    ops: i.ops.map((op) => (op.op === 'replace' || op.op === 'delete' ? { ...op, read: blockRead(op.block_id) } : op)),
    wrote: (agentBlocks) => {
      if (!read || !readId || !reads.has(readId)) return;
      for (const [id, node] of agentBlocks) {
        const text = JSON.stringify(node);
        const change = text.length - (read.blocks.get(id)?.length ?? 0);
        read.blocks.set(id, text);
        read.chars += change;
        totalChars += change;
      }
    },
  };
}

'use client';

// The changes between two versions (S6), from S5's server compare
// (GET /api/documents/:id/compare?from=&to=&agents_only=1, edit and up,
// never a guest): each block that was added, removed, changed or moved, in
// ChangeRow's look, with who made it. People are named through the viewer's
// members list (lib/document-authorship.ts); an agent's edit reads as the
// person who asked via the agent, with the AI badge.
// Browser pass F2: a changed block that carries S5's word-level `inline` ops
// reads as one run of its text (InlineDiff): the words taken out struck
// through, the words put in marked as added, each with a label screen readers
// announce, in the added and removed colours the rows use.

import useSWR from 'swr';
import type { JSX } from 'react';
import { HttpError } from '@/lib/drive-actions';
import { creditedNames, type BlockWriter } from '@/lib/document-authorship';
import type { ReviewNode } from '@/lib/suggestion-review';
import { AIBadge } from '@/components/ai-badge';
import { ChangeRow } from './change-row';
import { documentCompareKey, fetchScopedJson, type SessionScope } from './document-keys';

export type BlockChange = {
  block_id: string;
  change: 'added' | 'removed' | 'changed' | 'moved';
  before_text?: string;
  after_text?: string;
  /** S5's word-level diff of a changed block (lib/document-diff.ts), when it was within the diff's budget. */
  inline?: InlineChange[];
  credited: Array<BlockWriter & { version_id: string; kind: string }>;
};

export type InlineChange = { op: 'eq' | 'ins' | 'del'; text: string };

/** A changed block's word-level ops, when every one is well formed; else null, and the block reads as whole lines. */
function inlineOps(change: BlockChange): InlineChange[] | null {
  if (change.change !== 'changed' || !Array.isArray(change.inline) || change.inline.length === 0) return null;
  const ok = change.inline.every((piece) => !!piece && typeof piece.text === 'string' && (piece.op === 'eq' || piece.op === 'ins' || piece.op === 'del'));
  return ok ? change.inline : null;
}

/** One run of a changed block's text: `eq` plain, `del` struck through, `ins` marked as added, each labelled. */
function InlineDiff({ blockId, ops }: { blockId: string; ops: InlineChange[] }) {
  return (
    <p data-inline-diff={blockId} className="min-w-0 whitespace-pre-wrap break-words rounded-[4px] px-[6px] py-[2px] text-[12px] leading-relaxed [overflow-wrap:anywhere]"
      style={{ color: 'var(--on-surface)' }}>
      {ops.map((piece, index) => piece.op === 'eq' ? (
        <span key={index}>{piece.text}</span>
      ) : piece.op === 'del' ? (
        <del key={index} className="rounded-[3px] px-[2px] no-underline" style={{ color: 'var(--diff-del-fg)', background: 'var(--diff-del-bg)' }}>
          <span className="sr-only">removed: </span><span className="line-through">{piece.text}</span>
        </del>
      ) : (
        <ins key={index} className="rounded-[3px] px-[2px] no-underline" style={{ color: 'var(--diff-ins-fg)', background: 'var(--diff-ins-bg)' }}>
          <span className="sr-only">added: </span><span className="underline decoration-1 underline-offset-2">{piece.text}</span>
        </ins>
      ))}
    </p>
  );
}

/** A block's text as ChangeRow draws it. */
const textNode = (text: string | undefined): ReviewNode | null => (text === undefined ? null : { type: 'paragraph', content: text ? [{ type: 'text', text }] : [] });

/** What a refused comparison says. */
export function compareRefusalText(error: unknown): string {
  if (error instanceof HttpError) {
    if (error.status === 409) return 'One of these versions had its content removed from history, so it can’t be compared.';
    if (error.status === 403) return 'You need edit access to compare versions.';
    if (error.status === 404) return 'One of these versions is no longer available.';
  }
  return 'Could not compare these versions.';
}

function ChangeCredit({ credited, names }: { credited: BlockChange['credited']; names: ReadonlyMap<string, string> }) {
  const writers = creditedNames(credited, names);
  if (writers.length === 0) return null;
  return (
    <p className="flex min-w-0 flex-wrap items-center gap-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
      <span>By</span>
      {writers.map((writer, index) => (
        <span key={writer.text} className="inline-flex items-center gap-1">
          <span>{writer.text}{index < writers.length - 1 ? ',' : ''}</span>
          {writer.agent && <AIBadge />}
        </span>
      ))}
    </p>
  );
}

export function CompareView({ documentId, scope, from, to, agentsOnly, names }: {
  documentId: string; scope: SessionScope; from: string; to: string; agentsOnly: boolean; names: ReadonlyMap<string, string>;
}): JSX.Element {
  const { data, error, isValidating, mutate } = useSWR<{ changes: BlockChange[] }>(documentCompareKey(scope, documentId, from, to, agentsOnly),
    fetchScopedJson, { revalidateOnFocus: false, shouldRetryOnError: false });
  if (error) {
    return (
      <div className="flex flex-col items-start gap-2">
        <p role="alert" className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>{compareRefusalText(error)}</p>
        <button type="button" disabled={isValidating} onClick={() => { void mutate(); }} className="deft-btn deft-btn-sm deft-btn-secondary">Try again</button>
      </div>
    );
  }
  if (!data) {
    return (
      <div aria-busy="true" className="flex flex-col gap-2">
        <div aria-hidden className="skeleton h-10 w-full" />
        <div aria-hidden className="skeleton h-10 w-full" />
      </div>
    );
  }
  if (data.changes.length === 0) {
    return (
      <p role="status" className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
        {agentsOnly ? 'No changes by agents between these versions.' : 'No changes between these versions.'}
      </p>
    );
  }
  return (
    <>
    {agentsOnly && (
      <p className="mb-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
        Paragraphs an agent changed, each shown whole. People may have written in them too.
      </p>
    )}
    <ol aria-label="Changes" className="flex max-h-[40vh] min-w-0 flex-col overflow-y-auto">
      {data.changes.map((change) => {
        const ops = inlineOps(change);
        return (
        <li key={`${change.block_id}:${change.change}`} className="flex min-w-0 flex-col gap-1 py-2" style={{ borderTop: '1px solid var(--ghost-border)' }}>
          {change.change === 'moved' ? (
            // A moved block's text didn't change: it reads as itself, not as removed and added.
            <p className="whitespace-pre-wrap break-words text-[12px] leading-relaxed [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>
              <span className="mr-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Moved:</span>
              {(change.after_text ?? change.before_text ?? '').trim() || 'An empty block'}
            </p>
          ) : ops ? (
            <InlineDiff blockId={change.block_id} ops={ops} />
          ) : (
            <ChangeRow before={change.change === 'added' ? null : textNode(change.before_text)}
              after={change.change === 'removed' ? null : textNode(change.after_text)} conflict={false} density="compact" />
          )}
          <ChangeCredit credited={change.credited} names={names} />
        </li>
        );
      })}
    </ol>
    </>
  );
}

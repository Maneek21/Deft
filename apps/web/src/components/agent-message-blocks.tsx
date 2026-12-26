'use client';

import { useState } from 'react';
import { ChevronDown, ChevronRight, ExternalLink, Undo2 } from 'lucide-react';
import { api } from '@/lib/api';
import { formatToolLabel } from '@/lib/tool-display';
import { normalizeAgentCitations, type AgentCitation } from '@/lib/agent-citations';
import { documentEditUndoRefs, undoDocumentEdit, type DocumentEditUndoRef } from '@/lib/agent-edit-undo';

export type { AgentCitation } from '@/lib/agent-citations';

export type AgentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input?: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };

export type AgentMessageBlocksProps = {
  blocks?: AgentBlock[] | null;
  citations?: AgentCitation[] | null;
  model?: string | null;
  tokens_in?: number | null;
  tokens_out?: number | null;
  /** The reply's edits that went straight in (metadata.document_edits, M9): ids only, each gets Undo. */
  document_edits?: unknown;
  /** Set when the answer searched the web (metadata.web_search); the words are given only to those who see the answer's details. */
  web_search?: unknown;
};

/** What an answer says about its web searches, or null when it made none. */
export function webSearchLine(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { queries, failed, some_failed: someFailed } = value as { queries?: unknown; failed?: unknown; some_failed?: unknown };
  const partly = someFailed === true ? ' Not every search worked.' : '';
  const words = Array.isArray(queries) ? queries.filter((query): query is string => typeof query === 'string' && query !== '') : [];
  if (words.length > 0) return `Searched the web for: ${words.map((query) => `“${query}”`).join(', ')}${failed === true ? `. The ${words.length > 1 ? 'searches' : 'search'} didn’t work.` : partly && `.${partly}`}`;
  return failed === true ? 'The web could not be searched.' : `This answer used a web search.${partly}`;
}

/** One-click undo of an agent's direct document edit (spec 5.7), from the reply's structured reference. */
function UndoEditButton({ edit, numbered }: { edit: DocumentEditUndoRef; numbered: number | null }) {
  const [state, setState] = useState<{ busy: boolean; done: boolean; message: string | null }>({ busy: false, done: false, message: null });
  const undo = async () => {
    if (state.busy || state.done) return;
    setState({ busy: true, done: false, message: null });
    const outcome = await undoDocumentEdit(api, edit.actionId);
    setState({ busy: false, done: outcome.ok, message: outcome.message });
  };
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
      <button
        type="button"
        onClick={() => { void undo(); }}
        disabled={state.busy || state.done}
        className="deft-btn deft-btn-secondary deft-btn-sm"
      >
        <Undo2 size={14} strokeWidth={1.7} aria-hidden />
        {state.busy ? 'Undoing…' : numbered === null ? 'Undo edit' : `Undo edit ${numbered}`}
      </button>
      {state.message && (
        <span role="status" className="text-[12px]" style={{ color: state.done ? 'var(--on-surface-variant)' : 'var(--danger)' }}>{state.message}</span>
      )}
    </span>
  );
}

function ToolUseChip({ block }: { block: Extract<AgentBlock, { type: 'tool_use' }> }) {
  const [open, setOpen] = useState(false);
  const label = formatToolLabel(block.name);

  return (
    <div className="inline-block">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="deft-chip max-w-full"
      >
        {open ? <ChevronDown size={12} strokeWidth={1.7} aria-hidden /> : <ChevronRight size={12} strokeWidth={1.7} aria-hidden />}
        {label}
      </button>
      {open && block.input && (
        <pre
          className="mt-1.5 max-w-full overflow-auto whitespace-pre-wrap rounded-[var(--radius-sm)] p-2 font-mono text-[11px]"
          style={{ color: 'var(--on-surface-variant)', background: 'var(--surface-container-high)' }}
        >
          {JSON.stringify(block.input, null, 2)}
        </pre>
      )}
    </div>
  );
}

export function AgentMessageBlocks({
  blocks,
  citations,
  model,
  tokens_in,
  tokens_out,
  document_edits,
  web_search,
}: AgentMessageBlocksProps) {
  const [showAllCitations, setShowAllCitations] = useState(false);
  const toolUses = (blocks ?? []).filter(
    (b): b is Extract<AgentBlock, { type: 'tool_use' }> => b.type === 'tool_use',
  );

  const citationSources = normalizeAgentCitations(citations);
  // Undo for each edit that went straight in: structured references only, never ids read from the text (M9).
  const undoable = documentEditUndoRefs({ document_edits, agent_blocks: blocks });

  const showTokensFooter = !!model || tokens_in != null || tokens_out != null;
  const hasCitations = citationSources.length > 0;
  const webLine = webSearchLine(web_search);

  if (toolUses.length === 0 && !hasCitations && !showTokensFooter && undoable.length === 0 && !webLine) return null;

  return (
    <div className="agent-message-blocks">
      {undoable.length > 0 && (
        <div className="mt-2 flex min-w-0 flex-wrap gap-1.5" aria-label="Document edits">
          {undoable.map((edit, index) => (
            <UndoEditButton key={edit.actionId} edit={edit} numbered={undoable.length > 1 ? index + 1 : null} />
          ))}
        </div>
      )}

      {/* Tool-use chips with collapsible input */}
      {toolUses.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mt-2.5 max-[720px]:mt-3 pointer-coarse:mt-3">
          {toolUses.map((b) => (
            <ToolUseChip key={b.id} block={b} />
          ))}
        </div>
      )}

      {webLine && <p data-web-search="" className="mt-2.5 text-[12px] leading-5 [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>{webLine}</p>}

      {/* Citations footer */}
      {hasCitations && (
        <div className="mt-2.5" aria-label="Sources">
          <div className="deft-label mb-1">Sources</div>
          <div className="flex flex-wrap gap-1.5">
            {(showAllCitations ? citationSources : citationSources.slice(0, 5)).map((c) => {
              const href = c.href;
              const label = c.title.length > 40 ? c.title.slice(0, 40) + '...' : c.title;
              const className = "deft-chip max-w-full";
              const key = `${c.id}:${href ?? ''}`;
              if (c.host && href) {
                return <a key={key} href={href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" title={`${c.title} (${c.host})`}
                  aria-label={`${c.title}, ${c.host}, opens in a new tab`} className={className}>
                  <span className="min-w-0 max-[720px]:truncate pointer-coarse:truncate">{label}</span>
                  <ExternalLink size={12} strokeWidth={1.7} aria-hidden className="shrink-0" />
                </a>;
              }
              // A finger's pill is one line: the title is cut at its end by the box, which leaves the tap area whole.
              return href
                ? <a key={key} href={href} title={c.title} aria-label={label === c.title ? undefined : c.title} className={className}><span className="min-w-0 max-[720px]:truncate pointer-coarse:truncate">{label}</span></a>
                : <span key={key} title={c.title} className={className}>{label}</span>;
            })}
            {citationSources.length > 5 && (
              <button type="button" onClick={() => setShowAllCitations(value => !value)} aria-expanded={showAllCitations}
                className="deft-btn deft-btn-ghost deft-btn-sm deft-slim">
                {showAllCitations ? 'Show fewer sources' : `+${citationSources.length - 5} more`}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Model + tokens detail expander */}
      {showTokensFooter && (
        <div className="deft-num mt-1 text-[11px]" style={{ color: 'var(--outline)' }}>
          {model && model.replace('claude-', '').replace(/-\d+$/, '')}
          {model && (tokens_in != null || tokens_out != null) && ' · '}
          {(tokens_in != null || tokens_out != null) && `${(tokens_in ?? 0) + (tokens_out ?? 0)} tokens`}
        </div>
      )}
    </div>
  );
}

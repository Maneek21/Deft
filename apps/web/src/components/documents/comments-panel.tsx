'use client';

// The Comments tab (S6) over S1's /api/documents/:id/comments: the
// document's threads, Open or Resolved, each with its quoted text, replies,
// and Resolve or Reopen. Everyone who can open the document reads them;
// commenting, replying, resolving and reopening are offered from comment
// access up, and deleting to a thread's author and to full access. The
// server stays the authority on every one of them: a refusal is shown as it
// says.
// - A new thread starts in the editor: selecting text and pressing Comment
//   makes a draft (its block and anchor, lib/comment-anchors.ts), which this
//   panel finishes with the text typed.
// - Choosing a thread highlights its text in the document; clicking
//   highlighted text opens its thread here.
// - The list is read again every few seconds, so two people commenting see
//   each other's comments without a reload.
// - 6b final review: typing @ in a comment or a reply offers the people chat's
//   @ list offers this viewer (MentionAutocomplete over GET /api/members, which
//   the people rule filters), and a person picked is posted as their native
//   mention (I2). Bodies show mentions through the authorised chip
//   (comment-body.tsx, I3). A thread the page asks for (a ?comment= link, or
//   its highlight clicked) is shown: under the filter it is in, scrolled into
//   view (I4).
// - Browser re-check F5: the @ list opens where it fits (placement="auto"),
//   below the composer or above it, inside the visible sheet, so a reply box
//   at the bottom of the phone sheet keeps its list on screen.
// - Ctrl or ⌘ with Enter sends what is typed (sendsComment, 170). Enter adds a line, as before.

import { useCallback, useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import useSWR from 'swr';
import { api } from '@/lib/api';
import { agentAccessNotice } from '@/lib/agent-access';
import { isComposingKey } from '@/lib/composing-key';
import { formatDateTime, formatRelative } from '@/lib/time';
import {
  commentBodyFromText, commentByline, commentsEmptyText, editCommentDraft, isSheetCommentDraft, isSheetRangeAnchor, MAX_COMMENT_CHARS, pickCommentMention,
  sheetCommentOrphanLabel, type AgentThatCannotOpen, type CommentBodyJson, type CommentComposerDraft, type CommentDraft, type CommentPerson, type CommentThread,
} from '@/lib/document-comments';
import { mentionLookupAtCursor, type MentionSelection } from '@/lib/mention-suggestions';
import { AIBadge } from '@/components/ai-badge';
import { Callout } from '@/components/controls/callout';
import { MentionAutocomplete } from '@/components/mention-autocomplete';
import { CommentBody } from './comment-body';
import { canEditRole, type DocRole } from './document-header';
import { documentCommentsKey, fetchScopedJson, sendWrite, type Refusal, type SessionScope } from './document-keys';

/** How often the list is read again while it is shown (two people commenting). */
export const COMMENTS_REFRESH_MS = 10_000;

/** The document's threads, open and resolved, shared by the panel and the editor's highlights. */
export function useDocumentComments(scope: SessionScope, documentId: string, enabled: boolean) {
  return useSWR<CommentThread[]>(enabled ? documentCommentsKey(scope, documentId) : null, fetchScopedJson, {
    refreshInterval: COMMENTS_REFRESH_MS, revalidateOnFocus: true, shouldRetryOnError: false,
  });
}

/** Comment access and up may comment (the server checks again). */
export const canCommentRole = (role: DocRole | null | undefined) => role === 'comment' || role === 'edit' || role === 'full';

/** What a refused comment write says. */
export function commentRefusalText(refusal: Refusal): string {
  if (refusal.code === 'BLOCK_NOT_FOUND') return 'That text is no longer in the document.';
  if (refusal.code === 'CELL_NOT_FOUND') return 'That cell or range is no longer in the spreadsheet.';
  if (refusal.code === 'COMMENT_RANGE_TOO_LARGE') return 'A comment can span at most 500 rows.';
  if (refusal.code === 'COMMENT_NOT_FOUND') return 'That comment is no longer available.';
  if (refusal.status === 403 && refusal.code === 'NOT_AUTHOR') return 'Only the person who wrote it can change it.';
  if (refusal.status === 403) return 'You need comment access to do that.';
  return refusal.message;
}

function Byline({ who, at }: { who: { author: CommentPerson; agent: CommentPerson }; at: string }) {
  const byline = commentByline(who);
  return (
    <p className="flex min-w-0 flex-wrap items-center gap-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
      <span className="font-medium" style={{ color: 'var(--on-surface)' }}>{byline.text}</span>
      {byline.agent && <AIBadge />}
      <span title={formatDateTime(at)}>{`· ${formatRelative(at)}`}</span>
    </p>
  );
}

/** The @ being typed: what follows it, and where it is in the text. */
type MentionQuery = { query: string; from: number; to: number };

/** People picked from the @ list (I2), not the special @here and @all, which mean nothing on a comment. */
const pickedPerson = (selection: MentionSelection): { id: string; name: string } | null =>
  selection.type === 'person' && selection.id !== 'here' && selection.id !== 'all' ? { id: selection.id, name: selection.name } : null;

const EMPTY_DRAFT: CommentComposerDraft = { text: '', mentions: [] };

type SendKey = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'repeat'> & { nativeEvent: { isComposing: boolean; keyCode: number } };

/**
 * Whether this key sends the comment (170): Ctrl or ⌘ with Enter, once per press, with something typed. Not while
 * another write runs, while the @ list has a name to pick (Enter picks it), or while an input method is composing.
 */
export function sendsComment(event: SendKey, now: { text: string; busy: boolean; picking: boolean }): boolean {
  if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.repeat) return false;
  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return false;
  return !now.busy && !now.picking && now.text.trim().length > 0;
}

function Composer({ label, submitLabel, busy, onSubmit, onCancel, autoFocus }: {
  label: string; submitLabel: string; busy: boolean; onSubmit: (body: CommentBodyJson) => Promise<boolean>; onCancel?: () => void; autoFocus?: boolean;
}) {
  // The text and the people picked from the @ list, each bound to its own "@{name}" in the text, which is posted
  // as their mention (N1: two people of one name keep their own picks however the text is edited).
  const [draft, setDraft] = useState<CommentComposerDraft>(EMPTY_DRAFT);
  const text = draft.text;
  const [mention, setMention] = useState<MentionQuery | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  // Where the caret goes once a picked name is in the text.
  const caret = useRef<number | null>(null);
  useEffect(() => {
    const at = caret.current;
    if (at === null || !field.current) return;
    caret.current = null;
    field.current.focus();
    field.current.setSelectionRange(at, at);
  }, [text]);
  const change = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const value = event.target.value;
    const caretAt = event.target.selectionStart;
    setDraft((current) => editCommentDraft(current, value, caretAt));
    const end = event.target.selectionStart;
    const typed = mentionLookupAtCursor(value.slice(0, end));
    setMention(typed ? { query: typed.query, from: end - typed.length, to: end } : null);
  };
  /** The list of this @ stays closed; the next @ opens its own. */
  const closeFor = (at: MentionQuery) => setDraft((current) => ({ ...current, closedAt: at.from }));
  const pick = (selection: MentionSelection) => {
    const person = pickedPerson(selection);
    const at = mention;
    setMention(null);
    if (!person || !at) return;
    caret.current = at.from + person.name.length + 2;
    setDraft((current) => pickCommentMention(current, at, person));
    closeFor(at);
  };
  // How many names the @ list offers now.
  const options = useRef(0);
  const countOptions = useCallback((count: number) => { options.current = count; }, []);
  // Two presses before the next render send once. What didn't go out stays in the field.
  const sending = useRef(false);
  const send = async () => {
    if (!text.trim() || busy || sending.current) return;
    sending.current = true;
    setMention(null);
    try {
      if (await onSubmit(commentBodyFromText(draft.text, draft.mentions))) setDraft(EMPTY_DRAFT);
    } finally {
      sending.current = false;
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape' && mention && !isComposingKey(event)) closeFor(mention);
    if (!sendsComment(event, { text, busy: busy || sending.current, picking: mention !== null && options.current > 0 })) return;
    event.preventDefault();
    void send();
  };
  return (
    <form onSubmit={(event) => { event.preventDefault(); void send(); }} className="flex min-w-0 flex-col gap-2">
      <div className="relative flex min-w-0 flex-col">
        <textarea
          ref={field}
          value={text}
          onChange={change}
          onKeyDown={onKeyDown}
          aria-label={label}
          aria-keyshortcuts="Control+Enter Meta+Enter"
          placeholder={label}
          maxLength={MAX_COMMENT_CHARS}
          rows={2}
          autoFocus={autoFocus}
          className="deft-input resize-y"
        />
        {mention && mention.from !== draft.closedAt && (
          <MentionAutocomplete query={mention.query} onSelect={pick} onClose={() => setMention(null)} onOptionCountChange={countOptions} peopleOnly placement="auto" />
        )}
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        {onCancel && <button type="button" disabled={busy} onClick={onCancel} className="deft-btn deft-btn-sm deft-btn-ghost">Cancel</button>}
        <button type="submit" disabled={busy || !text.trim()} aria-busy={busy || undefined} title="Ctrl or ⌘ with Enter" className="deft-btn deft-btn-sm deft-btn-primary">{submitLabel}</button>
      </div>
    </form>
  );
}

function Quote({ text }: { text: string }) {
  return (
    // The tint of a comment's highlight in the document, as a soft panel; never a bar on one edge (170).
    <p className="line-clamp-2 break-words rounded-[var(--radius-md)] px-3 py-2 text-[12px] italic" style={{ background: 'var(--warning-subtle)', color: 'var(--on-surface-variant)' }} title={text}>
      {text}
    </p>
  );
}

function Thread({ thread, active, canComment, canDelete, canShare, busy, onActivate, onReply, onResolve, onDelete, onShare }: {
  thread: CommentThread; active: boolean; canComment: boolean; canDelete: boolean; canShare: boolean; busy: boolean;
  onActivate: () => void; onReply: (body: CommentBodyJson) => Promise<boolean>; onResolve: (resolved: boolean) => void; onDelete: () => void;
  onShare: (agent: AgentThatCannotOpen) => void;
}) {
  const [replying, setReplying] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const sheetAnchor = isSheetRangeAnchor(thread.anchor) ? thread.anchor : null;
  const quote = thread.anchor && !isSheetRangeAnchor(thread.anchor) ? thread.anchor.quote?.trim() : undefined;
  const targetLabel = sheetAnchor ? sheetAnchor.label : quote;
  const button = 'deft-btn deft-btn-sm deft-btn-ghost px-2 text-[12px]';
  const act = `${button} text-[var(--primary)]`;
  return (
    <li data-comment-thread={thread.id} aria-current={active || undefined}
      className={`flex min-w-0 flex-col gap-1.5 rounded-md border p-3 transition-colors ${active ? 'border-[var(--primary-container)] bg-[var(--bg-active)]' : 'border-[var(--ghost-border)] bg-[var(--surface-container)]'}`}>
      {/* Choosing the thread shows its text or cell range in the document. */}
      <button type="button" onClick={onActivate} aria-label={`Show in the document${targetLabel ? `: ${targetLabel}` : ''}`}
        className={`flex min-w-0 flex-col justify-center gap-1 rounded-md text-left ${targetLabel || thread.orphaned ? 'deft-control' : ''}`}>
        {sheetAnchor && !thread.orphaned && (
          <span className="deft-chip deft-key w-fit">
            {sheetAnchor.label}
          </span>
        )}
        {quote && <Quote text={quote} />}
        {thread.orphaned && (
          <span className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
            {sheetAnchor ? sheetCommentOrphanLabel(sheetAnchor) : 'The text this was on was removed.'}
          </span>
        )}
      </button>
      <Byline who={thread} at={thread.created_at} />
      <CommentBody id={thread.id} body={thread.body_json} className="min-w-0 whitespace-pre-wrap break-words text-[13px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }} />
      {thread.replies.length > 0 && (
        <ol aria-label="Replies" className="ml-2 flex min-w-0 flex-col gap-2 border-l border-[var(--ghost-border)] pl-3">
          {thread.replies.map((reply) => (
            <li key={reply.id} className="flex min-w-0 flex-col gap-0.5">
              <Byline who={reply} at={reply.created_at} />
              <CommentBody id={reply.id} body={reply.body_json} className="min-w-0 whitespace-pre-wrap break-words text-[13px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }} />
            </li>
          ))}
        </ol>
      )}
      {(thread.agents_cannot_open ?? []).map((agent) => (
        <Callout key={agent.user_id} tone="warn">
          <span className="block break-words">{agent.message}</span>
          {canShare ? (
            <button type="button" disabled={busy} onClick={() => onShare(agent)} className="deft-btn deft-btn-sm deft-btn-secondary mt-2 max-w-full whitespace-normal">
              Share with {agent.name} (can comment)
            </button>
          ) : (
            <span className="mt-1 block">Someone who can edit this document can share it.</span>
          )}
        </Callout>
      ))}
      {thread.resolved_at && (
        <p className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }} title={formatDateTime(thread.resolved_at)}>
          {`Resolved ${formatRelative(thread.resolved_at)}${thread.resolved_by ? ` by ${thread.resolved_by.name}` : ''}`}
        </p>
      )}
      {(canComment || canDelete) && (
        <div className="flex flex-wrap gap-1">
          {canComment && !thread.resolved_at && !replying && (
            <button type="button" disabled={busy} onClick={() => setReplying(true)} className={act}>Reply</button>
          )}
          {canComment && (
            <button type="button" disabled={busy} onClick={() => onResolve(!thread.resolved_at)} className={act}>
              {thread.resolved_at ? 'Reopen' : 'Resolve'}
            </button>
          )}
          {canDelete && !confirmingDelete && (
            <button type="button" disabled={busy} onClick={() => setConfirmingDelete(true)} className={button}>Delete</button>
          )}
          {canDelete && confirmingDelete && (
            <span className="inline-flex flex-wrap items-center gap-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
              Delete this thread?
              <button type="button" disabled={busy} onClick={onDelete} className="deft-btn deft-btn-sm deft-btn-danger px-2.5 text-[12px]">Delete</button>
              <button type="button" disabled={busy} onClick={() => setConfirmingDelete(false)} className={button}>Cancel</button>
            </span>
          )}
        </div>
      )}
      {replying && canComment && (
        <Composer label="Reply" submitLabel="Reply" busy={busy} autoFocus onCancel={() => setReplying(false)}
          onSubmit={async (body) => {
            const done = await onReply(body);
            if (done) setReplying(false);
            return done;
          }} />
      )}
    </li>
  );
}

type Filter = 'open' | 'resolved';

export function CommentsPanel({ documentId, scope, role, selfId, draft, onDraftDone, activeId, onActivate }: {
  documentId: string;
  scope: SessionScope;
  role: DocRole;
  /** The signed-in person, for "Delete" on their own threads. */
  selfId: string | null;
  /** A new thread on the selection, waiting for its text (from the editor's Comment button). */
  draft: CommentDraft | null;
  onDraftDone: () => void;
  /** The thread highlighted in the document. */
  activeId: string | null;
  onActivate: (commentId: string | null) => void;
}) {
  const comments = useDocumentComments(scope, documentId, true);
  const [filter, setFilter] = useState<Filter>('open');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  /** The agent the document was just shared with, by name. */
  const [shared, setShared] = useState<string | null>(null);
  const canComment = canCommentRole(role);
  const base = `/api/documents/${encodeURIComponent(documentId)}/comments`;
  const threads = Array.isArray(comments.data) ? comments.data : [];
  const open = threads.filter((thread) => !thread.resolved_at);
  const resolved = threads.filter((thread) => thread.resolved_at);
  const shown = filter === 'open' ? open : resolved;
  // What a thread says about an agent itself is not said above the list too.
  const noteShown = open.flatMap((thread) => thread.agents_cannot_open ?? []).reduce((text, agent) => text.replace(agent.message, ''), note ?? '').trim();
  // No number until the list is read: a list that failed to load never says none (170).
  const counted = (label: string, count: number) => (comments.data ? `${label} (${count})` : label);

  // I4: the thread the page asks for (a ?comment= link, or its highlight clicked) is shown once it is loaded: the
  // filter it is under, then scrolled into view. Once per thread asked for, so the reader can change the filter after.
  // A thread that isn't in the list (gone, or never the reader's to see) reveals nothing and says nothing.
  const root = useRef<HTMLDivElement>(null);
  const revealed = useRef<string | null>(null);
  const target = activeId ? threads.find((thread) => thread.id === activeId) ?? null : null;
  const targetFilter: Filter | null = target ? (target.resolved_at ? 'resolved' : 'open') : null;
  useEffect(() => {
    if (!activeId) {
      revealed.current = null;
      return;
    }
    if (!targetFilter || revealed.current === activeId) return;
    if (filter !== targetFilter) {
      setFilter(targetFilter);
      return;
    }
    revealed.current = activeId;
    const item = [...(root.current?.querySelectorAll<HTMLElement>('[data-comment-thread]') ?? [])]
      .find((element) => element.dataset.commentThread === activeId);
    item?.scrollIntoView({ block: 'nearest' });
  }, [activeId, targetFilter, filter]);

  const write = async (request: () => Promise<Response>, fallback: string): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setNote(null);
    setShared(null);
    const outcome = await sendWrite(request, fallback);
    setBusy(false);
    if (!outcome.ok) {
      setNote(commentRefusalText(outcome.refusal));
      return false;
    }
    setNote(agentAccessNotice(outcome.body));
    void comments.mutate();
    return true;
  };

  const shareWith = async (agent: AgentThatCannotOpen) => {
    const done = await write(() => api.post(`/api/documents/${encodeURIComponent(documentId)}/shares`,
      { principal_type: 'user', principal_id: agent.user_id, role: 'comment', include_subpages: false }), 'Could not share the document');
    if (done) setShared(agent.name);
  };

  const startThread = async (body: CommentBodyJson) => {
    if (!draft) return false;
    const done = await write(() => api.post(base, { block_id: draft.block_id, anchor: draft.anchor, body_json: body }),
      'Could not add the comment');
    if (done) {
      setFilter('open');
      onDraftDone();
    }
    return done;
  };

  return (
    <div ref={root} className="flex min-w-0 flex-col gap-3 p-3">
      {draft && canComment && (
        <section aria-label="New comment" className="flex min-w-0 flex-col gap-2 rounded-md border border-[var(--ghost-border)] bg-[var(--surface-container)] p-3">
          {isSheetCommentDraft(draft) ? (
            <span className="deft-chip deft-key w-fit">
              {draft.label}
            </span>
          ) : (
            draft.anchor.quote.trim() && <Quote text={draft.anchor.quote.trim()} />
          )}
          <Composer label="Add a comment" submitLabel="Comment" busy={busy} autoFocus onSubmit={startThread} onCancel={onDraftDone} />
        </section>
      )}
      {shared && <Callout tone="info" onClose={() => setShared(null)}>{shared} can open and comment on this document now. Ask it again.</Callout>}
      {noteShown && <p role="alert" className="text-[12px]" style={{ color: 'var(--error)' }}>{noteShown}</p>}
      <div role="group" aria-label="Show comments" className="flex min-w-0 flex-wrap gap-1.5">
        {(['open', 'resolved'] as const).map((value) => (
          <button key={value} type="button" aria-pressed={filter === value} data-active={filter === value} onClick={() => setFilter(value)} className="deft-pill">
            {counted(value === 'open' ? 'Open' : 'Resolved', value === 'open' ? open.length : resolved.length)}
          </button>
        ))}
      </div>
      {comments.error && !comments.data ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Could not load the comments.</p>
          <button type="button" onClick={() => { void comments.mutate(); }} className="deft-btn deft-btn-sm deft-btn-secondary">Try again</button>
        </div>
      ) : !comments.data ? (
        <div aria-busy="true" className="flex flex-col gap-2">
          {[0, 1].map((index) => <div key={index} aria-hidden className="skeleton h-16 w-full" />)}
        </div>
      ) : shown.length === 0 ? (
        <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
          {commentsEmptyText(filter, resolved.length, canComment)}
        </p>
      ) : (
        <ol aria-label={filter === 'open' ? 'Open comments' : 'Resolved comments'} className="flex min-w-0 flex-col gap-2">
          {shown.map((thread) => (
            <Thread
              key={thread.id}
              thread={thread}
              active={activeId === thread.id}
              canComment={canComment}
              canDelete={canComment && (role === 'full' || (!!selfId && thread.author?.id === selfId))}
              canShare={canEditRole(role)}
              busy={busy}
              onShare={(agent) => { void shareWith(agent); }}
              onActivate={() => onActivate(activeId === thread.id ? null : thread.id)}
              onReply={(body) => write(() => api.post(`${base}/${encodeURIComponent(thread.id)}/replies`, { body_json: body }), 'Could not add the reply')}
              onResolve={(next) => { void write(() => api.patch(`${base}/${encodeURIComponent(thread.id)}`, { resolved: next }), next ? 'Could not resolve the comment' : 'Could not reopen the comment'); }}
              onDelete={() => { void write(() => api.delete(`${base}/${encodeURIComponent(thread.id)}`), 'Could not delete the comment'); }}
            />
          ))}
        </ol>
      )}
    </div>
  );
}

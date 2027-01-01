'use client';

// The document page, /d/<id> (spec 5.3 and 5.4; plan Task F12).
//
// Reads GET /api/documents/:id (F5's redacted projection: hidden folders and
// parent pages are null, hidden ancestors are one "Shared with you"), cached
// under the signed-in session (document-keys.ts), and re-read when
// `document:updated` names it.
//
// Live editing (lib/collab-provider.ts): while the API says `live`, the page
// opens one provider for the document and shows the live editor once it has
// synced. Editing needs edit on the document, a read-write connection (the
// server makes view and comment read-only) and a connection that is live or
// merely offline (changes made offline sync on reconnect). Otherwise:
// - live editing off (`live: false`, or 4503), busy (4429), crowded (4430),
//   or a paused workspace (4503 `paused`): the stored JSON, read-only, with no
//   toolbar, read again every 15 s (busy or crowded with changes that wait to
//   be saved: the live text, read-only);
// - too large (4413/1009): this Y.Doc is thrown away and the document opens
//   again from the server, with "This document is too large. Split it into
//   sub-pages.";
// - no access (4403/4404 on the live connection, or 403/404 from either the
//   document's read or the read-only copy's): "You don't have access to this
//   document" (DOCS-UI U13, NoAccessState: Request access (B3) and "Go to
//   Drives", naming no one), the live connection closes, the cached copies are dropped and
//   nothing of the document stays on screen (rule C4).
// - loading: a skeleton title and three lines; another failure to read it:
//   "Couldn't load this document" with "Try again" (DOCS-UI U13).
// The title can be edited only by an editor while the page isn't read-only.
//
// Header: breadcrumb, presence, History and Share (edit and up), ⋯ (copy
// link; move and delete for editors). Presence and carets name people by user
// id through the members list (the people rule), else "A collaborator"
// (lib/collab-people.ts). The right panel's History tab is the version list
// (edit and up); on a phone the panel is a bottom sheet. A guest of the
// workspace (the signed-in user's role, from useAuth) has no History at any
// role: a guest sees only the current document (G2, the owner's ruling of
// 4 Dec 2026; the API refuses them too). The editors load through
// next/dynamic (document-lazy.tsx). The "Edited" line under the title is
// live: the live editor reports an agent's edit (onAgentEdit) and the page
// reads the document again (O5, DOCS-UI U13).
//
// Agents' suggested edits (M9; M6's routes): above the title, the person who
// asked sees "{agent} has {N} suggested changes for you" with "Review
// changes" (suggestion-banner.tsx); everyone else sees only that one is
// pending. "Review changes", or /d/<id>?review=<sid>, opens the review
// (suggestion-review.tsx, DOCS-UI U6): a 380 px column in the right panel's
// place on a desktop, a bar fixed to the bottom on a phone. The page holds
// the review's selection and active change, so the live editor draws the
// same changes in place (lib/editor/suggestion-preview.ts); a read-only page
// draws nothing. Agent-edit highlights are the editor's
// (lib/editor/agent-highlights.ts).
// S6: the Comments tab (comments-panel.tsx) and the editor share the
// document's threads; open ones are highlighted in the text, and a Comment
// button by selected text starts one (comment access and up). Hovering a
// block names who wrote it, from GET /:id/authors, which is read only for
// edit and up and never for a guest (S5 refuses both).

import { Component, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { useRouter } from 'next/navigation';
import useSWR, { useSWRConfig } from 'swr';
import { FileText } from 'lucide-react';
import type { Editor, JSONContent } from '@tiptap/core';
import type { SheetComputedV1, SheetSnapshotV1 } from '@deft/sheet-schema';
import { api } from '@/lib/api';
import { isComposingKey } from '@/lib/composing-key';
import { copyOrShow, dropCopyByHand } from '@/lib/copy-text';
import { useAuth } from '@/lib/auth-context';
import { getActiveSessionCacheScope } from '@/lib/session-cache';
import { usePageTitle } from '@/lib/use-page-title';
import { useIsPhone } from '@/hooks/use-is-phone';
import { getSocket } from '@/lib/socket';
import { atMostOnceEvery } from '@/lib/at-most-once-a-second';
import { documentTitleKeys, driveTreeKey, isNoAccess, markDriveDeleteLanding } from '@/lib/drive-actions';
import { LINKS_WORK_AGAIN } from '@/lib/drive-files';
import { READ_ONLY_RETRY_MS, READ_ONLY_STATUSES, type CollabStatus } from '@/lib/collab-provider';
import { dropDocumentSession, openDocumentSession, type DocumentSession as Session } from '@/lib/collab-session';
import { collaboratorName, namesWithDefty } from '@/lib/collab-people';
import { announceDocumentUpdated } from '@/lib/document-events';
import { liveContentOf } from '@/lib/document-live-content';
import type { DocumentUser } from '@/lib/editor/document-extensions';
import { DOCUMENT_COLUMN_CLASS } from '@/lib/editor/document-body-class';
import type { SuggestionPreviewModel } from '@/lib/editor/suggestion-preview';
import { AppDialog } from '@/components/overlay-primitives';
import { Callout } from '@/components/controls/callout';
import { EmptyState } from '@/components/empty-state';
import { NoAccessState } from './no-access-state';
import { canEditRole, canSeeHistory, DocumentHeader, templateSavedMessage, EditedLine, Presence, type BreadcrumbItem, type DocRole, type PresenceUser } from './document-header';
import { LazyDocumentEditor, LazyDocumentReadOnly, LazySheetEditor, LazySheetReadOnly } from './document-lazy';
import { DocumentRightPanel, type PanelTab } from './document-right-panel';
import { DocumentShareDialog } from './document-share-dialog';
import { DocumentMoveDialog } from './document-move-dialog';
import { DocumentSubpages } from './document-subpages';
import { SuggestionBanner } from './suggestion-banner';
import { SuggestionReviewBar, SuggestionReviewPanel, type SuggestionReviewProps } from './suggestion-review';
import { markerIndexOf, suggestionMaker, suggestionPreviewModel, type SuggestionList, type SuggestionReview } from '@/lib/suggestion-review';
import {
  documentAuthorsKey, documentCapabilitiesKey, documentContentKey, documentKey, documentKnowledgeKey, documentMentionedInKey, documentSheetKey,
  documentSuggestionsKey, driveTreeListKey, fetchScopedJson, membersKey, sendWrite,
} from './document-keys';
import { MentionedInPill } from './mentioned-in-pill';
import { DocumentKnowledgeDot } from '../knowledge-dot';
import type { DocumentKnowledgePage } from '@/lib/knowledge-dot';
import type { MentionedIn } from './mentions-panel';
import { downloadDocumentExport, printCurrentDocument, type DocumentExportFormat } from '@/lib/document-export';
import { documentSlides, type Slide } from '@/lib/document-slides';
import { DocumentPresentation } from './document-presentation';
import { canCommentRole, useDocumentComments } from './comments-panel';
import { commentHighlights, type CommentDraft } from '@/lib/document-comments';
import type { BlockAuthor } from '@/lib/document-authorship';

/** How often the dot by a document's title reads its Knowledge pages again while the page is shown. */
const DOCUMENT_KNOWLEDGE_REFRESH_MS = 60_000;

export type DocumentView = {
  id: string;
  kind?: 'document' | 'spreadsheet';
  title: string;
  icon: string | null;
  drive: { id: string; name: string | null; kind: string | null };
  folder_id: string | null;
  parent_document_id: string | null;
  breadcrumb: BreadcrumbItem[];
  role: DocRole;
  last_edited_by: string | null;
  last_edited_at: string | null;
  is_template: boolean;
  live: boolean;
  /** A spreadsheet's: the workspace's zone. */
  time_zone?: string;
  content_json?: JSONContent | null;
  sheet?: {
    snapshot: SheetSnapshotV1;
    computed: SheetComputedV1;
    row_count: number;
    col_count: number;
    populated_cell_count: number;
  };
};

/** Caret colours (#RRGGBB, which CollaborationCaret requires). */
const CARET_COLORS = ['#2563eb', '#db2777', '#059669', '#d97706', '#7c3aed', '#0891b2', '#dc2626', '#4f46e5'];

/** One person's caret colour, the same in every tab and on every device. */
export function caretColor(userId: string): string {
  let hash = 0;
  for (const char of userId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return CARET_COLORS[hash % CARET_COLORS.length]!;
}

/** What the page says about the live connection, if anything. */
export function collabNotice(status: CollabStatus, everLive: boolean, editable: boolean, keepsUnsaved = false): string | null {
  if (keepsUnsaved) {
    return `${status === 'crowded' ? 'Too many people have this document open' : 'Live editing is full'} right now: keep this tab open until your latest changes are saved.`;
  }
  switch (status) {
    case 'busy': return 'Busy, try again. Live editing is full right now, so this is a read-only copy. It tries again every 15 seconds.';
    case 'crowded': return 'Busy, try again. Too many people have this document open, so this is a read-only copy for now.';
    case 'live_off': return 'Live editing is off. This is a read-only copy.';
    case 'read_only': return 'This workspace is paused.';
    case 'offline':
      if (!everLive) return 'Can’t connect right now. This is a read-only copy; trying again.';
      return editable ? 'You’re offline. Keep this tab open until you reconnect, or your latest changes will be lost.' : 'You’re offline.';
    case 'connecting': return everLive ? 'Reconnecting…' : null;
    default: return null;
  }
}

type Collab = { session: Session; status: CollabStatus; everLive: boolean; readOnlyScope: boolean; unsaved: boolean };

/**
 * One live connection for the document while `documentId` is set. A too-large
 * refusal throws the Y.Doc away and opens a fresh one from the server. With a
 * change the server hasn't confirmed, the connection outlives the page (lib/collab-session.ts).
 */
function useCollab(scope: string | null, documentId: string | null, paused: boolean, onStatus: (status: CollabStatus) => void) {
  const [collab, setCollab] = useState<Collab | null>(null);
  const [generation, setGeneration] = useState(0);
  const [tooLarge, setTooLarge] = useState(false);
  const onStatusRef = useRef(onStatus);
  useEffect(() => { onStatusRef.current = onStatus; });

  // Refused as paused, and as far as this page knows the workspace is open: connect again, or start afresh when the last
  // changes were refused. A pause it has yet to hear of refuses again, and is asked about then (reportPausedRefusal).
  const refused = collab?.status === 'read_only' ? collab.session : null;
  useEffect(() => {
    if (paused || !refused) return;
    const timer = setTimeout(() => {
      if (refused.reopen()) return;
      setCollab(null);
      setGeneration((value) => value + 1);
    }, READ_ONLY_RETRY_MS);
    return () => clearTimeout(timer);
  }, [paused, refused]);

  useEffect(() => {
    if (!documentId) return;
    let session: Session | null = null;
    session = openDocumentSession({
      scope,
      documentId,
      onStatus: (status) => {
        onStatusRef.current(status);
        if (status === 'too_large') {
          setTooLarge(true);
          setCollab(null);
          setGeneration((value) => value + 1);
          return;
        }
        setCollab((prev) => (prev && prev.session === session ? {
          ...prev,
          status,
          everLive: prev.everLive || status === 'live',
          readOnlyScope: prev.session.readOnlyScope,
          unsaved: prev.session.unsaved,
        } : prev));
      },
    });
    setCollab({ session, status: session.status, everLive: session.everLive, readOnlyScope: session.readOnlyScope, unsaved: session.unsaved });
    return () => {
      session?.release();
      setCollab(null);
    };
  }, [scope, documentId, generation]);

  return { collab, tooLarge, dismissTooLarge: () => setTooLarge(false) };
}

const COLOR = /^#[0-9a-fA-F]{6}$/;
const NEUTRAL = '#6b7280';

type Present = { id: string; color: string };

/**
 * Everyone else with the document open, one entry per person, from awareness:
 * the user id the server set and a colour. Names come later, from the members
 * list. The viewer's own other tabs are left out.
 */
function usePresence(session: Session | null, selfId: string | null): Present[] {
  // Kept with the session it was read from, so a closed session's people never show.
  const [seenIn, setSeenIn] = useState<{ session: Session; people: Present[] } | null>(null);
  useEffect(() => {
    const awareness = session?.provider.awareness;
    if (!session || !awareness) return;
    const read = () => {
      const seen = new Map<string, Present>();
      awareness.getStates().forEach((state, clientId) => {
        if (clientId === awareness.clientID) return;
        const user = (state as { user?: { id?: unknown; color?: unknown } }).user;
        if (!user || typeof user.id !== 'string' || !user.id || user.id === selfId) return;
        if (!seen.has(user.id)) seen.set(user.id, { id: user.id, color: typeof user.color === 'string' && COLOR.test(user.color) ? user.color : NEUTRAL });
      });
      setSeenIn({ session, people: [...seen.values()] });
    };
    read();
    awareness.on('change', read);
    return () => awareness.off('change', read);
  }, [session, selfId]);
  return seenIn && seenIn.session === session ? seenIn.people : NO_PRESENT;
}

const NO_PRESENT: Present[] = [];

/** A title is one line: pasted line breaks become spaces. */
const oneLine = (value: string) => value.replace(/\s*[\r\n]+\s*/g, ' ');

/** On paper a title keeps the bold face of the text, at the sizes paper has had. */
const PAPER_TITLE = 'print:text-[1.75rem]! print:leading-tight! print:font-bold! print:[font-family:inherit]! md:print:text-[2rem]!';
/** On paper the whole document is set in Inter, as before the app's own face changed. */
const PAPER_FACE = "print:[--font-sans:'Inter',-apple-system,BlinkMacSystemFont,sans-serif] print:[font-family:var(--font-sans)] print:[&_table]:[font-variant-numeric:normal]!";

/**
 * The document's title. Polish2 P2: a long unbroken title wraps (overflow-wrap: anywhere) rather than being clipped
 * mid-glyph, so the editable field is a one-line-at-a-time textarea that grows with its text (Enter saves, as before).
 * Its size and face are `deft-doc-title`'s, on a phone too, where globals.css sets every field to 16 px (iOS zoom).
 */
function TitleField({ documentId, title, editable, syncValue, isTouched, onSave, onDraftChange, onEnter }: {
  documentId: string; title: string; editable: boolean;
  syncValue?: { value: string } | null;
  /** Something was typed or saved after `syncValue` was decided: the field keeps it. */
  isTouched?: () => boolean;
  onSave: (next: string) => void;
  onDraftChange?: (next: string) => void;
  /** Enter: on to the text, which saves the title as it loses the cursor. False when the text can't take it. */
  onEnter?: () => boolean;
}) {
  const className = `deft-doc-title block w-full min-w-0 bg-transparent outline-none [overflow-wrap:anywhere] ${PAPER_TITLE}`;
  const field = useRef<HTMLTextAreaElement>(null);
  /** The field's height follows its wrapped text. */
  const fit = useCallback(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${element.scrollHeight}px`;
  }, []);
  useEffect(() => {
    const element = field.current;
    if (!editable || !element) return;
    fit();
    // The column's width, which a side panel changes as well as the window. The height is ours, so it is not read here.
    let width = element.clientWidth;
    const column = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      if (element.clientWidth === width) return;
      width = element.clientWidth;
      fit();
    });
    column?.observe(element);
    window.addEventListener('resize', fit);
    // The title's own face can arrive after the first measure, and its lines then break elsewhere.
    document.fonts?.addEventListener('loadingdone', fit);
    return () => {
      column?.disconnect();
      window.removeEventListener('resize', fit);
      document.fonts?.removeEventListener('loadingdone', fit);
    };
  }, [editable, title, fit]);
  useEffect(() => {
    const element = field.current;
    if (!editable || !element || !syncValue || isTouched?.()) return;
    if (element.value !== syncValue.value) {
      element.value = syncValue.value;
      fit();
    }
  }, [editable, syncValue, isTouched, fit]);
  if (!editable) return <h1 className={className} style={{ color: 'var(--on-surface)' }}>{title.trim() || 'Untitled'}</h1>;
  return (
    <>
      <textarea
        ref={field}
        key={documentId}
        defaultValue={title}
        rows={1}
        placeholder="Untitled"
        aria-label="Document title"
        maxLength={500}
        onInput={(event) => {
          const element = event.currentTarget;
          if (/[\r\n]/.test(element.value)) element.value = oneLine(element.value);
          onDraftChange?.(element.value);
          fit();
        }}
        onBlur={(event) => onSave(oneLine(event.target.value).trim())}
        onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
          if (event.key !== 'Enter' || isComposingKey(event)) return;
          event.preventDefault();
          // Straight from field to field: on a phone the keyboard stays.
          if (!onEnter?.()) event.currentTarget.blur();
        }}
        // The shared touch floor (DOCS-UI verify V20): 44 px tall on touch and below 720 px.
        className={`deft-control resize-none overflow-hidden print:hidden ${className}`}
        style={{ color: 'var(--on-surface)' }}
      />
      <h1 className={`hidden print:block ${className}`} style={{ color: 'var(--on-surface)' }}>{title.trim() || 'Untitled'}</h1>
    </>
  );
}

/** A page notice, in the Callout look (DOCS-UI U6): warn for problems, info for the rest (a settled suggestion too). */
function Banner({ text, tone, onClose }: { text: string; tone: 'info' | 'warn'; onClose?: () => void }) {
  return (
    <div className="mb-3 min-w-0">
      <Callout tone={tone} urgent={tone === 'warn'} onClose={onClose}><span className="break-words">{text}</span></Callout>
    </div>
  );
}

/**
 * The document's text. When it can't be drawn, only it is missing: the page around it stays, with History, where an
 * earlier version can be brought back.
 */
class DocumentText extends Component<{ history: boolean; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="mb-3 min-w-0">
        <Callout tone="warn" urgent action={
          <button type="button" className="deft-btn deft-btn-sm deft-btn-secondary shrink-0" onClick={() => window.location.reload()}>Reload</button>
        }>
          The text of this document could not be shown. {this.props.history ? 'If reloading does not help, bring back an earlier version from History.'
            : 'If reloading does not help, ask somebody who can edit it to bring back an earlier version.'}
        </Callout>
      </div>
    );
  }
}

/** True once the page has scrolled past `element` (the title, 170), so the bar above shows it from there. */
function useScrolledPast(element: HTMLElement | null): boolean {
  const [past, setPast] = useState(false);
  useEffect(() => {
    if (!element || typeof IntersectionObserver === 'undefined') return;
    // The scrolling page clips it, which the observer counts as out of view.
    const observer = new IntersectionObserver((entries) => setPast(!entries[entries.length - 1]!.isIntersecting));
    observer.observe(element);
    return () => {
      observer.disconnect();
      setPast(false);
    };
  }, [element]);
  return past;
}

/** The lines a document's text will fill, while it loads. */
function BodySkeleton() {
  return (
    <div role="status" aria-busy="true" aria-label="Loading the document" className="flex flex-col gap-3">
      <div aria-hidden className="skeleton h-4 w-full" />
      <div aria-hidden className="skeleton h-4 w-11/12" />
      <div aria-hidden className="skeleton h-4 w-4/5" />
    </div>
  );
}

/** Loading (DOCS-UI U13, design 3.2): the shape of the page, its bar, title and first lines, not "Loading…". */
function PageSkeleton() {
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
      <div aria-hidden className="flex items-center border-b border-[var(--ghost-border)] px-4 pb-2.5 pt-1 md:px-6 md:pt-4">
        <div className="skeleton my-[5px] h-[22px] w-32 max-md:my-[11px]" />
      </div>
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        <div aria-busy="true" className={DOCUMENT_COLUMN_CLASS}>
          <div aria-hidden className="skeleton h-8 w-3/5" />
          <div aria-hidden className="skeleton mb-8 mt-4 h-[18px] w-44" />
          <BodySkeleton />
        </div>
      </div>
    </div>
  );
}

/** How long an activated change's marker pulses (design 3.8). */
const PULSE_MS = 1200;

const NO_IDS: ReadonlySet<string> = new Set();

/** Documents left while an update still waited to be read: read again as soon as they open. */
const updatesNotRead = new Set<string>();

type TitleWriteTarget = { scope: string; documentId: string; driveId: string };
type TitleWriteOutcome = { ok: true } | { ok: false; message: string };
type QueuedTitleWrite = {
  target: TitleWriteTarget;
  title: string;
  keepalive: boolean;
  seq: number;
  onSettled: (outcome: TitleWriteOutcome, isLatest: boolean) => void;
};
type TitleWriteLane = {
  seq: number;
  latestTitle: string;
  failure?: string;
  onReopenedFailure?: (message: string) => void;
  inFlight: boolean;
  queued: QueuedTitleWrite | null;
};

/** Serializes title PATCHes per (session scope, documentId) so a slower earlier write cannot overwrite a newer edit. */
const titleWriteLanes = new Map<string, TitleWriteLane>();

function runTitleWrite(laneKey: string, lane: TitleWriteLane, entry: QueuedTitleWrite): void {
  if (getActiveSessionCacheScope() !== entry.target.scope) {
    lane.inFlight = false;
    lane.queued = null;
    titleWriteLanes.delete(laneKey);
    return;
  }
  lane.inFlight = true;
  const encodedId = encodeURIComponent(entry.target.documentId);
  void sendWrite(
    () => api.patch(`/api/documents/${encodedId}`, { title: entry.title },
      entry.keepalive ? { keepalive: true } : { signal: AbortSignal.timeout(25_000) }),
    'Could not rename the document',
  ).then((outcome) => {
    const isLatest = lane.seq === entry.seq && lane.queued === null;
    const next = lane.queued;
    lane.queued = null;
    if (next) {
      runTitleWrite(laneKey, lane, next);
    } else {
      lane.inFlight = false;
      titleWriteLanes.delete(laneKey);
    }
    if (isLatest && !outcome.ok && getActiveSessionCacheScope() === entry.target.scope) {
      // The reopened page may have rendered but not yet registered its warning.
      lane.failure = outcome.refusal.message;
      lane.onReopenedFailure?.(lane.failure);
    }
    entry.onSettled(
      outcome.ok ? { ok: true } : { ok: false, message: outcome.refusal.message },
      isLatest,
    );
  });
}

function enqueueTitleWrite(
  target: TitleWriteTarget,
  title: string,
  options: { keepalive?: boolean } | undefined,
  onSettled: QueuedTitleWrite['onSettled'],
): void {
  if (!target.scope || getActiveSessionCacheScope() !== target.scope) return;
  const laneKey = `${target.scope}\u0000${target.documentId}`;
  let lane = titleWriteLanes.get(laneKey);
  if (!lane) {
    lane = { seq: 0, latestTitle: title, inFlight: false, queued: null };
    titleWriteLanes.set(laneKey, lane);
  } else {
    lane.latestTitle = title;
  }
  const seq = ++lane.seq;
  const entry: QueuedTitleWrite = { target, title, keepalive: Boolean(options?.keepalive), seq, onSettled };
  if (!lane.inFlight) {
    runTitleWrite(laneKey, lane, entry);
  } else if (entry.keepalive) {
    // Whole-page exit while another PATCH is in flight: dispatch keepalive immediately
    // since teardown may end the page before the earlier response settles.
    lane.queued = null;
    const encodedId = encodeURIComponent(target.documentId);
    void sendWrite(
      () => api.patch(`/api/documents/${encodedId}`, { title }, { keepalive: true }),
      'Could not rename the document',
    ).then((outcome) => {
      const currentLane = titleWriteLanes.get(laneKey);
      onSettled(
        outcome.ok ? { ok: true } : { ok: false, message: outcome.refusal.message },
        (!currentLane || currentLane === lane) && lane.seq === seq && lane.queued === null,
      );
    });
  } else {
    lane.queued = entry;
  }
}

/** How often the page reads the suggestion list again (an agent's suggestion sends no document event). */
const SUGGESTIONS_REFRESH_MS = 30_000;
/** How often who-wrote-what is read again (S6): it changes as the document is stored. */
const AUTHORS_REFRESH_MS = 30_000;

/** Who wrote what, with when it was asked for (this browser's clock), so a block changed after that is read again (VID-Q2). */
type AuthorsRead = { authors: Record<string, BlockAuthor>; readAt: number };

async function fetchAuthors(key: string): Promise<AuthorsRead> {
  const readAt = Date.now();
  const body = await fetchScopedJson<{ authors: Record<string, BlockAuthor> }>(key);
  return { authors: body.authors, readAt };
}

/**
 * The review's change ids in the order the live editor draws them (polish2 P1: suggestionDisplayOrder), read again
 * when the document changes. Null with no live editor or no review: the review keeps its own order. The preview
 * module is the editor's own lazy chunk, loaded by then, so the page doesn't pull the editor in.
 */
function useDisplayOrder(editor: Editor | null, model: SuggestionPreviewModel | null): string[] | null {
  const [order, setOrder] = useState<string[] | null>(null);
  useEffect(() => {
    if (!editor || !model) return;
    let cancelled = false;
    let read: (() => void) | null = null;
    void import('@/lib/editor/suggestion-preview').then(({ suggestionDisplayOrder }) => {
      if (cancelled || editor.isDestroyed) return;
      read = () => {
        if (editor.isDestroyed) return;
        const next = suggestionDisplayOrder(editor.state.doc, model);
        setOrder((previous) => (previous && previous.join('\u0000') === next.join('\u0000') ? previous : next));
      };
      read();
      editor.on('update', read);
    });
    return () => {
      cancelled = true;
      if (read) editor.off('update', read);
    };
  }, [editor, model]);
  return editor && model ? order : null;
}

export function DocumentPage({ documentId, reviewId = null, commentId = null, blockId = null }: {
  documentId: string;
  /** `?review=<suggestion id>`: open that suggestion's review (the approval card's "Review in document"). */
  reviewId?: string | null;
  /** `?comment=<thread id>`: open Comments on that thread (a comment notice's link; 6b final review I4). */
  commentId?: string | null;
  /** `?block=<block id>`: scroll to that block once the body shows it (a document mention's link, 168 M4). */
  blockId?: string | null;
}) {
  const router = useRouter();
  const { user, org, paused, sessionCacheScope: scope } = useAuth();
  const { mutate: mutateCache, cache } = useSWRConfig();
  const docKey = documentKey(scope, documentId);
  const contentKey = documentContentKey(scope, documentId);
  const sheetKey = documentSheetKey(scope, documentId);
  // Access lost, by the live connection (4403/4404) or a 403/404 on either read. Once set, it stays.
  const [lost, setLost] = useState(false);
  const mountedRef = useRef(true);
  const currentTargetRef = useRef<{ scope: string | null; documentId: string }>({ scope: scope ?? null, documentId });
  const pendingTitleRef = useRef<{ scope: string; documentId: string; driveId: string; draft: string } | null>(null);
  const committedTitleRef = useRef<{ scope: string; documentId: string; title: string } | null>(null);
  const lastOwnSavedRef = useRef<{ scope: string; documentId: string; title: string } | null>(null);
  const seenServerTitleRef = useRef<{ scope: string; documentId: string; title: string } | null>(null);
  const [titleSync, setTitleSync] = useState<{ documentId: string; value: string } | null>(null);
  /** Whether the title was typed or saved since `titleSync` was set. */
  const titleTouchedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  // Keep the save observed on return, even if it settles before this page's effects run.
  const reopenedLane = useMemo(() => scope ? titleWriteLanes.get(`${scope}\u0000${documentId}`) : undefined, [scope, documentId]);
  useEffect(() => {
    currentTargetRef.current = { scope: scope ?? null, documentId };
    const pending = reopenedLane;
    lastOwnSavedRef.current = scope && pending ? { scope, documentId, title: pending.latestTitle } : null;
    committedTitleRef.current = lastOwnSavedRef.current;
    if (!pending) return;
    const observed = pending.seq;
    const warn = (text: string) => {
      if (pending.seq !== observed) return; // A newer edit has its own completion handler.
      lastOwnSavedRef.current = null;
      committedTitleRef.current = null;
      setMessage({ tone: 'warn', text });
    };
    if (pending.failure !== undefined) return warn(pending.failure);
    pending.onReopenedFailure = warn;
    return () => {
      if (pending.onReopenedFailure === warn) delete pending.onReopenedFailure;
    };
  }, [scope, documentId, reopenedLane]);
  const moreActionsRef = useRef<HTMLButtonElement>(null);
  const [presentation, setPresentation] = useState<{ key: string; slides: Slide[]; startedAt: number } | null>(null);
  const loseAccess = useCallback(() => {
    pendingTitleRef.current = null;
    setLost(true);
    setPresentation(null);
    dropCopyByHand();
    // Nothing of the document stays cached in this tab, either.
    if (docKey) void mutateCache(docKey, undefined, { revalidate: false });
    if (contentKey) void mutateCache(contentKey, undefined, { revalidate: false });
    if (sheetKey) void mutateCache(sheetKey, undefined, { revalidate: false });
  }, [docKey, contentKey, sheetKey, mutateCache]);
  const onReadError = useCallback((error: unknown) => {
    if (!isNoAccess(error)) return;
    // First, so that the connection ends as one without access, and nothing of the text is offered to copy.
    dropDocumentSession(scope, documentId);
    loseAccess();
  }, [loseAccess, scope, documentId]);
  const cachedDocument = !lost && docKey
    ? (cache.get(docKey)?.data as { document?: DocumentView } | undefined)?.document
    : undefined;
  const docRefreshInterval = cachedDocument?.live === false ? READ_ONLY_RETRY_MS : 0;
  const doc = useSWR<{ document: DocumentView }>(lost ? null : docKey, fetchScopedJson, {
    // While live editing is off the page shows the stored JSON: read it again on the retry interval.
    refreshInterval: docRefreshInterval,
    onError: onReadError,
  });
  const document = doc.data?.document ?? null;
  const lostAccess = lost || (doc.error !== undefined && isNoAccess(doc.error));
  usePageTitle(document && !lostAccess ? document.title : null);
  const live = document?.live === true && !lostAccess;
  const revalidate = doc.mutate;
  const onStatus = useCallback((status: CollabStatus) => {
    if (status === 'no_access') loseAccess();
    // A reconnect may follow a role change: read the document (and the role) again.
    if (status === 'live') void revalidate();
  }, [revalidate, loseAccess]);
  const { collab, tooLarge, dismissTooLarge } = useCollab(scope, live ? documentId : null, Boolean(paused), onStatus);
  useEffect(() => { if (lostAccess) dropDocumentSession(scope, documentId); }, [lostAccess, scope, documentId]);
  // What is said when changes are lost after the page has closed names the document.
  useEffect(() => { if (collab && document) collab.session.title = document.title; }, [collab, document]);
  const present = usePresence(collab?.session ?? null, user?.id ?? null);
  const members = useSWR<Array<{ id: string; name: string | null; kind?: string | null; avatar_url?: string | null }>>(membersKey(scope), fetchScopedJson, { revalidateOnFocus: false });
  // Defty is "Defty" to every viewer, guests included (the M4 ruling; its id from GET /api/auth/me, M9 fix round 1).
  const deftyUserId = org?.defty_user_id ?? null;
  const names = useMemo(() => namesWithDefty(new Map((Array.isArray(members.data) ? members.data : [])
    .filter((m) => typeof m.name === 'string' && m.name.trim()).map((m) => [m.id, m.name!] as const)), deftyUserId), [members.data, deftyUserId]);
  const presence = useMemo<PresenceUser[]>(() => present.map((person) => ({
    key: person.id, name: collaboratorName(names, person.id), color: person.color,
  })), [present, names]);

  const status: CollabStatus | null = !document ? null : live ? (collab?.status ?? 'connecting') : 'live_off';
  const everLive = collab?.everLive ?? false;
  // Busy or crowded: what this person typed while offline stays on screen until there is room; the stored copy hasn't got it.
  const keepsUnsaved = (status === 'busy' || status === 'crowded') && everLive && !!collab?.unsaved && canEditRole(document?.role);
  const fallback = status !== null && !keepsUnsaved && (READ_ONLY_STATUSES.has(status) || (status === 'offline' && !everLive));
  // With the live text on screen too: this read is what tells that access has ended while there is no connection.
  const content = useSWR<{ document: DocumentView }>(live && (fallback || keepsUnsaved) ? contentKey : null, fetchScopedJson, {
    refreshInterval: READ_ONLY_RETRY_MS,
    onError: onReadError,
  });
  const readOnlyJson = live ? content.data?.document.content_json : document?.content_json;
  const readOnlySheet = live ? content.data?.document.sheet : document?.sheet;
  const isSpreadsheet = document?.kind === 'spreadsheet';

  const capabilities = useSWR<{ import_export_enabled?: boolean }>(
    document && !lostAccess ? documentCapabilitiesKey(scope) : null,
    fetchScopedJson,
    { shouldRetryOnError: false, revalidateOnFocus: false },
  );
  const exportEnabled = capabilities.data?.import_export_enabled === true && !isSpreadsheet;
  const [exporting, setExporting] = useState(false);
  // A comment link opens Comments (I4).
  const [panel, setPanel] = useState<PanelTab | null>(commentId ? 'comments' : null);
  // Defer the workspace backlinks query until after initial document paint (or
  // immediately when the Mentions panel opens) so opening a document never
  // contends with the backlinks scan on large workspaces.
  const [mentionedInReady, setMentionedInReady] = useState(false);
  useEffect(() => {
    setMentionedInReady(false);
    if (!document || lostAccess) return;
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === 'function') {
      const id = win.requestIdleCallback(() => setMentionedInReady(true), { timeout: 600 });
      return () => win.cancelIdleCallback?.(id);
    }
    const timer = setTimeout(() => setMentionedInReady(true), 150);
    return () => clearTimeout(timer);
  }, [document?.id, lostAccess]);
  // Shares MentionsPanel's SWR cache key so opening the panel reuses the same response.
  const mentionedInKey = document && !lostAccess && (mentionedInReady || panel === 'mentions')
    ? documentMentionedInKey(scope, documentId)
    : null;
  const mentionedIn = useSWR<{ mentioned_in: MentionedIn[] }>(mentionedInKey, fetchScopedJson, {
    revalidateOnFocus: false,
    dedupingInterval: 30_000,
    shouldRetryOnError: false,
  });
  const mentionedInCount = Array.isArray(mentionedIn.data?.mentioned_in) ? mentionedIn.data.mentioned_in.length : 0;
  // The green dot by the title (170): the Knowledge pages made from this document that the viewer can open.
  // Read again on focus, on any Knowledge change the viewer hears (below), and each minute while the page is
  // shown, since making a page from a document sends the document itself no event.
  const knowledgeKey = document && !lostAccess ? documentKnowledgeKey(scope, documentId) : null;
  const knowledge = useSWR<{ pages: DocumentKnowledgePage[] }>(knowledgeKey, fetchScopedJson, {
    revalidateOnFocus: true,
    dedupingInterval: 5_000,
    refreshInterval: DOCUMENT_KNOWLEDGE_REFRESH_MS,
    shouldRetryOnError: false,
  });
  const knowledgePages = Array.isArray(knowledge.data?.pages) ? knowledge.data.pages : undefined;
  const [dialog, setDialog] = useState<'share' | 'move' | 'delete' | null>(null);
  const [message, setMessage] = useState<{ tone: 'info' | 'warn'; text: string } | null>(null);
  const [deleting, setDeleting] = useState(false);
  // Agents' suggested edits (M9): the viewer's own pending ones and how many wait for others; the one under review.
  const suggestions = useSWR<SuggestionList>(document && !lostAccess ? documentSuggestionsKey(scope, documentId) : null, fetchScopedJson, {
    refreshInterval: SUGGESTIONS_REFRESH_MS, revalidateOnFocus: true, shouldRetryOnError: false,
  });
  const [reviewing, setReviewing] = useState<string | null>(reviewId);
  // A review link followed while the page is open opens that review.
  const [linkedReview, setLinkedReview] = useState(reviewId);
  // Fix round 1 (U6 review): the link going away (Back, or any navigation to /d/<id>) closes the review too, so its
  // preview goes and the right panel comes back. The route keeps this component, so nothing unmounts to do it.
  if (reviewId !== linkedReview) {
    setLinkedReview(reviewId);
    setReviewing(reviewId);
  }
  // The review's selection and the change last activated (DOCS-UI U6), shared by the review and the editor's in-place
  // preview (U5). The review reports what it shows; nothing once it is refused, can't be read again, or closes.
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(NO_IDS);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [shownReview, setShownReview] = useState<SuggestionReview | null>(null);
  // Another suggestion (a new ?review= while one is open): every change starts ticked again.
  const [selectionFor, setSelectionFor] = useState(reviewing);
  if (reviewing !== selectionFor) {
    setSelectionFor(reviewing);
    setUnticked(NO_IDS);
    setActiveIndex(null);
    setShownReview(null);
  }
  const toggleChange = useCallback((blockId: string) => setUnticked((current) => {
    const next = new Set(current);
    if (next.has(blockId)) next.delete(blockId); else next.add(blockId);
    return next;
  }), []);
  const pulseTimer = useRef<number | null>(null);
  const activeRef = useRef<number | null>(null);
  const shownBlocksRef = useRef<SuggestionReview['blocks']>([]);
  useEffect(() => { activeRef.current = activeIndex; shownBlocksRef.current = shownReview?.blocks ?? []; });
  useEffect(() => () => { if (pulseTimer.current !== null) window.clearTimeout(pulseTimer.current); }, []);
  /** A row was activated (its change's number, 1..m): its block scrolls into view and its marker pulses for 1.2 s. */
  const activate = useCallback((index: number) => {
    if (pulseTimer.current !== null) window.clearTimeout(pulseTimer.current);
    const pulse = () => {
      setActiveIndex(index);
      pulseTimer.current = window.setTimeout(() => { pulseTimer.current = null; setActiveIndex(null); }, PULSE_MS);
    };
    // The same change again while it still pulses: cleared first, so the marker pulses again (U5's ruling).
    if (activeRef.current === index) {
      setActiveIndex(null);
      pulseTimer.current = window.setTimeout(pulse, 0);
    } else {
      pulse();
    }
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.document.querySelector(`[data-suggestion-index="${markerIndexOf(shownBlocksRef.current, index)}"]`)?.scrollIntoView({ block: 'center', behavior: reducedMotion ? 'auto' : 'smooth' });
  }, []);
  const selectedIds = useMemo(() => new Set((shownReview?.blocks ?? []).map((block) => block.block_id).filter((id) => !unticked.has(id))),
    [shownReview, unticked]);
  // Null when no review is open, it isn't loaded, it was refused or it isn't pending (suggestionPreviewModel).
  const preview = useMemo(() => (reviewing && shownReview?.id === reviewing ? suggestionPreviewModel(shownReview, selectedIds, activeIndex) : null),
    [reviewing, shownReview, selectedIds, activeIndex]);
  const phone = useIsPhone();
  // The title shows once (170): on the page, and in the bar only once the page has scrolled past it.
  const [titleElement, setTitleElement] = useState<HTMLElement | null>(null);
  const titleInBar = useScrolledPast(titleElement);
  // The live editor once it exists, as a content store for History's comparison (DOCS-UI U13, fix round 1).
  const [liveEditor, setLiveEditor] = useState<Editor | null>(null);
  const liveContent = useMemo(() => (liveEditor ? liveContentOf(liveEditor) : null), [liveEditor]);
  // Polish2 P1: the review lists and numbers its changes as the live editor draws them (document order).
  const displayOrder = useDisplayOrder(liveEditor, preview);
  const revalidateSuggestions = suggestions.mutate;
  const closeReview = useCallback(() => {
    setReviewing(null);
    // A review opened by its link leaves the link behind.
    if (reviewId) router.replace(`/d/${encodeURIComponent(documentId)}`);
  }, [reviewId, router, documentId]);

  const readOnUpdateRef = useRef<() => void>(() => {});
  useEffect(() => {
    readOnUpdateRef.current = () => {
      if (lostAccess) return;
      void revalidate();
      void revalidateSuggestions();
      // A read-only History comparison reads the stored content again (the live editor's follows Yjs by itself).
      if (contentKey) void mutateCache(contentKey);
      if (sheetKey) void mutateCache(sheetKey);
      if (mentionedInKey) void mutateCache(mentionedInKey);
    };
  });

  // `document:updated` (ids only, sent only to people who can view it): title, place or editor changed.
  // First event reads at once; a burst reads at most once a second and always catches the last state.
  useEffect(() => {
    if (!scope) return;
    const token = api.getAccessToken();
    if (!token) return;
    const place = `${scope}:${documentId}`;
    if (updatesNotRead.delete(place)) readOnUpdateRef.current();
    const socket = getSocket(token);
    const readLater = atMostOnceEvery(() => {
      readOnUpdateRef.current();
    });
    const onUpdated = (payload: unknown) => {
      if (!payload || typeof payload !== 'object' || (payload as { id?: unknown }).id !== documentId) return;
      readLater.trigger();
      // Images waiting on the server's confirmation try again (lib/editor/blocks/document-image.tsx).
      announceDocumentUpdated(documentId);
    };
    socket.on('document:updated', onUpdated);
    return () => {
      if (readLater.cancel()) updatesNotRead.add(place);
      socket.off('document:updated', onUpdated);
    };
  }, [scope, documentId]);

  // A Knowledge page saved, changed or removed (a notice with ids only) may be one made from this document.
  useEffect(() => {
    if (!knowledgeKey) return;
    const token = api.getAccessToken();
    if (!token) return;
    const socket = getSocket(token);
    const onKnowledge = () => { void mutateCache(knowledgeKey); };
    socket.on('knowledge:created', onKnowledge);
    socket.on('knowledge:updated', onKnowledge);
    socket.on('knowledge:deleted', onKnowledge);
    return () => {
      socket.off('knowledge:created', onKnowledge);
      socket.off('knowledge:updated', onKnowledge);
      socket.off('knowledge:deleted', onKnowledge);
    };
  }, [knowledgeKey, mutateCache]);

  // Awareness carries only the id (the server sets it again) and the caret colour.
  const me = useMemo<DocumentUser | null>(() => (user ? { id: user.id, color: caretColor(user.id) } : null), [user]);
  const say = useCallback((text: string) => setMessage({ tone: 'warn', text }), []);

  // Comments (S6): the panel and the editor's highlights read the same threads.
  const threads = useDocumentComments(scope, documentId, !!document && !lostAccess);
  const highlights = useMemo(() => commentHighlights(threads.data), [threads.data]);
  const [commentDraft, setCommentDraft] = useState<CommentDraft | null>(null);
  const [activeComment, setActiveComment] = useState<string | null>(commentId);
  // I4: a comment link followed while the page is open (another notice) opens Comments on its thread, closing a review
  // opened from the banner. The panel shows the thread once the list holds it, and nothing for one it doesn't.
  const [linkedComment, setLinkedComment] = useState(commentId);
  if (commentId !== linkedComment) {
    setLinkedComment(commentId);
    if (commentId) {
      setActiveComment(commentId);
      setCommentDraft(null);
      setPanel('comments');
      if (!reviewId) setReviewing(null);
    }
  }
  // 168 M4: a document mention's link (`?block=<id>`) opens at the block that holds the tag. The live editor and the
  // stored copy both draw a block's id as `data-id`, after they load or sync, so the page watches the body until that
  // block shows, scrolls it to the middle once, and stops; it gives up after 15 s. A block that never shows (removed
  // since) leaves the page at the top, as before.
  useEffect(() => {
    if (!blockId) return;
    const selector = `.deft-document-editor [data-id="${CSS.escape(blockId)}"]`;
    const reveal = () => {
      const found = window.document.querySelector(selector);
      if (!found) return false;
      const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      found.scrollIntoView({ block: 'center', behavior: reducedMotion ? 'auto' : 'smooth' });
      return true;
    };
    if (reveal()) return;
    let timer = 0;
    const observer = new MutationObserver(() => { if (reveal()) stop(); });
    const stop = () => { observer.disconnect(); window.clearTimeout(timer); };
    observer.observe(window.document.body, { childList: true, subtree: true });
    timer = window.setTimeout(stop, 15_000);
    return stop;
  }, [blockId]);
  const startComment = useCallback((draft: CommentDraft) => {
    setCommentDraft(draft);
    setActiveComment(null);
    setPanel('comments');
  }, []);
  const openComment = useCallback((commentId: string) => {
    setActiveComment(commentId);
    setPanel('comments');
  }, []);
  // Who wrote what (S5): edit and up, never a guest, and only while the live editor shows the text it describes.
  const editorShown = !fallback && !!collab && everLive && !!me;
  const seesAuthorship = !isSpreadsheet && canEditRole(document?.role) && user?.role !== 'guest' && editorShown && !lostAccess;
  const authors = useSWR<AuthorsRead>(seesAuthorship ? documentAuthorsKey(scope, documentId) : null, fetchAuthors, {
    refreshInterval: AUTHORS_REFRESH_MS, revalidateOnFocus: true, shouldRetryOnError: false,
  });
  // VID-Q2: hovering a block changed since the authors were read (a collaborator's live edit) reads them again, once.
  const mutateAuthors = authors.mutate;
  const refreshAuthors = useCallback(() => { void mutateAuthors(); }, [mutateAuthors]);

  const navigateDocument = useCallback((href: string) => {
    router.push(href);
  }, [router]);
  const driveId = document?.drive.id ?? null;
  const handleSubpageCreated = useCallback(() => {
    if (!driveId) {
      return;
    }
    const scopedTreeKey = driveTreeListKey(scope, driveId);
    if (scopedTreeKey) {
      void mutateCache(scopedTreeKey);
    }
    void mutateCache(driveTreeKey(driveId));
  }, [driveId, scope, mutateCache]);
  const accessDenied = !scope || lostAccess || (content.error !== undefined && isNoAccess(content.error)) || status === 'no_access';
  const documentLoaded = document !== null;
  const serverTitle = document?.title;
  const currentTitleEditable = Boolean(scope && document && canEditRole(document.role) && !fallback && !keepsUnsaved && !accessDenied);
  const revalidateRef = useRef(revalidate);
  useEffect(() => {
    revalidateRef.current = revalidate;
  }, [revalidate]);

  // Drop any unsaved draft for the current document if edit access is lost.
  useEffect(() => {
    if (
      pendingTitleRef.current
      && pendingTitleRef.current.documentId === documentId
      && (accessDenied || (documentLoaded && !currentTitleEditable))
    ) {
      pendingTitleRef.current = null;
    }
  }, [scope, documentId, documentLoaded, currentTitleEditable, accessDenied]);

  // Sync the title field on genuinely external server renames, while preserving
  // a newer pending edit when the server merely acknowledges our own earlier save.
  useEffect(() => {
    if (!scope || serverTitle === undefined) return;
    const prev = seenServerTitleRef.current;
    seenServerTitleRef.current = { scope, documentId, title: serverTitle };
    if (!prev || prev.scope !== scope || prev.documentId !== documentId || prev.title === serverTitle) return;

    const trimmed = serverTitle.trim();
    const own = lastOwnSavedRef.current;
    const isOwnAck = Boolean(own && own.scope === scope && own.documentId === documentId && own.title === trimmed);
    if (isOwnAck) lastOwnSavedRef.current = null;
    const hasInFlightWrite = titleWriteLanes.has(`${scope}\u0000${documentId}`);
    const hasNewerPending = Boolean(
      pendingTitleRef.current
      && pendingTitleRef.current.scope === scope
      && pendingTitleRef.current.documentId === documentId,
    );
    if (hasInFlightWrite || (isOwnAck && hasNewerPending)) {
      // A remounted field must start from the current title, never an older sync.
      setTitleSync(null);
      return;
    }

    pendingTitleRef.current = null;
    committedTitleRef.current = { scope, documentId, title: trimmed };
    titleTouchedRef.current = false;
    setTitleSync({ documentId, value: serverTitle });
  }, [scope, documentId, serverTitle]);

  const isTitleTouched = useCallback(() => titleTouchedRef.current, []);

  const saveTitleFor = useCallback((
    target: TitleWriteTarget,
    title: string,
    options?: { keepalive?: boolean },
  ) => {
    if (!target.scope || getActiveSessionCacheScope() !== target.scope) return;
    lastOwnSavedRef.current = { scope: target.scope, documentId: target.documentId, title };
    enqueueTitleWrite(target, title, options, (outcome, isLatest) => {
      if (!isLatest || getActiveSessionCacheScope() !== target.scope) return;
      const stillHere =
        mountedRef.current
        && currentTargetRef.current.scope === target.scope
        && currentTargetRef.current.documentId === target.documentId;
      if (!outcome.ok) {
        if (
          lastOwnSavedRef.current?.scope === target.scope
          && lastOwnSavedRef.current.documentId === target.documentId
          && lastOwnSavedRef.current.title === title
        ) {
          lastOwnSavedRef.current = null;
        }
        if (stillHere) {
          if (
            committedTitleRef.current?.scope === target.scope
            && committedTitleRef.current.documentId === target.documentId
            && committedTitleRef.current.title === title
          ) {
            committedTitleRef.current = null;
          }
          setMessage({ tone: 'warn', text: outcome.message });
        }
      } else {
        // The sidebar and the drive page list the document by its title.
        for (const key of documentTitleKeys(target.driveId)) void mutateCache(key);
      }
      if (stillHere) {
        void revalidateRef.current();
      } else if (outcome.ok) {
        const targetDocKey = documentKey(target.scope, target.documentId);
        if (targetDocKey) {
          void mutateCache(
            targetDocKey,
            (current: { document?: DocumentView } | undefined) => (
              current?.document ? { ...current, document: { ...current.document, title } } : current
            ),
            { revalidate: true },
          );
        }
      }
    });
  }, [mutateCache]);

  useEffect(() => {
    if (!scope) return;
    const flush = (keepalive: boolean) => {
      const pending = pendingTitleRef.current;
      if (!pending || pending.scope !== scope || pending.documentId !== documentId) return;
      pendingTitleRef.current = null;
      if (getActiveSessionCacheScope() !== pending.scope) return;
      committedTitleRef.current = { scope: pending.scope, documentId: pending.documentId, title: pending.draft };
      saveTitleFor(
        { scope: pending.scope, documentId: pending.documentId, driveId: pending.driveId },
        pending.draft,
        keepalive ? { keepalive: true } : undefined,
      );
    };
    const onPageHide = () => flush(true);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      flush(false);
    };
  }, [scope, documentId, saveTitleFor]);

  const presentKey = !accessDenied && document && !isSpreadsheet && panel !== 'changes' && !reviewing
    ? `${scope}\u0000${document.role}\u0000${content.data?.document.role ?? document.role}\u0000${documentId}`
    : null;
  const activePresentation = presentation && presentKey && presentation.key === presentKey ? presentation : null;
  useEffect(() => {
    setPresentation((current) => (current && (!presentKey || current.key !== presentKey) ? null : current));
  }, [presentKey]);

  if (!scope) return <PageSkeleton />;
  if (lostAccess || (content.error !== undefined && isNoAccess(content.error)) || status === 'no_access') {
    // Names no one: the viewer can't see who owns or shared it (C4). Request access (B3) or go back.
    return <NoAccessState documentId={documentId} />;
  }
  if (doc.error && !document) {
    return (
      <div role="alert" className="flex-1 overflow-y-auto p-6">
        <EmptyState
          icon={<FileText size={18} strokeWidth={1.75} style={{ color: 'var(--on-surface-variant)' }} />}
          title="Couldn't load this document"
          description="Check your connection and try again."
          action={{ label: 'Try again', onClick: () => { void doc.mutate(); } }}
        />
      </div>
    );
  }
  if (!document) return <PageSkeleton />;

  // Who edited it last, for the line under the title: only someone this viewer may see.
  const editorName = document.last_edited_by ? names.get(document.last_edited_by) ?? null : null;
  const editorMember = Array.isArray(members.data) ? members.data.find((member) => member.id === document.last_edited_by) : undefined;
  const editedLine = (
    <EditedLine at={document.last_edited_at} by={editorName} offline={status === 'offline'}
      editor={{ kind: editorMember?.kind, avatarUrl: editorMember?.avatar_url, isDefty: !!deftyUserId && document.last_edited_by === deftyUserId }} />
  );
  const canEdit = canEditRole(document.role);
  const history = canSeeHistory(document.role, user?.role === 'guest');
  const editable = canEdit && !!collab && !collab.readOnlyScope && (status === 'live' || status === 'offline');
  // Paused, live editing off, busy or crowded: the page is read-only, the title too.
  const titleEditable = canEdit && !fallback && !keepsUnsaved;
  const notice = status ? collabNotice(status, everLive, editable, keepsUnsaved) : null;
  const encodedId = encodeURIComponent(documentId);

  const pendingRename = titleEditable ? titleWriteLanes.get(`${scope}\u0000${documentId}`) : undefined;
  const fieldTitle = pendingRename?.latestTitle ?? document.title;
  const currentCommittedTitle = () =>
    committedTitleRef.current
    && committedTitleRef.current.scope === scope
    && committedTitleRef.current.documentId === documentId
      ? committedTitleRef.current.title
      : document.title.trim();

  const handleTitleDraft = (raw: string) => {
    titleTouchedRef.current = true;
    if (!titleEditable) {
      pendingTitleRef.current = null;
      return;
    }
    const normalized = oneLine(raw).trim();
    if (normalized === currentCommittedTitle()) {
      pendingTitleRef.current = null;
    } else {
      pendingTitleRef.current = {
        scope,
        documentId,
        driveId: document.drive.id,
        draft: normalized,
      };
    }
  };

  const saveTitle = (title: string) => {
    titleTouchedRef.current = true;
    pendingTitleRef.current = null;
    if (!titleEditable) return;
    const normalized = oneLine(title).trim();
    if (normalized === currentCommittedTitle()) return;
    committedTitleRef.current = { scope, documentId, title: normalized };
    saveTitleFor({ scope, documentId, driveId: document.drive.id }, normalized);
  };

  const copyLink = async () => {
    if (await copyOrShow(`${window.location.origin}/d/${encodedId}`)) setMessage({ tone: 'info', text: 'Link copied.' });
  };

  // ⋯ › Save as template / Remove from templates (design 3.2, 3.11): the existing is_template field (M1).
  const toggleTemplate = async () => {
    const next = !document.is_template;
    const outcome = await sendWrite(() => api.patch(`/api/documents/${encodedId}`, { is_template: next }),
      next ? 'Could not save it as a template' : 'Could not remove it from templates');
    setMessage(outcome.ok
      ? { tone: 'info', text: next ? templateSavedMessage(document.drive.kind) : 'Removed from templates.' }
      : { tone: 'warn', text: outcome.refusal.message });
    await revalidate();
  };

  const exportAs = async (format: DocumentExportFormat) => {
    if (!exportEnabled || exporting) return;
    setExporting(true);
    setMessage({ tone: 'info', text: format === 'docx' ? 'Preparing Word document…' : 'Preparing Markdown export…' });
    try {
      const outcome = await downloadDocumentExport(documentId, document.title, format);
      if (outcome.ok) {
        setMessage(null);
      } else {
        setMessage({ tone: 'warn', text: outcome.message });
      }
    } finally {
      setExporting(false);
    }
  };

  const printPdf = () => {
    if (!exportEnabled) return;
    void printCurrentDocument();
  };

  const remove = async () => {
    if (deleting) return;
    setDeleting(true);
    const outcome = await sendWrite(() => api.delete(`/api/documents/${encodedId}`), 'Could not delete the document');
    setDeleting(false);
    setDialog(null);
    if (!outcome.ok) {
      setMessage({ tone: 'warn', text: outcome.refusal.message });
      return;
    }
    const target = document.drive.name !== null ? `/drive/${encodeURIComponent(document.drive.id)}` : '/drive';
    markDriveDeleteLanding(target);
    router.push(target);
  };

  // History compares with the live editor only while it is the one on screen (not the read-only copy).
  const showsLiveEditor = editorShown;
  const canPresent = Boolean(presentKey)
    && (showsLiveEditor ? Boolean(liveEditor && !liveEditor.isDestroyed) : fallback && Boolean(readOnlyJson));
  const startPresent = () => {
    if (!presentKey || !canPresent) return;
    const bodyJson = showsLiveEditor ? (liveEditor && !liveEditor.isDestroyed ? liveEditor.getJSON() : null) : (readOnlyJson ?? null);
    if (!bodyJson) return;
    flushSync(() => setPresentation({ key: presentKey, slides: documentSlides(document.title, bodyJson), startedAt: Date.now() }));
  };
  const canComment = canCommentRole(document.role);
  let body;
  if (isSpreadsheet) {
    if (fallback) {
      body = readOnlySheet
        ? (
          <LazySheetReadOnly
            documentId={documentId}
            snapshot={readOnlySheet.snapshot}
            // Stored values with TODAY() in them are of the day they were stored.
            computed={readOnlySheet.computed.hasVolatile ? null : readOnlySheet.computed}
            timeZone={document.time_zone}
            names={names}
            canComment={canComment}
            comments={threads.data}
            activeCommentId={activeComment}
            onOpenComment={openComment}
            onComment={canComment ? startComment : undefined}
          />
        )
        : <div className="p-4"><BodySkeleton /></div>;
    } else if (collab && everLive && me) {
      body = (
        <LazySheetEditor
          // A sheet that closes writes the cell still open for typing; one that only turns read-only drops it.
          key={keepsUnsaved ? 'waits' : 'live'}
          documentId={documentId}
          ydoc={collab.session.ydoc}
          provider={collab.session.provider}
          canEdit={editable}
          canComment={canComment}
          userId={me.id}
          userColor={me.color}
          timeZone={document.time_zone}
          names={names}
          comments={threads.data}
          activeCommentId={activeComment}
          onOpenComment={openComment}
          onComment={canComment ? startComment : undefined}
          onCsvImported={() => { void revalidate(); }}
        />
      );
    } else {
      body = <div className="p-4"><BodySkeleton /></div>;
    }
  } else if (fallback) {
    body = readOnlyJson ? <LazyDocumentReadOnly content={readOnlyJson} onNavigateDocument={navigateDocument} /> : <BodySkeleton />;
  } else if (collab && everLive && me) {
    // O5 (DOCS-UI U13): an agent's edit changed the highlight list, so the page reads the document again and the
    // "Edited" line names the agent without a reload.
    body = (
      <LazyDocumentEditor documentId={documentId} provider={collab.session.provider} ydoc={collab.session.ydoc} user={me}
        names={names} editable={editable} onNotice={say} suggestionPreview={preview} reviewing={!!reviewing} onAgentEdit={() => { void revalidate(); }}
        onEditor={setLiveEditor} comments={highlights} activeComment={activeComment} onOpenComment={openComment}
        onComment={canComment ? startComment : undefined} authors={seesAuthorship ? authors.data?.authors ?? null : null}
        authorsReadAt={authors.data?.readAt} onAuthorsStale={refreshAuthors}
        onNavigateDocument={navigateDocument} onSubpageCreated={handleSubpageCreated} />
    );
  } else {
    body = <BodySkeleton />;
  }

  // The agent that made the suggestion under review, named through the viewer's members list (unknown: "an agent").
  // Opened from a link, the review can be here before those two lists: no name is given until they are in or have failed.
  const underReview = reviewing && suggestions.data && Array.isArray(suggestions.data.mine)
    ? suggestions.data.mine.find((s) => s.id === reviewing) : undefined;
  const reviewAgent = underReview?.agent_user_id ?? null;
  const reviewAgentName = underReview ? suggestionMaker(underReview, names) : null;
  const readingAgentName = (!suggestions.data && !suggestions.error) || (!!reviewAgent && !reviewAgentName && !members.data && !members.error);
  const review: SuggestionReviewProps | null = reviewing ? {
    documentId,
    suggestionId: reviewing,
    scope,
    agentName: readingAgentName ? undefined : reviewAgentName,
    unticked,
    onToggle: toggleChange,
    activeIndex,
    onActivate: activate,
    onShown: setShownReview,
    // No live editor: nothing is drawn in place, so the review says the changes show only there.
    readOnly: fallback,
    displayOrder: fallback ? null : displayOrder,
    onClose: closeReview,
    onSettled: (text) => {
      closeReview();
      setMessage({ tone: 'info', text });
      void revalidateSuggestions();
    },
  } : null;

  return (
    // Polish2 P6: h-full, since the app layout's content box is a block (flex-1 alone gave the page its content's height,
    // so the side panel ended mid-height); the document scrolls in <main>.
    <div data-print-doc-root="" className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
      <DocumentHeader
        title={document.title}
        titleInBar={titleInBar}
        breadcrumb={document.breadcrumb}
        role={document.role}
        guest={user?.role === 'guest'}
        driveKind={document.drive.kind}
        presence={presence}
        status={status}
        isTemplate={document.is_template}
        isSpreadsheet={isSpreadsheet}
        exportEnabled={exportEnabled}
        onHistory={() => {
          // While a review hides the right panel, History closes the review and shows History (final review M7), so
          // the click always does something visible. Otherwise it toggles History.
          if (review) {
            closeReview();
            setPanel('changes');
            return;
          }
          setPanel((open) => (open === 'changes' ? null : 'changes'));
        }}
        onComments={() => {
          if (review) {
            closeReview();
            setPanel('comments');
            return;
          }
          setPanel((open) => (open === 'comments' ? null : 'comments'));
        }}
        onShare={() => setDialog('share')}
        onCopyLink={() => { void copyLink(); }}
        onPresent={canPresent ? startPresent : undefined}
        onMove={() => setDialog('move')}
        onToggleTemplate={() => { void toggleTemplate(); }}
        onDelete={() => setDialog('delete')}
        onExportMarkdown={() => { void exportAs('markdown'); }}
        onExportDocx={() => { void exportAs('docx'); }}
        onPrintPdf={printPdf}
        moreButtonRef={moreActionsRef}
      />
      <div data-print-doc-body="" className="flex min-h-0 min-w-0 flex-1">
        {isSpreadsheet ? (
          <main className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${review && phone ? 'pb-24' : ''}`}>
            <div className="shrink-0 border-b border-[var(--ghost-border)] px-4 py-2.5 md:px-6">
              {tooLarge && <Banner tone="warn" text="This spreadsheet is too large. Split older data into a separate spreadsheet." onClose={dismissTooLarge} />}
              {notice && <Banner tone="info" text={notice} />}
              {message && <Banner tone={message.tone} text={message.text} onClose={() => setMessage(null)} />}
              {!review && <SuggestionBanner suggestions={suggestions.data} names={names} onReview={setReviewing} />}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <TitleField
                  documentId={documentId}
                  title={fieldTitle}
                  editable={titleEditable}
                  syncValue={titleSync?.documentId === documentId ? titleSync : null}
                  isTouched={isTitleTouched}
                  onDraftChange={handleTitleDraft}
                  onSave={saveTitle}
                />
                {/* The dot and the edited line stay together, as on a document. */}
                <span className="flex min-w-0 items-center gap-2.5">
                  <DocumentKnowledgeDot pages={knowledgePages} />
                  {editedLine}
                </span>
                {phone && <Presence people={presence} />}
              </div>
            </div>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">{body}</div>
          </main>
        ) : (
          <main data-print-main="" className={`min-w-0 flex-1 overflow-y-auto ${PAPER_FACE} ${review && phone ? 'pb-24' : ''}`}>
            <div className={DOCUMENT_COLUMN_CLASS}>
              <div data-print-hide="" className="print:hidden">
                {tooLarge && <Banner tone="warn" text="This document is too large. Split it into sub-pages." onClose={dismissTooLarge} />}
                {notice && <Banner tone="info" text={notice} />}
                {message && <Banner tone={message.tone} text={message.text} onClose={() => setMessage(null)} />}
                {!review && <SuggestionBanner suggestions={suggestions.data} names={names} onReview={setReviewing} />}
              </div>
              <div ref={setTitleElement}>
                <TitleField
                  documentId={documentId}
                  title={fieldTitle}
                  editable={titleEditable}
                  syncValue={titleSync?.documentId === documentId ? titleSync : null}
                  isTouched={isTitleTouched}
                  onDraftChange={handleTitleDraft}
                  onSave={saveTitle}
                  onEnter={() => {
                    if (!liveEditor || liveEditor.isDestroyed || !liveEditor.isEditable) return false;
                    liveEditor.commands.focus('start');
                    // Not only at the next frame, as the command does: the next key is for the text.
                    liveEditor.view.focus();
                    return true;
                  }} />
              </div>
              <div className="mb-5 mt-3 flex flex-wrap items-center gap-2.5 print:mb-6 print:mt-1">
                <DocumentKnowledgeDot pages={knowledgePages} />
                {editedLine}
                {phone && <Presence people={presence} />}
                <MentionedInPill
                  count={mentionedInCount}
                  active={!review && panel === 'mentions'}
                  onClick={() => {
                    if (review) {
                      closeReview();
                      setPanel('mentions');
                      return;
                    }
                    setPanel((open) => (open === 'mentions' ? null : 'mentions'));
                  }}
                />
              </div>
              <DocumentText key={documentId} history={history}>{body}</DocumentText>
              {document.drive.name !== null && (
                <div data-print-hide="" className="print:hidden">
                  <DocumentSubpages
                    key={`${scope ?? ''}:${documentId}:${document.drive.id}`}
                    documentId={documentId}
                    driveId={document.drive.id}
                    scope={scope}
                    canEdit={canEdit}
                    paused={Boolean(paused)}
                    onSubpageCreated={handleSubpageCreated}
                    onNavigate={navigateDocument}
                  />
                </div>
              )}
            </div>
          </main>
        )}
        {review && !phone && (
          <aside data-print-hide="" aria-label="Suggested changes" className="flex w-[380px] flex-shrink-0 flex-col border-l border-[var(--ghost-border)] print:hidden">
            <SuggestionReviewPanel key={review.suggestionId} {...review} />
          </aside>
        )}
        {/* The right panel keeps its state while a review is open, and is back as it was once it closes. */}
        {!review && panel && (
          <div data-print-hide="" className="flex print:hidden">
            <DocumentRightPanel
              tab={panel}
              onTab={setPanel}
              onClose={() => setPanel(null)}
              canSeeHistory={history}
              documentId={documentId}
              scope={scope}
              names={names}
              liveContent={showsLiveEditor ? liveContent : null}
              isSpreadsheet={isSpreadsheet}
              timeZone={document.time_zone}
              comments={{
                role: document.role, selfId: user?.id ?? null, draft: commentDraft, onDraftDone: () => setCommentDraft(null),
                activeId: activeComment, onActivate: setActiveComment,
              }}
            />
          </div>
        )}
      </div>
      {review && phone && <div data-print-hide="" className="print:hidden"><SuggestionReviewBar key={review.suggestionId} {...review} /></div>}
      {dialog === 'share' && canEdit && (
        <DocumentShareDialog documentId={documentId} title={document.title} drive={document.drive} orgName={org?.name ?? ''}
          scope={scope} selfId={user?.id ?? null} canShareOutside={Boolean(user) && user?.role !== 'guest' && document.kind !== 'spreadsheet'} onClose={() => setDialog(null)} />
      )}
      {dialog === 'move' && canEdit && (
        <DocumentMoveDialog
          documentId={documentId}
          scope={scope}
          currentDriveId={document.drive.id}
          currentFolderId={document.folder_id}
          currentParentDocumentId={document.parent_document_id}
          kind={document.kind ?? 'document'}
          paused={Boolean(paused)}
          onMoved={(linksWorkAgain) => {
            void revalidate();
            setMessage({
              tone: 'info',
              text: linksWorkAgain ? `Moved. ${LINKS_WORK_AGAIN}` : 'Moved.',
            });
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === 'delete' && canEdit && (
        <AppDialog
          onClose={() => setDialog(null)}
          title="Delete this document?"
          description="It moves to the drive’s trash with its sub-pages. Someone with edit access can restore it from there for 30 days."
          danger
          footer={(
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setDialog(null)} disabled={deleting} className="deft-btn deft-btn-ghost">Cancel</button>
              <button type="button" onClick={() => { void remove(); }} disabled={deleting} aria-busy={deleting || undefined} className="deft-btn deft-btn-danger">
                {deleting ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          )}
        >
          <span />
        </AppDialog>
      )}
      {activePresentation && (
        <DocumentPresentation slides={activePresentation.slides} startedAt={activePresentation.startedAt} sessionScope={scope} returnFocusRef={moreActionsRef} onClose={() => setPresentation(null)} />
      )}
    </div>
  );
}

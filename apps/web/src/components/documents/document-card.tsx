'use client';

// A document posted into a chat (spec 5.3; plan Task F13). The message
// carries ids only (`metadata.documents = [{ id }]`); each viewer reads
// their own card from POST /api/documents/cards, which is null when they
// can't open the document (rule C4). Cards are fetched in batches of up to
// 50, whichever messages ask for them in the same tick.
//
// A card is cached under the signed-in session (keys.ts), and the batcher
// keeps each session's ids apart: a batch is sent, and its answer used, only
// while its session is still the one signed in. Someone who signs in after
// another in the same tab never sees the previous person's cards.
//
// A message's text may also link documents (`/d/<id>`, plan Task U14): those
// cards come through the same viewer-scoped batcher, so a link to a document
// the viewer can't open shows only the locked card, never its title. The
// locked card offers Request access (Connected Docs B3; the answer never says
// whether the document exists), then "Ask {author} for access" (a DM with the
// message's author, under the name already on the message) when the author is
// a person other than the viewer.

import { useEffect } from 'react';
import Link from 'next/link';
import useSWR, { mutate as swrMutate } from 'swr';
import { FileText, Lock } from 'lucide-react';
import { api } from '@/lib/api';
import { useChatContext } from '@/lib/chat-context';
import { ROLE_LABEL as ROLE_NAME } from '@/lib/document-copy';
import { documentIdsInText, withoutDocumentCardPreviews } from '@/lib/document-links';
import { getActiveSessionCacheScope } from '@/lib/session-cache';
import { getSocket } from '@/lib/socket';
import { RequestAccessButton } from './request-access-button';
import { cardKey, CARDS_PATH, isCardKeyOf, type SessionScope } from './keys';
import { PostingPrompt } from './posting-prompt';

export type DocRole = 'full' | 'edit' | 'comment' | 'view';
export type DocumentCardData = { id: string; title: string; icon: string | null; drive_name: string | null; role: DocRole };

const MAX_BATCH = 50;

/** Polish2 P7: the role names as everywhere else ("Full access", "Can edit"), not in lower case. */
export const ROLE_LABEL: Record<DocRole, string> = ROLE_NAME;

/** Who posted a message, as the locked card needs it: the name already on the message, and the kind /api/members gives (null when unknown). */
export type MessageAuthor = { id: string; name: string | null; kind: 'human' | 'agent' | 'system' | null };

/**
 * A message's author for MessageDocuments. The name is the message's own
 * `user_name`; the kind comes from the viewer's members list (/api/members),
 * and an agent reply is an agent whatever the list says. Someone the list
 * doesn't name has no kind, so their locked cards offer no DM.
 */
export function messageAuthor(
  message: { user_id?: string | null; user_name?: string | null; metadata?: unknown },
  members: ReadonlyArray<{ id: string; kind?: string | null }>,
): MessageAuthor | null {
  if (!message.user_id) return null;
  const member = members.find((entry) => entry.id === message.user_id);
  const agentReply = (message.metadata as { is_agent_reply?: unknown } | null | undefined)?.is_agent_reply === true;
  const kind = agentReply ? 'agent'
    : member?.kind === 'human' || member?.kind === 'agent' || member?.kind === 'system' ? member.kind : null;
  return { id: message.user_id, name: message.user_name?.trim() || null, kind };
}

/** The document ids a message carries, from its metadata, in order and without repeats. */
export function messageDocumentIds(metadata: unknown): string[] {
  const list = (metadata as { documents?: unknown } | null | undefined)?.documents;
  if (!Array.isArray(list)) return [];
  const ids: string[] = [];
  for (const entry of list) {
    const id = (entry as { id?: unknown } | null)?.id;
    if (typeof id === 'string' && id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** The documents to show under a message: its metadata's, then at most 3 more linked in its text and not already there. */
export function messageDocumentCardIds(metadata: unknown, text: string | undefined, origin: string): string[] {
  const ids = messageDocumentIds(metadata);
  if (!text) return ids;
  const linked = documentIdsInText(text, origin, ids.length + 3).filter((id) => !ids.includes(id)).slice(0, 3);
  return [...ids, ...linked];
}

type Waiter = { resolve: (card: DocumentCardData | null) => void; reject: (error: unknown) => void };
/** Session scope → document id → who waits for its card. */
let waiting = new Map<string, Map<string, Waiter[]>>();
let scheduled = false;

const sessionChanged = () => new Error('The signed-in session changed');

async function flushCards(): Promise<void> {
  scheduled = false;
  const batches = waiting;
  waiting = new Map();
  for (const [scope, batch] of batches) {
    const ids = [...batch.keys()];
    const settle = (chunk: string[], outcome: (waiter: Waiter, id: string) => void) => {
      for (const id of chunk) for (const waiter of batch.get(id) ?? []) outcome(waiter, id);
    };
    for (let at = 0; at < ids.length; at += MAX_BATCH) {
      const chunk = ids.slice(at, at + MAX_BATCH);
      // Sent, and used, only for the session signed in now.
      if (getActiveSessionCacheScope() !== scope) {
        settle(chunk, (waiter) => waiter.reject(sessionChanged()));
        continue;
      }
      try {
        const res = await api.post(CARDS_PATH, { ids: chunk });
        if (!res.ok) throw new Error(`Could not load documents (${res.status})`);
        const body = await res.json() as { cards?: Record<string, DocumentCardData | null> };
        if (getActiveSessionCacheScope() !== scope) throw sessionChanged();
        settle(chunk, (waiter, id) => waiter.resolve(body.cards?.[id] ?? null));
      } catch (error) {
        settle(chunk, (waiter) => waiter.reject(error));
      }
    }
  }
}

function loadCard(scope: string, id: string): Promise<DocumentCardData | null> {
  return new Promise((resolve, reject) => {
    const batch = waiting.get(scope) ?? new Map<string, Waiter[]>();
    waiting.set(scope, batch);
    const list = batch.get(id) ?? [];
    list.push({ resolve, reject });
    batch.set(id, list);
    if (!scheduled) {
      scheduled = true;
      setTimeout(() => { void flushCards(); }, 0);
    }
  });
}

/** This viewer's card for one document: undefined while loading or signed out, null when they can't open it. */
export function useDocumentCard(scope: SessionScope, id: string) {
  return useSWR<DocumentCardData | null>(cardKey(scope, id), () => loadCard(scope!, id), { revalidateOnFocus: false });
}

/**
 * Re-reads this session's cards when a document is shared with this viewer
 * (`document:shared`, sent only to people who can now open it), so a card
 * that said "You can't open this document." updates. Mount once per chat.
 */
export function useDocumentCardsRefresh(scope: SessionScope) {
  useEffect(() => {
    if (!scope) return;
    const token = localStorage.getItem('deft-access-token');
    if (!token) return;
    const socket = getSocket(token);
    const onShared = () => {
      void swrMutate((key) => isCardKeyOf(key, scope));
    };
    socket.on('document:shared', onShared);
    return () => { socket.off('document:shared', onShared); };
  }, [scope]);
}

/**
 * The locked card's next step: "Ask {author} for access" (a DM with them)
 * when a person other than the viewer posted the message and the message
 * names them; otherwise "Ask whoever posted it to share it with you.". If the
 * DM can't open, the chat's own DM error handles it.
 */
function LockedCardNextStep({ author, selfId }: { author?: MessageAuthor | null; selfId?: string | null }) {
  const { openDmWith } = useChatContext();
  if (author?.kind === 'human' && author.id !== selfId && author.name) {
    const { id, name } = author;
    return (
      <button type="button" onClick={() => { void openDmWith(id, name); }}
        className="deft-control deft-control-sm inline-flex items-center self-start rounded-md text-left text-[12px] font-semibold"
        style={{ color: 'var(--primary)' }}>
        Ask {name} for access
      </button>
    );
  }
  return <span className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Ask whoever posted it to share it with you.</span>;
}

const CARD_FRAME = 'mt-1.5 flex w-full max-w-[360px] min-w-0 items-center gap-3 rounded-lg px-3 py-2.5';
const CARD_FRAME_STYLE = { background: 'var(--surface-container)', border: '1px solid var(--ghost-border)' } as const;
/** The 40 px icon tile. */
const CARD_TILE = 'flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-md text-[16px] leading-none';
const CARD_TILE_STYLE = { background: 'var(--surface-container-high)' } as const;

/**
 * One card: a link to the document, the locked card ("You can't open this
 * document.") when `card` is null, a placeholder while undefined. The locked
 * card's next step is about the message's `author` (LockedCardNextStep).
 */
export function DocumentCard({ card, documentId, author, selfId }: {
  card: DocumentCardData | null | undefined; documentId: string; author?: MessageAuthor | null; selfId?: string | null;
}) {
  if (card === undefined) {
    return (
      <div className={CARD_FRAME} style={CARD_FRAME_STYLE} aria-busy="true">
        <span className={CARD_TILE} style={CARD_TILE_STYLE}>
          <FileText size={18} strokeWidth={1.5} style={{ color: 'var(--outline)' }} />
        </span>
        <span className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Loading document…</span>
      </div>
    );
  }
  if (card === null) {
    return (
      <div className={CARD_FRAME} style={CARD_FRAME_STYLE} data-testid="document-card-hidden">
        <span className={CARD_TILE} style={CARD_TILE_STYLE}>
          <Lock size={18} strokeWidth={1.5} style={{ color: 'var(--outline)' }} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col items-start">
          <span className="text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>You can&apos;t open this document.</span>
          <RequestAccessButton documentId={documentId} />
          <LockedCardNextStep author={author} selfId={selfId} />
        </span>
      </div>
    );
  }
  const home = card.drive_name ?? 'Shared with you';
  return (
    <Link href={`/d/${card.id}`} className={`${CARD_FRAME} transition-colors hover:!border-[var(--input-border)]`} style={CARD_FRAME_STYLE} data-testid="document-card">
      <span className={CARD_TILE} style={CARD_TILE_STYLE}>
        {card.icon ?? <FileText size={18} strokeWidth={1.5} style={{ color: 'var(--on-surface-variant)' }} />}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>{card.title.trim() || 'Untitled'}</span>
        <span className="truncate text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>{home} · {ROLE_LABEL[card.role]}</span>
      </span>
    </Link>
  );
}

function MessageDocumentCard({ scope, id, author, selfId }: { scope: SessionScope; id: string; author?: MessageAuthor | null; selfId?: string | null }) {
  const { data, error } = useDocumentCard(scope, id);
  if (error && data === undefined) {
    return (
      <div className="mt-1.5 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Couldn&apos;t load this document.</div>
    );
  }
  return <DocumentCard card={data} documentId={id} author={author} selfId={selfId} />;
}

/** The window's origin, or '' outside a browser (then only relative links count). */
function currentOrigin(): string {
  return typeof window === 'undefined' ? '' : window.location.origin;
}

/**
 * The link previews to draw under a message: without the ones for a document
 * that MessageDocuments already shows as a card (final review I4), so a
 * pasted absolute `/d/<id>` link shows its card only, not also a generic
 * "Deft" preview.
 */
export function messageLinkPreviews<T extends { url: string }>(previews: readonly T[] | undefined, metadata: unknown, text: string | undefined): T[] {
  if (!previews || previews.length === 0) return [];
  const origin = currentOrigin();
  return withoutDocumentCardPreviews(previews, messageDocumentCardIds(metadata, text, origin), origin);
}

/**
 * The documents a message carries, each as this viewer's card, read under
 * `sessionScope` (the signed-in session's cache scope, useAuth): the ids in
 * its metadata, then at most 3 more linked in its `text` (`/d/<id>`, plan
 * Task U14), all through the same viewer-scoped batcher. For the poster,
 * right after posting, `promptIds` names the documents to show the posting
 * prompt under, in the chat `spaceId` (PostingPrompt decides whether it
 * shows): the chat and the thread panel pass it for a card the viewer just
 * posted, `/note`'s included (CONN-A4). `author` (messageAuthor) and
 * `selfId` (the viewer's user id) give a locked card its next step.
 */
export function MessageDocuments({
  metadata, sessionScope, spaceId, spaceName, isDm, promptIds, onPromptClosed, text, author, selfId,
}: {
  metadata: unknown;
  sessionScope: SessionScope;
  spaceId?: string;
  spaceName?: string;
  isDm?: boolean;
  promptIds?: readonly string[];
  onPromptClosed?: (documentId: string) => void;
  /** The message's text, for pasted document links. */
  text?: string;
  author?: MessageAuthor | null;
  selfId?: string | null;
}) {
  const ids = messageDocumentCardIds(metadata, text, currentOrigin());
  if (ids.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col">
      {ids.map((id) => (
        <div key={id} className="min-w-0">
          <MessageDocumentCard scope={sessionScope} id={id} author={author} selfId={selfId} />
          {spaceId && promptIds?.includes(id) && (
            <PostingPrompt sessionScope={sessionScope} documentId={id} spaceId={spaceId} spaceName={spaceName ?? ''} isDm={isDm ?? false}
              onClose={() => onPromptClosed?.(id)} />
          )}
        </div>
      ))}
    </div>
  );
}

'use client';

// Sharing a document (spec 5.2; plan Tasks F9, F12 and U8; design 3.3). Opens
// for someone who can edit; a share gives at most "Can edit".
// - GET /api/documents/:id/shares lists the shares. Someone the viewer may not
//   see comes back with a null name and id (rule C4): the row says "Someone"
//   or "A chat", never an id, and can still be changed or removed.
// - POST /shares { principal_type, principal_id, role, include_subpages }.
//   With "Include sub-pages" on (the default) the share reaches every
//   sub-page the sharer can edit.
// - PATCH /shares/:shareId { role, include_subpages }: lowering reaches the
//   sub-pages too; raising changes this page only.
// - DELETE /shares/:shareId { include_subpages }.
// A sub-page created later starts with a copy of the page's shares as they
// are then (lib/documents.ts copySharesInTx). A page moved under it later
// keeps only its own. Reaching that page, raising across sub-pages, or adding
// sub-pages to a share made without them takes a fresh share: POST answers
// 409 ALREADY_SHARED for someone already on the page, so the dialog says to
// remove the share and share again. That note sits behind "How this works".
//
// Above it, requests for access waiting on an editor (Connected Docs B3, GET
// /access-requests): "{n} people asked for access", each with Grant (Can view
// or Can edit) and Decline. A requester the viewer can't see reads "A
// collaborator". A failed read shows nothing. A request someone else already
// answered stays until OK, even once a re-read drops it: then as a neutral row
// with only the message and OK (useClosedAccessRequests).
//
// "Who has access" starts with the general-access row (lib/share-access.ts),
// drawn only from the redacted `document.drive` and the viewer's own row in
// GET /api/drives. The drive's member names come from
// GET /api/drives/:id/members, which answers full access only: the dialog
// offers "Show members" only when the viewer's drive role is `full`, and reads
// the list only once that is opened (rule C4).

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import { Building, Hash, Link2, Lock, User } from 'lucide-react';
import { api } from '@/lib/api';
import { AppDialog } from '@/components/overlay-primitives';
import { PersonAvatar } from '@/components/person-avatar';
import { useDeftyUserId } from '@/hooks/use-defty-user-id';
import { MenuSelect } from '@/components/controls/menu-select';
import { Checkbox } from '@/components/controls/checkbox';
import { Callout } from '@/components/controls/callout';
import { ROLE_LABEL, REMOVE_ACCESS, SHARE_ROLE_OPTIONS, type ShareRole } from '@/lib/document-copy';
import type { DriveListItem } from '@/lib/drive-tree';
import { generalAccess } from '@/lib/share-access';
import { sessionSWRKey } from '@/lib/session-cache';
import { formatRelative } from '@/lib/time';
import { AccessRequestDecision, ClosedAccessRequest, useClosedAccessRequests } from '@/components/access-request-actions';
import { HIDDEN_COLLABORATOR } from '@/lib/collab-people';
import {
  documentAccessRequestsKey, documentSharesKey, drivesListKey, fetchScopedJson, membersKey, sendWrite, type Refusal, type SessionScope,
} from './document-keys';
import { PrincipalPicker, type PrincipalCandidate } from './principal-picker';
import { OutsideLinksSection, ShareDocumentOutsideDialog } from './document-outside-share';
import type { DocumentLink } from '@/lib/document-outside-links';

export type { ShareRole };
type Share = {
  id: string; principal_type: 'user' | 'space'; principal_id: string | null; role: ShareRole | 'full';
  name: string | null; shared_by: string | null; created_at: string;
};
/** A chat whose folder this document sits under (GET /shares's folder_links): names the viewer can't see are null. */
type FolderLinkAccess = { space_id: string | null; space_name: string | null; role: ShareRole; folder_name: string | null };
type Member = { id: string; name: string | null; kind?: string; avatar_url?: string | null };
type DriveMember = { id: string; principal_type: 'user' | 'space'; principal_id: string; role: string; name: string | null };

const TITLE_LIMIT = 48;
const COPIED_FOR_MS = 2000;
const LOAD_FAILED = "Couldn't load who has access.";

/** A pending request for access (B3, GET /access-requests): `requester` is null for someone the viewer can't see. */
type AccessRequestRow = { id: string; requester: { id: string; name: string } | null; role_requested: string; created_at: string };

/** "1 person asked for access", "{n} people asked for access". */
export function accessRequestsHeading(count: number): string {
  return count === 1 ? '1 person asked for access' : `${count} people asked for access`;
}

/** The note behind "How this works" about sub-pages (F9's rules). */
export const SUBPAGES_NOTE = 'Sub-pages created later start with this page’s shares. A page moved under this one later doesn’t get them, and raising a role changes this page only. To reach those pages, or to add sub-pages to a share made without them, remove the share and share again with “Include sub-pages” on.';

/** What a refused share, change or removal says. */
export function shareRefusalText(refusal: Refusal): string {
  switch (refusal.code) {
    case 'ROLE_TOO_HIGH': return 'A share can give at most “Can edit”.';
    case 'SELF_SHARE': return 'You can’t share a document with yourself.';
    case 'PRINCIPAL_CANNOT_HOLD_ACCESS': return 'That person or chat can’t be given access to this document.';
    case 'ALREADY_SHARED': return 'This page is already shared with them. To change its sub-pages too, remove the share and share again.';
    default: break;
  }
  if (refusal.status === 403) return 'You need edit access to share this document.';
  if (refusal.status === 404) return 'This document is no longer available.';
  return refusal.message;
}

const shareLabel = (share: Share) => share.name
  ? (share.principal_type === 'space' ? `#${share.name}` : share.name)
  : (share.principal_type === 'space' ? 'A chat' : 'Someone');

const driveMemberLabel = (member: DriveMember) => member.name
  ? (member.principal_type === 'space' ? `#${member.name}` : member.name)
  : (member.principal_type === 'space' ? 'A chat' : 'Someone');

/** "Share “{title}”", the title cut at 48 characters with "…". */
export function shareDialogTitle(title: string): string {
  const name = title.trim() || 'Untitled';
  return `Share “${name.length > TITLE_LIMIT ? `${name.slice(0, TITLE_LIMIT).trimEnd()}…` : name}”`;
}

/** Sub-page counts from a write's answer, said plainly; '' when there are none. */
function subpageSummary(body: Record<string, unknown>, verb: string): string {
  const done = Number(body.shared_subpages ?? body.lowered_subpages ?? body.removed_subpages ?? 0) || 0;
  const skipped = Number(body.skipped_subpages ?? 0) || 0;
  const parts: string[] = [];
  if (done > 0) parts.push(`${verb} ${done} ${done === 1 ? 'sub-page' : 'sub-pages'} too.`);
  if (skipped > 0) parts.push(`${skipped} ${skipped === 1 ? 'sub-page' : 'sub-pages'} you can’t edit ${skipped === 1 ? 'was' : 'were'} left as ${skipped === 1 ? 'it was' : 'they were'}.`);
  return parts.join(' ');
}

function Tile({ size, children }: { size: number; children: ReactNode }) {
  return (
    <span aria-hidden="true" className="flex flex-shrink-0 items-center justify-center rounded-[8px]"
      style={{ width: size, height: size, background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}>
      {children}
    </span>
  );
}

export function DocumentShareDialog({ documentId, title, drive, orgName, scope, selfId, canShareOutside = false, onClose }: {
  documentId: string;
  title: string;
  /** GET /api/documents/:id's drive: name and kind are null when the viewer can't see the drive. */
  drive: { id: string; name: string | null; kind: string | null };
  orgName: string;
  /** The signed-in session's cache scope: every read here is cached under it. */
  scope: SessionScope;
  selfId: string | null;
  /** The viewer is a member (not a guest) and this is a doc, not a sheet: links for people outside are offered. The API decides. */
  canShareOutside?: boolean;
  onClose: () => void;
}) {
  /** The window that shows the copy before a link is made (`null`) or its copy updated. */
  const [outside, setOutside] = useState<{ link: DocumentLink | null } | null>(null);
  const shares = useSWR<{ shares: Share[]; folder_links?: FolderLinkAccess[] }>(documentSharesKey(scope, documentId), fetchScopedJson);
  const folderLinks = shares.data?.folder_links ?? [];
  const members = useSWR<Member[]>(membersKey(scope), fetchScopedJson);
  const drives = useSWR<{ drives: DriveListItem[] }>(drivesListKey(scope), fetchScopedJson);
  // B3: requests for access waiting on someone with edit. A failed read shows nothing.
  const requests = useSWR<{ requests: AccessRequestRow[] }>(documentAccessRequestsKey(scope, documentId), fetchScopedJson);
  const requestList = requests.data?.requests;
  const liveRequests = Array.isArray(requestList) ? requestList : [];
  const closedRequests = useClosedAccessRequests(scope);
  const droppedRequests = closedRequests.droppedFrom('', liveRequests.map((request) => request.id));
  const deftyUserId = useDeftyUserId();
  const [picked, setPicked] = useState<PrincipalCandidate | null>(null);
  const [role, setRole] = useState<ShareRole>('view');
  const [subpages, setSubpages] = useState(true);
  const [howOpen, setHowOpen] = useState(false);
  const [showMembers, setShowMembers] = useState(false);
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [busy, setBusy] = useState(false);
  /** A line under the list; quiet is for screen readers only (polish2 P5: the button already says "Link copied"). */
  const [note, setNote] = useState<{ tone: 'error' | 'done'; text: string; quiet?: boolean } | null>(null);
  const howId = useId();
  const membersListId = useId();
  const whoId = useId();
  const requestsId = useId();
  const whoSectionRef = useRef<HTMLElement>(null);
  const whoHeadingRef = useRef<HTMLHeadingElement>(null);
  // The share row whose role picker started a change or removal, and where it stood in the list.
  // A ref, not state (U8 r2 lint, final review): the effect below reads and clears it, so no setState runs in the effect.
  const focusAfter = useRef<{ shareId: string; index: number } | null>(null);
  const base = `/api/documents/${encodeURIComponent(documentId)}/shares`;

  useEffect(() => () => { if (copiedTimer.current) clearTimeout(copiedTimer.current); }, []);

  // Keyboard focus after a role change or removal. While the write runs, the
  // row's role picker is disabled, so the menu's own return-focus can't land on
  // it, and a removal takes the row away. Once the write and the re-read are
  // done, and only if focus was lost (the body has it; a control the user moved
  // to keeps it): the same row's picker, or after a removal the next row's
  // picker, else the previous row's, else the "Who has access" heading.
  useEffect(() => {
    const target = focusAfter.current;
    if (busy || !target) return;
    focusAfter.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) return;
    const pickerOf = (shareId: string) => whoSectionRef.current
      ?.querySelector<HTMLElement>(`[data-share-id="${CSS.escape(shareId)}"] [aria-haspopup="menu"]`) ?? null;
    const own = pickerOf(target.shareId);
    if (own) { own.focus(); return; }
    const rows = shares.data?.shares ?? [];
    const at = Math.min(target.index, rows.length);
    for (const row of [...rows.slice(at), ...rows.slice(0, at).reverse()]) {
      const picker = pickerOf(row.id);
      if (picker) { picker.focus(); return; }
    }
    whoHeadingRef.current?.focus();
  }, [busy, shares.data]);

  const listed = useMemo(() => (drives.data?.drives ?? []).find((item) => item.id === drive.id) ?? null, [drives.data, drive.id]);
  const access = generalAccess({ orgName, drive, listed });
  // Read only for full access on the drive, and only once "Show members" is opened (C4).
  const driveMembers = useSWR<{ members: DriveMember[] }>(
    access.listMembers && showMembers ? sessionSWRKey(scope ?? null, `/api/drives/${encodeURIComponent(drive.id)}/members`) : null,
    fetchScopedJson,
  );

  const people = useMemo(() => new Map((Array.isArray(members.data) ? members.data : []).map((m) => [m.id, m])), [members.data]);
  const taken = useMemo(() => new Set((shares.data?.shares ?? [])
    .filter((share) => share.principal_id !== null)
    .map((share) => `${share.principal_type}:${share.principal_id}`)), [shares.data]);

  const run = async (write: () => Promise<Response>, fallback: string, done: (body: Record<string, unknown>) => string) => {
    if (busy) return false;
    setBusy(true);
    setNote(null);
    const outcome = await sendWrite<Record<string, unknown>>(write, fallback);
    setNote(outcome.ok ? { tone: 'done', text: done(outcome.body) } : { tone: 'error', text: shareRefusalText(outcome.refusal) });
    // Success or not, read the list again: someone else may have changed it.
    await shares.mutate();
    setBusy(false);
    return outcome.ok;
  };

  const share = async () => {
    if (!picked) return;
    const who = picked.label;
    const ok = await run(
      () => api.post(base, { principal_type: picked.type, principal_id: picked.id, role, include_subpages: subpages }),
      'Could not share the document',
      (body) => [`Shared with ${who}.`, subpageSummary(body, 'Shared')].filter(Boolean).join(' '),
    );
    if (ok) setPicked(null);
  };

  const changeRole = (target: Share, next: ShareRole) => run(
    () => api.patch(`${base}/${encodeURIComponent(target.id)}`, { role: next, include_subpages: subpages }),
    'Could not change the role',
    (body) => [`${shareLabel(target)} now has “${ROLE_LABEL[next]}” here.`, subpageSummary(body, 'Changed')].filter(Boolean).join(' '),
  );

  const remove = (target: Share) => run(
    () => api.delete(`${base}/${encodeURIComponent(target.id)}`, { include_subpages: subpages }),
    'Could not remove the share',
    (body) => [`Removed ${shareLabel(target)}.`, subpageSummary(body, 'Removed from')].filter(Boolean).join(' '),
  );

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/d/${encodeURIComponent(documentId)}`);
      setCopied(true);
      setNote({ tone: 'done', text: 'Link copied.', quiet: true });
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
      copiedTimer.current = setTimeout(() => setCopied(false), COPIED_FOR_MS);
    } catch {
      setNote({ tone: 'error', text: 'Could not copy the link.' });
    }
  };

  const muted = { color: 'var(--on-surface-variant)' } as const;
  const AccessIcon = access.icon === 'building' ? Building : access.icon === 'lock' ? Lock : User;
  const memberCount = driveMembers.data?.members.length;

  const footer = (
    <div className="flex min-w-0 flex-col gap-2">
      {note && (
        <p role={note.tone === 'error' ? 'alert' : 'status'} className={note.quiet ? 'sr-only' : 'text-[12px]'}
          style={{ color: note.tone === 'error' ? 'var(--error)' : 'var(--on-surface-variant)' }}>
          {note.text}
        </p>
      )}
      <div className="flex min-w-0 items-center justify-between gap-2">
        <button type="button" onClick={() => { void copyLink(); }} className="deft-btn deft-btn-ghost">
          <Link2 size={14} aria-hidden="true" />
          {copied ? 'Link copied' : 'Copy link'}
        </button>
        <button type="button" onClick={onClose} className="deft-btn deft-btn-primary">Done</button>
      </div>
    </div>
  );

  if (outside) return <ShareDocumentOutsideDialog documentId={documentId} title={title} heading={shareDialogTitle(title)} scope={scope} link={outside.link} onClose={() => setOutside(null)} />;

  return (
    <AppDialog onClose={onClose} title={shareDialogTitle(title)} titleHint={title.trim() || 'Untitled'} width={520} footer={footer}>
      <div className="flex min-w-0 flex-col gap-4">
        <div className="flex min-w-0 flex-col gap-1 max-[720px]:gap-3 pointer-coarse:gap-3">
          <div className="flex min-w-0 flex-wrap items-start gap-2">
            <div className="min-w-0 flex-[1_1_240px]">
              <PrincipalPicker scope={scope} selfId={selfId} excludeSelf={true} exclude={taken} picked={picked} onPick={setPicked} />
            </div>
            <div className="flex flex-shrink-0 items-center gap-2">
              <MenuSelect<ShareRole> value={role} options={SHARE_ROLE_OPTIONS} onChange={setRole} ariaLabel="Role for the new share" disabled={busy} />
              <button type="button" onClick={() => { void share(); }} disabled={busy || !picked} className="deft-btn deft-btn-primary">
                {busy ? 'Saving…' : 'Share'}
              </button>
            </div>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            <Checkbox checked={subpages} onChange={setSubpages} disabled={busy}
              label={<span className="text-[13px]" style={{ color: 'var(--on-surface)' }}>Include sub-pages</span>} className="pr-1" />
            <button type="button" aria-expanded={howOpen} aria-controls={howId} onClick={() => setHowOpen((open) => !open)}
              className="deft-btn deft-btn-ghost deft-btn-sm">
              How this works
            </button>
          </div>
          {howOpen && (
            <div id={howId}>
              <Callout tone="info"><span className="text-[12px] leading-relaxed">{SUBPAGES_NOTE}</span></Callout>
            </div>
          )}
        </div>

        {(liveRequests.length > 0 || droppedRequests.length > 0) && (
          <section {...(liveRequests.length > 0 ? { 'aria-labelledby': requestsId } : { 'aria-label': 'Requests for access' })}
            className="flex min-w-0 flex-col gap-1">
            {liveRequests.length > 0 && <h3 id={requestsId} className="eyebrow">{accessRequestsHeading(liveRequests.length)}</h3>}
            {liveRequests.map((request) => (
              <div key={request.id} className="flex min-w-0 flex-col gap-1.5 py-1.5">
                <div className="min-w-0">
                  <div className="truncate text-[13px]" style={{ color: 'var(--on-surface)' }}>{request.requester?.name ?? HIDDEN_COLLABORATOR}</div>
                  <div className="text-[12px]" style={muted}>{request.role_requested === 'edit' ? 'Wants to edit' : 'Wants to view'}</div>
                </div>
                <AccessRequestDecision documentId={documentId} requestId={request.id} requested={request.role_requested === 'edit' ? 'edit' : 'view'}
                  closedMessage={closedRequests.closedMessageFor(request.id)}
                  onClosed={(requestId, message) => closedRequests.markClosed(requestId, message)}
                  onDone={() => { closedRequests.dismiss(request.id); void requests.mutate(); void shares.mutate(); }} />
              </div>
            ))}
            {droppedRequests.map(({ requestId, message }) => (
              <ClosedAccessRequest key={`closed-request:${requestId}`} message={message}
                onOk={() => { closedRequests.dismiss(requestId); void requests.mutate(); void shares.mutate(); }} />
            ))}
          </section>
        )}

        <section ref={whoSectionRef} aria-labelledby={whoId} className="flex min-w-0 flex-col gap-1">
          <h3 id={whoId} ref={whoHeadingRef} tabIndex={-1} className="eyebrow">Who has access</h3>
          <div className="flex min-w-0 items-center gap-3 py-1.5" data-general-access="true">
            <Tile size={32}><AccessIcon size={16} /></Tile>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px]" style={{ color: 'var(--on-surface)' }}>{access.line1}</div>
              {(access.line2 || access.listMembers) && (
                <div className="flex min-w-0 flex-wrap items-center gap-x-1 text-[12px]" style={muted}>
                  {access.line2 && <span className="min-w-0">{access.line2}</span>}
                  {access.listMembers && (
                    <>
                      <span aria-hidden="true">·</span>
                      <button type="button" aria-expanded={showMembers} aria-controls={membersListId} onClick={() => setShowMembers((open) => !open)}
                        className="deft-control deft-control-sm inline-flex items-center text-[12px] underline-offset-2 hover:underline" style={{ color: 'var(--primary)' }}>
                        {memberCount === undefined ? 'Show members' : `Show members (${memberCount})`}
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
            {access.roleText
              ? <span className="flex-shrink-0 text-[13px]" style={muted}>{access.roleText}</span>
              : access.manageHref && (
                <Link href={access.manageHref} className="deft-control deft-control-sm inline-flex flex-shrink-0 items-center justify-center rounded-md px-2 text-[13px]" style={{ color: 'var(--primary)' }}>
                  Manage
                </Link>
              )}
          </div>
          {access.listMembers && showMembers && (
            <div id={membersListId} className="ml-11 min-w-0">
              {driveMembers.error && !driveMembers.data ? (
                <p role="alert" className="text-[12px]" style={muted}>{LOAD_FAILED}</p>
              ) : !driveMembers.data ? (
                <div aria-hidden="true" className="skeleton h-5 w-40" />
              ) : (
                <ul aria-label="Drive members" className="flex min-w-0 flex-col">
                  {driveMembers.data.members.map((member) => (
                    <li key={member.id} className="flex min-w-0 items-center gap-2 py-1 text-[13px]">
                      <span className="min-w-0 flex-1 truncate" style={{ color: member.name ? 'var(--on-surface)' : 'var(--on-surface-variant)' }}>{driveMemberLabel(member)}</span>
                      {member.role in ROLE_LABEL && <span className="flex-shrink-0 text-[12px]" style={muted}>{ROLE_LABEL[member.role as keyof typeof ROLE_LABEL]}</span>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {shares.error && !shares.data ? (
            <div role="alert" className="flex min-w-0 flex-wrap items-center gap-2 text-[13px]" style={muted}>
              <span>{LOAD_FAILED}</span>
              <button type="button" onClick={() => { void shares.mutate(); }} className="deft-btn deft-btn-ghost deft-btn-sm">Try again</button>
            </div>
          ) : !shares.data ? (
            <div aria-busy="true" className="flex min-w-0 flex-col gap-2 py-1.5">
              <div className="skeleton h-9 w-full" />
              <div className="skeleton h-9 w-full" />
            </div>
          ) : shares.data.shares.length === 0 && folderLinks.length === 0 ? (
            <p className="text-[13px]" style={muted}>Not shared beyond the drive yet.</p>
          ) : (
            <>
            {folderLinks.length > 0 && (
              <ul aria-label="Chats with this document’s folder" className="flex min-w-0 flex-col">
                {folderLinks.map((link, index) => (
                  <li key={link.space_id ?? `hidden-${index}`} data-testid="share-folder-link" className="flex min-w-0 items-center gap-3 py-1.5">
                    <Tile size={28}><Hash size={14} /></Tile>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px]" style={{ color: link.space_name ? 'var(--on-surface)' : 'var(--on-surface-variant)' }}>
                        {link.space_name ? `#${link.space_name.replace(/^#+/, '')}` : 'A chat you can’t see'}
                      </div>
                      <div className="truncate text-[12px]" style={muted}>
                        {link.folder_name ? `Through the folder “${link.folder_name}”` : 'Through a folder this document is in'}
                      </div>
                    </div>
                    <span className="flex-shrink-0 text-[13px]" style={muted}>{ROLE_LABEL[link.role]}</span>
                  </li>
                ))}
              </ul>
            )}
            {shares.data.shares.length > 0 && (
            <ul aria-label="Shares" className="flex min-w-0 flex-col">
              {shares.data.shares.map((item, index) => {
                const label = shareLabel(item);
                const person = item.principal_type === 'user' && item.principal_id ? people.get(item.principal_id) : undefined;
                const sharer = item.shared_by ? people.get(item.shared_by)?.name ?? null : null;
                const when = formatRelative(item.created_at);
                return (
                  <li key={item.id} data-share-id={item.id} className="flex min-w-0 items-center gap-3 py-1.5">
                    {item.principal_type === 'space'
                      ? <Tile size={28}><Hash size={14} /></Tile>
                      : item.name
                        ? <PersonAvatar name={item.name} avatarUrl={person?.avatar_url ?? null} kind={person?.kind ?? null} isDefty={Boolean(person) && person?.id === deftyUserId} size={28} />
                        : <Tile size={28}><User size={14} /></Tile>}
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px]" style={{ color: item.name ? 'var(--on-surface)' : 'var(--on-surface-variant)' }}>{label}</div>
                      <div className="truncate text-[12px]" style={muted}>{sharer ? `Shared by ${sharer} · ${when}` : `Shared ${when}`}</div>
                    </div>
                    {item.role === 'full' ? (
                      <span className="flex-shrink-0 text-[13px]" style={muted}>{ROLE_LABEL.full}</span>
                    ) : (
                      <MenuSelect<ShareRole>
                        value={item.role}
                        options={SHARE_ROLE_OPTIONS}
                        onChange={(next) => { focusAfter.current = { shareId: item.id, index }; void changeRole(item, next); }}
                        ariaLabel={`Role for ${label}`}
                        variant="flat"
                        size="sm"
                        disabled={busy}
                        trailing={{ label: REMOVE_ACCESS, danger: true, onSelect: () => { focusAfter.current = { shareId: item.id, index }; void remove(item); } }}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
            )}
            </>
          )}
        </section>

        {canShareOutside && <OutsideLinksSection documentId={documentId} scope={scope} onShare={(link) => setOutside({ link })} />}
      </div>
    </AppDialog>
  );
}

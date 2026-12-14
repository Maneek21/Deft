'use client';

// Grant and Decline for a request for access (Connected Docs B3): Grant with
// a role menu set to the role asked for (Can view or Can edit only; anything
// else starts at Can view), and Decline. AccessRequestActions sits on the
// request's Inbox row; the Share dialog uses AccessRequestDecision for each
// pending request. The Inbox row is a link, so clicks here, the role menu's
// included (it renders in a portal but bubbles through this element), never
// follow it.
// Browser pass F3: when the answer says the request is already closed (someone
// else answered it, or the person who asked is gone), the row stays with that
// message on screen, Grant, Decline and the role menu disabled, and an OK
// button; onDone, which reloads the list and so removes the row, runs only
// when OK is pressed. A Grant or Decline that goes through still calls onDone
// at once.
// Fix round 2: a list refresh (the Inbox polls, both lists re-read on focus)
// can drop a closed request before OK. So the row also reports it to its
// parent (onClosed), and the parent keeps it with useClosedAccessRequests: a
// row the list still returns stays closed (closedMessage), and one it no
// longer returns is drawn as ClosedAccessRequest, a neutral row with only the
// message and OK, never the title, the requester or the role, since the reader
// may have lost access by then. Held only while the page or dialog is mounted.

import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { api } from '@/lib/api';
import { ACCESS_REQUEST_ROLE_OPTIONS, decideAccessRequest, requestedRole, type AccessRequestRole } from '@/lib/access-requests';
import type { AttentionItem } from '@/hooks/use-attention';
import { MenuSelect } from '@/components/controls/menu-select';

/** Answers after which the request is closed, whoever closed it: the message stays until OK, then its row goes. */
const CLOSED = new Set(['ALREADY_DECIDED', 'REQUESTER_GONE']);

const stop = (event: MouseEvent) => { event.preventDefault(); event.stopPropagation(); };

/** Grant (with its role menu) and Decline for the request `requestId` of `documentId`. */
export function AccessRequestDecision({ documentId, requestId, requested, onDone, closedMessage, onClosed }: {
  documentId: string; requestId: string; requested: AccessRequestRole; onDone: () => void;
  /** The parent's record that this request was closed in this session (useClosedAccessRequests), for a row drawn again. */
  closedMessage?: string | null;
  /** Tells the parent the request was closed by another answer, with the message shown. */
  onClosed?: (requestId: string, message: string) => void;
}) {
  const [role, setRole] = useState<AccessRequestRole>(requested);
  const [busy, setBusy] = useState(false);
  // An object, so that the same words a second time are said again.
  const [said, setMessage] = useState<{ text: string } | null>(null);
  // The request was closed by another answer: nothing more can be sent, and OK lets the list reload.
  const [ownClosed, setClosed] = useState(false);
  const closed = ownClosed || !!closedMessage;
  const message = said?.text ?? (closedMessage || null);
  const [acknowledged, setAcknowledged] = useState(false);
  const locked = busy || closed;
  // The pressed button is off while the answer is awaited, and the keyboard is off with it: what came of it takes it.
  const messageRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const active = document.activeElement;
    if (!said) return;
    if (!active || active === document.body || active.matches(':disabled')) messageRef.current?.focus({ preventScroll: true });
    messageRef.current?.scrollIntoView({ block: 'nearest' });
  }, [said]);

  const decide = async (decision: { grant: AccessRequestRole } | 'decline') => {
    if (locked) return;
    setBusy(true);
    const outcome = await decideAccessRequest(api, documentId, requestId, decision);
    if (outcome.ok) {
      // It is answered, so it stays off, also when the list cannot be read again and keeps the row.
      setMessage(null);
      onDone();
      return;
    }
    setBusy(false);
    setMessage({ text: outcome.message });
    if (outcome.code && CLOSED.has(outcome.code)) {
      setClosed(true);
      onClosed?.(requestId, outcome.message);
    }
  };

  const acknowledge = () => {
    if (acknowledged) return;
    // Keep the closed state as this row's own: the parent forgets it on OK, and the row stays locked until the reload drops it.
    setClosed(true);
    setMessage((now) => now ?? (message ? { text: message } : null));
    setAcknowledged(true);
    onDone();
  };

  return (
    <div className="flex flex-col items-start gap-1" onClick={stop}>
      <div className="flex flex-wrap items-center gap-2">
        <MenuSelect value={role} options={ACCESS_REQUEST_ROLE_OPTIONS} onChange={setRole} ariaLabel="Role to grant" size="sm" disabled={locked} />
        <button type="button" data-row-action="grant" disabled={locked} onClick={() => { void decide({ grant: role }); }}
          className="deft-control deft-control-sm inline-flex items-center rounded-md px-3 text-[12.5px] font-semibold text-white disabled:opacity-60"
          style={{ background: 'var(--accent-fill)' }}>Grant</button>
        <button type="button" data-row-action="decline" disabled={locked} onClick={() => { void decide('decline'); }}
          className="deft-control deft-control-sm inline-flex items-center rounded-md border px-3 text-[12.5px] font-medium disabled:opacity-60"
          style={{ color: 'var(--on-surface)', borderColor: 'var(--outline-variant)' }}>Decline</button>
      </div>
      {message && (
        <div className="flex flex-wrap items-center gap-2">
          <span ref={messageRef} role="alert" tabIndex={-1} className="text-[12px]" style={{ color: 'var(--error)' }}>{message}</span>
          {closed && !acknowledged && (
            <button type="button" data-row-action="ok" onClick={acknowledge}
              className="deft-control deft-control-sm inline-flex items-center rounded-md border px-3 text-[12.5px] font-medium"
              style={{ color: 'var(--on-surface)', borderColor: 'var(--outline-variant)' }}>OK</button>
          )}
        </div>
      )}
    </div>
  );
}

/** The request id of an access request's Inbox item. */
export function accessRequestIdOf(item: Pick<AttentionItem, 'metadata' | 'source_id'>): string {
  const metadata = item.metadata ?? {};
  return typeof metadata.access_request_id === 'string' ? metadata.access_request_id : item.source_id;
}

/** Grant and Decline on a request's Inbox row, from its item's metadata. */
export function AccessRequestActions({ item, onDone, closedMessage, onClosed }: {
  item: AttentionItem; onDone: () => void; closedMessage?: string | null; onClosed?: (requestId: string, message: string) => void;
}) {
  const metadata = item.metadata ?? {};
  const documentId = typeof metadata.document_id === 'string' ? metadata.document_id : '';
  return (
    <div className="mt-1.5">
      <AccessRequestDecision documentId={documentId} requestId={accessRequestIdOf(item)} requested={requestedRole(metadata)} onDone={onDone}
        closedMessage={closedMessage} onClosed={onClosed} />
    </div>
  );
}

/** `row` and `at`: which row of the list it was, and where. */
type ClosedEntry = { requestId: string; message: string; group: string; scope: string | null; row?: string; at?: string };

/**
 * Requests closed by another answer in this mounted page or dialog, until OK (fix round 2). Only the message is
 * kept, never the title, the requester or the role. `scope` is the session's cache scope: another session's
 * entries are never shown. Nothing is stored beyond this component's state.
 */
export function useClosedAccessRequests(scope: string | null | undefined) {
  const [entries, setEntries] = useState<ClosedEntry[]>([]);
  const current = scope ?? null;

  /** Records `requestId` as closed, shown in `group` (an Inbox lane; '' for the Share dialog). */
  const markClosed = useCallback((requestId: string, message: string, group = '', place: { row?: string; at?: string } = {}) => {
    setEntries((list) => [...list.filter((entry) => entry.requestId !== requestId), { requestId, message, group, scope: current, ...place }]);
  }, [current]);

  /** Forgets `requestId` (its OK was pressed, or it was decided here); a request never recorded is ignored. */
  const dismiss = useCallback((requestId: string) => {
    setEntries((list) => (list.some((entry) => entry.requestId === requestId) ? list.filter((entry) => entry.requestId !== requestId) : list));
  }, []);

  /** The message for a request the list still returns, when it was closed in this session. */
  const closedMessageFor = useCallback((requestId: string) => entries
    .find((entry) => entry.requestId === requestId && entry.scope === current)?.message ?? null, [entries, current]);

  /** The closed requests of `group` that `liveIds` (what the list returns now) no longer holds. */
  const droppedFrom = useCallback((group: string, liveIds: readonly string[]) => entries
    .filter((entry) => entry.scope === current && entry.group === group && !liveIds.includes(entry.requestId))
    .map(({ requestId, message, row, at }) => ({ requestId, message, row, at })), [entries, current]);

  return { markClosed, dismiss, closedMessageFor, droppedFrom };
}

/** A closed request the list no longer returns: only its message and OK, nothing about the document or who asked. */
export function ClosedAccessRequest({ message, onOk, row }: { message: string; onOk: () => void; /** The row it was, in a list that keeps the keyboard's place. */ row?: string }) {
  return (
    <div data-closed-access-request="" data-notification={row} className="flex min-w-0 flex-wrap items-center gap-2 px-1 py-2" onClick={stop}>
      <span role="status" tabIndex={-1} className="min-w-0 text-[12px] [overflow-wrap:anywhere]" style={{ color: 'var(--error)' }}>{message}</span>
      <button type="button" data-row-action="ok" onClick={onOk}
        className="deft-control deft-control-sm inline-flex items-center rounded-md border px-3 text-[12.5px] font-medium"
        style={{ color: 'var(--on-surface)', borderColor: 'var(--outline-variant)' }}>OK</button>
    </div>
  );
}

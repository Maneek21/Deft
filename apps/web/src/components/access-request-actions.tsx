'use client';

// Grant and Decline for a request for access (Connected Docs B3): Grant with
// a role menu set to the role asked for (Can view or Can edit only; anything
// else starts at Can view), and Decline. AccessRequestActions sits on the
// request's Inbox row; the Share dialog uses AccessRequestDecision for each
// pending request. The Inbox row is a link, so clicks here, the role menu's
// included (it renders in a portal but bubbles through this element), never
// follow it.

import { useState, type MouseEvent } from 'react';
import { api } from '@/lib/api';
import { ACCESS_REQUEST_ROLE_OPTIONS, decideAccessRequest, requestedRole, type AccessRequestRole } from '@/lib/access-requests';
import type { AttentionItem } from '@/hooks/use-attention';
import { MenuSelect } from '@/components/controls/menu-select';

/** Answers after which the request is closed, whoever closed it: its row goes. */
const CLOSED = new Set(['ALREADY_DECIDED', 'REQUESTER_GONE']);

const stop = (event: MouseEvent) => { event.preventDefault(); event.stopPropagation(); };

/** Grant (with its role menu) and Decline for the request `requestId` of `documentId`. */
export function AccessRequestDecision({ documentId, requestId, requested, onDone }: {
  documentId: string; requestId: string; requested: AccessRequestRole; onDone: () => void;
}) {
  const [role, setRole] = useState<AccessRequestRole>(requested);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const decide = async (decision: { grant: AccessRequestRole } | 'decline') => {
    setBusy(true);
    const outcome = await decideAccessRequest(api, documentId, requestId, decision);
    setBusy(false);
    if (outcome.ok) {
      setMessage(null);
      onDone();
      return;
    }
    setMessage(outcome.message);
    if (outcome.code && CLOSED.has(outcome.code)) onDone();
  };

  return (
    <div className="flex flex-col items-start gap-1" onClick={stop}>
      <div className="flex flex-wrap items-center gap-2">
        <MenuSelect value={role} options={ACCESS_REQUEST_ROLE_OPTIONS} onChange={setRole} ariaLabel="Role to grant" size="sm" disabled={busy} />
        <button type="button" disabled={busy} onClick={() => { void decide({ grant: role }); }}
          className="deft-control deft-control-sm inline-flex items-center rounded-md px-3 text-[12.5px] font-semibold text-white disabled:opacity-60"
          style={{ background: 'var(--primary-container)' }}>Grant</button>
        <button type="button" disabled={busy} onClick={() => { void decide('decline'); }}
          className="deft-control deft-control-sm inline-flex items-center rounded-md border px-3 text-[12.5px] font-medium disabled:opacity-60"
          style={{ color: 'var(--on-surface)', borderColor: 'var(--outline-variant)' }}>Decline</button>
      </div>
      {message && <span role="alert" className="text-[12px]" style={{ color: 'var(--error)' }}>{message}</span>}
    </div>
  );
}

/** Grant and Decline on a request's Inbox row, from its item's metadata. */
export function AccessRequestActions({ item, onDone }: { item: AttentionItem; onDone: () => void }) {
  const metadata = item.metadata ?? {};
  const documentId = typeof metadata.document_id === 'string' ? metadata.document_id : '';
  const requestId = typeof metadata.access_request_id === 'string' ? metadata.access_request_id : item.source_id;
  return (
    <div className="mt-2">
      <AccessRequestDecision documentId={documentId} requestId={requestId} requested={requestedRole(metadata)} onDone={onDone} />
    </div>
  );
}

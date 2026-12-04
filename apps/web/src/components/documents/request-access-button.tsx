'use client';

// Request access (Connected Docs B3), on the locked card in chat and on the
// no-access page: "Request access" with a role menu (Can view, the default,
// or Can edit), then "Request sent", disabled. Someone who can already open
// the document (ALREADY_HAS_ACCESS) gets "Open". The answer never says
// whether the document exists (POST /api/documents/:id/access-requests is
// 202 either way), so neither does this.

import { useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { ACCESS_REQUEST_ROLE_OPTIONS, sendAccessRequest, type AccessRequestOutcome, type AccessRequestRole } from '@/lib/access-requests';
import { MenuSelect } from '@/components/controls/menu-select';

export type RequestAccessState = 'idle' | 'sending' | 'sent' | 'has_access' | 'error';

/** Where the button stands after an answer. */
export function requestAccessStateAfter(outcome: AccessRequestOutcome): RequestAccessState {
  if (outcome.ok) return 'sent';
  return outcome.code === 'ALREADY_HAS_ACCESS' ? 'has_access' : 'error';
}

const BUTTON = 'deft-control deft-control-sm inline-flex items-center self-start rounded-md text-left text-[12px] font-semibold disabled:cursor-not-allowed disabled:opacity-60';

/** The button in each state (the tests render this one). */
export function RequestAccessView({ documentId, state, role, message, onRole, onSend }: {
  documentId: string; state: RequestAccessState; role: AccessRequestRole; message?: string | null;
  onRole: (role: AccessRequestRole) => void; onSend: () => void;
}) {
  if (state === 'has_access') {
    return <Link href={`/d/${documentId}`} className={BUTTON} style={{ color: 'var(--primary)' }}>Open</Link>;
  }
  if (state === 'sent') return <button type="button" disabled className={BUTTON} style={{ color: 'var(--on-surface-variant)' }}>Request sent</button>;
  if (state === 'sending') return <button type="button" disabled className={BUTTON} style={{ color: 'var(--on-surface-variant)' }}>Sending…</button>;
  return (
    <span className="flex flex-col items-start gap-1">
      <span className="inline-flex items-center gap-1.5">
        <button type="button" onClick={onSend} className={BUTTON} style={{ color: 'var(--primary)' }}>Request access</button>
        <MenuSelect value={role} options={ACCESS_REQUEST_ROLE_OPTIONS} onChange={onRole} ariaLabel="Access to ask for" size="sm" variant="flat" />
      </span>
      {state === 'error' && message && (
        <span role="alert" className="text-[12px]" style={{ color: 'var(--error)' }}>{message}</span>
      )}
    </span>
  );
}

/** Request access to `documentId`, held for this mount. */
export function RequestAccessButton({ documentId }: { documentId: string }) {
  const [role, setRole] = useState<AccessRequestRole>('view');
  const [state, setState] = useState<RequestAccessState>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const send = async () => {
    setState('sending');
    const outcome = await sendAccessRequest(api, documentId, role);
    setMessage(outcome.ok ? null : outcome.message);
    setState(requestAccessStateAfter(outcome));
  };
  return <RequestAccessView documentId={documentId} state={state} role={role} message={message} onRole={setRole} onSend={() => { void send(); }} />;
}

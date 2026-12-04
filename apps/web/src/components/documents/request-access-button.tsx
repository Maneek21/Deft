'use client';

// Request access (Connected Docs B3). Stub: commit A of CONN-B3.

export type RequestAccessState = 'idle' | 'sending' | 'sent' | 'has_access' | 'error';

export function requestAccessStateAfter(_outcome: { ok: true } | { ok: false; code: string | null; message: string }): RequestAccessState {
  return 'idle';
}

export function RequestAccessView(_props: {
  documentId: string; state: RequestAccessState; role: 'view' | 'edit'; message?: string | null;
  onRole: (role: 'view' | 'edit') => void; onSend: () => void;
}) {
  return null;
}

export function RequestAccessButton(_props: { documentId: string }) {
  return null;
}

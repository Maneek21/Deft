'use client';

// "Agent edits to shared documents" (spec 5.7, "How an edit lands"; plan Task
// M9): each person chooses how an agent's edit they ask for lands, from M5's
// GET/PATCH /api/document-settings { agent_edit_mode } (their own setting in
// this workspace, `suggest_when_open` when none is saved). A choice saves at
// once. Saying "just do it" or "suggest it" in a request still overrides it.

import { useState } from 'react';
import useSWR from 'swr';
import { api } from '@/lib/api';
import { documentSettingsKey, fetchScopedJson, type SessionScope } from './document-keys';

export type AgentEditMode = 'direct' | 'suggest' | 'suggest_when_open';

export const AGENT_EDIT_MODE_OPTIONS: ReadonlyArray<{ value: AgentEditMode; label: string }> = [
  { value: 'direct', label: 'Apply straight in' },
  { value: 'suggest', label: 'Always suggest first' },
  { value: 'suggest_when_open', label: 'Suggest only when someone else has the document open (default)' },
];

const SAVE_FAILED = 'Could not save the setting. Try again.';

/** Saves the setting; answers the mode the server saved, or a message. */
export async function saveAgentEditMode(client: { patch: (path: string, body: unknown) => Promise<Response> }, mode: AgentEditMode):
  Promise<{ ok: true; mode: AgentEditMode } | { ok: false; message: string }> {
  try {
    const res = await client.patch('/api/document-settings', { agent_edit_mode: mode });
    if (!res.ok) return { ok: false, message: SAVE_FAILED };
    const body = await res.json().catch(() => null) as { agent_edit_mode?: unknown } | null;
    const saved = AGENT_EDIT_MODE_OPTIONS.find((option) => option.value === body?.agent_edit_mode)?.value;
    return saved ? { ok: true, mode: saved } : { ok: false, message: SAVE_FAILED };
  } catch {
    return { ok: false, message: SAVE_FAILED };
  }
}

export function AgentEditSetting({ scope }: { scope: SessionScope }) {
  const key = documentSettingsKey(scope);
  const settings = useSWR<{ agent_edit_mode: AgentEditMode }>(key, fetchScopedJson, { revalidateOnFocus: false });
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const current = settings.data?.agent_edit_mode;

  const choose = async (mode: AgentEditMode) => {
    if (saving || mode === current) return;
    setSaving(true);
    setMessage(null);
    const outcome = await saveAgentEditMode(api, mode);
    if (outcome.ok) {
      await settings.mutate({ agent_edit_mode: outcome.mode }, { revalidate: false });
      setMessage({ ok: true, text: 'Saved.' });
    } else {
      setMessage({ ok: false, text: outcome.message });
    }
    setSaving(false);
  };

  return (
    <fieldset className="min-w-0 space-y-2" disabled={saving || !current}>
      <legend className="text-[13px] font-semibold" style={{ color: 'var(--foreground)' }}>Agent edits to shared documents</legend>
      <p className="text-[11px] leading-5" style={{ color: 'var(--muted)' }}>
        When you ask Defty or another agent to edit a document. Saying &ldquo;just do it&rdquo; or &ldquo;suggest it&rdquo; in a request overrides this.
      </p>
      {settings.error && !current && (
        <p role="alert" className="text-[12px]" style={{ color: 'var(--status-red)' }}>Could not load this setting.</p>
      )}
      <div className="grid gap-2">
        {AGENT_EDIT_MODE_OPTIONS.map((option) => (
          <label
            key={option.value}
            className="flex min-h-[44px] items-center gap-3 rounded-lg px-3 py-2"
            style={{ background: 'var(--surface-container-low)', border: '1px solid var(--border)' }}
          >
            <input
              type="radio"
              name="agent_edit_mode"
              value={option.value}
              checked={current === option.value}
              onChange={() => { void choose(option.value); }}
              className="h-4 w-4 shrink-0"
            />
            <span className="min-w-0 text-[13px]" style={{ color: 'var(--foreground)' }}>{option.label}</span>
          </label>
        ))}
      </div>
      {message && (
        <p role={message.ok ? 'status' : 'alert'} className="text-[12px]" style={{ color: message.ok ? 'var(--status-green)' : 'var(--status-red)' }}>
          {message.text}
        </p>
      )}
    </fieldset>
  );
}

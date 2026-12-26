'use client';

// "Agent edits to shared documents" (spec 5.7, "How an edit lands"; plan Task
// M9, moved to Settings → Documents in U11, design 3.10): each person chooses
// how an agent's edit they ask for lands, from M5's GET/PATCH
// /api/document-settings { agent_edit_mode } (their own setting in this
// workspace, `suggest_when_open` when none is saved). A choice saves at once.
// Saying "just do it" or "suggest it" in a request still overrides it.

import { useEffect, useRef, useState } from 'react';
import useSWR from 'swr';
import { Check } from 'lucide-react';
import { api } from '@/lib/api';
import { AGENT_EDIT_MODE_DESCRIPTION, AGENT_EDIT_MODE_LABEL, type AgentEditMode } from '@/lib/document-copy';
import { ChoiceList, type Choice } from '@/components/controls/choice-list';
import { Callout } from '@/components/controls/callout';
import { documentSettingsKey, fetchScopedJson, type SessionScope } from './document-keys';

export type { AgentEditMode };

/** The design's order: the recommended mode first. */
const ORDER: ReadonlyArray<AgentEditMode> = ['suggest_when_open', 'suggest', 'direct'];

/** Kept for compatibility (value and label), now from document-copy. */
export const AGENT_EDIT_MODE_OPTIONS: ReadonlyArray<{ value: AgentEditMode; label: string }> =
  ORDER.map((value) => ({ value, label: AGENT_EDIT_MODE_LABEL[value] }));

const CHOICES: ReadonlyArray<Choice<AgentEditMode>> = ORDER.map((value) => ({
  value,
  label: AGENT_EDIT_MODE_LABEL[value],
  description: AGENT_EDIT_MODE_DESCRIPTION[value],
  ...(value === 'suggest_when_open' ? { badge: 'Recommended' } : {}),
}));

const SAVE_FAILED = 'Could not save the setting. Try again.';
const SAVED_FOR_MS = 3000;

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
  // The card being saved shows as chosen until the server answers; a failure puts the server's value back.
  const [pending, setPending] = useState<AgentEditMode | null>(null);
  const [phase, setPhase] = useState<'saving' | 'saved' | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (savedTimer.current) clearTimeout(savedTimer.current); }, []);
  const current = settings.data?.agent_edit_mode;

  const choose = async (mode: AgentEditMode) => {
    if (pending || mode === current) return;
    if (savedTimer.current) clearTimeout(savedTimer.current);
    setPending(mode);
    setPhase('saving');
    setFailed(null);
    const outcome = await saveAgentEditMode(api, mode);
    if (outcome.ok) {
      await settings.mutate({ agent_edit_mode: outcome.mode }, { revalidate: false });
      setPending(null);
      setPhase('saved');
      savedTimer.current = setTimeout(() => setPhase(null), SAVED_FOR_MS);
    } else {
      setPending(null);
      setPhase(null);
      setFailed(outcome.message);
    }
  };

  const status = phase === 'saving' ? (
    <span className="shrink-0 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Saving…</span>
  ) : phase === 'saved' ? (
    <span className="inline-flex shrink-0 items-center gap-1 text-[12px] font-medium" style={{ color: 'var(--status-green)' }}>
      <Check size={14} aria-hidden="true" /> Saved
    </span>
  ) : null;

  return (
    <section id="agent-edits" aria-labelledby="agent-edits-heading" className="min-w-0 scroll-mt-6">
      <h2 id="agent-edits-heading" className="deft-section-title" style={{ color: 'var(--on-surface)' }}>
        Agent edits to shared documents
      </h2>
      <p className="mt-1 text-[13px] leading-5" style={{ color: 'var(--on-surface-variant)' }}>
        When you ask Defty or another agent to change a document.
      </p>
      <div className="mt-4 flex flex-col gap-3">
        {current ? (
          <ChoiceList
            name="agent_edit_mode"
            ariaLabel="Agent edits to shared documents"
            value={pending ?? current}
            options={CHOICES}
            onChange={(mode) => { void choose(mode); }}
            status={status}
          />
        ) : settings.error ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
            <span>Couldn&apos;t load this setting.</span>
            <button type="button" className="deft-btn deft-btn-secondary" onClick={() => { void settings.mutate(); }}>Try again</button>
          </div>
        ) : (
          <div aria-busy="true" aria-label="Loading" className="flex flex-col gap-2">
            {[0, 1, 2].map((i) => <div key={i} className="skeleton h-16 rounded-xl" />)}
          </div>
        )}
        {failed && <Callout tone="error" urgent>{failed}</Callout>}
      </div>
      <p className="mt-3 text-[12px] leading-5" style={{ color: 'var(--on-surface-variant)' }}>
        Saying &ldquo;just do it&rdquo; or &ldquo;suggest it&rdquo; in a request overrides this for that request. Drives that require suggestions, and workspaces on Conservative trust, always suggest. Defty and the workspace&apos;s agents also always suggest in documents and sheets that guests can open.
      </p>
    </section>
  );
}

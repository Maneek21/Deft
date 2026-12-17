'use client';

// "Show changes" in the History tab (S6, ruling 1): the changes between any
// two versions in the list, or a version and the document now, from S5's
// server compare, which credits each change. "Agents only" keeps the changes
// an agent made. It reads the versions History already listed (no second
// list); History's own compare-with-current, naming and restore are
// unchanged.

import { useState } from 'react';
import { GitCompare } from 'lucide-react';
import { formatRelative } from '@/lib/time';
import { versionDisplayLabel, type VersionKind } from '@/lib/version-labels';
import { Checkbox } from '@/components/controls/checkbox';
import { MenuSelect, type MenuSelectOption } from '@/components/controls/menu-select';
import { CompareView } from './compare-view';
import type { SessionScope } from './document-keys';

type Version = { id: string; kind: VersionKind; name: string | null; agent_user_id: string | null; created_at: string };

export const CURRENT = 'current';

export function ChangesPanel({ documentId, scope, names, versions }: {
  documentId: string; scope: SessionScope; names: ReadonlyMap<string, string>;
  /** History's versions, newest first. */
  versions: readonly Version[];
}) {
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState<string | null>(null);
  const [to, setTo] = useState<string>(CURRENT);
  const [agentsOnly, setAgentsOnly] = useState(false);
  // Once shown, the changes follow the selections.
  const [shown, setShown] = useState(false);
  if (versions.length === 0) return null;

  const options: Array<MenuSelectOption<string>> = versions.map((version) => ({
    value: version.id, label: `${versionDisplayLabel(version, names)} · ${formatRelative(version.created_at)}`,
  }));
  // A version gone from the list (a later page, thinned history) falls back to the newest.
  const fromValue = from && versions.some((version) => version.id === from) ? from : versions[0]!.id;
  const toValue = to === CURRENT || versions.some((version) => version.id === to) ? to : CURRENT;
  const same = fromValue === toValue;

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} aria-expanded={false} className="deft-btn deft-btn-sm deft-btn-secondary self-start">
        <GitCompare size={14} strokeWidth={1.75} />
        Show changes
      </button>
    );
  }
  return (
    <section aria-label="Show changes" className="flex min-w-0 flex-col gap-2 rounded-lg border p-3 max-[720px]:gap-3 pointer-coarse:gap-3" style={{ background: 'var(--surface-container)', borderColor: 'var(--ghost-border)' }}>
      <div className="flex min-w-0 items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>Show changes</h3>
        <button type="button" onClick={() => { setOpen(false); setShown(false); }} aria-expanded className="deft-btn deft-btn-sm deft-btn-ghost">
          Hide
        </button>
      </div>
      <div className="flex min-w-0 flex-col gap-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
        <span aria-hidden>From</span>
        <MenuSelect value={fromValue} options={options} onChange={setFrom} ariaLabel="From version" size="sm" />
      </div>
      <div className="flex min-w-0 flex-col gap-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
        <span aria-hidden>To</span>
        <MenuSelect value={toValue} options={[{ value: CURRENT, label: 'Current document' }, ...options]} onChange={setTo} ariaLabel="To version" size="sm" />
      </div>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <Checkbox checked={agentsOnly} onChange={setAgentsOnly} label="Agents only" />
        {!shown && (
          <button type="button" disabled={same} onClick={() => setShown(true)} className="deft-btn deft-btn-sm deft-btn-primary">
            Show changes
          </button>
        )}
      </div>
      {same && <p className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Pick two different versions.</p>}
      {shown && !same && (
        <CompareView documentId={documentId} scope={scope} from={fromValue} to={toValue} agentsOnly={agentsOnly} names={names} />
      )}
    </section>
  );
}

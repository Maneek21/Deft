'use client';

import { useState, useEffect, useRef } from 'react';
import { isComposingKey } from '@/lib/composing-key';
import { api } from '@/lib/api';
import { sendTaskChange } from '@/lib/task-change';
import { isRefusedForGood, noticeOfRefusal, startTaskChange, tryChangeAgain } from '@/lib/task-saves';
import { Plus, X } from 'lucide-react';
import { AnchoredOverlay } from './overlay-primitives';
import { TaskLabelChip } from './task-label-chip';
import { useToast, withdrawToast } from './toast';

type Label = {
  id: string;
  name: string;
  color: string;
};

type Props = {
  taskId: string;
  appliedLabels: Label[];
};

const PALETTE = ['#DC2626', '#F59E0B', '#10B981', '#3B82F6', '#8B5CF6', '#EC4899', '#14B8A6', '#6366F1'];

function colorFor(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  return PALETTE[Math.abs(h) % PALETTE.length];
}

export function LabelPicker({ taskId, appliedLabels }: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [allLabels, setAllLabels] = useState<Label[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadCount, setLoadCount] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const toast = useToast();

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    setLoadFailed(false);
    api.get('/api/tasks/labels').then(async res => {
      if (res.ok) {
        const data = await res.json();
        setAllLabels(data.map((l: any) => ({ id: l.id, name: l.name, color: l.color })));
      } else {
        setLoadFailed(true);
      }
    }).catch(() => setLoadFailed(true)).finally(() => setLoading(false));
    setTimeout(() => inputRef.current?.focus(), 50);
  }, [open, loadCount]);

  const appliedIds = new Set(appliedLabels.map(l => l.id));
  const trimmed = query.trim();
  const filtered = allLabels.filter(l =>
    l.name.toLowerCase().includes(trimmed.toLowerCase()) && !appliedIds.has(l.id)
  );
  const exactExists = allLabels.some(l => l.name.toLowerCase() === trimmed.toLowerCase());
  const canCreate = !loadFailed && trimmed.length > 0 && !exactExists;

  /** Adds or takes off one label. Answers why not, or null. A label that is so already is no refusal. */
  const change = async (label: Label, on: boolean, tryAgain = false): Promise<{ reason: string; code: string } | null> => {
    const path = `/api/tasks/${taskId}/labels`;
    const own = startTaskChange(taskId, [`label.${label.id}`]);
    const answer = await own.send(() => sendTaskChange(() => (on
      ? api.post(path, { label_id: label.id }, { keepalive: true })
      : api.fetch(`${path}/${label.id}`, { method: 'DELETE', keepalive: true }))));
    if (!answer) return null;
    const already = !answer.ok && (on ? answer.code === 'CONFLICT' : answer.error === 'Label not attached to task');
    if (!answer.ok && !already) return own.failed() ? answer : null;
    own.saved({ label: { ...label, on } }, tryAgain);
    return null;
  };
  const changeLabel = async (label: Label, on: boolean) => {
    const refusal = await change(label, on);
    if (refusal) sayRefused(label, on, refusal);
  };
  const sayRefused = (label: Label, on: boolean, { reason, code }: { reason: string; code: string }) => {
    const thing = `label.${label.id}`;
    toast({
      message: `The label “${label.name}” was not ${on ? 'added' : 'removed'}. ${reason}`,
      tone: 'error',
      once: noticeOfRefusal(taskId, thing, code),
      ...(!isRefusedForGood(code) && { action: { label: 'Try again', run: tryChangeAgain(taskId, thing, async () => {
        const refusal = await change(label, on, true);
        if (!isRefusedForGood(refusal?.code)) return refusal;
        // Another message in the place of this one, once this one has let the keyboard go.
        setTimeout(() => sayRefused(label, on, refusal!));
        return null;
      }) } }),
    });
  };

  const createAndApply = async () => {
    if (!trimmed) return;
    const created = await sendTaskChange(() => api.post('/api/tasks/labels', { name: trimmed, color: colorFor(trimmed) }));
    if (!created.ok) {
      toast({ message: `The label “${trimmed}” was not created. ${created.reason}`, tone: 'error', once: `label-create:${trimmed}` });
      // It may be there all the same, when only the answer was lost: then the list offers it.
      setLoadCount((count) => count + 1);
      return;
    }
    withdrawToast(`label-create:${trimmed}`);
    const label: Label = { id: created.data.id, name: created.data.name, color: created.data.color };
    setAllLabels(prev => [...prev, label]);
    setQuery('');
    await changeLabel(label, true);
  };

  return (
    <div className="flex flex-wrap items-center gap-1">
      {appliedLabels.map((label) => (
        <TaskLabelChip key={label.id} name={label.name} color={label.color}>
          <button type="button" onClick={() => void changeLabel(label, false)} className="-mr-1 flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full hover:bg-[var(--surface-container-highest)] [@media(hover:none)]:-mr-2 [@media(hover:none)]:h-11 [@media(hover:none)]:w-11" aria-label={`Remove ${label.name}`}>
            <X size={12} aria-hidden="true" />
          </button>
        </TaskLabelChip>
      ))}
      <button ref={anchorRef} type="button" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)} className="deft-btn deft-btn-ghost deft-btn-sm">
        <Plus size={14} aria-hidden="true" />
        Label
      </button>

      <AnchoredOverlay open={open} onClose={() => setOpen(false)} anchorRef={anchorRef} width={240} align="start" ariaLabel="Labels">
        <div className="px-2 pb-1">
          <input
            ref={inputRef}
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && canCreate && !isComposingKey(e)) createAndApply(); }}
            aria-label="Search or create label"
            placeholder="Search or create label..."
            className="deft-input min-h-8 px-2 text-[13px]"
          />
        </div>

        <div className="max-h-56 overflow-y-auto">
          {filtered.map(label => (
            <button key={label.id} type="button" onClick={() => { void changeLabel(label, true); setQuery(''); }} className="deft-menu-item mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2 px-2 py-1.5 text-left text-[13px]">
              <span aria-hidden="true" className="h-2 w-2 flex-shrink-0 rounded-full" style={{ background: label.color }} />
              <span className="min-w-0 truncate">{label.name}</span>
            </button>
          ))}

          {canCreate && (
            <button type="button" onClick={createAndApply} className="deft-menu-item mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2 px-2 py-1.5 text-left text-[13px] text-[var(--primary)]">
              <Plus size={14} aria-hidden="true" className="flex-shrink-0" />
              <span className="min-w-0 truncate">Create &ldquo;{trimmed}&rdquo;</span>
            </button>
          )}

          {loadFailed ? (
            <div role="alert" className="flex items-center justify-between gap-2 px-3 py-1.5 text-[13px] text-[var(--on-surface-variant)]">
              Labels could not load.
              <button type="button" onClick={() => setLoadCount((count) => count + 1)} className="deft-btn deft-btn-secondary deft-btn-sm">Retry</button>
            </div>
          ) : filtered.length === 0 && !canCreate && (
            <p className="px-3 py-2 text-[13px] text-[var(--outline)]">{loading ? 'Loading...' : 'No labels found'}</p>
          )}
        </div>
      </AnchoredOverlay>
    </div>
  );
}

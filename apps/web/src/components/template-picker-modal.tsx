'use client';

import { useState, useEffect, useRef } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { dateKeyInUserTimezone } from '@/lib/time';
import { appliedMessage, countTasks, isBuiltIn, taskCount, type TaskTemplate } from '@/lib/task-templates';
import { useApplyTemplate } from '@/lib/use-apply-template';
import { AppDialog } from '@/components/overlay-primitives';
import { Callout } from '@/components/controls/callout';
import { TemplateStart } from '@/components/template-start';
import { TemplateTaskList } from '@/components/template-task-list';
import { useToast } from '@/components/toast';

export function TemplatePickerModal({
  projectId,
  onClose,
  onApplied,
}: {
  projectId: string;
  onClose: () => void;
  onApplied: (count: number) => void;
}) {
  const [templates, setTemplates] = useState<TaskTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [start, setStart] = useState(() => dateKeyInUserTimezone(new Date()));
  const [loadFailed, setLoadFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const { apply, applying, error, clearError } = useApplyTemplate();
  const { user } = useAuth();
  const toast = useToast();
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    async function load() {
      setLoading(true);
      setLoadFailed(false);
      try {
        const res = await api.get('/api/task-templates');
        if (!active) return;
        if (res.ok) {
          const body = await res.json();
          if (!active) return;
          setTemplates(body.templates ?? []);
        } else setLoadFailed(true);
      } catch {
        if (!active) return;
        setLoadFailed(true);
      }
      if (active) setLoading(false);
    }
    void load();
    return () => { active = false; };
  }, [reload]);

  const selected = templates.find((t) => t.id === selectedId) ?? null;
  const close = () => { if (!applying) onClose(); };

  async function submit() {
    if (!selected || !start) return;
    const applied = await apply(projectId, selected, start);
    if (!applied || !mounted.current) return;
    toast({ message: appliedMessage(selected.name, applied) });
    onApplied(applied.count);
  }

  const groups = [
    { label: 'Your workspace', items: templates.filter((template) => !isBuiltIn(template)) },
    { label: 'Built-in', items: templates.filter(isBuiltIn) },
  ].filter((group) => group.items.length > 0);

  return (
    <AppDialog
      title="Apply a template"
      width={720}
      onClose={close}
      headerActions={
        <button type="button" onClick={close} aria-label="Close" className="deft-icon-button">
          <X size={16} aria-hidden="true" />
        </button>
      }
      footer={
        <div className="flex flex-col gap-3">
          {selected && <TemplateStart template={selected} start={start} disabled={applying} onChange={(day) => { setStart(day); clearError(); }} />}
          {error && <p role="alert" className="text-[13px] leading-5 text-[var(--danger)]">{error}</p>}
          <div className="flex items-center justify-end gap-2">
            <button type="button" onClick={close} disabled={applying} className="deft-btn deft-btn-secondary">
              Cancel
            </button>
            <button type="button" onClick={() => void submit()} disabled={!selected || !start || applying} aria-busy={applying} className="deft-btn deft-btn-primary">
              {applying ? 'Applying…' : 'Apply template'}
            </button>
          </div>
        </div>
      }
    >
      <div className="flex flex-col gap-3 md:min-h-[240px] md:flex-row md:gap-4">
        {/* Template list */}
        <div className="min-w-0 flex-1 space-y-3">
          {loading && (
            <p role="status" className="text-[13px] text-[var(--outline)]">
              Loading templates…
            </p>
          )}
          {!loading && loadFailed && (
            <Callout tone="error" action={<button type="button" onClick={() => setReload((n) => n + 1)} className="deft-btn deft-btn-secondary deft-btn-sm"><RefreshCw size={12} aria-hidden="true" /> Retry</button>}>
              Templates could not be loaded.
            </Callout>
          )}
          {!loading && !loadFailed && templates.length === 0 && (
            <div className="text-[13px] text-[var(--on-surface-variant)]">
              <p>No templates available.</p>
              {user?.role !== 'guest' && <p className="mt-1 text-[12px] text-[var(--outline)]">In Tasks, open a project’s menu and choose Save as template.</p>}
            </div>
          )}
          {groups.map((group) => (
            <div key={group.label} role="group" aria-label={group.label} className="space-y-1">
              <p aria-hidden="true" className="deft-label">{group.label}</p>
              {group.items.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  aria-pressed={selectedId === tpl.id}
                  data-selected={selectedId === tpl.id ? 'true' : undefined}
                  disabled={applying}
                  className="deft-list-row block w-full text-left"
                  onClick={() => { setSelectedId(tpl.id); clearError(); }}
                >
                  <span className="block text-[14px] font-medium [overflow-wrap:anywhere]">
                    {tpl.name}
                  </span>
                  <span className="deft-label deft-num block">
                    {taskCount(countTasks(tpl.tasks))}
                  </span>
                </button>
              ))}
            </div>
          ))}
        </div>

        {/* Preview panel */}
        <div className="min-w-0 flex-1 rounded-[var(--radius-md)] bg-[var(--surface-container-low)] p-3">
          {selected ? (
            <>
              {selected.description && (
                <p className="mb-3 whitespace-pre-line text-[13px] text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">
                  {selected.description}
                </p>
              )}
              <TemplateTaskList tasks={selected.tasks} start={start || undefined} />
            </>
          ) : (
            <p className="text-[13px] text-[var(--outline)]">
              Select a template to preview its tasks.
            </p>
          )}
        </div>
      </div>
    </AppDialog>
  );
}

'use client';

import { useState, useEffect } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { api } from '@/lib/api';
import { AppDialog } from '@/components/overlay-primitives';
import { Callout } from '@/components/controls/callout';

type TemplateTask = {
  title: string;
  due_offset_days?: number;
};

type Template = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  tasks: TemplateTask[];
};

export function TemplatePickerModal({
  projectId,
  onClose,
  onApplied,
}: {
  projectId: string;
  onClose: () => void;
  onApplied: (count: number) => void;
}) {
  const [templates, setTemplates] = useState<Template[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    async function load() {
      setLoading(true);
      setLoadFailed(false);
      try {
        const res = await api.get('/api/task-templates');
        if (res.ok) {
          const body = await res.json();
          setTemplates(body.templates ?? []);
        } else setLoadFailed(true);
      } catch {
        setLoadFailed(true);
      }
      setLoading(false);
    }
    load();
  }, [reload]);

  const selected = templates.find((t) => t.id === selectedId) ?? null;

  async function apply() {
    if (!selectedId) return;
    setApplying(true);
    setErrorMsg(null);
    try {
      const res = await api.post(`/api/projects/${projectId}/apply-template`, {
        template_id: selectedId,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: 'Failed' }));
        throw new Error(body.error ?? 'Failed to apply template');
      }
      const body = (await res.json()) as { count: number };
      onApplied(body.count);
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setApplying(false);
    }
  }

  return (
    <AppDialog
      title="Apply a template"
      width={672}
      onClose={onClose}
      headerActions={
        <button type="button" onClick={onClose} aria-label="Close" className="deft-icon-button">
          <X size={16} aria-hidden="true" />
        </button>
      }
      footer={
        <div className="flex items-center justify-end gap-2">
          <button type="button" onClick={onClose} className="deft-btn deft-btn-secondary">
            Cancel
          </button>
          <button type="button" onClick={apply} disabled={!selectedId || applying} aria-busy={applying} className="deft-btn deft-btn-primary">
            {applying ? 'Applying…' : 'Apply template'}
          </button>
        </div>
      }
    >
      <div className="flex flex-col gap-3 md:min-h-[240px] md:flex-row md:gap-4">
        {/* Template list */}
        <div className="flex-1 space-y-1">
          {loading && (
            <p role="status" className="text-[13px]" style={{ color: 'var(--outline)' }}>
              Loading templates…
            </p>
          )}
          {!loading && loadFailed && (
            <Callout tone="error" action={<button type="button" onClick={() => setReload((n) => n + 1)} className="deft-btn deft-btn-secondary deft-btn-sm"><RefreshCw size={12} aria-hidden="true" /> Retry</button>}>
              Templates could not be loaded.
            </Callout>
          )}
          {!loading && !loadFailed && templates.length === 0 && (
            <div className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
              <p>No templates available.</p>
              <p className="mt-1 text-[12px]" style={{ color: 'var(--outline)' }}>Admins add them in Settings, under Task templates.</p>
            </div>
          )}
          {templates.map((tpl) => (
            <button
              key={tpl.id}
              type="button"
              aria-pressed={selectedId === tpl.id}
              data-selected={selectedId === tpl.id ? 'true' : undefined}
              className="deft-list-row block w-full text-left"
              onClick={() => setSelectedId(tpl.id)}
            >
              <span className="block text-[14px] font-medium [overflow-wrap:anywhere]">
                {tpl.name}
              </span>
              <span className="deft-label deft-num block">
                {tpl.tasks.length} task{tpl.tasks.length !== 1 ? 's' : ''}
              </span>
            </button>
          ))}
        </div>

        {/* Preview panel */}
        <div className="flex-1 rounded-[var(--radius-md)] bg-[var(--surface-container-low)] p-3">
          {selected ? (
            <>
              {selected.description && (
                <p className="mb-3 text-[13px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>
                  {selected.description}
                </p>
              )}
              <ol className="space-y-1.5">
                {selected.tasks.map((t, i) => (
                  <li key={i} className="flex items-start gap-2">
                    <span className="deft-num min-w-[18px] shrink-0 text-[12px] font-medium" style={{ color: 'var(--outline)' }}>
                      {i + 1}.
                    </span>
                    <span className="text-[13px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>
                      {t.title}
                      {typeof t.due_offset_days === 'number' && (
                        <span className="deft-num ml-1.5 text-[12px]" style={{ color: 'var(--outline)' }}>
                          +{t.due_offset_days}d
                        </span>
                      )}
                    </span>
                  </li>
                ))}
              </ol>
            </>
          ) : (
            <p className="text-[13px]" style={{ color: 'var(--outline)' }}>
              Select a template to preview its tasks.
            </p>
          )}
        </div>
      </div>

      {/* Error */}
      {errorMsg && (
        <p className="mt-3 text-[13px]" style={{ color: 'var(--error)' }} role="alert">
          {errorMsg}
        </p>
      )}
    </AppDialog>
  );
}

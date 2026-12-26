'use client';

import { useState, useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';
import { api } from '@/lib/api';
import { PREFIX_MAX, PREFIX_MIN, PROJECT_NAME_MAX, projectPrefixFrom } from '@/lib/project-prefix';
import { AppDialog } from './overlay-primitives';

/** The colours a project can have. The colour is the project's data, not the interface's. */
export const PRESET_COLORS = [
  { value: '#D4A853', name: 'Amber' },
  { value: '#3B82F6', name: 'Blue' },
  { value: '#8B5CF6', name: 'Purple' },
  { value: '#22C55E', name: 'Green' },
  { value: '#EF4444', name: 'Red' },
  { value: '#6B7280', name: 'Gray' },
];

/** Six swatches; the chosen one has a ring. Shared by the create and settings boxes. */
export function ProjectColorField({ value, onChange }: { value: string; onChange: (color: string) => void }) {
  const labelId = useId();
  return (
    <div>
      <span id={labelId} className="deft-label mb-1.5 block">Color</span>
      <div role="group" aria-labelledby={labelId} className="-mx-1.5 flex flex-wrap">
        {PRESET_COLORS.map((color) => {
          const chosen = value.toLowerCase() === color.value.toLowerCase();
          return (
            <button key={color.value} type="button" aria-label={color.name} aria-pressed={chosen} title={color.name} onClick={() => onChange(color.value)} className="deft-control flex h-10 w-10 items-center justify-center rounded-full">
              <span
                aria-hidden="true"
                className="h-7 w-7 rounded-full"
                style={{ background: color.value, boxShadow: chosen ? '0 0 0 2px var(--surface-container), 0 0 0 4px var(--on-surface)' : undefined }}
              />
            </button>
          );
        })}
      </div>
    </div>
  );
}

type Project = {
  id: string;
  name: string;
  prefix: string;
  color: string | null;
  description: string | null;
  lead_id: string | null;
  task_counter: number;
  total_tasks: number;
  done_tasks: number;
};

type Props = {
  onClose: () => void;
  onCreated: (project: Project) => void;
};

export function CreateProjectModal({ onClose, onCreated }: Props) {
  const [name, setName] = useState('');
  const [prefix, setPrefix] = useState('');
  const [description, setDescription] = useState('');
  const [color, setColor] = useState(PRESET_COLORS[0]!.value);
  const [prefixManuallyEdited, setPrefixManuallyEdited] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const formId = useId();
  const errorId = `${formId}-error`;

  // Auto-generate prefix from name
  useEffect(() => {
    if (name && !prefixManuallyEdited) {
      const words = name.split(/\s+/).filter(Boolean);
      let auto = projectPrefixFrom(words.map((w) => w[0]).join('')).slice(0, 4);
      // API requires min 2 chars — pad with next letters from the first word
      if (auto.length < PREFIX_MIN && words[0]) {
        auto = projectPrefixFrom(words[0]).slice(0, 4);
      }
      setPrefix(auto);
    }
  }, [name, prefixManuallyEdited]);

  const prefixTooShort = prefix.length > 0 && prefix.length < PREFIX_MIN;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || submitting) return;
    if (prefix.trim().length < PREFIX_MIN) {
      setError(`Prefix must be at least ${PREFIX_MIN} characters`);
      return;
    }
    if (prefix.trim().length > PREFIX_MAX) {
      setError(`Prefix must be ${PREFIX_MAX} characters or fewer`);
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      const res = await api.post('/api/projects', {
        name: name.trim(),
        prefix: prefix.trim().toUpperCase(),
        description: description.trim() || undefined,
        color,
      });

      if (!res.ok) {
        const data = await res
          .json()
          .catch(() => ({ error: 'Failed to create project' }));
        throw new Error(data.error || 'Failed to create project');
      }

      const project = (await res.json()) as Project;

      const finalProject: Project = {
        ...project,
        total_tasks: 0,
        done_tasks: 0,
      };

      onCreated(finalProject);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create project');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AppDialog
      onClose={onClose}
      title="Create a project"
      width={480}
      initialFocusRef={nameRef}
      headerActions={<button type="button" onClick={onClose} className="deft-icon-button" aria-label="Close"><X size={16} aria-hidden="true" /></button>}
      footer={
        <button type="submit" form={formId} disabled={submitting || !name.trim() || !prefix.trim()} aria-busy={submitting} className="deft-btn deft-btn-primary w-full">
          {submitting ? 'Creating...' : 'Create project'}
        </button>
      }
    >
      <form id={formId} onSubmit={handleSubmit} className="flex flex-col gap-4">
        <label className="block">
          <span className="deft-label mb-1 block">Name</span>
          <input ref={nameRef} type="text" value={name} maxLength={PROJECT_NAME_MAX} onChange={(e) => setName(e.target.value)} placeholder="e.g. Mobile App" className="deft-input" />
        </label>

        <div>
          <label className="block">
            <span className="deft-label mb-1 block">Prefix (used in task IDs like PRJ-1)</span>
            <input
              type="text"
              value={prefix}
              // No maxLength here: it would cut a pasted "  beacon" before the spaces are taken out.
              onChange={(e) => { setPrefixManuallyEdited(true); setError(null); setPrefix(projectPrefixFrom(e.target.value)); }}
              placeholder="e.g. MOB"
              autoCapitalize="characters"
              autoComplete="off"
              spellCheck={false}
              aria-describedby={`${formId}-prefix-rule`}
              className="deft-input font-mono"
            />
          </label>
          <p id={`${formId}-prefix-rule`} className={`mt-1 text-[12px] leading-4 ${prefixTooShort ? 'text-[var(--danger)]' : 'text-[var(--outline)]'}`}>Two to six letters or digits.</p>
        </div>

        <label className="block">
          <span className="deft-label mb-1 block">Description (optional)</span>
          <textarea value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What is this project about?" rows={2} className="deft-input resize-none" />
        </label>

        <ProjectColorField value={color} onChange={setColor} />

        {error && <p id={errorId} role="alert" className="text-[13px] leading-5 text-[var(--danger)]">{error}</p>}
      </form>
    </AppDialog>
  );
}

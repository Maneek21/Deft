'use client';

import { useState, useCallback, useRef } from 'react';
import useSWR from 'swr';
import { Loader2, Layers, FileStack, X, ChevronRight } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { createNativeCreateIntent } from '@/lib/native-create-intent';
import { read, send } from '@/lib/settings-request';
import { appliedMessage, countTasks, isBuiltIn, taskCount, templateOrigin, type TaskTemplate } from '@/lib/task-templates';
import { dateKeyInUserTimezone } from '@/lib/time';
import { useApplyTemplate } from '@/lib/use-apply-template';
import ConfirmDialog from '@/components/confirm-dialog';
import { LoadFailed } from '@/components/load-failed';
import { PageHeader } from '@/components/page-header';
import { AppDialog } from '@/components/overlay-primitives';
import { TemplateEditorDialog } from '@/components/template-editor-dialog';
import { TemplateStart } from '@/components/template-start';
import { TemplateTaskList } from '@/components/template-task-list';
import { useToast } from '@/components/toast';

const fetcher = async (url: string) => {
  const res = await api.get(url);
  if (!res.ok) throw Object.assign(new Error(`${res.status} ${res.statusText}`), { status: res.status });
  return res.json();
};

type Skill = {
  id: string;
  name: string;
  slug: string;
  source: string;
  version?: string | null;
  description: string | null;
  agent_config?: {
    tools?: string[];
    capability_packs?: string[];
    triggers?: string[];
    system_prompt_addition?: string;
    [key: string]: unknown;
  } | null;
};

type Project = {
  id: string;
  name: string;
  prefix?: string;
  can_add_tasks?: boolean;
};

// ─── Skill Detail Modal ───────────────────────────────────────────────────────

function SkillDetailModal({ skill, onClose }: { skill: Skill; onClose: () => void }) {
  const cfg = skill.agent_config;

  return (
    <AppDialog
      onClose={onClose}
      title={skill.name}
      width={520}
      footer={
        <p className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
          Installing skills on agents is coming soon.
        </p>
      }
      headerActions={
        <button onClick={onClose} aria-label="Close" className="deft-icon-button flex-shrink-0">
          <X size={16} />
        </button>
      }
    >
        <div>
          <div className="flex items-center gap-2 flex-wrap">
              <span
                  className="deft-count text-[11px]"
                >
                  {skill.source}
                </span>
              {skill.version && (
                <span
                  className="text-[11px] font-medium"
                  style={{ color: 'var(--text-tertiary)', fontFamily: 'var(--font-mono)' }}
                >
                  v{skill.version}
                </span>
              )}
          </div>
            <div
              className="text-[11px] mt-0.5"
              style={{ color: 'var(--text-tertiary)', fontFamily: 'var(--font-mono)' }}
            >
              {skill.slug}
            </div>
        </div>
        <div className="space-y-4 pt-3">
          {/* Description */}
          {skill.description && (
            <div>
              <div
                className="text-[11px] font-semibold mb-1"
                style={{ color: 'var(--text-tertiary)' }}
              >
                Description
              </div>
              <p className="text-[13px]" style={{ color: 'var(--foreground-secondary)' }}>
                {skill.description}
              </p>
            </div>
          )}

          {/* Tools */}
          {cfg?.tools && cfg.tools.length > 0 && (
            <div>
              <div
                className="text-[11px] font-semibold mb-1"
                style={{ color: 'var(--text-tertiary)' }}
              >
                Tools ({cfg.tools.length})
              </div>
              <div className="flex flex-wrap gap-1.5">
                {cfg.tools.map((tool) => (
                  <span
                    key={tool}
                    className="text-[11px] px-2 py-0.5 rounded-md"
                    style={{
                      background: 'var(--surface-container)',
                      color: 'var(--foreground)',
                      border: '1px solid var(--border)',
                      fontFamily: 'var(--font-mono)',
                    }}
                  >
                    {tool}
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Capability packs */}
          {cfg?.capability_packs && cfg.capability_packs.length > 0 && (
            <div>
              <div
                className="text-[11px] font-semibold mb-1"
                style={{ color: 'var(--text-tertiary)' }}
              >
                Capability Packs
              </div>
              <div className="flex flex-wrap gap-1.5">
                {cfg.capability_packs.map((pack) => (
                  <span
                    key={pack}
                    className="text-[11px] px-2 py-0.5 rounded-md"
                    style={{
                      background: 'color-mix(in srgb, var(--accent) 10%, transparent)',
                      color: 'var(--accent)',
                      border: '1px solid color-mix(in srgb, var(--accent) 25%, transparent)',
                      fontFamily: 'var(--font-mono)',
                    }}
                  >
                    {pack}
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Triggers */}
          {cfg?.triggers && cfg.triggers.length > 0 && (
            <div>
              <div
                className="text-[11px] font-semibold mb-1"
                style={{ color: 'var(--text-tertiary)' }}
              >
                Triggers
              </div>
              <ul className="space-y-1">
                {cfg.triggers.map((trigger, i) => (
                  <li key={i} className="flex items-start gap-1.5">
                    <ChevronRight size={12} style={{ color: 'var(--text-tertiary)', marginTop: '2px', flexShrink: 0 }} />
                    <span className="text-[12px]" style={{ color: 'var(--foreground)' }}>
                      {trigger}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* System prompt addition */}
          {cfg?.system_prompt_addition && (
            <div>
              <div
                className="text-[11px] font-semibold mb-1"
                style={{ color: 'var(--text-tertiary)' }}
              >
                System Prompt Addition
              </div>
              <pre
                className="text-[11px] p-3 rounded-lg overflow-x-auto whitespace-pre-wrap break-words"
                style={{
                  background: 'var(--surface-container)',
                  color: 'var(--foreground-secondary)',
                  border: '1px solid var(--border)',
                  fontFamily: 'var(--font-mono)',
                  lineHeight: 1.6,
                }}
              >
                {cfg.system_prompt_addition}
              </pre>
            </div>
          )}

          {/* Empty config fallback */}
          {!skill.description && (!cfg || Object.keys(cfg).length === 0) && (
            <p className="text-[13px]" style={{ color: 'var(--text-tertiary)' }}>
              No additional metadata available for this skill.
            </p>
          )}
        </div>

    </AppDialog>
  );
}

// ─── Template Detail + Apply Modal ───────────────────────────────────────────

function TemplateDetailModal({
  template,
  canDuplicate,
  busy,
  onEdit,
  onDuplicate,
  onDelete,
  onClose,
  onApplied,
}: {
  template: TaskTemplate;
  canDuplicate: boolean;
  busy: boolean;
  onEdit: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onClose: () => void;
  onApplied: (msg: string) => void;
}) {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [projectId, setProjectId] = useState('');
  const [start, setStart] = useState(() => dateKeyInUserTimezone(new Date()));
  const [showPicker, setShowPicker] = useState(false);
  const [projectsFailed, setProjectsFailed] = useState<{ refused: boolean } | null>(null);
  const { apply, applying, error, clearError } = useApplyTemplate();

  const loadProjects = useCallback(async () => {
    setProjects(null);
    setProjectsFailed(null);
    const answer = await read<Project[]>(api.get('/api/projects'));
    // A guest sees some projects they may not add tasks to.
    if (answer.ok) setProjects(Array.isArray(answer.data) ? answer.data.filter((project) => project.can_add_tasks !== false) : []);
    else setProjectsFailed({ refused: answer.refused });
  }, []);

  async function submit() {
    const project = projects?.find((one) => one.id === projectId);
    if (!project || !start) return;
    const applied = await apply(project.id, template, start);
    if (!applied) return;
    onClose();
    onApplied(appliedMessage(template.name, applied, project.name));
  }

  const close = () => { if (!applying) onClose(); };

  return (
    <AppDialog
      onClose={close}
      title={template.name}
      width={560}
      footer={!showPicker ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1">
            {template.can_manage && <button type="button" onClick={onEdit} disabled={busy} className="deft-btn deft-btn-secondary deft-btn-sm">Edit</button>}
            {canDuplicate && <button type="button" onClick={onDuplicate} disabled={busy} aria-busy={busy} className="deft-btn deft-btn-secondary deft-btn-sm">Duplicate</button>}
            {template.can_manage && <button type="button" onClick={onDelete} disabled={busy} className="deft-btn deft-btn-ghost deft-btn-sm text-[var(--danger)]">Delete</button>}
          </div>
          <button type="button" onClick={() => { setShowPicker(true); void loadProjects(); }} className="deft-btn deft-btn-primary deft-btn-sm ml-auto">
            Apply to project
          </button>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {projectsFailed ? <LoadFailed what="projects" refused={projectsFailed.refused} onRetry={() => void loadProjects()} />
            : !projects ? <p role="status" className="text-[13px] text-[var(--text-tertiary)]">Loading projects…</p>
              : projects.length === 0 ? <p className="text-[13px] text-[var(--text-tertiary)]">There is no project you can add tasks to.</p>
                : (
                  <>
                    <label className="block">
                      <span className="deft-label mb-1 block">Project</span>
                      <select value={projectId} disabled={applying} onChange={(event) => { setProjectId(event.target.value); clearError(); }} className="deft-input">
                        <option value="">Choose a project</option>
                        {projects.map((project) => <option key={project.id} value={project.id}>{project.name}{project.prefix ? ` (${project.prefix})` : ''}</option>)}
                      </select>
                    </label>
                    <TemplateStart template={template} start={start} disabled={applying} onChange={(day) => { setStart(day); clearError(); }} />
                  </>
                )}
          {error && <p role="alert" className="text-[13px] leading-5 text-[var(--danger)]">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setShowPicker(false)} disabled={applying} className="deft-btn deft-btn-secondary deft-btn-sm">Cancel</button>
            <button type="button" onClick={() => void submit()} disabled={!projectId || !start || applying} aria-busy={applying} className="deft-btn deft-btn-primary deft-btn-sm">{applying ? 'Applying…' : 'Apply template'}</button>
          </div>
        </div>
      )}
      headerActions={
        <button type="button" onClick={close} aria-label="Close" className="deft-icon-button flex-shrink-0">
          <X size={16} aria-hidden="true" />
        </button>
      }
    >
      <div className="space-y-4">
        <p className="deft-num text-[12px] text-[var(--text-tertiary)]">{templateOrigin(template)} · {taskCount(countTasks(template.tasks))}</p>
        {template.description && (
          <p className="whitespace-pre-line text-[13px] text-[var(--foreground-secondary)]">
            {template.description}
          </p>
        )}
        <TemplateTaskList tasks={template.tasks} start={showPicker && start ? start : undefined} />
      </div>
    </AppDialog>
  );
}

// ─── Library Page ─────────────────────────────────────────────────────────────

export default function LibraryPage() {
  const [tab] = useState<'skills' | 'templates'>('templates');
  const [selectedSkill, setSelectedSkill] = useState<Skill | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editing, setEditing] = useState<TaskTemplate | null>(null);
  const [deleting, setDeleting] = useState<TaskTemplate | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const duplicateIntent = useRef(createNativeCreateIntent('duplicate-template'));
  const { user } = useAuth();
  const isGuest = user?.role === 'guest';
  const toast = useToast();

  // /api/skills returns a plain array; /api/task-templates returns { templates: [...] }.
  const { data: skillsData, error: skillsErr } = useSWR<Skill[] | { skills: Skill[] }>(
    '/api/skills',
    fetcher,
  );
  const skills: Skill[] = Array.isArray(skillsData)
    ? skillsData
    : (skillsData?.skills ?? []);

  const { data: templatesData, error: templatesErr, mutate: reloadTemplates } = useSWR<{
    templates: TaskTemplate[];
  }>('/api/task-templates', fetcher);
  // Someone who may no longer see the templates keeps none of them on screen.
  const templatesRefused = (templatesErr as { status?: number } | undefined)?.status === 403;
  const templates: TaskTemplate[] = templatesRefused ? [] : templatesData?.templates ?? [];
  const selectedTemplate = templates.find((template) => template.id === selectedId) ?? null;

  /** One change at a time: a second press while it runs does nothing. */
  async function once(work: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try { await work(); } finally { running.current = false; setBusy(false); }
  }

  const duplicate = (template: TaskTemplate) => once(async () => {
    const key = await duplicateIntent.current.keyFor({ id: template.id });
    const answer = await read<{ template: TaskTemplate }>(api.post(`/api/task-templates/${template.id}/duplicate`, {}, { headers: { 'Idempotency-Key': key } }));
    if (!answer.ok) { toast({ message: `“${template.name}” could not be duplicated. ${answer.reason}`, tone: 'error' }); return; }
    duplicateIntent.current.acknowledgeSuccess(key);
    await reloadTemplates();
    setSelectedId(null);
    setEditing(answer.data.template);
  });

  const remove = (template: TaskTemplate) => once(async () => {
    const answer = await send(api.delete(`/api/task-templates/${template.id}`));
    setDeleting(null);
    if (!answer.ok) { toast({ message: `“${template.name}” could not be deleted. ${answer.reason}`, tone: 'error' }); return; }
    setSelectedId(null);
    await reloadTemplates();
    toast({ message: `“${template.name}” deleted. Tasks made from it stay.` });
  });

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <PageHeader
        title="Task templates"
        description="Turn repeatable work into ready-made task sets that can be applied to any project."
      />

      {/* Skills tab */}
      {tab === 'skills' && (
        <div className="flex-1 overflow-y-auto space-y-2 px-4 md:px-6 pb-4">
          {skillsErr && (
            <p className="text-[13px]" style={{ color: 'var(--danger)' }}>
              Failed to load skills.
            </p>
          )}
          {!skillsData && !skillsErr && (
            // A busy cue in words too: under reduced motion the spinner stands still (170 retest).
            <div role="status" aria-busy="true" className="flex items-center justify-center gap-2 py-12 text-[13px]" style={{ color: 'var(--text-tertiary)' }}>
              <Loader2 size={20} aria-hidden="true" className="animate-spin" />
              Loading skills…
            </div>
          )}
          {skillsData && skills.length === 0 && (
            <div className="text-center py-12">
              <Layers size={24} style={{ color: 'var(--text-tertiary)', margin: '0 auto 8px' }} />
              <p className="text-[13px]" style={{ color: 'var(--text-tertiary)' }}>
                No skills available.
              </p>
            </div>
          )}
          {skills.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => setSelectedSkill(s)}
              className="deft-soft-card w-full text-left p-4"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex-1 min-w-0">
                  <div
                    className="text-[13px] font-medium"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {s.name}
                  </div>
                  <div
                    className="text-[11px] font-semibold mt-0.5"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    {s.source ?? ((s as any).org_id ? 'org' : 'bundled')}
                  </div>
                </div>
                <span
                  className="text-[11px] font-medium px-2 py-0.5 rounded-full flex-shrink-0"
                  style={{
                    background:
                      s.source === 'bundled' || !(s as any).org_id
                        ? 'var(--surface-container)'
                        : 'var(--surface-container-high)',
                    color:
                      s.source === 'bundled' || !(s as any).org_id
                        ? 'var(--text-tertiary)'
                        : 'var(--accent)',
                    border: '1px solid var(--border-default)',
                  }}
                >
                  {s.source ?? ((s as any).org_id ? 'org' : 'bundled')}
                </span>
              </div>
              {s.description && (
                <p
                  className="mt-2 text-[12px]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {s.description}
                </p>
              )}
            </button>
          ))}
        </div>
      )}

      {/* Templates tab */}
      {tab === 'templates' && (
        <div className="flex-1 overflow-y-auto space-y-2 px-4 md:px-6 pb-4">
          <div
            className="deft-soft-card p-4 mb-3"
          >
            <div className="flex items-start gap-3">
              <Layers size={16} strokeWidth={1.75} aria-hidden="true" className="mt-0.5 flex-shrink-0" style={{ color: 'var(--accent)' }} />
              <div>
                <p className="text-[13px] font-semibold" style={{ color: 'var(--foreground)' }}>
                  Templates create normal tasks
                </p>
                <p className="text-[12px] leading-relaxed mt-1" style={{ color: 'var(--text-secondary)' }}>
                  Apply one to a project and its tasks are created there.{!isGuest && ' To make your own, open a project in Tasks and choose Save as template from its menu.'}
                </p>
              </div>
            </div>
          </div>
          {templatesErr && (
            <LoadFailed what="templates" refused={templatesRefused} onRetry={() => void reloadTemplates()} />
          )}
          {!templatesData && !templatesErr && (
            // A busy cue in words too: under reduced motion the spinner stands still (170 retest).
            <div role="status" aria-busy="true" className="flex items-center justify-center gap-2 py-12 text-[13px]" style={{ color: 'var(--text-tertiary)' }}>
              <Loader2 size={20} aria-hidden="true" className="animate-spin" />
              Loading templates…
            </div>
          )}
          {!templatesErr && templatesData && templates.length === 0 && (
            <div className="text-center py-12">
              <FileStack size={24} style={{ color: 'var(--text-tertiary)', margin: '0 auto 8px' }} />
              <p className="text-[13px]" style={{ color: 'var(--text-tertiary)' }}>
                No templates available.
              </p>
            </div>
          )}
          {([['Your workspace', (t) => !isBuiltIn(t)], ['Built-in', isBuiltIn]] as Array<[string, (t: TaskTemplate) => boolean]>).map(([label, belongs]) => {
            const group = templates.filter(belongs);
            return group.length > 0 && (
              <section key={label} aria-label={label} className="space-y-2 pt-1">
                <h2 className="deft-label">{label}</h2>
                {group.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setSelectedId(t.id)}
                    className="deft-soft-card w-full p-4 text-left"
                  >
                    <span className="flex items-start justify-between gap-3">
                      <span className="min-w-0 flex-1 text-[13px] font-medium text-[var(--text-primary)] [overflow-wrap:anywhere]">{t.name}</span>
                      <span className="deft-num flex-shrink-0 text-[12px] text-[var(--text-tertiary)]">{taskCount(countTasks(t.tasks))}</span>
                    </span>
                    {t.description && (
                      <span className="mt-1 line-clamp-3 text-[12px] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                        {t.description}
                      </span>
                    )}
                  </button>
                ))}
              </section>
            );
          })}
        </div>
      )}

      {/* Skill detail modal */}
      {selectedSkill && (
        <SkillDetailModal skill={selectedSkill} onClose={() => setSelectedSkill(null)} />
      )}

      {/* Template detail + apply modal */}
      {selectedTemplate && !editing && (
        <TemplateDetailModal
          key={selectedTemplate.id}
          template={selectedTemplate}
          canDuplicate={!isGuest && (isBuiltIn(selectedTemplate) || Boolean(selectedTemplate.can_manage))}
          busy={busy}
          onEdit={() => setEditing(selectedTemplate)}
          onDuplicate={() => void duplicate(selectedTemplate)}
          onDelete={() => setDeleting(selectedTemplate)}
          onClose={() => setSelectedId(null)}
          onApplied={(msg) => toast({ message: msg })}
        />
      )}

      {editing && (
        <TemplateEditorDialog
          template={editing}
          onClose={() => { setEditing(null); void reloadTemplates(); }}
          onSaved={(saved) => { setEditing(null); void reloadTemplates(); toast({ message: `“${saved.name}” saved.` }); }}
        />
      )}

      {deleting && (
        <ConfirmDialog
          title="Delete this template?"
          message={`“${deleting.name}” will no longer be offered to anyone. Tasks made from it stay.`}
          confirmLabel={busy ? 'Deleting…' : 'Delete template'}
          danger
          onConfirm={() => void remove(deleting)}
          onCancel={() => { if (!busy) setDeleting(null); }}
        />
      )}
    </div>
  );
}

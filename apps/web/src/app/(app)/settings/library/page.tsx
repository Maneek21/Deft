'use client';

import { useState, useEffect, useCallback } from 'react';
import useSWR from 'swr';
import { Loader2, Layers, FileStack, X, ChevronRight } from 'lucide-react';
import { api } from '@/lib/api';
import { read } from '@/lib/settings-request';
import { LoadFailed } from '@/components/load-failed';
import { PageHeader } from '@/components/page-header';
import { AppDialog } from '@/components/overlay-primitives';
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

type TemplateTask = {
  title: string;
  due_offset_days?: number;
  description?: string;
  status?: string;
  priority?: string;
};

type Template = {
  id: string;
  name: string;
  slug?: string;
  source?: string;
  org_id?: string | null;
  description: string | null;
  tasks: TemplateTask[];
};

type Project = {
  id: string;
  name: string;
  prefix?: string;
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
  onClose,
  onApplied,
}: {
  template: Template;
  onClose: () => void;
  onApplied: (msg: string) => void;
}) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [showPicker, setShowPicker] = useState(false);
  const [projectsFailed, setProjectsFailed] = useState<{ refused: boolean } | null>(null);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);

  const loadProjects = useCallback(async () => {
    if (projects.length > 0) return;
    setProjectsLoading(true);
    setProjectsFailed(null);
    const answer = await read<typeof projects>(api.get('/api/projects'));
    if (answer.ok) setProjects(Array.isArray(answer.data) ? answer.data : []);
    else setProjectsFailed({ refused: answer.refused });
    setProjectsLoading(false);
  }, [projects.length]);

  async function applyToProject(projectId: string, projectName: string) {
    setApplying(true);
    setApplyError(null);
    try {
      const res = await api.post(`/api/projects/${projectId}/apply-template`, {
        template_id: template.id,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: 'Failed to apply template' }));
        throw new Error(body.error ?? 'Failed to apply template');
      }
      const body = await res.json() as { count: number };
      onClose();
      onApplied(`Template applied — ${body.count} task${body.count !== 1 ? 's' : ''} created in "${projectName}"`);
    } catch (err) {
      setApplyError((err as Error).message);
    } finally {
      setApplying(false);
    }
  }

  const tasks = template.tasks ?? [];

  return (
    <AppDialog
      onClose={onClose}
      title={template.name}
      width={520}
      footer={
        <>
          {applyError && (
            <p className="text-[12px] mb-2" style={{ color: 'var(--danger)' }}>
              {applyError}
            </p>
          )}

          {!showPicker ? (
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="deft-btn deft-btn-secondary deft-btn-sm"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowPicker(true);
                  void loadProjects();
                }}
                className="deft-btn deft-btn-primary deft-btn-sm"
              >
                Apply to project
              </button>
            </div>
          ) : (
            <div>
              <div
                className="text-[11px] font-semibold mb-2"
                style={{ color: 'var(--text-tertiary)' }}
              >
                Pick a project
              </div>
              {projectsLoading ? (
                <div className="flex items-center gap-2 py-2">
                  <Loader2 size={14} className="animate-spin" style={{ color: 'var(--text-tertiary)' }} />
                  <span className="text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
                    Loading projects…
                  </span>
                </div>
              ) : projectsFailed ? (
                <LoadFailed what="projects" refused={projectsFailed.refused} onRetry={() => void loadProjects()} />
              ) : projects.length === 0 ? (
                <p className="text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
                  No projects found.
                </p>
              ) : (
                <div className="space-y-1 max-h-40 overflow-y-auto">
                  {projects.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      disabled={applying}
                      onClick={() => applyToProject(p.id, p.name)}
                      className="deft-list-row w-full text-left text-[13px] disabled:opacity-60"
                    >
                      {p.prefix && (
                        <span
                          className="text-[11px] font-medium mr-1.5"
                          style={{ color: 'var(--text-tertiary)', fontFamily: 'var(--font-mono)' }}
                        >
                          [{p.prefix}]
                        </span>
                      )}
                      {p.name}
                    </button>
                  ))}
                </div>
              )}
              <div className="flex justify-end mt-2">
                <button
                  type="button"
                  onClick={() => setShowPicker(false)}
                  className="deft-btn deft-btn-ghost deft-btn-sm"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </>
      }
      headerActions={
        <button onClick={onClose} aria-label="Close" className="deft-icon-button flex-shrink-0">
          <X size={16} />
        </button>
      }
    >
        <div>
          <div className="flex items-center gap-2 flex-wrap">
              {template.source && (
                <span
                  className="deft-count text-[11px]"
                >
                  {template.source}
                </span>
              )}
              <span
                className="text-[11px]"
                style={{ color: 'var(--text-tertiary)', fontFamily: 'var(--font-mono)' }}
              >
                {tasks.length} task{tasks.length !== 1 ? 's' : ''}
              </span>
          </div>
        </div>
        <div className="space-y-4 pt-3">
          {template.description && (
            <p className="text-[13px]" style={{ color: 'var(--foreground-secondary)' }}>
              {template.description}
            </p>
          )}

          {tasks.length > 0 && (
            <div>
              <div
                className="text-[11px] font-semibold mb-2"
                style={{ color: 'var(--text-tertiary)' }}
              >
                Tasks
              </div>
              <ol className="space-y-1.5">
                {tasks.map((t, i) => (
                  <li key={i} className="flex items-start gap-2">
                    <span
                      className="text-[11px] font-medium mt-0.5 shrink-0 text-right"
                      style={{
                        color: 'var(--text-tertiary)',
                        fontFamily: 'var(--font-mono)',
                        minWidth: '18px',
                      }}
                    >
                      {i + 1}.
                    </span>
                    <div className="flex-1 min-w-0">
                      <span className="text-[13px]" style={{ color: 'var(--foreground)' }}>
                        {t.title}
                      </span>
                      {typeof t.due_offset_days === 'number' && (
                        <span
                          className="ml-2 text-[11px]"
                          style={{ color: 'var(--text-tertiary)', fontFamily: 'var(--font-mono)' }}
                        >
                          +{t.due_offset_days}d
                        </span>
                      )}
                      {t.description && (
                        <div
                          className="text-[11px] mt-0.5"
                          style={{ color: 'var(--text-tertiary)' }}
                        >
                          {t.description}
                        </div>
                      )}
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          )}
        </div>

    </AppDialog>
  );
}

// ─── Library Page ─────────────────────────────────────────────────────────────

export default function LibraryPage() {
  const [tab] = useState<'skills' | 'templates'>('templates');
  const [selectedSkill, setSelectedSkill] = useState<Skill | null>(null);
  const [selectedTemplate, setSelectedTemplate] = useState<Template | null>(null);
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
    templates: Template[];
  }>('/api/task-templates', fetcher);
  // Someone who may no longer see the templates keeps none of them on screen.
  const templatesRefused = (templatesErr as { status?: number } | undefined)?.status === 403;
  const templates: Template[] = templatesRefused ? [] : templatesData?.templates ?? [];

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
              <Layers size={16} strokeWidth={1.75} className="mt-0.5" style={{ color: 'var(--accent)' }} />
              <div>
                <p className="text-[13px] font-semibold" style={{ color: 'var(--foreground)' }}>
                  Templates create normal tasks
                </p>
                <p className="text-[12px] leading-relaxed mt-1" style={{ color: 'var(--text-secondary)' }}>
                  Apply a template to a project, then manage the created tasks through the regular board, list, and workflow surfaces.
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
          {templates.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setSelectedTemplate(t)}
              className="deft-soft-card w-full text-left p-4"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex-1 min-w-0">
                  <div
                    className="text-[13px] font-medium"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {t.name}
                  </div>
                  <div
                    className="text-[11px] font-semibold mt-0.5"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    {t.source ?? (t.org_id ? 'org' : 'bundled')}
                  </div>
                </div>
                <span
                  className="text-[11px] flex-shrink-0"
                  style={{ color: 'var(--text-tertiary)', fontFamily: 'var(--font-mono)' }}
                >
                  {(t.tasks ?? []).length} tasks
                </span>
              </div>
              {t.description && (
                <p
                  className="mt-2 text-[12px]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t.description}
                </p>
              )}
            </button>
          ))}
        </div>
      )}

      {/* Skill detail modal */}
      {selectedSkill && (
        <SkillDetailModal skill={selectedSkill} onClose={() => setSelectedSkill(null)} />
      )}

      {/* Template detail + apply modal */}
      {selectedTemplate && (
        <TemplateDetailModal
          template={selectedTemplate}
          onClose={() => setSelectedTemplate(null)}
          onApplied={(msg) => toast({ message: msg })}
        />
      )}
    </div>
  );
}

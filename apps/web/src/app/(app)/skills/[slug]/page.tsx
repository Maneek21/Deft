'use client';

/**
 * Phase 4 Task 4.13 — /skills/[slug] detail page.
 *
 * Renders the canonical skill (org > bundled > marketplace) with:
 *   - editable agent_config + project_config JSON for `source=org`,
 *   - read-only view for bundled + marketplace,
 *   - context-bloat indicator (~N tokens) for installed skills.
 */
import { useEffect, useMemo, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { api } from '@/lib/api';
import { send } from '@/lib/settings-request';
import {
  ArrowLeft,
  Loader2,
  Save,
  Trash2,
  Info,
  AlertTriangle,
  RefreshCw,
} from 'lucide-react';
import ConfirmDialog from '@/components/confirm-dialog';
import { Callout } from '@/components/controls/callout';

type Skill = {
  id: string;
  org_id: string | null;
  name: string;
  slug: string;
  description: string | null;
  icon: string | null;
  source: 'bundled' | 'marketplace' | 'org';
  version: string;
  agent_config: Record<string, unknown> | null;
  project_config: Record<string, unknown> | null;
  source_url: string | null;
  created_at: string;
  updated_at?: string;
};

type SkillStats = {
  installed_on_agents: number;
  attached_to_projects: number;
};

function estimatedTokens(agentConfig: Record<string, unknown> | null): number {
  if (!agentConfig) return 0;
  const promptAdd = (agentConfig.system_prompt_addition as string | undefined) ?? '';
  const tools = (agentConfig.tools as string[] | undefined) ?? [];
  return Math.round(promptAdd.length / 4 + tools.length * 50);
}

export default function SkillDetailPage() {
  const params = useParams<{ slug: string }>();
  const router = useRouter();

  const slug = params?.slug ?? '';

  const [skill, setSkill] = useState<Skill | null>(null);
  const [stats, setStats] = useState<SkillStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [askDelete, setAskDelete] = useState(false);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [agentConfigText, setAgentConfigText] = useState('{}');
  const [projectConfigText, setProjectConfigText] = useState('{}');
  const [editError, setEditError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!slug) return;
    // Another skill starts anew, and an answer that comes after it was left is dropped.
    let left = false;
    (async () => {
      setLoading(true);
      setLoadFailed(false);
      setNotFound(false);
      setStats(null);
      setEditError(null);
      setDeleteError(null);
      setSaved(false);
      setAskDelete(false);
      try {
        const [skillRes, counts] = await Promise.all([
          api.get(`/api/skills/${encodeURIComponent(slug)}`),
          // The counts are extra: without them, or with an answer that cannot be read, the page still opens and says so.
          api.get(`/api/skills/${encodeURIComponent(slug)}/stats`)
            .then((r) => (r.ok ? (r.json() as Promise<SkillStats>) : null))
            .catch(() => null),
        ]);
        if (left) return;
        if (!skillRes.ok) {
          if (skillRes.status === 404 || skillRes.status === 403) setNotFound(true);
          else setLoadFailed(true);
          return;
        }
        const s: Skill = await skillRes.json();
        if (left) return;
        setSkill(s);
        setName(s.name);
        setDescription(s.description ?? '');
        setAgentConfigText(JSON.stringify(s.agent_config ?? {}, null, 2));
        setProjectConfigText(JSON.stringify(s.project_config ?? {}, null, 2));
        setStats(counts);
      } catch {
        if (!left) setLoadFailed(true);
      } finally {
        if (!left) setLoading(false);
      }
    })();
    return () => { left = true; };
  }, [slug, reload]);

  const isEditable = skill?.source === 'org';
  const tokens = useMemo(() => estimatedTokens(skill?.agent_config ?? null), [skill]);

  const handleSave = async () => {
    if (!skill) return;
    setEditError(null);
    setSaving(true);
    setSaved(false);
    try {
      let agentParsed: Record<string, unknown>;
      let projectParsed: Record<string, unknown>;
      try {
        agentParsed = JSON.parse(agentConfigText);
        projectParsed = JSON.parse(projectConfigText);
      } catch (err) {
        setEditError(`Invalid JSON: ${(err as Error).message}`);
        return;
      }
      const res = await api.patch(`/api/skills/${skill.id}`, {
        name,
        description: description || null,
        agent_config: agentParsed,
        project_config: projectParsed,
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        setEditError(j?.error ?? 'Failed to save');
        return;
      }
      const updated: Skill = await res.json();
      setSkill(updated);
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch {
      setEditError('Failed to save');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!skill) return;
    setAskDelete(false);
    setDeleteError(null);
    const answer = await send(api.delete(`/api/skills/${skill.id}`));
    if (answer.ok) router.push('/skills');
    else setDeleteError(answer.reason);
  };

  // 16 px on a phone, so it does not zoom; a read-only box sits in a well with a hairline.
  const configClass = `deft-input font-mono md:!text-[12px]${isEditable ? '' : ' !border-[var(--ghost-border)] !bg-[var(--surface-container-low)]'}`;
  const configRows = (text: string) => Math.min(10, Math.max(2, text.split('\n').length));

  if (loading) {
    return (
      <div className="flex-1 flex items-center justify-center" role="status" aria-label="Loading skill">
        <Loader2 className="w-6 h-6 animate-spin" style={{ color: 'var(--outline)' }} />
      </div>
    );
  }

  if (loadFailed) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 p-4">
        <Callout tone="error" action={<button type="button" onClick={() => setReload((n) => n + 1)} className="deft-btn deft-btn-secondary deft-btn-sm"><RefreshCw size={12} aria-hidden="true" /> Retry</button>}>
          This skill could not be loaded.
        </Callout>
        <Link href="/skills" className="inline-flex items-center text-[14px] underline max-[720px]:min-h-11 pointer-coarse:min-h-11" style={{ color: 'var(--primary)' }}>
          Back to skills
        </Link>
      </div>
    );
  }

  if (notFound || !skill) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3">
        <p className="text-[14px]" style={{ color: 'var(--on-surface)' }}>Skill not found.</p>
        <Link href="/skills" className="inline-flex items-center text-[14px] underline max-[720px]:min-h-11 pointer-coarse:min-h-11" style={{ color: 'var(--primary)' }}>
          Back to skills
        </Link>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="max-w-3xl mx-auto p-4 md:p-6 space-y-6">
        <div className="flex items-center gap-2">
          <Link href="/skills" className="deft-btn deft-btn-ghost deft-btn-sm">
            <ArrowLeft size={12} aria-hidden="true" />
            All skills
          </Link>
        </div>

        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 items-start gap-3">
            <div
              aria-hidden="true"
              className="w-12 h-12 shrink-0 rounded-[var(--radius-md)] flex items-center justify-center text-[16px]"
              style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface)' }}
            >
              {skill.icon || skill.name.slice(0, 1).toUpperCase()}
            </div>
            <div className="min-w-0">
              <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere]">{skill.name}</h1>
              <p className="deft-num mt-0.5 text-[12px] [overflow-wrap:anywhere]" style={{ color: 'var(--outline)' }}>
                {skill.source} · v{skill.version} · /{skill.slug}
              </p>
            </div>
          </div>
          {isEditable && (
            <button type="button" onClick={() => setAskDelete(true)} className="deft-btn deft-btn-secondary deft-btn-sm" style={{ color: 'var(--danger)' }}>
              <Trash2 size={12} aria-hidden="true" />
              Delete
            </button>
          )}
        </div>

        {deleteError && (
          <p role="alert" className="!mt-2 text-right text-[12px]" style={{ color: 'var(--error)' }}>{deleteError}</p>
        )}

        {/* Stats + token indicator */}
        <div className="deft-soft-card grid grid-cols-3 gap-4 p-4 text-[14px]">
          <div>
            <div className="deft-label">Installed on</div>
            <div className="deft-num font-semibold">
              {stats ? `${stats.installed_on_agents} agents` : 'Could not load'}
            </div>
          </div>
          <div>
            <div className="deft-label">Attached to</div>
            <div className="deft-num font-semibold">
              {stats ? `${stats.attached_to_projects} projects` : 'Could not load'}
            </div>
          </div>
          <div>
            <div className="deft-label">Est. tokens per invocation</div>
            <div className="deft-num font-semibold">~{tokens}</div>
          </div>
        </div>

        {stats && stats.installed_on_agents > 5 && (
          <div
            className="flex items-start gap-2 rounded-[var(--radius-md)] p-3 text-[12px]"
            style={{ background: 'var(--status-review-bg)', color: 'var(--status-review-fg)' }}
          >
            <Info size={12} className="mt-0.5 flex-shrink-0" aria-hidden="true" />
            <div>
              ~{tokens * stats.installed_on_agents} tokens total across installs.
              Consider uninstalling this skill from agents that don't need it to
              reduce context bloat.
            </div>
          </div>
        )}

        {/* Description */}
        <section>
          <label className="deft-label mb-1 block">
            Description
          </label>
          {isEditable ? (
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={3}
              aria-label="Description"
              className="deft-input"
            />
          ) : (
            <p className="text-[14px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>{skill.description || '—'}</p>
          )}
        </section>

        {isEditable && (
          <section>
            <label className="deft-label mb-1 block">
              Name
            </label>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              aria-label="Name"
              className="deft-input"
            />
          </section>
        )}

        {/* Agent config */}
        <section>
          <label className="deft-label mb-1 block">
            Agent config (tools, capability packs, triggers, prompt)
          </label>
          <textarea
            value={agentConfigText}
            onChange={(e) => setAgentConfigText(e.target.value)}
            readOnly={!isEditable}
            rows={configRows(agentConfigText)}
            aria-label="Agent config"
            className={configClass}
          />
        </section>

        {/* Project config */}
        <section>
          <label className="deft-label mb-1 block">
            Project config (statuses, vocab, custom fields, templates)
          </label>
          <textarea
            value={projectConfigText}
            onChange={(e) => setProjectConfigText(e.target.value)}
            readOnly={!isEditable}
            rows={configRows(projectConfigText)}
            aria-label="Project config"
            className={configClass}
          />
        </section>

        {skill.source === 'marketplace' && skill.source_url && (
          <section>
            <label className="deft-label mb-1 block">
              Imported from
            </label>
            <a
              href={skill.source_url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center break-all text-[14px] underline max-[720px]:min-h-11 pointer-coarse:min-h-11"
              style={{ color: 'var(--primary)' }}
            >
              {skill.source_url}
            </a>
          </section>
        )}

        {!isEditable && (
          <p className="text-[12px]" style={{ color: 'var(--outline)' }}>
            Bundled and marketplace skills are read-only. Fork to customize.
          </p>
        )}

        {isEditable && (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {editError && (
              <div role="alert" className="flex items-center gap-1 text-[12px]" style={{ color: 'var(--error)' }}>
                <AlertTriangle size={12} aria-hidden="true" />
                {editError}
              </div>
            )}
            {saved && (
              <div role="status" className="text-[12px]" style={{ color: 'var(--success)' }}>
                Saved
              </div>
            )}
            <button type="button" onClick={handleSave} disabled={saving} aria-busy={saving} className="deft-btn deft-btn-primary">
              <Save size={12} aria-hidden="true" />
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        )}
      </div>
      {askDelete && (
        <ConfirmDialog
          title="Delete this skill?"
          message={`${skill.name} leaves the skill list, and agents that have it stop using it.`}
          confirmLabel="Delete"
          danger
          onConfirm={() => void handleDelete()}
          onCancel={() => setAskDelete(false)}
        />
      )}
    </div>
  );
}

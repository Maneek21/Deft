'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { Loader2, Package, Store, Building2, GitFork, Eye, RefreshCw } from 'lucide-react';
import { PageHeader } from '@/components/page-header';
import { SegmentedTabs, segmentedTabId } from '@/components/segmented-tabs';
import { Callout } from '@/components/controls/callout';

type SourceTab = 'bundled' | 'marketplace' | 'org';

type SkillAgentConfig = {
  tools?: string[];
  capability_packs?: string[];
  triggers?: string[];
  system_prompt_addition?: string;
};

type Skill = {
  id: string;
  org_id: string | null;
  name: string;
  slug: string;
  description: string | null;
  icon: string | null;
  source: 'bundled' | 'marketplace' | 'org';
  version: string;
  agent_config: SkillAgentConfig | null;
  project_config: Record<string, unknown> | null;
  source_url: string | null;
  created_at: string;
};

type SkillStats = { installed_on_agents: number; attached_to_projects: number };

const SOURCE_LABEL: Record<SourceTab, string> = {
  bundled: 'Bundled',
  marketplace: 'Marketplace',
  org: 'Your org',
};

const SOURCE_ICON: Record<SourceTab, typeof Package> = {
  bundled: Package,
  marketplace: Store,
  org: Building2,
};

/**
 * v1 token heuristic: ~1 token per 4 chars of prompt, plus ~50 tokens per
 * tool. The skill-library detail view surfaces this as "~N tokens on each
 * invocation"; refine as trusted testers report real observed usage.
 */
function estimatedTokens(skill: Pick<Skill, 'agent_config'>): number {
  const cfg = skill.agent_config ?? {};
  const promptLen = cfg.system_prompt_addition?.length ?? 0;
  const toolCount = cfg.tools?.length ?? 0;
  return Math.round(promptLen / 4 + toolCount * 50);
}

export default function SkillsPage() {
  const [tab, setTab] = useState<SourceTab>('bundled');
  const [skills, setSkills] = useState<Skill[]>([]);
  // null: the count was asked for and did not come.
  const [statsById, setStatsById] = useState<Record<string, SkillStats | null>>({});
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);

  const [forking, setForking] = useState<string | null>(null);
  const [forkError, setForkError] = useState<{ id: string; message: string } | null>(null);

  const loadSkills = useCallback(async () => {
    setLoading(true);
    setLoadFailed(false);
    try {
      const res = await api.get('/api/skills');
      if (res.ok) {
        const all: Skill[] = await res.json();
        setSkills(all);
      } else setLoadFailed(true);
    } catch {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSkills();
  }, [loadSkills]);

  const visible = useMemo(
    () => skills.filter((s) => s.source === tab),
    [skills, tab],
  );

  // Lazily hydrate stats only for skills that land on screen.
  useEffect(() => {
    const missing = visible.filter((s) => !(s.id in statsById));
    if (missing.length === 0) return;
    let cancelled = false;
    (async () => {
      const results = await Promise.all(
        missing.map(async (s) => {
          try {
            const r = await api.get(`/api/skills/${encodeURIComponent(s.slug)}/stats`);
            if (r.ok) return [s.id, (await r.json()) as SkillStats] as const;
          } catch {
            /* swallow */
          }
          return [s.id, null] as const;
        }),
      );
      if (cancelled) return;
      setStatsById((prev) => {
        const next = { ...prev };
        for (const [id, stats] of results) next[id] = stats;
        return next;
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [visible, statsById]);

  const handleFork = async (skill: Skill) => {
    setForking(skill.id);
    setForkError(null);
    try {
      const res = await api.post('/api/skills', {
        name: `${skill.name} (fork)`,
        slug: `${skill.slug}-fork-${Date.now().toString(36).slice(-4)}`,
        description: skill.description,
        icon: skill.icon,
        agent_config: skill.agent_config ?? {},
        project_config: skill.project_config ?? {},
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        setForkError({ id: skill.id, message: j?.error ?? 'Fork failed' });
        return;
      }
      await loadSkills();
      setTab('org');
    } catch {
      setForkError({ id: skill.id, message: 'Fork failed' });
    } finally {
      setForking(null);
    }
  };

  return (
    <div className="flex-1 flex flex-col overflow-hidden">
      <PageHeader
        title="Skills"
        note="Browse agent skills and fork them for your organization."
        tabs={
          <SegmentedTabs
            showZero
            label="Where skills come from"
            items={(Object.keys(SOURCE_LABEL) as SourceTab[]).map((t) => {
              const Icon = SOURCE_ICON[t];
              return {
                id: t,
                label: SOURCE_LABEL[t],
                // The icons leave on a phone, so that all three names and their counts fit.
                icon: <Icon size={14} className="max-sm:hidden" aria-hidden="true" />,
                count: loading || loadFailed ? undefined : skills.filter((s) => s.source === t).length,
              };
            })}
            value={tab}
            onChange={setTab}
            panelId="skills-list"
            className="max-w-full max-sm:[&_.deft-tab]:px-2.5"
          />
        }
      />

      {/* Content */}
      <div id="skills-list" role="tabpanel" aria-labelledby={segmentedTabId('skills-list', tab)} className="flex-1 overflow-y-auto px-4 pb-6 pt-1 md:px-6">
        {loading ? (
          <div className="flex items-center justify-center py-20" role="status" aria-label="Loading skills">
            <Loader2 className="w-6 h-6 animate-spin" style={{ color: 'var(--outline)' }} />
          </div>
        ) : loadFailed ? (
          <Callout tone="error" action={<button type="button" onClick={() => void loadSkills()} className="deft-btn deft-btn-secondary deft-btn-sm"><RefreshCw size={12} aria-hidden="true" /> Retry</button>}>
            Skills could not be loaded.
          </Callout>
        ) : visible.length === 0 ? (
          <div
            className="text-center py-20 text-[14px]"
            style={{ color: 'var(--on-surface-variant)' }}
          >
            {tab === 'marketplace'
              ? 'No marketplace skills yet.'
              : tab === 'org'
                ? 'Your org has no custom skills yet.'
                : 'No bundled skills found.'}
            <p className="mt-1 text-[12px]" style={{ color: 'var(--outline)' }}>
              {tab === 'org' ? 'Fork a bundled skill to make it your own.'
                : tab === 'marketplace' ? 'The bundled skills are ready to fork.'
                : 'Look under Marketplace and Your org.'}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-4">
            {visible.map((skill) => {
              const stats = statsById[skill.id];
              const tokens = estimatedTokens(skill);
              return (
                <div key={skill.id} data-skill-card className="deft-soft-card flex flex-col gap-3 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-start gap-3">
                      <div
                        aria-hidden="true"
                        className="w-10 h-10 rounded-[var(--radius-md)] flex items-center justify-center text-[16px] flex-shrink-0"
                        style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface)' }}
                      >
                        {skill.icon || skill.name.slice(0, 1).toUpperCase()}
                      </div>
                      <div className="min-w-0">
                        <div className="text-[14px] font-semibold [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>{skill.name}</div>
                        <div className="deft-num mt-0.5 text-[12px] [overflow-wrap:anywhere]" style={{ color: 'var(--outline)' }}>
                          v{skill.version} · /{skill.slug}
                        </div>
                      </div>
                    </div>
                    <span className="deft-chip">{SOURCE_LABEL[skill.source]}</span>
                  </div>

                  <p
                    className="text-[13px] line-clamp-3 min-h-[54px]"
                    style={{ color: 'var(--on-surface-variant)' }}
                  >
                    {skill.description || 'No description.'}
                  </p>

                  <div className="deft-num text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
                    {stats === undefined ? (
                      'Checking installs…'
                    ) : stats === null ? (
                      'Install count could not be loaded'
                    ) : (
                      <>
                        Installed on <b>{stats.installed_on_agents}</b> agent
                        {stats.installed_on_agents === 1 ? '' : 's'}
                      </>
                    )}
                  </div>

                  {tokens > 0 && (
                    <div className="deft-label deft-num">
                      ~{tokens} tokens per invocation
                    </div>
                  )}

                  {forkError?.id === skill.id && (
                    <p role="alert" className="mt-auto text-right text-[12px]" style={{ color: 'var(--error)' }}>{forkError.message}</p>
                  )}

                  <div className={`flex items-center gap-2 ${forkError?.id === skill.id ? '' : 'mt-auto'}`}>
                    <Link
                      href={`/skills/${encodeURIComponent(skill.slug)}`}
                      className="deft-btn deft-btn-secondary deft-btn-sm"
                    >
                      <Eye size={12} aria-hidden="true" />
                      View
                    </Link>
                    {skill.source !== 'org' && (
                      <button
                        type="button"
                        onClick={() => handleFork(skill)}
                        disabled={forking === skill.id}
                        aria-busy={forking === skill.id}
                        className="deft-btn deft-btn-secondary deft-btn-sm ml-auto"
                      >
                        <GitFork size={12} aria-hidden="true" />
                        Fork
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

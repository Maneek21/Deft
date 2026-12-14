'use client';
import Link from 'next/link';
import type { WidgetDefinition, WidgetProps } from '../lib/widget-types';
import { useDashboardData } from '../lib/data-provider';
import { HOME_NOTE } from '../lib/shared';

function LinearProgress({ pct, color }: { pct: number; color: string }) {
  return (
    <div style={{
      position: 'relative', height: 4, width: '100%',
      background: 'var(--surface-container-high)',
      borderRadius: 2, overflow: 'hidden',
    }}>
      <div style={{
        position: 'absolute', inset: 0, width: `${Math.max(0, Math.min(100, pct))}%`,
        background: color, borderRadius: 2,
        transition: 'width 400ms ease',
      }} />
    </div>
  );
}

function ProjectsWidget(_props: WidgetProps) {
  const { core, coreError } = useDashboardData();
  if (coreError || !core) {
    return (
      <p role="alert" className={HOME_NOTE}>
        Couldn’t load projects.
      </p>
    );
  }
  if (core.projects.length === 0) {
    return <p className={HOME_NOTE}>No projects yet.</p>;
  }
  return (
    <div className="flex flex-col gap-2.5">
      {core.projects.slice(0, 6).map(p => {
        const pct = p.total_tasks > 0 ? Math.round((p.done_tasks / p.total_tasks) * 100) : 0;
        // The colour a person picked paints the bar; the figures are text, and stay readable.
        const color = p.color || 'var(--accent)';
        return (
          <Link key={p.id} href={`/tasks?project=${p.id}`} className="block text-[var(--on-surface)] no-underline hover:bg-[var(--bg-hover)] max-md:min-h-11 pointer-coarse:min-h-11">
            <div className="mb-1 flex items-baseline gap-2.5">
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{p.name}</span>
              <span className="deft-label deft-num">{p.done_tasks}/{p.total_tasks}</span>
              <span className="deft-num min-w-[32px] text-right text-[12px] font-semibold">{pct}%</span>
            </div>
            <LinearProgress pct={pct} color={color} />
          </Link>
        );
      })}
    </div>
  );
}

export const projectsDefinition: WidgetDefinition = {
  apiVersion: 1,
  id: 'deft.projects',
  title: 'Projects',
  description: 'Project progress at a glance.',
  category: 'work',
  defaultSize: { w: 4, h: 4 },
  minSize: { w: 3, h: 3 },
  Component: ProjectsWidget,
};

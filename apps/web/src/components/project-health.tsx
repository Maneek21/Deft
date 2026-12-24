'use client';

// A project's mark, for the lists that show it (the side menu, the project
// menu). Apart from project-updates.tsx, whose form brings the text editor:
// the side menu is on every page and loads none.

import { CircleAlert, CircleCheck, CircleX, type LucideIcon } from 'lucide-react';
import useSWR from 'swr';
import { PROJECT_HEALTH_LABELS, PROJECT_UPDATE_OLD_AFTER_DAYS, projectUpdateAgeDays, type ProjectHealth } from '@deft/shared/project-health';
import { sessionSWRKey } from '@/lib/session-cache';
import { marksOf, useProjectList, type HealthMark } from '@/lib/project-list';
import { fetchScoped, type SessionScope } from './documents/keys';

export const HEALTH_LOOK: Record<ProjectHealth, { icon: LucideIcon; tone: string }> = {
  on_track: { icon: CircleCheck, tone: 'done' }, at_risk: { icon: CircleAlert, tone: 'review' }, off_track: { icon: CircleX, tone: 'blocked' },
};
const days = (count: number) => `${count} ${count === 1 ? 'day' : 'days'}`;

/**
 * The mark: a shape, its word, and its colour. With `since`, one posted 14 or
 * more days ago is grey and says its age. `short`, for a list: the word alone.
 */
export function ProjectHealthPill({ health, since, short = false }: { health: ProjectHealth; since?: string; short?: boolean }) {
  const { icon: Icon, tone } = HEALTH_LOOK[health];
  const age = since ? projectUpdateAgeDays(since) : 0;
  const old = age >= PROJECT_UPDATE_OLD_AFTER_DAYS;
  const shown = old ? 'neutral' : tone;
  return (
    <span className="inline-flex flex-shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-1.5 text-[11px] font-medium leading-[18px]"
      data-old={old || undefined} style={{ background: `var(--status-${shown}-bg)`, color: `var(--status-${shown}-fg)` }}>
      {!short && <Icon size={11} aria-hidden="true" />}
      <span>
        {PROJECT_HEALTH_LABELS[health]}
        {old && (short
          ? <><span aria-hidden="true">{` ${age}d`}</span><span className="sr-only">{`, ${days(age)} old`}</span></>
          : `, ${days(age)} old`)}
      </span>
    </span>
  );
}

export const marksKey = (scope: SessionScope) => sessionSWRKey(scope ?? null, '/api/project-health');

/** The mark of each project this person can open, by project: from the list of projects, or from a server older than this page on its own. */
export function useProjectHealth(scope: SessionScope): ReadonlyMap<string, HealthMark> {
  const { projects, olderServer } = useProjectList(scope);
  const { data } = useSWR<{ projects?: HealthMark[] }>(olderServer ? marksKey(scope) : null, fetchScoped);
  const marks = olderServer ? data?.projects : projects && marksOf(projects);
  return new Map((marks ?? []).map((mark) => [mark.project_id, mark]));
}

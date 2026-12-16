'use client';
import Link from 'next/link';
import { Lightbulb, ArrowRight } from 'lucide-react';
import type { WidgetDefinition, WidgetProps } from '../lib/widget-types';
import { useDashboardData } from '../lib/data-provider';
import { buildDashboardNudges, isGuestRole } from '../lib/dashboard-helpers';
import { HOME_NOTE, HOME_ROW, HOME_ROW_LINK } from '../lib/shared';

function AgentSuggestionsWidget(_props: WidgetProps) {
  const { core, coreError, requestStandup, widgetContext } = useDashboardData();
  if (coreError || !core) {
    return (
      <p role="alert" className={HOME_NOTE}>
        Couldn’t load nudges.
      </p>
    );
  }

  const suggestions = buildDashboardNudges(core, {
    isGuest: isGuestRole(widgetContext.user.role),
  });

  if (suggestions.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-3 text-center text-[var(--on-surface-variant)]">
        <Lightbulb size={18} strokeWidth={1.6} className="mb-2 text-[var(--outline)]" />
        <p className="m-0 text-[13px] leading-[18px]">
          Nothing obvious. Things are calm.
        </p>
      </div>
    );
  }

  const row = `${HOME_ROW} ${HOME_ROW_LINK} cursor-pointer py-2`;

  return (
    <div className="flex flex-col">
      {suggestions.map((s) => {
        const inner = (
          <>
            <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: s.accent ?? 'var(--accent)' }} />
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-medium">{s.label}</span>
              <span className="block text-[12px] text-[var(--on-surface-variant)]">{s.detail}</span>
            </span>
            <ArrowRight size={13} strokeWidth={1.8} className="shrink-0 text-[var(--outline)]" />
          </>
        );

        if (s.kind === 'standup') {
          return (
            <button key={s.id} type="button" onClick={requestStandup} className={row}>
              {inner}
            </button>
          );
        }

        return (
          <Link key={s.id} href={s.href} className={row}>
            {inner}
          </Link>
        );
      })}
    </div>
  );
}

export const agentSuggestionsDefinition: WidgetDefinition = {
  apiVersion: 1,
  id: 'deft.agent-suggestions',
  title: 'Nudges',
  description: 'Helpful next steps based on your workspace activity.',
  icon: Lightbulb,
  category: 'agent',
  defaultSize: { w: 4, h: 4 },
  minSize: { w: 3, h: 3 },
  Component: AgentSuggestionsWidget,
};

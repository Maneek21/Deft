'use client';
import type { WidgetDefinition, WidgetProps } from '../lib/widget-types';
import { useDashboardData } from '../lib/data-provider';
import { HOME_NOTE } from '../lib/shared';

function InsightsWidget(_props: WidgetProps) {
  const { insights, insightsLoading, insightsError } = useDashboardData();
  if (insightsLoading) {
    return <p className={HOME_NOTE}>Insights loading…</p>;
  }
  if (insightsError || !insights) {
    return (
      <p role="alert" className={HOME_NOTE}>
        Couldn’t load insights.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-3 gap-2.5">
        {[
          { label: 'Shipped', value: insights.activity.tasks_completed },
          { label: 'Messages', value: insights.activity.messages_sent },
          { label: 'Spaces', value: insights.activity.spaces_active.length },
        ].map(m => (
          <div key={m.label}>
            <div className="deft-num text-[22px] font-semibold leading-none text-[var(--on-surface)]">{m.value}</div>
            <div className="deft-label mt-0.5">{m.label}</div>
          </div>
        ))}
      </div>
      {insights.pace.length > 0 && (
        <div>
          <div className="deft-label mb-1 flex justify-between">
            <span>Weekly pace</span>
            <span>{insights.pace[insights.pace.length - 1].completed} this week</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 3, height: 32 }}>
            {insights.pace.map((w, i) => {
              const max = Math.max(...insights.pace.map(p => p.completed), 1);
              const h = Math.max((w.completed / max) * 100, 6);
              const isLast = i === insights.pace.length - 1;
              return (
                <div key={i} style={{
                  flex: 1, height: `${h}%`,
                  background: isLast ? 'var(--accent)' : 'var(--accent-muted)',
                  borderRadius: 2,
                }} />
              );
            })}
          </div>
        </div>
      )}
      {insights.expertise.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {insights.expertise.slice(0, 6).map(e => (
            <span key={e.topic} className="deft-chip">{e.topic}</span>
          ))}
        </div>
      )}
    </div>
  );
}

export const insightsDefinition: WidgetDefinition = {
  apiVersion: 1,
  id: 'deft.insights',
  title: 'My insights',
  description: 'Your personal activity snapshot.',
  category: 'insights',
  defaultSize: { w: 4, h: 4 },
  minSize: { w: 3, h: 3 },
  Component: InsightsWidget,
};

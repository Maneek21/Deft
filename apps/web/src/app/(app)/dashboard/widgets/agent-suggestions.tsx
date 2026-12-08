'use client';
import Link from 'next/link';
import { Lightbulb, ArrowRight } from 'lucide-react';
import type { WidgetDefinition, WidgetProps } from '../lib/widget-types';
import { useDashboardData } from '../lib/data-provider';
import { buildDashboardNudges, isGuestRole } from '../lib/dashboard-helpers';

function AgentSuggestionsWidget(_props: WidgetProps) {
  const { core, coreError, requestStandup, widgetContext } = useDashboardData();
  if (coreError || !core) {
    return (
      <p role="alert" style={{ fontSize: 12, color: 'var(--text-tertiary)', margin: 0 }}>
        Couldn’t load nudges.
      </p>
    );
  }

  const suggestions = buildDashboardNudges(core, {
    isGuest: isGuestRole(widgetContext.user.role),
  });

  if (suggestions.length === 0) {
    return (
      <div style={{
        display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
        height: '100%', textAlign: 'center', padding: 12, color: 'var(--text-tertiary)',
      }}>
        <Lightbulb size={18} strokeWidth={1.6} style={{ marginBottom: 8 }} />
        <p style={{ fontSize: 12, margin: 0, lineHeight: 1.5 }}>
          Nothing obvious. Things are calm.
        </p>
      </div>
    );
  }

  const cardStyle = {
    display: 'flex', alignItems: 'flex-start', gap: 10,
    padding: '10px 10px', borderRadius: 8,
    background: 'var(--bg-primary)',
    border: '1px solid var(--border-default)',
    textDecoration: 'none', color: 'inherit',
    transition: 'background 140ms, border-color 140ms',
    width: '100%', textAlign: 'left', cursor: 'pointer',
  } as const;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {suggestions.map((s) => {
        const inner = (
          <>
            <span style={{
              width: 6, height: 6, borderRadius: 99, marginTop: 7,
              background: s.accent ?? 'var(--accent)', flexShrink: 0,
            }} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{
                fontSize: 12.5, color: 'var(--text-primary)', fontWeight: 500,
                lineHeight: 1.35,
              }}>{s.label}</div>
              <div style={{
                fontSize: 11, color: 'var(--text-tertiary)', marginTop: 2,
              }}>{s.detail}</div>
            </div>
            <ArrowRight size={12} strokeWidth={1.8}
              style={{ color: 'var(--text-tertiary)', marginTop: 2, flexShrink: 0 }} />
          </>
        );

        if (s.kind === 'standup') {
          return (
            <button
              key={s.id}
              type="button"
              onClick={requestStandup}
              style={cardStyle}
              onMouseEnter={e => {
                e.currentTarget.style.background = 'var(--bg-hover)';
                e.currentTarget.style.borderColor = 'var(--border-strong)';
              }}
              onMouseLeave={e => {
                e.currentTarget.style.background = 'var(--bg-primary)';
                e.currentTarget.style.borderColor = 'var(--border-default)';
              }}
            >
              {inner}
            </button>
          );
        }

        return (
          <Link
            key={s.id}
            href={s.href}
            style={cardStyle}
            onMouseEnter={e => {
              e.currentTarget.style.background = 'var(--bg-hover)';
              e.currentTarget.style.borderColor = 'var(--border-strong)';
            }}
            onMouseLeave={e => {
              e.currentTarget.style.background = 'var(--bg-primary)';
              e.currentTarget.style.borderColor = 'var(--border-default)';
            }}
          >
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

'use client';

import Link from 'next/link';
import { attentionChipKey } from './lib/attention-chip-key';
import type { DashboardAttention } from './lib/facade';

/**
 * The chips under the dashboard's greeting: what needs attention in the
 * workspace (an overdue task, an agent action waiting for approval or
 * failed, a recent decision). A chip with a link opens it; one without is
 * plain text. Each is keyed on the row it stands for (attentionChipKey), so
 * two chips that read the same stay two chips.
 */
export function AttentionChips({ items }: { items: readonly DashboardAttention[] }) {
  if (items.length === 0) return null;
  return (
    <div
      aria-label="Workspace attention"
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        gap: 8,
        marginTop: 16,
        maxWidth: 760,
      }}
    >
      {items.map((item, position) => {
        const chip = (
          <span
            style={{
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {item.title}
          </span>
        );
        const chipStyle = {
          display: 'inline-flex',
          alignItems: 'center',
          minHeight: 34,
          maxWidth: '100%',
          borderRadius: 8,
          padding: '7px 10px',
          border: '1px solid var(--border-default)',
          background: item.severity === 'critical'
            ? 'rgba(239, 68, 68, 0.08)'
            : item.severity === 'warning'
              ? 'rgba(245, 158, 11, 0.08)'
              : 'color-mix(in srgb, var(--bg-surface) 90%, white 3%)',
          color: 'var(--text-secondary)',
          fontSize: 12,
          lineHeight: 1.25,
          textDecoration: 'none',
        } as const;
        const key = attentionChipKey(item, position);

        if (!item.href) {
          return (
            <span key={key} style={chipStyle} title={item.title}>
              {chip}
            </span>
          );
        }

        return (
          <Link key={key} href={item.href} style={chipStyle} title={item.title}>
            {chip}
          </Link>
        );
      })}
    </div>
  );
}

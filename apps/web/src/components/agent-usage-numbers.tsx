'use client';

import { useCallback, useEffect, useState } from 'react';
import { formatCount, outcomesText, type ActionCounts, type AgentUsage } from '@/lib/agent-usage';
import { api } from '@/lib/api';
import { read } from '@/lib/settings-request';
import { formatRelative, formatTimeWithZone } from '@/lib/time';

/** One number of an agent under its label, inside a `dl`. */
export function UsageNumber({ label, value, detail, className = '' }: { label: string; value: string; detail?: string; className?: string }) {
  return (
    <div className={`min-w-0 ${className}`}>
      <dt className="text-[12px] leading-5 text-[var(--on-surface-variant)]">{label}</dt>
      <dd className="text-[14px] leading-5 tabular-nums text-[var(--on-surface)]">
        {value}
        {detail && <span className="block text-[12px] text-[var(--on-surface-variant)]">{detail}</span>}
      </dd>
    </div>
  );
}

export function PeriodNumber({ label, counts }: { label: string; counts: ActionCounts }) {
  return <UsageNumber label={label} value={`${formatCount(counts.actions)} ${counts.actions === 1 ? 'action' : 'actions'}`} detail={outcomesText(counts)} />;
}

/** The numbers of Settings, Usage for one agent, on its own page. Shows nothing to someone they are not for. */
export function AgentUsageNumbers({ id, className }: { id: string; className?: string }) {
  const [data, setData] = useState<{ agent: AgentUsage; resets_at: string } | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async (signal?: AbortSignal) => {
    const answer = await read<{ agent?: AgentUsage; resets_at: string }>(api.fetch(`/api/agent-employees/${id}/usage`, { signal }));
    if (signal?.aborted) return;
    const { agent, resets_at } = answer.ok ? answer.data : {};
    setData(agent && resets_at ? { agent, resets_at } : null);
    setFailed(!answer.ok && !answer.refused);
  }, [id]);
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);
  if (!data) {
    if (!failed) return null;
    return (
      <p role="status" className={`${className ?? ''} text-[13px] text-[var(--on-surface)]`}>
        Could not load its usage. <button type="button" onClick={() => { void load(); }} className="underline">Try again</button>
      </p>
    );
  }
  const { last_7_days: week, last_30_days: month, last_active_at: active } = data.agent;
  return (
    <div className={className} data-agent-usage="">
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 md:grid-cols-3">
        {week && <PeriodNumber label="Last 7 days" counts={week} />}
        {month && <PeriodNumber label="Last 30 days" counts={month} />}
        <UsageNumber label="Last active" value={active ? formatRelative(active) : 'Never'} />
      </dl>
      <p className="mt-3 text-[12px] leading-5 text-[var(--on-surface-variant)]">
        The daily count starts again at {formatTimeWithZone(data.resets_at)}. Runs on its owner’s plan.
      </p>
    </div>
  );
}

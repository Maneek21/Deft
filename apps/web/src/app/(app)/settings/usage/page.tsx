'use client';

// Settings → Usage, owners and admins only: what each agent did, and what
// Defty's answers in chat used. GET /api/usage answers counts only. The key is
// null for anyone else, so a member or a guest makes no request.

import { useState } from 'react';
import useSWR from 'swr';
import { PeriodNumber, UsageNumber } from '@/components/agent-usage-numbers';
import { fetchScopedJson } from '@/components/documents/document-keys';
import { LoadFailed } from '@/components/load-failed';
import { PersonAvatar } from '@/components/person-avatar';
import { formatCount, formatUsageDay, type AgentUsage, type DeftyTokens, type WorkspaceUsage } from '@/lib/agent-usage';
import { HttpError } from '@/lib/drive-actions';
import { atDailyLimit, DAILY_LIMIT_REACHED } from '@/lib/agent-daily-limit';
import { useAuth } from '@/lib/auth-context';
import { sessionSWRKey } from '@/lib/session-cache';
import { formatRelative, formatTimeWithZone } from '@/lib/time';

const muted = 'text-[var(--on-surface-variant)]';
const MEASURES: ReadonlyArray<{ key: keyof DeftyTokens; label: string }> = [
  { key: 'answers', label: 'Answers' }, { key: 'tokens_in', label: 'Tokens in' }, { key: 'tokens_out', label: 'Tokens out' },
];

function Agent({ agent }: { agent: AgentUsage }) {
  const { today, last_7_days: week, last_30_days: month } = agent;
  return (
    <li className="flex flex-col gap-3 border-t border-[var(--ghost-border)] py-4 lg:flex-row lg:items-start lg:gap-6">
      <div className="flex min-w-0 items-start gap-3 lg:w-60 lg:shrink-0">
        <PersonAvatar name={agent.name} avatarUrl={agent.avatar_url} kind="agent" size={32} />
        <div className="min-w-0">
          <h3 className="text-[14px] font-medium text-[var(--on-surface)] [overflow-wrap:anywhere]">
            {agent.name}{agent.state && <span className={`ml-2 text-[11px] font-medium ${muted}`}>{agent.state === 'paused' ? 'Paused' : 'Stopped'}</span>}
          </h3>
          <p className={`text-[12px] leading-5 ${muted}`}>{agent.personal && 'A member’s own agent. '}Runs on its owner’s plan.</p>
        </div>
      </div>
      {agent.owner_only ? <p className={`text-[13px] leading-5 ${muted}`}>Only the workspace owner can see its usage.</p> : (
        <dl className="grid min-w-0 flex-1 grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4">
          {today && <UsageNumber label="Today" value={`${formatCount(today.actions)} of ${formatCount(today.limit)} actions`} detail={atDailyLimit(today.actions, today.limit) ? DAILY_LIMIT_REACHED : undefined} />}
          {week && <PeriodNumber label="Last 7 days" counts={week} />}
          {month && <PeriodNumber label="Last 30 days" counts={month} />}
          <UsageNumber className={agent.personal ? 'sm:col-start-4' : undefined} label={agent.personal ? 'Last seen' : 'Last active'} value={agent.last_active_at ? formatRelative(agent.last_active_at) : 'Never'} />
        </dl>
      )}
    </li>
  );
}

function Agents({ agents, resetsAt }: { agents: AgentUsage[]; resetsAt: string }) {
  return (
    <section aria-labelledby="usage-agents-heading" className="deft-soft-card p-5">
      <h2 id="usage-agents-heading" className="deft-section-title text-[var(--on-surface)]">Agents</h2>
      {agents.length === 0 ? <p className={`mt-2 text-[13px] ${muted}`}>No connected agents yet.</p> : (
        <>
          <p className={`mb-4 mt-1 text-[13px] leading-5 ${muted}`}>The daily count starts again at {formatTimeWithZone(resetsAt)}.</p>
          <ul>{agents.map((agent) => <Agent key={agent.id} agent={agent} />)}</ul>
          <p className={`border-t border-[var(--ghost-border)] pt-3 text-[12px] leading-5 ${muted}`}>
            The 7 and 30 days count recorded actions, also those that were refused or failed. Today counts what the daily limit counts, so the two can differ.
          </p>
        </>
      )}
    </section>
  );
}

/** The numbers never wrap or get cut: on a narrow screen a table too wide for its card scrolls inside it. */
const cell = 'py-2 pl-3 text-right tabular-nums sm:pl-4';
function NumbersTable({ caption, first, rows }: { caption: string; first: string; rows: Array<DeftyTokens & { name: string }> }) {
  return (
    <div role="group" aria-label={caption} tabIndex={0} className="overflow-x-auto rounded-md focus-visible:outline-2 focus-visible:outline-[var(--primary)]">
      <table className="w-full border-collapse text-[13px] text-[var(--on-surface)]">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className={`text-[12px] ${muted}`}>
            <th scope="col" className="min-w-24 py-2 text-left font-medium">{first}</th>
            {MEASURES.map(({ key, label }) => <th key={key} scope="col" className="py-2 pl-3 text-right font-medium sm:pl-4">{label}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.name} className="border-t border-[var(--ghost-border)]">
              <th scope="row" className="py-2 text-left font-normal [overflow-wrap:anywhere]">{row.name}</th>
              {MEASURES.map(({ key }) => <td key={key} className={cell}>{formatCount(row[key])}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** One small chart for each measure, as their sizes differ too much for one scale. Pointing at a day shows it in all three. */
function Defty({ defty }: { defty: WorkspaceUsage['defty'] }) {
  const [pointed, setPointed] = useState<number | null>(null);
  const { days, models } = defty;
  const day = pointed === null ? null : days[pointed];
  return (
    <section aria-labelledby="usage-defty-heading" className="deft-soft-card relative p-5">
      <h2 id="usage-defty-heading" className="deft-section-title text-[var(--on-surface)]">Defty</h2>
      <p className={`mt-1 text-[13px] leading-5 ${muted}`}>Answers in chat only, in the last 30 days.</p>
      {models.length === 0 ? <p className={`mt-3 text-[13px] ${muted}`}>No answers yet.</p> : (
        <>
          <dl className="mt-4 grid gap-6 md:grid-cols-3" onPointerLeave={() => setPointed(null)}>
            {MEASURES.map(({ key, label }) => {
              const most = Math.max(1, ...days.map((each) => each[key]));
              return (
                <div key={key} className="min-w-0" data-usage-chart={key}>
                  <dt className={`text-[12px] leading-5 ${muted}`}>{label}{day ? ` on ${formatUsageDay(day.date)}` : ''}</dt>
                  <dd>
                    <span className="block text-[22px] font-semibold leading-7 tabular-nums text-[var(--on-surface)]">
                      {formatCount(day ? day[key] : days.reduce((total, each) => total + each[key], 0))}
                    </span>
                    {/* The table below has every day. */}
                    <div aria-hidden="true">
                      <div className="mt-2 flex h-20 items-stretch border-b border-[var(--outline-variant)]">
                        {days.map((each, index) => (
                          <div key={each.date} onPointerEnter={() => setPointed(index)} className="flex min-w-0 flex-1 items-end px-px">
                            <div className="w-full rounded-t-[3px] bg-[var(--accent-fill)]"
                              style={{ height: each[key] ? `max(2px, ${(each[key] / most) * 100}%)` : 0, opacity: pointed === null || pointed === index ? 1 : 0.45 }} />
                          </div>
                        ))}
                      </div>
                      <p className={`mt-1 flex justify-between text-[11px] ${muted}`}><span>{formatUsageDay(days[0]!.date)}</span><span>{formatUsageDay(days.at(-1)!.date)}</span></p>
                    </div>
                  </dd>
                </div>
              );
            })}
          </dl>
          <details className="mt-4">
            <summary className="cursor-pointer py-1 max-[720px]:min-h-11 max-[720px]:py-3 pointer-coarse:min-h-11 pointer-coarse:py-3 text-[13px] font-medium text-[var(--on-surface)]">Each day as a table</summary>
            <NumbersTable caption="Defty’s answers and tokens for each day" first="Day" rows={days.map((each) => ({ ...each, name: formatUsageDay(each.date) })).reverse()} />
          </details>
          <h3 className="mt-5 text-[13px] font-medium text-[var(--on-surface)]">By model</h3>
          <NumbersTable caption="Defty’s answers and tokens for each model" first="Model" rows={models.map((each) => ({ ...each, name: each.model }))} />
          <p className={`mt-3 text-[12px] leading-5 ${muted}`}>
            Days are in the workspace’s time zone, {defty.timezone.replaceAll('_', ' ')}. With Claude models, tokens in leave out what was read from or saved to the prompt cache.
          </p>
        </>
      )}
    </section>
  );
}

export default function SettingsUsagePage() {
  const { user, sessionCacheScope } = useAuth();
  const isAdmin = user?.role === 'owner' || user?.role === 'admin';
  const usage = useSWR<WorkspaceUsage>(isAdmin && sessionCacheScope ? sessionSWRKey(sessionCacheScope, '/api/usage') : null, fetchScopedJson);
  // The server says so as soon as the person's role changes; this page may not know it yet, and still have the numbers.
  const refused = usage.error instanceof HttpError && usage.error.status === 403;
  const data = isAdmin && !refused ? usage.data : undefined;
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl px-4 py-6 md:px-6 md:py-8">
        <div className="mb-6 border-b border-[var(--border)] pb-6">
          <h1 className="deft-page-title text-[var(--on-surface)]">Usage</h1>
          <p className="mt-2 max-w-2xl text-[14px] leading-6 text-[var(--foreground-secondary)]">What agents did, and what Defty used.</p>
        </div>
        {user && !isAdmin ? (
          <p className={`deft-soft-card p-5 text-[13px] ${muted}`}>Only workspace owners and admins can see this page.</p>
        ) : data ? (
          <div className="flex flex-col gap-4">
            <Agents agents={data.agents} resetsAt={data.resets_at} />
            <Defty defty={data.defty} />
          </div>
        ) : refused ? (
          <p role="alert" className="deft-soft-card p-5 text-[13px] text-[var(--on-surface)]">You can no longer see this.</p>
        ) : usage.error ? (
          <LoadFailed what="the usage" onRetry={() => { void usage.mutate(); }} />
        ) : (
          <div aria-busy="true" aria-label="Loading" className="flex flex-col gap-4">
            <div className="skeleton h-64 rounded-xl" />
            <div className="skeleton h-64 rounded-xl" />
          </div>
        )}
      </div>
    </div>
  );
}

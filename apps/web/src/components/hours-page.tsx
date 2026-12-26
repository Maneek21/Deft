'use client';

// The hours people wrote down on tasks: my own, and for those who may see them
// a project's and everyone's (the API decides, lib/task-time.ts there). The
// address holds what is chosen. Totals come from the server, which adds up
// every entry of the period and not only the page that is shown.

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import useSWR from 'swr';
import { ArrowLeft, CircleAlert, Clock, Pencil, Trash2 } from 'lucide-react';
import { useIsPhone } from '@/hooks/use-is-phone';
import { useAuth } from '@/lib/auth-context';
import { formatDueDate } from '@/lib/due-date';
import { HttpError } from '@/lib/drive-actions';
import {
  DAY_TOO_EARLY, formatLength, hoursHref, hoursQuery, hoursTaskTitle, hoursView, PERIODS, periodDays, today, tooEarly,
  type HoursFilters, type HoursReport, type HoursRow, type HoursScope, type HoursTotals, type HoursView,
} from '@/lib/hours';
import { sessionSWRKey } from '@/lib/session-cache';
import { DateField } from './controls/date-field';
import { MenuSelect } from './controls/menu-select';
import { fetchScopedJson } from './documents/document-keys';
import { EmptyState } from './empty-state';
import { LoadFailed } from './load-failed';
import { PageHeader } from './page-header';
import { SegmentedTabs, segmentedTabId } from './segmented-tabs';
import { TaskExportButton } from './task-export-button';
import { DeleteTimeDialog, TimeEntryDialog } from './time-entry-dialog';

const PANEL_ID = 'hours-list';
/** A list of totals shows this many before "Show all". */
const SHOWN_TOTALS = 6;

export function HoursPage() {
  const { user, sessionCacheScope } = useAuth();
  const router = useRouter();
  const search = useSearchParams();
  const phone = useIsPhone();
  const mayHave = Boolean(user) && user?.role !== 'guest';
  const scoped = (path: string) => (mayHave ? sessionSWRKey(sessionCacheScope, path) : null);

  const choices = useSWR<HoursFilters>(scoped('/api/time/filters'), fetchScopedJson);
  const filters = choices.data;
  const asked = hoursView(search, today());
  const scopes: Array<{ id: HoursScope; label: string }> = [
    { id: 'mine', label: 'My hours' },
    ...(filters && filters.projects.length > 0 ? [{ id: 'project' as const, label: 'Project' }] : []),
    ...(filters?.see_everyone ? [{ id: 'everyone' as const, label: 'Everyone' }] : []),
  ];
  // An address can ask for what this person may not see, or no longer: they get their own.
  const scope = !filters || scopes.some(({ id }) => id === asked.scope) ? asked.scope : 'mine';
  const view: HoursView = { ...asked, scope, project: asked.project ?? (scope === 'project' ? filters?.projects[0]?.id ?? null : null) };
  const projects = (scope === 'mine' ? filters?.my_projects : filters?.projects) ?? [];
  const projectChoices = withAsked(projects, view.project, 'Unknown project');
  const personChoices = withAsked(filters?.people ?? [], view.person, 'Unknown person');
  // A list of one project that is not among theirs has nothing to ask for.
  const noProject = scope === 'project' && filters !== undefined && projectChoices !== projects;

  const question = hoursQuery(view).toString();
  const mayAskAll = user?.role === 'owner' || user?.role === 'admin';
  const names = asked.project !== null || (scope !== 'mine' && asked.person !== null);
  const ready = filters !== undefined ? !noProject : !names && (scope === 'mine' || (scope === 'everyone' && mayAskAll));
  const list = useSWR<HoursReport>(ready ? scoped(`/api/time?${question}&page=${view.page}`) : null, fetchScopedJson);
  // The totals stay while another page of the same list is on its way.
  const [kept, setKept] = useState<{ question: string; report: HoursReport } | null>(null);
  useEffect(() => { if (list.data) setKept({ question, report: list.data }); }, [list.data, question]);
  // The right to see these hours ended: what was read before goes at once, and so may the choices.
  const denied = list.error instanceof HttpError && (list.error.status === 403 || list.error.status === 404) ? list.error : null;
  const { mutate: readChoices } = choices;
  useEffect(() => { if (denied) { setKept(null); void readChoices(); } }, [denied, readChoices]);
  const report = denied ? undefined : list.data ?? (kept?.question === question && !list.error ? kept.report : undefined);
  const pages = report ? Math.max(1, Math.ceil(report.total_entries / report.page_size)) : 1;
  // A page beyond the last one, from an old address or after a deletion, opens the last one.
  const lastPage = list.data && view.page > pages ? hoursHref({ ...view, page: pages }) : null;
  useEffect(() => { if (lastPage) router.replace(lastPage, { scroll: false }); }, [lastPage, router]);

  const [dialog, setDialog] = useState<{ kind: 'edit' | 'delete'; row: HoursRow } | null>(null);
  const listTop = useRef<HTMLHeadingElement>(null);
  const [early, setEarly] = useState(false);
  const change = (patch: Partial<HoursView>) => { setEarly(false); router.replace(hoursHref({ ...view, page: 1, ...patch }), { scroll: false }); };
  const changeDay = (day: string | null, patch: (day: string) => Partial<HoursView>) => { if (day && tooEarly(day)) setEarly(true); else if (day) change(patch(day)); };
  const refresh = () => { void list.mutate(); void choices.mutate(); };

  const refused = [choices.error, list.error].some((error) => error instanceof HttpError && error.status === 404);
  if (user && (!mayHave || refused)) {
    return <EmptyState icon={<CircleAlert size={20} strokeWidth={1.5} aria-hidden="true" />} title="There is nothing here" description="This page does not exist, or you may not have access." action={{ label: 'Go to Tasks', href: '/tasks' }} />;
  }

  const narrowed = noProject || (scope !== 'project' && view.project !== null) || (scope !== 'mine' && view.person !== null);
  const turn = (page: number) => { change({ page }); listTop.current?.focus(); };

  return (
    // On a phone the whole page scrolls: the filters would leave the list too little room.
    <div className="flex h-full min-w-0 flex-col max-md:overflow-y-auto md:overflow-hidden">
      <div className="flex-shrink-0 border-b border-[var(--ghost-border)] pb-2 md:px-2 md:pt-2">
        <PageHeader
          title="Hours"
          note={`${formatDueDate(view.from)} to ${formatDueDate(view.to)}`}
          actions={<>
            <Link href="/tasks" className="deft-btn deft-btn-ghost"><ArrowLeft size={15} aria-hidden="true" />Tasks</Link>
            {report && report.total_entries > 0 && (
              <TaskExportButton path="/api/time/export" params={() => hoursQuery(view)} label="Download CSV" what="Hours" />
            )}
          </>}
          tabs={<div className="flex flex-col gap-2.5">
            {scopes.length > 1 && (
              <SegmentedTabs label="Whose hours" panelId={PANEL_ID} items={scopes} value={scope} activation="manual"
                onChange={(next) => change({ scope: next, project: null, person: null })} />
            )}
            <div className="flex flex-wrap items-center gap-1.5">
              <MenuSelect variant="filter" ariaLabel="Period" value={view.period} options={PERIODS} active menuWidth={180}
                onChange={(period) => change(period === 'dates' ? { period } : { period, ...periodDays(period, today()) })} />
              {view.period === 'dates' && <>
                <DateField aria-label="From" value={view.from} onCommit={(date) => changeDay(date, (day) => ({ from: day, to: day > view.to ? day : view.to }))} className="deft-input w-[136px] px-2 text-[12px]" />
                <DateField aria-label="To" value={view.to} onCommit={(date) => changeDay(date, (day) => ({ to: day, from: day < view.from ? day : view.from }))} className="deft-input w-[136px] px-2 text-[12px]" />
              </>}
              {filters && projectChoices.length > 0 && (
                <MenuSelect variant="filter" ariaLabel="Project" value={view.project ?? ''} active={view.project !== null} menuWidth={260}
                  options={[...(scope === 'project' ? [] : [{ value: '', label: 'All projects' }]), ...projectChoices.map(({ id, name }) => ({ value: id, label: name }))]}
                  onChange={(id) => change({ project: id || null })} />
              )}
              {filters && scope !== 'mine' && personChoices.length > 0 && (
                <MenuSelect variant="filter" ariaLabel="Person" value={view.person ?? ''} active={view.person !== null} menuWidth={240}
                  options={[{ value: '', label: 'All people' }, ...personChoices.map(({ id, name }) => ({ value: id, label: name }))]}
                  onChange={(id) => change({ person: id || null })} />
              )}
              {narrowed && <button type="button" onClick={() => change({ person: null, ...(scope === 'project' && !noProject ? {} : { project: null }) })} className="deft-btn deft-btn-ghost deft-btn-sm">Clear</button>}
            </div>
            {early && <p role="alert" className="text-[12px] leading-4 text-[var(--danger)]">{DAY_TOO_EARLY}</p>}
          </div>}
        />
      </div>

      <div id={PANEL_ID} {...(scopes.length > 1 ? { role: 'tabpanel', 'aria-labelledby': segmentedTabId(PANEL_ID, scope) } : {})}
        className="relative flex-1 bg-[var(--surface-container-low)] px-4 py-4 max-md:flex-shrink-0 md:min-h-0 md:overflow-y-auto md:px-6">
        {choices.error && !filters && !ready ? (
          <LoadFailed what="the hours" onRetry={() => void choices.mutate()} />
        ) : noProject ? (
          <EmptyState icon={<CircleAlert size={20} strokeWidth={1.5} aria-hidden="true" />} title="Unknown project" description="You don’t see the hours of this project. Choose another one." />
        ) : list.error && !report ? (
          <LoadFailed what="the hours" refused={list.error instanceof HttpError && list.error.status === 403} onRetry={refresh} />
        ) : !report ? (
          <div role="status" aria-label="Loading hours" className="flex flex-col gap-3">
            <div className="skeleton h-12 rounded-[var(--radius-lg)]" />
            <div className="skeleton h-40 rounded-[var(--radius-lg)]" />
            <div className="skeleton h-64 rounded-[var(--radius-lg)]" />
          </div>
        ) : report.total_entries === 0 ? (
          <EmptyState
            icon={<Clock size={20} strokeWidth={1.5} aria-hidden="true" />}
            title="No hours in this period"
            description={narrowed ? 'Take a filter off, or choose another period.' : scope === 'mine' ? 'Open a task and choose Log time to write down how long you worked.' : 'Choose another period, or wait until somebody logs time on a task.'}
            action={narrowed || scope !== 'mine' ? undefined : { label: 'Go to Tasks', href: '/tasks' }}
          />
        ) : (
          <div className="flex flex-col gap-4">
            <p className="text-[13px] text-[var(--on-surface-variant)]" aria-live="polite">
              <span className="deft-page-title deft-num mr-2 text-[var(--on-surface)]">{formatLength(report.total_minutes)}</span>{' '}
              in {report.total_entries.toLocaleString('en-US')} {report.total_entries === 1 ? 'entry' : 'entries'}
            </p>
            <div className={`grid items-start gap-3 ${scope === 'mine' ? 'md:grid-cols-2' : 'md:grid-cols-3'}`}>
              <Totals title="Projects" list={report.by_project} name={(row) => row.name} />
              {scope !== 'mine' && <Totals title="People" list={report.by_person} name={(row) => row.name} />}
              <Totals title="Tasks" list={report.by_task} name={(row) => hoursTaskTitle(row)} lead={(row) => row.key} />
            </div>
            <section aria-labelledby={`${PANEL_ID}-title`} className="deft-soft-card min-w-0 px-4 py-3">
              <h2 id={`${PANEL_ID}-title`} ref={listTop} tabIndex={-1} className="deft-section-title pb-2 text-[var(--on-surface)] outline-none">Entries</h2>
              <Entries rows={report.entries} phone={phone} withPerson={scope !== 'mine'} busy={!list.data} onAct={(kind, row) => setDialog({ kind, row })} />
              {pages > 1 || view.page > 1 ? (
                <nav aria-label="Pages of entries" className="flex items-center justify-between gap-3 border-t border-[var(--ghost-border)] pt-3 text-[13px] text-[var(--on-surface-variant)]">
                  <button type="button" disabled={view.page <= 1} onClick={() => turn(Math.min(view.page - 1, pages))} className="deft-btn deft-btn-secondary deft-btn-sm">Previous</button>
                  <span className="deft-num" role="status">Page {view.page} of {pages}</span>
                  <button type="button" disabled={view.page >= pages} onClick={() => turn(view.page + 1)} className="deft-btn deft-btn-secondary deft-btn-sm">Next</button>
                </nav>
              ) : null}
            </section>
          </div>
        )}
      </div>
      {dialog?.kind === 'edit' && <TimeEntryDialog entry={dialog.row} taskName={taskLine(dialog.row)} onClose={() => setDialog(null)} onSaved={refresh} />}
      {dialog?.kind === 'delete' && <DeleteTimeDialog entry={dialog.row} onClose={() => setDialog(null)} onDeleted={refresh} />}
    </div>
  );
}

/** The choices, with the one the address asks for when it is not among them. The same list when it is. */
function withAsked(list: Array<{ id: string; name: string }>, id: string | null, unknown: string) {
  return id === null || list.some((one) => one.id === id) ? list : [...list, { id, name: unknown }];
}

const taskLine = ({ task }: HoursRow) => [task.key, hoursTaskTitle(task)].filter(Boolean).join(' ');

/** Sums for each project, person or task, largest first. The last line is what the server did not name, so they add up. */
function Totals<T extends { minutes: number }>({ title, list, name, lead }: {
  title: string; list: Pick<HoursTotals<unknown>, 'rest'> & { rows: T[] }; name: (row: T) => string; lead?: (row: T) => string | null;
}) {
  const [all, setAll] = useState(false);
  const rows = all ? list.rows : list.rows.slice(0, SHOWN_TOTALS);
  return (
    <section aria-label={title} className="deft-soft-card min-w-0 px-4 py-3">
      <h2 className="deft-section-title pb-1.5 text-[var(--on-surface)]">{title}</h2>
      <ul>
        {rows.map((row, index) => (
          <li key={index} className="flex items-baseline gap-2 py-1 text-[13px] leading-5 text-[var(--on-surface)]">
            {lead?.(row) && <span className="deft-key flex-shrink-0 text-[var(--on-surface-variant)]">{lead(row)}</span>}
            <span className="min-w-0 flex-1 truncate" title={name(row)}>{name(row)}</span>
            <span className="deft-num flex-shrink-0">{formatLength(row.minutes)}</span>
          </li>
        ))}
        {list.rest && (all || list.rows.length <= SHOWN_TOTALS) && (
          <li className="flex items-baseline justify-between gap-2 py-1 text-[13px] leading-5 text-[var(--on-surface-variant)]">
            <span>{list.rest.count.toLocaleString('en-US')} more</span>
            <span className="deft-num">{formatLength(list.rest.minutes)}</span>
          </li>
        )}
      </ul>
      {list.rows.length > SHOWN_TOTALS && (
        <button type="button" aria-expanded={all} onClick={() => setAll(!all)} className="deft-btn deft-btn-ghost deft-btn-sm -ml-2">
          {all ? 'Show less' : `Show all ${(list.rows.length + (list.rest?.count ?? 0)).toLocaleString('en-US')}`}
        </button>
      )}
    </section>
  );
}

function TaskName({ task }: Pick<HoursRow, 'task'>) {
  if (task.state !== 'open') return <span className="text-[var(--on-surface-variant)]">{hoursTaskTitle(task)}</span>;
  return (
    <Link href={`/tasks?task=${encodeURIComponent(task.key!)}`} className="hover:underline">
      <span className="deft-key mr-1.5 text-[var(--on-surface-variant)]">{task.key}</span>{task.title}
    </Link>
  );
}

function Entries({ rows, phone, withPerson, busy, onAct }: {
  rows: HoursRow[]; phone: boolean; withPerson: boolean; busy: boolean; onAct: (kind: 'edit' | 'delete', row: HoursRow) => void;
}) {
  const actions = (row: HoursRow) => row.mine && (
    <span className="flex flex-shrink-0 justify-end">
      <button type="button" onClick={() => onAct('edit', row)} aria-label={`Edit ${formatLength(row.minutes)} on ${formatDueDate(row.day)}, ${taskLine(row)}`} title="Edit" className="deft-icon-button"><Pencil size={14} aria-hidden="true" /></button>
      <button type="button" onClick={() => onAct('delete', row)} aria-label={`Delete ${formatLength(row.minutes)} on ${formatDueDate(row.day)}, ${taskLine(row)}`} title="Delete" className="deft-icon-button"><Trash2 size={14} aria-hidden="true" /></button>
    </span>
  );
  // Only on the way from a page beyond the last one.
  if (rows.length === 0) return <div role="status" aria-label="Loading entries" className="skeleton h-40 rounded-[var(--radius-lg)]" />;
  if (phone) {
    return (
      <ul aria-busy={busy} className={busy ? 'opacity-60' : undefined}>
        {rows.map((row) => (
          <li key={row.id} className="flex items-start gap-2 border-t border-[var(--ghost-border)] py-2.5 text-[13px] leading-5 text-[var(--on-surface)] first:border-t-0">
            <div className="min-w-0 flex-1">
              <p className="[overflow-wrap:anywhere]"><TaskName task={row.task} /></p>
              <p className="deft-num text-[12px] leading-4 text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">{[formatDueDate(row.day), withPerson && row.person.name, row.project.name].filter(Boolean).join(' · ')}</p>
              {row.note && <p className="mt-0.5 whitespace-pre-wrap text-[12px] leading-4 text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">{row.note}</p>}
            </div>
            <div className="flex flex-shrink-0 flex-col items-end">
              <span className="deft-num font-medium">{formatLength(row.minutes)}</span>
              {actions(row)}
            </div>
          </li>
        ))}
      </ul>
    );
  }
  const head = 'pb-1.5 pr-4 text-left text-[12px] font-medium text-[var(--on-surface-variant)]';
  const cell = 'border-t border-[var(--ghost-border)] py-2 pr-4 align-top [overflow-wrap:anywhere]';
  return (
    <table aria-labelledby={`${PANEL_ID}-title`} aria-busy={busy} className={`w-full table-fixed text-[13px] leading-5 text-[var(--on-surface)] ${busy ? 'opacity-60' : ''}`}>
      <colgroup>
        <col className="w-[112px]" />{withPerson && <col className="w-[15%]" />}<col className="w-[15%]" /><col /><col className="w-[24%]" /><col className="w-[84px]" /><col className="w-[76px]" />
      </colgroup>
      <thead>
        <tr>
          <th scope="col" className={head}>Day</th>
          {withPerson && <th scope="col" className={head}>Person</th>}
          <th scope="col" className={head}>Project</th>
          <th scope="col" className={head}>Task</th>
          <th scope="col" className={head}>Note</th>
          <th scope="col" className={`${head} !text-right`}>Length</th>
          <th scope="col" className={head}><span className="sr-only">Actions</span></th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.id}>
            <td className={`${cell} whitespace-nowrap`}>{formatDueDate(row.day)}</td>
            {withPerson && <td className={cell}>{row.person.name}</td>}
            <td className={cell}>{row.project.name}</td>
            <td className={cell}><TaskName task={row.task} /></td>
            <td className={`${cell} whitespace-pre-wrap text-[var(--on-surface-variant)]`}>{row.note}</td>
            <td className={`${cell} text-right`}>{formatLength(row.minutes)}</td>
            <td className={`${cell} !py-1 !pr-0`}>{actions(row)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

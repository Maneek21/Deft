'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { Loader2, Plus } from 'lucide-react';
import ConfirmDialog from '@/components/confirm-dialog';
import { AppDialog } from '@/components/overlay-primitives';
import { api } from '@/lib/api';
import { bringIntoView, read, send } from '@/lib/settings-request';
import { at, endsText, schedulesSectionId, scheduleTimes, skippedText, threadHref, waitingText, webhookName, WEEKDAYS, type AgentSchedule, type AgentScheduleList, type Repeats } from '@/lib/agent-schedules';

const REFRESH_MS = 30_000;
const INTERACTION_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
const STATUS: Record<AgentSchedule['status'], { label: string; tone: string }> = {
  active: { label: 'On', tone: 'text-[var(--status-done-fg)] bg-[var(--status-done-bg)]' },
  paused: { label: 'Paused', tone: 'text-[var(--status-neutral-fg)] bg-[var(--status-neutral-bg)]' },
  stopped: { label: 'Stopped', tone: 'text-[var(--status-blocked-fg)] bg-[var(--status-blocked-bg)]' },
  ended: { label: 'Ended', tone: 'text-[var(--status-neutral-fg)] bg-[var(--status-neutral-bg)]' },
};

function useUserInteracted(active: boolean, stopped = false) {
  const interacted = useRef(false);
  useEffect(() => {
    if (stopped) { interacted.current = true; return; }
    if (!active || interacted.current || !window.location.hash.startsWith('#schedules-')) return;
    const detach = () => { for (const name of INTERACTION_EVENTS) window.removeEventListener(name, mark, true); };
    function mark() { interacted.current = true; detach(); }
    for (const name of INTERACTION_EVENTS) window.addEventListener(name, mark, { capture: true, passive: true });
    return detach;
  }, [active, stopped]);
  return interacted;
}

/**
 * An agent's schedules: at each one's time Deft posts its prompt in a room as the person who made it, and the agent
 * answers there. Shown to whoever may manage the agent; the API decides, and for anybody else this shows nothing.
 */
export function AgentSchedules({
  agentId, title = 'Schedules', refreshMs = REFRESH_MS, aboveSettled = true, onSettled, userInteracted,
}: {
  agentId: string;
  title?: string;
  refreshMs?: number;
  aboveSettled?: boolean;
  onSettled?: (agentId: string) => void;
  userInteracted?: { readonly current: boolean };
}) {
  const [list, setList] = useState<AgentScheduleList | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState<{ id: string; text: string; error?: boolean } | null>(null);
  const [editing, setEditing] = useState<AgentSchedule | 'new' | null>(null);
  const [deleting, setDeleting] = useState<AgentSchedule | null>(null);
  const headingId = useId();
  const section = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const sectionId = schedulesSectionId(agentId);

  const load = useCallback(async () => {
    const answer = await read<AgentScheduleList>(api.get(`/api/agent-schedules?agent_employee_id=${encodeURIComponent(agentId)}`));
    if (answer.ok) setList(answer.data);
    // Not for this person, or not for this agent: a member's own Claude or Codex has none.
    const none = !answer.ok && (answer.refused || answer.code === 'NOT_FOUND');
    setHidden(answer.ok ? !answer.data.agent : none);
    setFailed(answer.ok || none ? null : answer.reason);
    onSettled?.(agentId);
  }, [agentId, onSettled]);

  useEffect(() => {
    void load();
    const again = () => { if (document.visibilityState === 'visible') void load(); };
    const timer = setInterval(again, refreshMs);
    window.addEventListener('focus', again);
    return () => { clearInterval(timer); window.removeEventListener('focus', again); };
  }, [load, refreshMs]);

  // A notice links here before the list (and any section above it) has settled.
  const ready = list !== null && !hidden;
  const settled = list !== null || hidden || failed !== null;
  const scrolled = useRef(false);
  const ownInteracted = useUserInteracted(!userInteracted && !settled);
  const interacted = userInteracted ?? ownInteracted;
  useEffect(() => {
    if (scrolled.current || interacted.current) return;
    if (hidden || failed !== null) { scrolled.current = true; return; }
    if (!ready || !aboveSettled || window.location.hash !== `#${sectionId}`) return;
    scrolled.current = true;
    section.current?.scrollIntoView({ block: 'start', behavior: 'instant' });
  }, [aboveSettled, failed, hidden, interacted, ready, sectionId]);

  // Whether the agent has taken a run is known a moment after it is posted.
  const later = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(later.current), []);

  const act = async (schedule: AgentSchedule, path: string, done: string) => {
    setBusy(`${schedule.id}${path}`);
    setSaid(null);
    const answer = await send(api.post(`/api/agent-schedules/${schedule.id}/${path}`, {}));
    await load();
    setSaid({ id: schedule.id, text: answer.ok ? done : answer.reason, error: !answer.ok });
    setBusy(null);
    if (path === 'run') {
      clearTimeout(later.current);
      later.current = setTimeout(() => void load(), 3_000);
    }
  };
  const remove = async (schedule: AgentSchedule) => {
    setDeleting(null);
    setBusy(schedule.id);
    setSaid(null);
    const answer = await send(api.delete(`/api/agent-schedules/${schedule.id}`));
    await load();
    if (answer.ok) heading.current?.focus();
    else setSaid({ id: schedule.id, text: answer.reason, error: true });
    setBusy(null);
  };

  if (hidden) return null;
  const agent = list?.agent;
  return (
    <section id={sectionId} ref={section} aria-labelledby={headingId} className="scroll-mt-4">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <h2 id={headingId} ref={heading} tabIndex={-1} className="deft-section-title text-[var(--on-surface)] [overflow-wrap:anywhere] focus:outline-none">{title}</h2>
          <p className="mt-1 text-sm text-[var(--on-surface-variant)]">
            At the time you choose, Deft posts your prompt in a room as you. The agent answers in its thread.
            {agent?.own_program && ' Claude Code and Codex answer only while their window is open on your computer.'}
          </p>
        </div>
        {agent?.can_add && (
          <button type="button" onClick={() => setEditing('new')} className="deft-btn deft-btn-secondary">
            <Plus size={16} aria-hidden /> Add schedule
          </button>
        )}
      </div>

      {failed && (
        <div role="alert" className="deft-soft-card mb-3 flex flex-wrap items-center justify-between gap-3 p-3 text-sm text-[var(--on-surface)]">
          <span>Could not load the schedules. {failed}</span>
          <button type="button" onClick={() => void load()} className="deft-btn deft-btn-secondary deft-btn-sm">Try again</button>
        </div>
      )}
      {!list && !failed && (
        <p role="status" className="deft-soft-card flex items-center gap-2 p-3 text-sm text-[var(--on-surface-variant)]">
          <Loader2 className="size-4 animate-spin" aria-hidden /> Loading schedules…
        </p>
      )}
      {agent && list.schedules.length === 0 && (
        <p className="rounded-2xl border border-dashed border-[var(--ghost-border)] p-5 text-center text-sm text-[var(--on-surface-variant)]">
          No schedules yet.{!agent.can_add && ' Only people who can use this agent can add one. Its Access page says who can.'}
        </p>
      )}
      {agent && list.schedules.length > 0 && (
        <ul className="space-y-2">
          {list.schedules.map((schedule) => {
            const status = STATUS[schedule.status];
            const waiting = waitingText(schedule, agent);
            const skipped = skippedText(schedule);
            const thread = threadHref(schedule.last_run);
            const on = schedule.status === 'active' || schedule.status === 'paused';
            // Many rows have the same buttons: each says which prompt it is for.
            const label = (action: string) => `${action}: ${schedule.prompt ?? scheduleTimes(schedule)}`;
            const button = (action: string, path: string, done: string) => (
              <button type="button" aria-label={label(action)} disabled={busy !== null} aria-busy={busy === `${schedule.id}${path}`}
                onClick={() => void act(schedule, path, done)} className="deft-btn deft-btn-secondary deft-btn-sm">{action}</button>
            );
            return (
              <li key={schedule.id} className="deft-soft-card p-4">
                <div className="flex items-start justify-between gap-3">
                  <p className="min-w-0 flex-1 text-sm font-medium text-[var(--on-surface)] [overflow-wrap:anywhere]">{scheduleTimes(schedule)}</p>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${status.tone}`}>{status.label}</span>
                </div>
                {schedule.prompt !== null && (
                  <p className="mt-1 line-clamp-3 whitespace-pre-line text-sm text-[var(--on-surface)] [overflow-wrap:anywhere]">{schedule.prompt}</p>
                )}
                <dl className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-[var(--on-surface-variant)] [&_dd]:inline [&_dt]:inline [&_dt]:after:content-[':_']">
                  {!schedule.mine && <div><dt>Made by</dt><dd>{schedule.owner_name ?? 'Someone who left'}</dd></div>}
                  <div className="[overflow-wrap:anywhere]"><dt>Room</dt><dd>{schedule.room?.name ?? (schedule.mine ? 'Not available to you' : 'Private')}</dd></div>
                  {schedule.webhook && <div className="[overflow-wrap:anywhere]"><dt>Also started by</dt><dd>{webhookName(schedule.webhook)}</dd></div>}
                  {schedule.next_run_at && <div><dt>Next run</dt><dd>{at(schedule.next_run_at)}</dd></div>}
                  <div>
                    <dt>Last run</dt>
                    <dd>
                      {schedule.last_run ? at(schedule.last_run.at) : 'Not yet'}
                      {thread && <>{' '}<Link href={thread} aria-label={label('Open the thread')} className="font-medium text-[var(--primary)] underline">Open thread</Link></>}
                    </dd>
                  </div>
                </dl>
                {schedule.stop_text && <p className="mt-2 text-sm text-[var(--on-surface)]">{schedule.stop_text}</p>}
                {waiting && (
                  <p className="mt-2 rounded-[10px] bg-[var(--status-review-bg)] px-3 py-2 text-xs text-[var(--on-surface)]">
                    {waiting}{on && ' The next run is skipped until it is answered.'}
                  </p>
                )}
                {skipped && <p className="mt-2 text-xs text-[var(--on-surface-variant)]">{skipped}</p>}
                {(schedule.ends_soon || schedule.status === 'ended') && schedule.status !== 'stopped' && (
                  <p className="mt-2 text-xs text-[var(--on-surface)]">
                    {schedule.status === 'ended' ? 'It ended after 90 days.' : endsText(schedule)}
                  </p>
                )}
                <div className="mt-3 flex flex-wrap gap-2">
                  {schedule.mine && on && button('Run now', 'run', 'Posted. The agent answers in its thread.')}
                  {schedule.mine && (schedule.status === 'ended' || (on && schedule.ends_soon)) && button('Keep going', 'keep-going', 'It goes on for 90 days.')}
                  {schedule.status === 'active' && button('Pause', 'pause', 'Paused.')}
                  {schedule.mine && (schedule.status === 'paused' || schedule.status === 'stopped') && button('Resume', 'resume', 'It is on again.')}
                  {schedule.mine && (
                    <button type="button" aria-label={label('Edit')} disabled={busy !== null} onClick={() => setEditing(schedule)} className="deft-btn deft-btn-secondary deft-btn-sm">Edit</button>
                  )}
                  <button type="button" aria-label={label('Delete')} disabled={busy !== null} onClick={() => setDeleting(schedule)} className="deft-btn deft-btn-ghost deft-btn-sm">Delete</button>
                </div>
                {said?.id === schedule.id && (
                  <p role={said.error ? 'alert' : 'status'} ref={bringIntoView} className={`mt-2 text-xs ${said.error ? 'text-[var(--danger)]' : 'text-[var(--on-surface-variant)]'}`}>{said.text}</p>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {editing && list && agent && (
        <ScheduleForm agent={agent} list={list} schedule={editing === 'new' ? null : editing} onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); setSaid(null); void load(); }} />
      )}
      {deleting && (
        <ConfirmDialog danger title="Delete this schedule?" message="It no longer starts the agent. Messages it has posted stay."
          confirmLabel="Delete" onCancel={() => setDeleting(null)} onConfirm={() => void remove(deleting)} />
      )}
    </section>
  );
}

function ScheduleForm({ agent, list, schedule, onClose, onSaved }: {
  agent: { id: string; name: string };
  list: AgentScheduleList;
  schedule: AgentSchedule | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [prompt, setPrompt] = useState(schedule?.prompt ?? '');
  // The room it had, only while it can still be chosen.
  const [room, setRoom] = useState(() => list.rooms.find((each) => each.id === schedule?.room?.id)?.id ?? '');
  const [repeats, setRepeats] = useState<Repeats>(schedule?.repeats ?? 'daily');
  const [weekdays, setWeekdays] = useState<number[]>(schedule?.weekdays ?? [1, 2, 3, 4, 5]);
  const [monthDay, setMonthDay] = useState(schedule?.month_day ?? 1);
  const [time, setTime] = useState(schedule?.time_of_day ?? '09:00');
  // UTC is also what an account has before a time zone is chosen.
  const [timezone, setTimezone] = useState(schedule?.timezone ?? (list.timezone !== 'UTC' ? list.timezone : browserZone));
  const [webhook, setWebhook] = useState(schedule?.webhook?.id ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const formId = useId();
  const promptField = useRef<HTMLTextAreaElement>(null);
  const zones = useMemo(() => [...new Set(['UTC', browserZone, timezone, ...Intl.supportedValuesOf('timeZone')])].sort(), [browserZone, timezone]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (repeats === 'weekly' && weekdays.length === 0) { setError('Choose at least one day.'); return; }
    setSaving(true);
    setError(null);
    const fields = {
      prompt, space_id: room, repeats, time_of_day: time, timezone, webhook_id: webhook || null,
      ...(repeats === 'weekly' ? { weekdays } : {}), ...(repeats === 'monthly' ? { month_day: monthDay } : {}),
    };
    const answer = await send(schedule
      ? api.patch(`/api/agent-schedules/${schedule.id}`, fields)
      : api.post('/api/agent-schedules', { agent_employee_id: agent.id, ...fields }));
    if (answer.ok) return onSaved();
    setError(answer.reason);
    setSaving(false);
  };

  const label = 'block text-sm font-medium text-[var(--on-surface)]';
  return (
    <AppDialog title={schedule ? 'Edit schedule' : 'Add schedule'} description={`What ${agent.name} is asked, where and when.`} width={480} onClose={onClose} initialFocusRef={promptField}
      footer={(
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} className="deft-btn deft-btn-secondary">Cancel</button>
          <button type="submit" form={formId} disabled={saving || !prompt.trim() || !room} aria-busy={saving} className="deft-btn deft-btn-primary">Save</button>
        </div>
      )}>
      <form id={formId} onSubmit={(event) => void save(event)} className="space-y-4">
        <label className={label}>
          Prompt
          <textarea ref={promptField} value={prompt} onChange={(event) => setPrompt(event.target.value)} maxLength={4000} required rows={4}
            placeholder="List the tasks that are late and who has them." className="deft-input mt-1 min-h-24 resize-y font-normal" />
        </label>
        <div>
          <label className={label}>
            Room
            <select value={room} onChange={(event) => setRoom(event.target.value)} required className="deft-input mt-1 font-normal">
              <option value="" disabled>{list.rooms.length ? 'Choose a room' : 'No room to choose'}</option>
              {list.rooms.map((each) => <option key={each.id} value={each.id}>{each.name}</option>)}
            </select>
          </label>
          <p className="mt-1 text-xs text-[var(--on-surface-variant)]">
            {list.rooms.length ? 'Everyone in the room sees the prompt and the answer.' : `Open a direct message with ${agent.name}, or add it to one of your rooms first.`}
          </p>
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <label className={label}>
            Repeats
            <select value={repeats} onChange={(event) => setRepeats(event.target.value as Repeats)} className="deft-input mt-1 font-normal">
              <option value="daily">Every day</option>
              <option value="weekly">On chosen days</option>
              <option value="monthly">Every month</option>
            </select>
          </label>
          <label className={label}>
            Time
            <input type="time" value={time} onChange={(event) => setTime(event.target.value)} required className="deft-input mt-1 font-normal" />
          </label>
        </div>
        {repeats === 'weekly' && (
          <fieldset>
            <legend className={label}>Days</legend>
            <div className="mt-1 flex flex-wrap gap-2">
              {WEEKDAYS.map(([day, name]) => (
                <button key={day} type="button" aria-pressed={weekdays.includes(day)} aria-label={name} data-active={weekdays.includes(day)} className="deft-pill"
                  onClick={() => setWeekdays((days) => days.includes(day) ? days.filter((each) => each !== day) : [...days, day])}>
                  {name.slice(0, 3)}
                </button>
              ))}
            </div>
          </fieldset>
        )}
        {repeats === 'monthly' && (
          <div>
            <label className={label}>
              Day of the month
              <select value={monthDay} onChange={(event) => setMonthDay(Number(event.target.value))} className="deft-input mt-1 font-normal">
                {Array.from({ length: 31 }, (_, i) => i + 1).map((day) => <option key={day} value={day}>{day}</option>)}
              </select>
            </label>
            {monthDay > 28 && <p className="mt-1 text-xs text-[var(--on-surface-variant)]">A shorter month runs on its last day.</p>}
          </div>
        )}
        <label className={label}>
          Time zone
          <select value={timezone} onChange={(event) => setTimezone(event.target.value)} className="deft-input mt-1 font-normal">
            {zones.map((zone) => <option key={zone} value={zone}>{zone.replaceAll('_', ' ')}</option>)}
          </select>
        </label>
        {list.webhooks.length > 0 && (
          <div>
            <label className={label}>
              Also start it with a webhook
              <select value={webhook} onChange={(event) => setWebhook(event.target.value)} className="deft-input mt-1 font-normal">
                <option value="">No webhook</option>
                {list.webhooks.map((each) => <option key={each.id} value={each.id}>{webhookName(each)}</option>)}
              </select>
            </label>
            {webhook && (
              <p className="mt-1 text-xs text-[var(--on-surface-variant)]">
                A call posts this prompt. What the caller sent is attached as a file marked as coming from outside, which everyone in the room can open. The webhook then starts this schedule only.
              </p>
            )}
          </div>
        )}
        {error && <p role="alert" ref={bringIntoView} className="text-sm text-[var(--danger)]">{error}</p>}
      </form>
    </AppDialog>
  );
}

/** For Personal AI connections: the schedules of the person's agents that answer only them and can have some, as the API lists them. Nothing without one. */
export function OwnAgentSchedules() {
  const [agents, setAgents] = useState<Array<{ id: string; name: string }> | null>(null);
  const [settledIds, setSettledIds] = useState<ReadonlySet<string>>(() => new Set());
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    const answer = await read<{ agents: Array<{ id: string; name: string }> }>(api.get('/api/agent-schedules/agents'));
    setFailed(!answer.ok);
    if (answer.ok) setAgents(answer.data.agents ?? []);
  }, []);
  useEffect(() => { void load(); }, [load]);
  const [targetSection] = useState(() => (typeof window !== 'undefined' && window.location.hash.startsWith('#schedules-') ? window.location.hash.slice(1) : null));
  const markSettled = useCallback((id: string) => setSettledIds((prev) => (prev.has(id) ? prev : new Set(prev).add(id))), []);
  const targetIndex = agents && targetSection ? agents.findIndex((agent) => schedulesSectionId(agent.id) === targetSection) : -1;
  const targetSettled = agents !== null && (targetIndex === -1 || agents.slice(0, targetIndex + 1).every((agent) => settledIds.has(agent.id)));
  const userInteracted = useUserInteracted(targetSection !== null && !targetSettled, failed);
  if (failed) {
    return (
      <div role="alert" className="deft-soft-card flex flex-wrap items-center justify-between gap-3 p-3 text-sm text-[var(--on-surface)]">
        Could not load the schedules of your agents.
        <button type="button" onClick={() => void load()} className="deft-btn deft-btn-secondary deft-btn-sm">Try again</button>
      </div>
    );
  }
  if (!agents?.length) return null;
  // Each asks less often the more there are, so the page as a whole asks as often as for one.
  return (
    <>
      {agents.map((agent, index) => (
        <AgentSchedules key={agent.id} agentId={agent.id} title={`Schedules for ${agent.name}`} refreshMs={REFRESH_MS * agents.length}
          aboveSettled={agents.slice(0, index).every((above) => settledIds.has(above.id))} onSettled={markSettled} userInteracted={userInteracted} />
      ))}
    </>
  );
}

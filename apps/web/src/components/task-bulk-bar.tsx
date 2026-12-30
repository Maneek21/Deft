'use client';

import { useRef, useState, type ReactNode, type RefObject } from 'react';
import { ArrowRight, CheckSquare, ChevronDown, Flag, MoreHorizontal, Trash2, User, X } from 'lucide-react';
import { FocusFirst } from '@/components/focus-first';
import { AnchoredOverlay, AppMenu } from '@/components/overlay-primitives';
import { PersonAvatar } from '@/components/person-avatar';
import { StatusMark } from '@/components/status-mark';
import { statusLabel } from '@/lib/task-status-labels';
import { TASK_STATUS_COLUMNS } from '@/lib/task-visuals';
import { askForAccess } from '@/lib/agent-access';
import { countedTasks } from '@/lib/task-bulk-text';

const STATUSES = TASK_STATUS_COLUMNS.map(({ id }) => id);
const PRIORITIES = [
  { value: 'p0', label: 'P0 — Urgent' },
  { value: 'p1', label: 'P1 — High' },
  { value: 'p2', label: 'P2 — Medium' },
  { value: 'p3', label: 'P3 — Low' },
];

const BAR = 'fixed bottom-20 left-1/2 z-50 -translate-x-1/2 border border-[var(--outline-variant)] bg-[var(--surface-container)] shadow-[var(--shadow-pop)] md:bottom-5';

type Member = { id: string; name: string; avatar_url: string | null; kind?: string | null; agent_can_invoke?: boolean; agent_ask_for_access?: string | null };
type MenuState = { open: boolean; close: () => void; anchorRef: RefObject<HTMLButtonElement | null> };

function BulkMenu({ label, icon, popup = 'menu', children }: { label: string; icon: ReactNode; popup?: 'menu' | 'dialog'; children: (menu: MenuState) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={anchorRef} type="button" aria-haspopup={popup} aria-expanded={open} onClick={() => setOpen(!open)} className="deft-btn deft-btn-secondary whitespace-nowrap">
        {icon}
        {label}
        <ChevronDown size={13} aria-hidden="true" />
      </button>
      {children({ open, close: () => setOpen(false), anchorRef })}
    </>
  );
}

/** A value to set on every selected task, or to take off them. */
function BulkField({ label, value, onSet, onClear, children }: { label: string; value: string; onSet: () => void; onClear: () => void; children: ReactNode }) {
  return (
    <div role="group" aria-label={label}>
      <span className="deft-label">{label}</span>
      <div className="mt-1 flex gap-1.5">
        {children}
        <button type="button" disabled={!value.trim()} onClick={onSet} className="deft-btn deft-btn-secondary">Set</button>
        <button type="button" onClick={onClear} className="deft-btn deft-btn-ghost">Clear</button>
      </div>
    </div>
  );
}

/** Shown while tasks are being selected: what to do with them all at once. Every change asks first (the page's ConfirmDialog). */
export function TaskBulkBar({ count, members, deftyUserId, labels, onStatus, onAssignee, onPriority, onChange, onDelete, onCancel }: {
  count: number;
  members: Member[];
  deftyUserId?: string | null;
  labels: { id: string; name: string; color: string }[];
  onStatus: (status: string) => void;
  onAssignee: (userId: string | null) => void;
  onPriority: (priority: string) => void;
  onChange: (title: string, change: string, updates: Record<string, unknown>, success: (changed: number) => string) => void;
  onDelete: () => void;
  onCancel: () => void;
}) {
  const [due, setDue] = useState('');
  const [start, setStart] = useState('');
  const [estimate, setEstimate] = useState('');

  if (count === 0) {
    return (
      <div className={`${BAR} flex items-center gap-2 whitespace-nowrap rounded-full py-1.5 pl-4 pr-1.5`}>
        <span className="text-[13px] font-medium text-[var(--on-surface-variant)]">Select tasks to edit together</span>
        <button type="button" onClick={onCancel} className="deft-btn deft-btn-ghost deft-btn-sm">Cancel</button>
      </div>
    );
  }

  return (
    <div role="region" aria-label="Selected tasks" className={`${BAR} w-[min(760px,calc(100vw-1rem))] rounded-[var(--radius-xl)] p-2`}>
      <div className="flex min-w-0 flex-wrap items-center gap-2 md:flex-nowrap">
        <div className="flex shrink-0 items-center gap-2 px-2 text-[var(--on-surface)]">
          <CheckSquare size={16} aria-hidden="true" className="text-[var(--primary)]" />
          <span className="deft-num whitespace-nowrap text-[13px] font-semibold">{count} selected</span>
        </div>
        <div className="order-3 grid w-full grid-cols-2 gap-1.5 md:order-none md:flex md:min-w-0 md:flex-1 md:items-center">
          <BulkMenu label="Status" icon={<ArrowRight size={14} aria-hidden="true" />}>
            {({ open, close, anchorRef }) => (
              <AppMenu open={open} onClose={close} anchorRef={anchorRef} width={190} ariaLabel="Status"
                items={STATUSES.map((status) => ({ label: statusLabel(status), icon: <StatusMark status={status} size={14} decorative />, onSelect: () => onStatus(status) }))} />
            )}
          </BulkMenu>
          <BulkMenu label="Assignee" icon={<User size={14} aria-hidden="true" />}>
            {({ open, close, anchorRef }) => (
              <AppMenu open={open} onClose={close} anchorRef={anchorRef} width={230} ariaLabel="Assignee"
                items={[
                  { label: 'Unassign', onSelect: () => onAssignee(null) },
                  ...members.map((member) => ({
                    label: member.name,
                    icon: <PersonAvatar name={member.name} avatarUrl={member.avatar_url} kind={member.kind} isDefty={Boolean(deftyUserId) && member.id === deftyUserId} size={20} />,
                    disabled: Boolean(askForAccess(member)),
                    description: askForAccess(member),
                    onSelect: () => onAssignee(member.id),
                  })),
                ]} />
            )}
          </BulkMenu>
          <BulkMenu label="Priority" icon={<Flag size={14} aria-hidden="true" />}>
            {({ open, close, anchorRef }) => (
              <AppMenu open={open} onClose={close} anchorRef={anchorRef} width={190} ariaLabel="Priority"
                items={PRIORITIES.map((option) => ({ label: option.label, onSelect: () => onPriority(option.value) }))} />
            )}
          </BulkMenu>
          <BulkMenu label="More" popup="dialog" icon={<MoreHorizontal size={14} aria-hidden="true" />}>
            {({ open, close, anchorRef }) => {
              const change: typeof onChange = (...args) => { close(); onChange(...args); };
              return (
                <AnchoredOverlay open={open} onClose={close} anchorRef={anchorRef} width={320} ariaLabel="More changes">
                  <FocusFirst className="space-y-3 px-3 py-1.5">
                    <BulkField label="Due date" value={due}
                      onSet={() => change('Set due date', `Set due date to ${due}`, { due_date: due }, (changed) => `Due date set on ${countedTasks(changed)}`)}
                      onClear={() => change('Clear due date', 'Remove their due dates', { due_date: null }, (changed) => `Due date cleared on ${countedTasks(changed)}`)}>
                      <input type="date" aria-label="Due date" value={due} onChange={(event) => setDue(event.target.value)} className="deft-input flex-1 px-2 text-[13px]" />
                    </BulkField>
                    <BulkField label="Start date" value={start}
                      onSet={() => change('Set start date', `Set start date to ${start}`, { start_date: start }, (changed) => `Start date set on ${countedTasks(changed)}`)}
                      onClear={() => change('Clear start date', 'Remove their start dates', { start_date: null }, (changed) => `Start date cleared on ${countedTasks(changed)}`)}>
                      <input type="date" aria-label="Start date" value={start} onChange={(event) => setStart(event.target.value)} className="deft-input flex-1 px-2 text-[13px]" />
                    </BulkField>
                    <BulkField label="Estimate" value={estimate}
                      onSet={() => change('Set estimate', `Set estimate to ${estimate.trim()}`, { estimation: estimate.trim() }, (changed) => `Estimate set on ${countedTasks(changed)}`)}
                      onClear={() => change('Clear estimate', 'Remove their estimates', { estimation: null }, (changed) => `Estimate cleared on ${countedTasks(changed)}`)}>
                      <input aria-label="Estimate" value={estimate} onChange={(event) => setEstimate(event.target.value)} placeholder="e.g. 2h" className="deft-input flex-1 px-2 text-[13px]" />
                    </BulkField>
                    {labels.length > 0 && (
                      <div>
                        <span className="deft-label">Labels</span>
                        <div className="mt-1 space-y-1">
                          {labels.map((label) => (
                            <div key={label.id} className="flex items-center gap-2 text-[13px] text-[var(--on-surface)]">
                              <span aria-hidden="true" className="h-2 w-2 flex-shrink-0 rounded-full" style={{ background: label.color }} />
                              <span className="min-w-0 flex-1 truncate" title={label.name}>{label.name}</span>
                              <button type="button" aria-label={`Add ${label.name}`} className="deft-btn deft-btn-secondary deft-btn-sm"
                                onClick={() => change('Add label', `Add ${label.name}`, { add_label_ids: [label.id] }, (changed) => `${label.name} added to ${countedTasks(changed)}`)}>Add</button>
                              <button type="button" aria-label={`Remove ${label.name}`} className="deft-btn deft-btn-ghost deft-btn-sm"
                                onClick={() => change('Remove label', `Remove ${label.name}`, { remove_label_ids: [label.id] }, (changed) => `${label.name} removed from ${countedTasks(changed)}`)}>Remove</button>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    <div className="border-t border-[var(--outline-variant)] pt-1.5">
                      <button type="button" onClick={() => { close(); onDelete(); }} className="deft-menu-item flex min-h-9 w-full items-center gap-2 px-2 text-left text-[13px] font-medium !text-[var(--danger)]">
                        <Trash2 size={14} aria-hidden="true" />
                        Delete selected tasks
                      </button>
                    </div>
                  </FocusFirst>
                </AnchoredOverlay>
              );
            }}
          </BulkMenu>
        </div>
        <button type="button" onClick={onCancel} aria-label="Clear selection" title="Clear selection" className="deft-icon-button ml-auto shrink-0">
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

'use client';

// How a project is doing: the line under a project's name (its newest update),
// the form that posts or corrects one, and the list of earlier ones. The
// server decides who may post, correct and delete (lib/project-updates.ts in
// the API); each answer says it for this reader.

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import { CircleAlert, CircleCheck, CircleX, Pencil, Trash2, X, type LucideIcon } from 'lucide-react';
import useSWR, { useSWRConfig } from 'swr';
import useSWRInfinite from 'swr/infinite';
import {
  isProjectNoteTooLong, PROJECT_HEALTH, PROJECT_HEALTH_LABELS, PROJECT_NOTE_TOO_LONG_ERROR, PROJECT_UPDATE_OLD_AFTER_DAYS,
  projectUpdateAgeDays, type ProjectHealth,
} from '@deft/shared/project-health';
import { escapeHtmlText, nativeMentionChipsToTokens } from '@deft/shared/native-mentions';
import { hasTaskDescription, taskDescriptionHtml } from '@deft/shared/rich-text';
import { api } from '@/lib/api';
import { createBaseExtensions } from '@/lib/editor/shared-config';
import { createNativeCreateIntent } from '@/lib/native-create-intent';
import { sessionSWRKey } from '@/lib/session-cache';
import { formatDateTime, formatFullDate, formatShortDate } from '@/lib/time';
import ConfirmDialog from './confirm-dialog';
import { fetchScoped, type SessionScope } from './documents/keys';
import { LoadFailed } from './load-failed';
import { NativeMentionContent } from './native-mention-content';
import { OverflowMenu } from './overflow-menu';
import { AppDialog } from './overlay-primitives';
import { PersonAvatar } from './person-avatar';
import { useToast } from './toast';

type ProjectUpdate = {
  id: string; health: ProjectHealth; note: string; author_id: string | null; author_name: string; author_avatar: string | null;
  edited: boolean; created_at: string; can_edit: boolean; can_delete: boolean;
};
type UpdatesPage = { updates?: ProjectUpdate[]; next_cursor?: string | null; can_post?: boolean };
export type HealthMark = { project_id: string; health: ProjectHealth; created_at: string };

const READERS = 'Everyone who can open this project can read this, guests too.';
const OFFLINE = 'Deft could not be reached. What you wrote is still here.';
const QUIET = 'text-[12px] leading-4 text-[var(--outline)]';

const LOOK: Record<ProjectHealth, { icon: LucideIcon; tone: string }> = {
  on_track: { icon: CircleCheck, tone: 'done' }, at_risk: { icon: CircleAlert, tone: 'review' }, off_track: { icon: CircleX, tone: 'blocked' },
};
const days = (count: number) => `${count} ${count === 1 ? 'day' : 'days'}`;

/**
 * The mark: a shape, its word, and its colour. With `since`, one posted 14 or
 * more days ago is grey and says its age. `short`, for a list: the word alone.
 */
export function ProjectHealthPill({ health, since, short = false }: { health: ProjectHealth; since?: string; short?: boolean }) {
  const { icon: Icon, tone } = LOOK[health];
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

const marksKey = (scope: SessionScope) => sessionSWRKey(scope ?? null, '/api/project-health');

/** The mark of each project this person can open, by project. */
export function useProjectHealth(scope: SessionScope): ReadonlyMap<string, HealthMark> {
  const { data } = useSWR<{ projects?: HealthMark[] }>(marksKey(scope), fetchScoped);
  return new Map((data?.projects ?? []).map((mark) => [mark.project_id, mark]));
}

const path = (projectId: string, updateId?: string) => `/api/projects/${encodeURIComponent(projectId)}/updates${updateId ? `/${encodeURIComponent(updateId)}` : ''}`;

function useProjectUpdates(scope: SessionScope, projectId: string) {
  const { mutate } = useSWRConfig();
  const read = useSWRInfinite<UpdatesPage>((index: number, before: UpdatesPage | null) => {
    if (index === 0) return sessionSWRKey(scope ?? null, path(projectId));
    return before?.next_cursor ? sessionSWRKey(scope ?? null, `${path(projectId)}?cursor=${encodeURIComponent(before.next_cursor)}`) : null;
  }, fetchScoped);
  const pages = read.data ?? [];
  const seen = new Set<string>();
  return {
    updates: pages.flatMap((page) => page?.updates ?? []).filter((update) => !seen.has(update.id) && seen.add(update.id)),
    canPost: pages[0]?.can_post === true,
    more: Boolean(pages.at(-1)?.next_cursor),
    loaded: pages.length > 0,
    loadingMore: read.size > pages.length && !read.error,
    failed: Boolean(read.error),
    loadMore: () => void read.setSize(pages.length + 1),
    refresh: async () => { await Promise.all([read.mutate(), mutate(marksKey(scope))]).catch(() => undefined); },
  };
}

/** Posts an update, or corrects `update`. */
function UpdateForm({ projectId, update, onDone, onClose }: {
  projectId: string; update: ProjectUpdate | null; onDone: () => Promise<void>; onClose: () => void;
}) {
  const ids = useId();
  const [health, setHealth] = useState<ProjectHealth | null>(update?.health ?? null);
  const [note, setNote] = useState(update?.note ?? '');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  /** The chosen word when correcting, else the first. */
  const firstRef = useRef<HTMLInputElement>(null);
  const intent = useRef(createNativeCreateIntent(`project-update:${projectId}`));
  const editor = useEditor({
    immediatelyRender: false,
    content: update?.note ?? '',
    onUpdate: ({ editor: now }) => setNote(now.getHTML()),
    extensions: createBaseExtensions({ surface: 'task-comment', placeholder: 'What should people know?', disable: ['heading', 'codeBlock', 'slashMenu'] }),
    editorProps: { attributes: { class: 'deft-editor', role: 'textbox', 'aria-labelledby': `${ids}-note`, 'aria-describedby': `${ids}-readers`, 'aria-multiline': 'true' } },
  });
  // An editor cannot be written in while its words are on their way.
  useEffect(() => { editor?.setEditable(!busy, false); }, [editor, busy]);
  const tooLong = isProjectNoteTooLong(note);
  const changed = health !== (update?.health ?? null) || (hasTaskDescription(note) ? note : '') !== (update?.note ?? '');
  const leave = () => { if (busy) return; if (changed) setLeaving(true); else onClose(); };

  const save = async () => {
    if (!health || tooLong || busy) return;
    setBusy(true);
    setProblem(null);
    const body = { health, note };
    try {
      let res: Response;
      if (update) res = await api.patch(path(projectId, update.id), body);
      else {
        const key = await intent.current.keyFor(body);
        res = await api.post(path(projectId), body, { headers: { 'Idempotency-Key': key } });
        if (res.ok) intent.current.acknowledgeSuccess(key);
      }
      if (res.ok) {
        await onDone();
        return;
      }
      const answer = await res.json().catch(() => null) as { error?: unknown } | null;
      setProblem(res.status < 500 && typeof answer?.error === 'string' ? answer.error : 'This update was not saved. What you wrote is still here.');
    } catch {
      setProblem(OFFLINE);
    }
    setBusy(false);
  };

  return (
    <>
      <AppDialog onClose={leave} title={update ? 'Edit update' : 'Add an update'} width={520} initialFocusRef={firstRef}
        footer={(
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" onClick={leave} disabled={busy} className="deft-btn deft-btn-ghost">Cancel</button>
            <button type="button" onClick={() => void save()} disabled={!health || tooLong || busy || (update !== null && !changed)} aria-busy={busy} className="deft-btn deft-btn-primary">
              {busy ? 'Saving...' : update ? 'Save' : 'Post update'}
            </button>
          </div>
        )}>
        <div className="flex flex-col gap-4">
          <fieldset disabled={busy}>
            <legend className="deft-label mb-1.5">How is it going?</legend>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {PROJECT_HEALTH.map((value) => {
                const { icon: Icon, tone } = LOOK[value];
                const chosen = health === value;
                return (
                  <label key={value} className="relative flex min-h-11 cursor-pointer items-center gap-2 rounded-[var(--radius-md)] border px-3 text-[13px] font-medium text-[var(--on-surface)] "
                    style={{ borderColor: chosen ? `var(--status-${tone}-fg)` : 'var(--input-border)', background: chosen ? `var(--status-${tone}-bg)` : 'var(--input-bg)' }}>
                    <input ref={value === (update?.health ?? PROJECT_HEALTH[0]) ? firstRef : undefined} type="radio" name={`${ids}-health`} value={value} checked={chosen} onChange={() => setHealth(value)}
                      className="peer sr-only" />
                    <span aria-hidden="true" className="deft-check-box flex h-[18px] w-[18px] flex-shrink-0 items-center justify-center rounded-full border peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--primary-container)]"
                      style={{ borderColor: chosen ? `var(--status-${tone}-fg)` : 'var(--outline)' }}>
                      <span className="deft-check-mark h-[9px] w-[9px] rounded-full" data-on={chosen ? 'true' : 'false'} style={{ background: `var(--status-${tone}-fg)` }} />
                    </span>
                    <Icon size={15} aria-hidden="true" style={{ color: `var(--status-${tone}-fg)` }} />
                    {PROJECT_HEALTH_LABELS[value]}
                  </label>
                );
              })}
            </div>
          </fieldset>
          <div>
            <p id={`${ids}-note`} className="deft-label mb-1.5">Note (optional)</p>
            <div className="overflow-hidden rounded-[var(--radius-md)] border border-[var(--input-border)] bg-[var(--input-bg)] focus-within:border-[var(--primary-container)]"
              onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void save(); } }}>
              <div className="max-h-[240px] min-h-[96px] overflow-y-auto px-3 py-2"><EditorContent editor={editor} /></div>
            </div>
            <p id={`${ids}-readers`} className="mt-1.5 text-[12px] leading-4 text-[var(--on-surface-variant)]">{READERS}</p>
          </div>
          {(tooLong || problem) && <p role="alert" className="text-[13px] leading-5 text-[var(--error)]">{tooLong ? PROJECT_NOTE_TOO_LONG_ERROR : problem}</p>}
        </div>
      </AppDialog>
      {leaving && <ConfirmDialog title="Discard what you wrote?" message="This update has not been saved." confirmLabel="Discard" cancelLabel="Keep writing" danger
        onConfirm={onClose} onCancel={() => setLeaving(false)} />}
    </>
  );
}

const LINE_BREAKS = 'p, li, br, hr, div, blockquote, pre, h1, h2, h3, h4, h5, h6, tr, td, th';

/** A note as one line: its words, mentions and links. Still untrusted: NativeMentionContent sanitizes it. */
function noteLineHtml(note: string): string {
  const { body } = new DOMParser().parseFromString(taskDescriptionHtml(nativeMentionChipsToTokens(note)), 'text/html');
  body.querySelectorAll('script, style, template, noscript').forEach((element) => element.remove());
  body.querySelectorAll(LINE_BREAKS).forEach((element) => element.after(' '));
  const words = (text: string | null) => escapeHtmlText((text ?? '').replace(/\s+/g, ' '));
  const line = (node: Node): string => {
    if (!(node instanceof Element)) return words(node.textContent);
    const href = node.localName === 'a' ? node.getAttribute('href') : null;
    return href === null ? [...node.childNodes].map(line).join('') : `<a href="${escapeHtmlText(href).replace(/"/g, '&quot;')}">${words(node.textContent)}</a>`;
  };
  return line(body).trim();
}

/** The newest note in the line on the project page. A link the line cuts off is brought into view by the keyboard, and the line then starts again. */
function NoteLine({ note }: { note: string }) {
  const html = useMemo(() => noteLineHtml(note), [note]);
  return (
    <div onBlur={(event) => { event.currentTarget.scrollTop = 0; }}
      className="line-clamp-2 min-w-0 text-[13px] leading-5 text-[var(--on-surface)] [overflow-wrap:anywhere] [&_a:not([data-deft-ref-kind]_*)]:text-[var(--primary)] [&_a:not([data-deft-ref-kind]_*)]:underline max-md:order-2 max-md:w-full md:line-clamp-1 md:max-w-[56ch] md:flex-[0_1_auto]">
      <NativeMentionContent mode="task-description" html={html} />
    </div>
  );
}

function UpdateRow({ update, onEdit, onDelete }: { update: ProjectUpdate; onEdit: () => void; onDelete: () => void }) {
  const actions = [
    ...(update.can_edit ? [{ label: 'Edit', icon: <Pencil size={15} aria-hidden="true" />, onClick: onEdit }] : []),
    ...(update.can_delete ? [{ label: 'Delete', icon: <Trash2 size={15} aria-hidden="true" />, danger: true, onClick: onDelete }] : []),
  ];
  return (
    <li className="flex gap-2.5 border-b border-[var(--ghost-border)] py-3 first:pt-0 last:border-b-0">
      <PersonAvatar name={update.author_name} avatarUrl={update.author_avatar} size={24} className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-[13px] font-semibold leading-5 text-[var(--on-surface)] [overflow-wrap:anywhere]">{update.author_name}</span>
          <ProjectHealthPill health={update.health} />
          <span className={`deft-num ${QUIET}`}>{formatDateTime(update.created_at)}{update.edited && ', edited'}</span>
        </div>
        {update.note && <div className="deft-editor mt-1 text-[14px]"><NativeMentionContent mode="task-description" html={taskDescriptionHtml(update.note)} /></div>}
      </div>
      {actions.length > 0 && <OverflowMenu label={`Actions for the update of ${formatFullDate(update.created_at)}`} items={actions} />}
    </li>
  );
}

/** The newest update of the open project, under its name, with the way to the earlier ones and to a new one. */
export function ProjectUpdateLine({ sessionScope, projectId, openList = false, onListClosed }: {
  sessionScope: SessionScope; projectId: string;
  /** The address asked for the list: a notice about a mention leads there. */
  openList?: boolean; onListClosed?: () => void;
}) {
  const state = useProjectUpdates(sessionScope, projectId);
  const toast = useToast();
  const [shown, setShown] = useState<'list' | 'new' | null>(openList ? 'list' : null);
  const [editing, setEditing] = useState<ProjectUpdate | null>(null);
  const [deleting, setDeleting] = useState<ProjectUpdate | null>(null);
  const [latest] = state.updates;
  useEffect(() => { if (openList) setShown('list'); }, [openList]);
  const closeList = () => { setShown(null); onListClosed?.(); };

  const remove = async (update: ProjectUpdate) => {
    setDeleting(null);
    try {
      const res = await api.delete(path(projectId, update.id));
      // One that is already gone is what was asked for.
      if (!res.ok && res.status !== 404) toast({ message: 'The update was not deleted. Try again.', tone: 'error' });
    } catch {
      toast({ message: 'The update was not deleted. Check your connection and try again.', tone: 'error' });
    }
    await state.refresh();
  };

  const add = state.canPost && <button type="button" onClick={() => setShown('new')} className="deft-btn deft-btn-secondary deft-btn-sm flex-shrink-0">Add an update</button>;
  return (
    <section aria-label="How this project is doing" className="flex min-h-9 flex-shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 px-4 pb-2.5 md:pl-6 md:pr-[18px]">
      {!state.loaded && !state.failed && <div role="status" aria-label="Loading updates" className="skeleton h-5 w-56 max-w-full" />}
      {!state.loaded && state.failed && (
        <p role="alert" className="flex items-center gap-2 text-[12px] leading-4 text-[var(--on-surface-variant)]">
          Updates could not load.
          <button type="button" onClick={() => void state.refresh()} className="deft-btn deft-btn-ghost deft-btn-sm">Retry</button>
        </p>
      )}
      {state.loaded && !latest && <><p className={QUIET}>No update yet</p>{add}</>}
      {latest && (
        <>
          <ProjectHealthPill health={latest.health} since={latest.created_at} />
          {latest.note && <NoteLine note={latest.note} />}
          <span className={`min-w-0 [overflow-wrap:anywhere] max-md:order-1 ${QUIET}`} title={formatDateTime(latest.created_at)}>
            {latest.author_name}, {formatShortDate(latest.created_at)}{latest.edited && ', edited'}
          </span>
          <span className="flex items-center gap-1.5 max-md:order-3">
            <button type="button" onClick={() => setShown('list')} className="deft-btn deft-btn-ghost deft-btn-sm flex-shrink-0">Earlier updates</button>
            {add}
          </span>
        </>
      )}

      {shown === 'list' && !editing && (
        <AppDialog onClose={closeList} title="Updates" width={560}
          headerActions={<button type="button" onClick={closeList} aria-label="Close" className="deft-icon-button"><X size={16} aria-hidden="true" /></button>}>
          {!state.loaded && (state.failed
            ? <LoadFailed what="the updates" onRetry={() => void state.refresh()} />
            : <div role="status" aria-label="Loading updates" className="flex flex-col gap-2">{[0, 1, 2].map((row) => <div key={row} className="skeleton h-12 w-full" />)}</div>)}
          {state.loaded && state.updates.length === 0 && <p className={`${QUIET} py-2`}>No update yet</p>}
          {state.updates.length > 0 && (
            <ul>{state.updates.map((update) => <UpdateRow key={update.id} update={update} onEdit={() => setEditing(update)} onDelete={() => setDeleting(update)} />)}</ul>
          )}
          {state.loaded && state.failed && <LoadFailed what="more updates" onRetry={() => void state.refresh()} />}
          {state.more && !state.failed && (
            <button type="button" onClick={state.loadMore} disabled={state.loadingMore} className="deft-btn deft-btn-secondary mt-2 w-full">
              {state.loadingMore ? 'Loading...' : 'Show more'}
            </button>
          )}
        </AppDialog>
      )}
      {shown === 'new' && <UpdateForm projectId={projectId} update={null} onClose={() => setShown(null)} onDone={async () => { await state.refresh(); setShown(null); }} />}
      {editing && <UpdateForm key={editing.id} projectId={projectId} update={editing} onClose={() => setEditing(null)} onDone={async () => { await state.refresh(); setEditing(null); }} />}
      {deleting && <ConfirmDialog title="Delete this update?" message={`Nobody will see it any more.${deleting.id === latest?.id && state.updates.length > 1 ? ' The project then shows the update before it.' : ''}`} confirmLabel="Delete" danger
        onConfirm={() => void remove(deleting)} onCancel={() => setDeleting(null)} />}
    </section>
  );
}

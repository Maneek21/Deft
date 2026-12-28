'use client';

// How a project is doing: the line under a project's name (its newest update),
// the form that posts or corrects one, and the list of earlier ones. The
// server decides who may post, correct and delete (lib/project-updates.ts in
// the API); each answer says it for this reader. The line comes with the list
// of projects; the earlier updates are read when their list is opened.

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import { Pencil, Trash2, X } from 'lucide-react';
import { useSWRConfig } from 'swr';
import useSWRInfinite, { unstable_serialize } from 'swr/infinite';
import {
  isProjectNoteTooLong, PROJECT_HEALTH, PROJECT_HEALTH_LABELS, PROJECT_NOTE_TOO_LONG_ERROR, type ProjectHealth,
} from '@deft/shared/project-health';
import { escapeHtmlText, nativeMentionChipsToTokens } from '@deft/shared/native-mentions';
import { hasTaskDescription, taskDescriptionHtml } from '@deft/shared/rich-text';
import { api } from '@/lib/api';
import { createBaseExtensions } from '@/lib/editor/shared-config';
import { createNativeCreateIntent } from '@/lib/native-create-intent';
import { readProjectListAgain, useProjectList } from '@/lib/project-list';
import { sessionSWRKey } from '@/lib/session-cache';
import { formatDateTime, formatFullDate, formatShortDate } from '@/lib/time';
import ConfirmDialog from './confirm-dialog';
import { fetchScoped, type SessionScope } from './documents/keys';
import { LoadFailed } from './load-failed';
import { NativeMentionContent } from './native-mention-content';
import { OverflowMenu } from './overflow-menu';
import { AppDialog } from './overlay-primitives';
import { PersonAvatar } from './person-avatar';
import { HEALTH_LOOK, marksKey, ProjectHealthPill } from './project-health';
import { useToast, withdrawToast } from './toast';

export { ProjectHealthPill, useProjectHealth } from './project-health';

type ProjectUpdate = {
  id: string; health: ProjectHealth; note: string; author_id: string | null; author_name: string; author_avatar: string | null;
  edited: boolean; created_at: string; can_edit: boolean; can_delete: boolean;
};
type UpdatesPage = { updates?: ProjectUpdate[]; next_cursor?: string | null; can_post?: boolean };

const READERS = 'Members can read this. A guest can when they lead this project or are in a chat linked to it.';
const OFFLINE = 'Deft could not be reached. What you wrote is still here.';
const QUIET = 'text-[12px] leading-4 text-[var(--outline)]';

const path = (projectId: string, updateId?: string) => `/api/projects/${encodeURIComponent(projectId)}/updates${updateId ? `/${encodeURIComponent(updateId)}` : ''}`;

function useProjectUpdates(scope: SessionScope, projectId: string, listOpen: boolean) {
  const { mutate } = useSWRConfig();
  const list = useProjectList(scope);
  const project = list.projects?.find(({ id }) => id === projectId);
  // A server older than this page, or a project the list does not have yet: the updates themselves say it.
  const listed = project?.can_post_update !== undefined;
  const apart = list.projects !== undefined && !listed;
  const pagesOf = (index: number, before: UpdatesPage | null) => {
    if (index === 0) return sessionSWRKey(scope ?? null, path(projectId));
    return before?.next_cursor ? sessionSWRKey(scope ?? null, `${path(projectId)}?cursor=${encodeURIComponent(before.next_cursor)}`) : null;
  };
  const reading = listOpen || apart;
  const read = useSWRInfinite<UpdatesPage>((index: number, before: UpdatesPage | null) => (reading ? pagesOf(index, before) : null), fetchScoped);
  const pages = read.data ?? [];
  const seen = new Set<string>();
  const updates = pages.flatMap((page) => page?.updates ?? []).filter((update) => !seen.has(update.id) && seen.add(update.id));
  const newest = project?.newest_update;
  return {
    latest: listed ? newest && { ...newest, edited: newest.edited_at !== null } : updates[0],
    canPost: listed ? project?.can_post_update === true : pages[0]?.can_post === true,
    /** The line can be drawn; `failed`: it could not be read. */
    known: listed || pages.length > 0,
    failed: apart ? Boolean(read.error) : list.failed,
    list: {
      updates, more: Boolean(pages.at(-1)?.next_cursor), loaded: pages.length > 0, failed: Boolean(read.error),
      loadingMore: read.size > pages.length && !read.error, loadMore: () => void read.setSize(pages.length + 1),
    },
    refresh: async () => {
      await Promise.all([
        // A list that is closed is read when it is opened, however soon that is.
        reading ? read.mutate() : mutate(unstable_serialize(pagesOf)),
        readProjectListAgain(scope), ...(list.olderServer ? [mutate(marksKey(scope))] : []),
      ]).catch(() => undefined);
    },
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
    editorProps: { attributes: { class: 'deft-editor', role: 'textbox', 'aria-label': 'Note (optional)', 'aria-describedby': `${ids}-readers`, 'aria-multiline': 'true' } },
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
                const { icon: Icon, tone } = HEALTH_LOOK[value];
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
            <p className="deft-label mb-1.5">Note (optional)</p>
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

/** Links in a note look like links. Mentions keep their own look. */
const NOTE_LINKS = '[&_a:not([data-deft-ref-kind]_*)]:text-[var(--primary)] [&_a:not([data-deft-ref-kind]_*)]:underline';

/** The newest note in the line on the project page. A link the line cuts off is brought into view by the keyboard, and the line then starts again. */
function NoteLine({ note }: { note: string }) {
  const html = useMemo(() => noteLineHtml(note), [note]);
  return (
    <div onBlur={(event) => { event.currentTarget.scrollTop = 0; }}
      className={`line-clamp-2 min-w-0 text-[13px] leading-5 text-[var(--on-surface)] [overflow-wrap:anywhere] ${NOTE_LINKS} max-md:order-2 max-md:w-full md:line-clamp-1 md:max-w-[56ch] md:flex-[0_1_auto]`}>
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
        {update.note && <div className={`deft-editor mt-1 text-[14px] ${NOTE_LINKS}`}><NativeMentionContent mode="task-description" html={taskDescriptionHtml(update.note)} /></div>}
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
  const toast = useToast();
  const [shown, setShown] = useState<'list' | 'new' | null>(openList ? 'list' : null);
  const state = useProjectUpdates(sessionScope, projectId, shown === 'list');
  const { latest, list } = state;
  const [editing, setEditing] = useState<ProjectUpdate | null>(null);
  const [deleting, setDeleting] = useState<ProjectUpdate | null>(null);
  useEffect(() => { if (openList) setShown('list'); }, [openList]);
  const closeList = () => { setShown(null); onListClosed?.(); };

  const remove = async (update: ProjectUpdate) => {
    setDeleting(null);
    const once = `update-delete:${update.id}`;
    try {
      const res = await api.delete(path(projectId, update.id));
      // One that is already gone is what was asked for.
      if (res.ok || res.status === 404) withdrawToast(once);
      else toast({ message: 'The update was not deleted. Try again.', tone: 'error', once });
    } catch {
      toast({ message: 'The update was not deleted. Check your connection and try again.', tone: 'error', once });
    }
    await state.refresh();
  };

  const add = state.canPost && <button type="button" onClick={() => setShown('new')} className="deft-btn deft-btn-secondary deft-btn-sm flex-shrink-0">Add an update</button>;
  return (
    <section aria-label="How this project is doing" className="flex min-h-9 flex-shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 px-4 pb-2.5 md:pl-6 md:pr-[18px]">
      {!state.known && !state.failed && <div role="status" aria-label="Loading updates" className="skeleton h-5 w-56 max-w-full" />}
      {!state.known && state.failed && (
        <p role="alert" className="flex items-center gap-2 text-[12px] leading-4 text-[var(--on-surface-variant)]">
          Updates could not load.
          <button type="button" onClick={() => void state.refresh()} className="deft-btn deft-btn-ghost deft-btn-sm">Retry</button>
        </p>
      )}
      {state.known && !latest && <><p className={QUIET}>No update yet</p>{add}</>}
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
          {!list.loaded && (list.failed
            ? <LoadFailed what="the updates" onRetry={() => void state.refresh()} />
            : <div role="status" aria-label="Loading updates" className="flex flex-col gap-2">{[0, 1, 2].map((row) => <div key={row} className="skeleton h-12 w-full" />)}</div>)}
          {list.loaded && list.updates.length === 0 && <p className={`${QUIET} py-2`}>No update yet</p>}
          {list.updates.length > 0 && (
            <ul>{list.updates.map((update) => <UpdateRow key={update.id} update={update} onEdit={() => setEditing(update)} onDelete={() => setDeleting(update)} />)}</ul>
          )}
          {list.loaded && list.failed && <LoadFailed what="more updates" onRetry={() => void state.refresh()} />}
          {list.more && !list.failed && (
            <button type="button" onClick={list.loadMore} disabled={list.loadingMore} className="deft-btn deft-btn-secondary mt-2 w-full">
              {list.loadingMore ? 'Loading...' : 'Show more'}
            </button>
          )}
        </AppDialog>
      )}
      {shown === 'new' && <UpdateForm projectId={projectId} update={null} onClose={() => setShown(null)} onDone={async () => { await state.refresh(); setShown(null); }} />}
      {editing && <UpdateForm key={editing.id} projectId={projectId} update={editing} onClose={() => setEditing(null)} onDone={async () => { await state.refresh(); setEditing(null); }} />}
      {deleting && <ConfirmDialog title="Delete this update?" message={`Nobody will see it any more.${deleting.id === latest?.id && list.updates.length > 1 ? ' The project then shows the update before it.' : ''}`} confirmLabel="Delete" danger
        onConfirm={() => void remove(deleting)} onCancel={() => setDeleting(null)} />}
    </section>
  );
}

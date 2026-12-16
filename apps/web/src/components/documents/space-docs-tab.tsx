'use client';

// A chat's Docs tab (spec 5.3, mockup 3 option A; plan Tasks F13 and U14):
// one centred column with the chat's linked drive, browsable, then the
// documents shared into the chat (50 at a time, "Load more"). Each shared row
// is two lines: the title, then "{home} · Edited {relative} by {name}", with
// this viewer's role as a pill. "Link a drive" shows when the server says this
// viewer may link one (`can_link`: the chat has no link at all and they hold
// full on a drive). Everything comes from GET /api/spaces/:id/documents,
// which lists only what this viewer can open and leaves hidden drive and
// folder names null. The last editor is named only through the viewer's own
// /api/members (the people rule: someone it doesn't name gets no "by"), and
// Defty through org.defty_user_id. Every read is cached under the signed-in
// session (keys.ts).

import { useContext, useMemo, useState, type ReactNode } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import useSWRInfinite from 'swr/infinite';
import { ChevronDown, ChevronRight, FileText, Folder, HardDrive, Plus } from 'lucide-react';
import { api } from '@/lib/api';
import { AuthContext } from '@/lib/auth-context';
import { namesWithDefty } from '@/lib/collab-people';
import { ROLE_LABEL, roleInSentence } from '@/lib/document-copy';
import { buildDriveTree, type DocumentDto, type DriveTreeNode, type FolderDto } from '@/lib/drive-tree';
import { formatRelative } from '@/lib/time';
import { MenuSelect, type MenuSelectOption } from '../controls/menu-select';
import { type DocRole } from './document-card';
import { membersKey } from './document-keys';
import { driveTreeKey, drivesKey, fetchScoped, spaceDocumentsPages, type SessionScope } from './keys';

export type SpaceDocumentsPage = {
  linked_drive: { id: string; name: string; role: DocRole } | null;
  can_link: boolean;
  shared: Array<{
    id: string; title: string; home: { drive_name: string | null; folder_name: string | null }; role: DocRole;
    /** ISO UTC time of the last edit, or null. */
    last_edited_at: string | null;
    /** The last editor's user id, or null: name ordinary people through /api/members, and Defty through org.defty_user_id. */
    last_edited_by: string | null;
  }>;
  next_cursor: string | null;
};

type ListedDrive = { id: string; name: string; role: DocRole | null; frozen: boolean };
type LinkRole = 'view' | 'comment' | 'edit';
const LINK_ROLE_OPTIONS: ReadonlyArray<MenuSelectOption<LinkRole>> = (['view', 'comment', 'edit'] as const)
  .map((value) => ({ value, label: ROLE_LABEL[value] }));

export async function errorText(res: Response, fallback: string): Promise<string> {
  const body = await res.json().catch(() => null) as { error?: unknown } | null;
  return typeof body?.error === 'string' && body.error.trim() ? body.error : fallback;
}

// 32 px on desktop (deft-control-sm); the deft-control floor makes it 44 px on coarse pointers and phones (final review I5).
const rowClass = 'deft-control deft-control-sm flex w-full min-w-0 items-center gap-2 rounded-md px-2 text-left';

/** A shared row's second line: "{home} · Edited {relative} by {name}", without "by" for someone `names` doesn't name, without "Edited" before an edit. */
export function sharedRowDetail(
  doc: Pick<SpaceDocumentsPage['shared'][number], 'home' | 'last_edited_at' | 'last_edited_by'>,
  names: ReadonlyMap<string, string>,
): string {
  const home = doc.home.drive_name
    ? [doc.home.drive_name, doc.home.folder_name].filter(Boolean).join(' / ')
    : 'Shared with you';
  if (!doc.last_edited_at) return home;
  const by = doc.last_edited_by ? names.get(doc.last_edited_by) : undefined;
  return `${home} · Edited ${formatRelative(doc.last_edited_at)}${by ? ` by ${by}` : ''}`;
}

function TreeRows({ nodes, depth }: { nodes: DriveTreeNode[]; depth: number }) {
  return (
    <>
      {nodes.map((node) => (
        <div key={`${node.type}:${node.id}`} className="min-w-0">
          {node.type === 'document' ? (
            <Link href={`/d/${node.id}`} className={`${rowClass} hover:bg-[var(--bg-hover)]`} style={{ paddingLeft: `${0.5 + depth * 0.875}rem` }}>
              <span className="flex-shrink-0 text-[13px] leading-none">{node.icon ?? <FileText size={14} strokeWidth={1.5} style={{ color: 'var(--outline)' }} />}</span>
              <span className="truncate text-[13px]" style={{ color: 'var(--on-surface)' }}>{node.title.trim() || 'Untitled'}</span>
            </Link>
          ) : (
            <div className={rowClass} style={{ paddingLeft: `${0.5 + depth * 0.875}rem` }}>
              <Folder size={14} strokeWidth={1.5} className="flex-shrink-0" style={{ color: 'var(--outline)' }} />
              <span className="truncate text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>{node.title}</span>
            </div>
          )}
          {node.children.length > 0 && <TreeRows nodes={node.children} depth={depth + 1} />}
        </div>
      ))}
    </>
  );
}

/** A linked drive, browsable. `action` sits at the end of its heading row (a project's "Unlink"). */
export function LinkedDrive({ scope, drive, action }: { scope: SessionScope; drive: NonNullable<SpaceDocumentsPage['linked_drive']>; action?: ReactNode }) {
  const [open, setOpen] = useState(true);
  const tree = useSWR<{ folders: FolderDto[]; documents: DocumentDto[] }>(open ? driveTreeKey(scope, drive.id) : null, fetchScoped);
  const nodes = tree.data ? buildDriveTree(tree.data) : [];
  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-center gap-1">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          aria-label={open ? `Collapse ${drive.name}` : `Expand ${drive.name}`}
          className="deft-icon-button flex-shrink-0"
        >
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
        <Link href={`/drive/${drive.id}`} className="flex min-w-0 flex-1 items-center gap-2 py-1">
          <HardDrive size={14} strokeWidth={1.5} className="flex-shrink-0" style={{ color: 'var(--on-surface-variant)' }} />
          <span className="truncate text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>{drive.name}</span>
        </Link>
        <span className="flex-shrink-0 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>{roleInSentence(drive.role)}</span>
        {action}
      </div>
      {open && (
        <div className="min-w-0">
          {tree.error && <p className="px-2 py-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Couldn&apos;t load this drive.</p>}
          {!tree.error && !tree.data && (
            <div role="status" aria-label={`Loading ${drive.name}`} className="flex flex-col gap-2 px-2 py-1.5">
              <div aria-hidden="true" className="skeleton h-4 w-3/5" />
              <div aria-hidden="true" className="skeleton h-4 w-2/5" />
            </div>
          )}
          {tree.data && nodes.length === 0 && <p className="px-2 py-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>This drive is empty.</p>}
          <TreeRows nodes={nodes} depth={1} />
        </div>
      )}
    </div>
  );
}

/** The drives this viewer may link (full on them, not frozen); read only when `scope` is given. */
function useManageableDrives(scope: SessionScope): ListedDrive[] {
  const drives = useSWR<{ drives: ListedDrive[] }>(drivesKey(scope), fetchScoped);
  return useMemo(() => (drives.data?.drives ?? []).filter((drive) => drive.role === 'full' && !drive.frozen), [drives.data]);
}

/** "Link a drive": a trigger row (unless `trigger` is false), then the inline card with "Drive" and "Role" and "Link" / "Cancel". */
function LinkDrive({ manageable, spaceId, open, onOpenChange, trigger, onLinked }: {
  manageable: ListedDrive[]; spaceId: string; open: boolean; onOpenChange: (open: boolean) => void; trigger: boolean; onLinked: () => Promise<unknown>;
}) {
  const [driveId, setDriveId] = useState('');
  const [role, setRole] = useState<LinkRole>('edit');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (manageable.length === 0) return null;
  const chosen = manageable.some((drive) => drive.id === driveId) ? driveId : manageable[0]!.id;

  const link = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.post(`/api/drives/${encodeURIComponent(chosen)}/link-space`, { space_id: spaceId, role });
      if (!res.ok) {
        setError(await errorText(res, 'Could not link the drive'));
        return;
      }
      onOpenChange(false);
      await onLinked();
    } catch {
      setError('Could not link the drive');
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    if (!trigger) return null;
    return (
      <button type="button" onClick={() => onOpenChange(true)} className={`${rowClass} mt-2 hover:bg-[var(--bg-hover)]`} style={{ color: 'var(--primary)' }}>
        <Plus size={14} strokeWidth={1.8} /> <span className="text-[13px] font-medium">Link a drive</span>
      </button>
    );
  }
  return (
    <div className="mt-2 flex min-w-0 flex-col gap-2 rounded-lg border p-3" style={{ background: 'var(--surface-container)', borderColor: 'var(--ghost-border)' }} data-testid="link-drive-form">
      <div className="text-[12px] font-medium" style={{ color: 'var(--on-surface)' }}>Link a drive to this chat</div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <MenuSelect ariaLabel="Drive" value={chosen} onChange={setDriveId} disabled={busy}
          options={manageable.map((drive) => ({ value: drive.id, label: drive.name }))} />
        <MenuSelect ariaLabel="Role" value={role} onChange={setRole} disabled={busy} options={LINK_ROLE_OPTIONS} />
      </div>
      {error && <p role="alert" className="text-[12px]" style={{ color: 'var(--error)' }}>{error}</p>}
      <div className="flex items-center gap-2">
        <button type="button" disabled={busy} onClick={() => { void link(); }} className="deft-btn deft-btn-primary">
          {busy ? 'Linking…' : 'Link'}
        </button>
        <button type="button" onClick={() => { onOpenChange(false); setError(null); }} className="deft-btn deft-btn-ghost">
          Cancel
        </button>
      </div>
    </div>
  );
}

export function SkeletonRows() {
  return (
    <div className="mx-auto flex w-full max-w-[760px] min-w-0 flex-col pt-3" aria-busy="true" aria-label="Loading documents" data-testid="space-docs-loading">
      {[0, 1, 2].map((row) => (
        <div key={row} className="flex min-h-[52px] items-center gap-3 px-2">
          <div className="skeleton h-4 w-4 flex-shrink-0" />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <div className="skeleton h-3.5 w-3/5" />
            <div className="skeleton h-3 w-2/5" />
          </div>
          <div className="skeleton h-5 w-16 flex-shrink-0 rounded-full" />
        </div>
      ))}
    </div>
  );
}

/** The names a row's "by" may show: this viewer's members list (the people rule), and Defty by its id (null outside the AuthProvider). */
export function useEditorNames(sessionScope: SessionScope): ReadonlyMap<string, string> {
  const members = useSWR<Array<{ id: string; name: string | null }>>(membersKey(sessionScope), fetchScoped, { revalidateOnFocus: false });
  const deftyUserId = useContext(AuthContext)?.org?.defty_user_id ?? null;
  return useMemo(() => namesWithDefty(new Map((Array.isArray(members.data) ? members.data : [])
    .filter((member) => typeof member.name === 'string' && member.name.trim()).map((member) => [member.id, member.name!] as const)), deftyUserId),
  [members.data, deftyUserId]);
}

/* Below 768 px a long title wraps and the role pill sits under the detail line (design 3.5, 390 px).
   From 768 px (polish3 P16) the pill sits right after the title, on its line: the title's column is as
   wide as the title (cut short when it must), the pill's follows, and the rest of the row is empty. The
   detail line spans under them, aligned with the title. */
/** A document's two-line row, linking to it: the title and this viewer's role, then `sharedRowDetail`. */
export function DocRow({ doc, names, testId = 'space-docs-row' }: {
  doc: SpaceDocumentsPage['shared'][number]; names: ReadonlyMap<string, string>; testId?: string;
}) {
  return (
    <Link href={`/d/${doc.id}`} data-testid={testId}
      className="grid min-h-[52px] w-full min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1 rounded-md px-2 py-1.5 text-left hover:bg-[var(--bg-hover)] md:grid-cols-[auto_minmax(0,max-content)_auto_minmax(0,1fr)] md:gap-y-0">
      <FileText size={14} strokeWidth={1.5} className="mt-[3px] flex-shrink-0 self-start md:row-span-2 md:mt-0 md:self-center" style={{ color: 'var(--outline)' }} />
      <span className="flex min-w-0 flex-col md:contents">
        <span data-testid={`${testId}-title`} className="break-words text-[13px] font-medium md:col-start-2 md:row-start-1 md:truncate" style={{ color: 'var(--on-surface)' }}>
          {doc.title.trim() || 'Untitled'}
        </span>
        <span data-testid={`${testId}-detail`} className="truncate text-[12px] md:col-[2/-1] md:row-start-2" style={{ color: 'var(--on-surface-variant)' }}>{sharedRowDetail(doc, names)}</span>
      </span>
      <span data-testid={`${testId}-role`} className="col-start-2 flex-shrink-0 justify-self-start rounded-full px-2 py-0.5 text-[11px] font-medium md:col-start-3 md:row-start-1"
        style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}>
        {ROLE_LABEL[doc.role]}
      </span>
    </Link>
  );
}

export function SpaceDocsTab({ sessionScope, spaceId, spaceName, isDm }: { sessionScope: SessionScope; spaceId: string; spaceName: string; isDm: boolean }) {
  const { data: pages, error, mutate, size, setSize, isValidating } = useSWRInfinite<SpaceDocumentsPage>(
    spaceDocumentsPages(sessionScope, spaceId), fetchScoped, { revalidateOnFocus: true, revalidateFirstPage: true },
  );
  const names = useEditorNames(sessionScope);
  const [linkOpen, setLinkOpen] = useState(false);
  const first = pages?.[0];
  const manageable = useManageableDrives(first?.can_link ? sessionScope : null);
  const canLink = Boolean(first?.can_link) && manageable.length > 0;
  const shared = (pages ?? []).flatMap((page) => page.shared);
  const last = pages?.[pages.length - 1];
  const loadingMore = isValidating && pages !== undefined && size > pages.length;
  const where = isDm ? 'this conversation' : `#${spaceName}`;
  const heading = 'deft-label px-2 pb-1 pt-3';
  const empty = first !== undefined && shared.length === 0;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2 md:px-4" data-testid="space-docs-tab">
      {error && !first && (
        <div className="mx-auto flex w-full max-w-[760px] flex-wrap items-center gap-2 px-2 py-3 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
          Couldn&apos;t load this chat&apos;s documents.
          <button type="button" onClick={() => { void mutate(); }} className="deft-btn deft-btn-ghost" style={{ color: 'var(--primary)' }}>Try again</button>
        </div>
      )}
      {!error && !first && <SkeletonRows />}
      {first && (
        <div className="mx-auto flex w-full max-w-[760px] min-w-0 flex-col">
          {first.linked_drive && (
            <>
              <div className={heading}>Linked drive</div>
              <LinkedDrive scope={sessionScope} drive={first.linked_drive} />
            </>
          )}
          <div className={heading}>Shared into {where}</div>
          {empty && (
            <div className="flex min-w-0 flex-col items-center gap-2 px-4 py-8 text-center" data-testid="space-docs-empty">
              <span className="flex h-10 w-10 items-center justify-center rounded-md" style={{ background: 'var(--surface-container-high)' }}>
                <FileText size={18} strokeWidth={1.5} style={{ color: 'var(--on-surface-variant)' }} />
              </span>
              <p className="text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>No documents shared into {where} yet</p>
              <p className="max-w-[420px] text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
                Post a document in the chat, or share one with {where} from its Share menu.
              </p>
              {canLink && !linkOpen && (
                <button type="button" onClick={() => setLinkOpen(true)} className="deft-btn deft-btn-secondary mt-1">Link a drive</button>
              )}
            </div>
          )}
          {shared.map((doc) => <DocRow key={doc.id} doc={doc} names={names} />)}
          {last?.next_cursor && (
            <button type="button" disabled={loadingMore} onClick={() => { void setSize(size + 1); }}
              className="deft-btn deft-btn-ghost mt-1 self-start" style={{ color: 'var(--primary)' }}>
              {loadingMore ? 'Loading…' : 'Load more'}
            </button>
          )}
          {error && first && <p role="alert" className="px-2 py-1 text-[12px]" style={{ color: 'var(--error)' }}>Couldn&apos;t load more documents.</p>}
          {canLink && (
            <LinkDrive manageable={manageable} spaceId={spaceId} open={linkOpen} onOpenChange={setLinkOpen} trigger={!empty}
              onLinked={() => mutate()} />
          )}
        </div>
      )}
    </div>
  );
}

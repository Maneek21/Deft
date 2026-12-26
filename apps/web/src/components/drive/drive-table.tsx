'use client';

// The Drive page's table (plan U9a, design 3.1): a treegrid of the drive's
// folders and documents with Name, Last edited and Edited by, sortable by
// name and by last edit, searchable by title. Names come only from `names`
// (the viewer's /api/members, plus Defty): an editor it doesn't name leaves an
// empty cell, never an id (rule C4). For editors the row menu adds Move… and
// Delete (U9b); the page owns those writes, and DeleteDocumentDialog is the
// document page's own confirmation. Files in drives (lib/drive-files.ts) are
// rows too: their type icon and size, a link to their page (/f/:id) and a
// menu with Download, Move… and Delete. A folder's name opens and closes it, as
// its arrow does, and for editors its menu has Rename, Move… and Delete. With `isStarred` and `onToggleStar`
// (Drive Home), a document's or file's menu adds or removes it from the
// caller's Favourites (no item while that is unknown: `isStarred` gives null),
// and a starred row shows a star by its name.

import { useMemo, useRef, useState, type DragEvent as ReactDragEvent, type JSX, type KeyboardEvent } from 'react';
import Link from 'next/link';
import { ArrowDown, ArrowUp, ChevronRight, FileSpreadsheet, FileText, Folder, MoreHorizontal, Star } from 'lucide-react';
import { AppDialog, AppMenu, type AppMenuItem } from '@/components/overlay-primitives';
import { EmptyState } from '@/components/empty-state';
import { PersonAvatar } from '@/components/person-avatar';
import { useDeftyUserId } from '@/hooks/use-defty-user-id';
import { searchDriveTree, sortDriveTree, type DriveSort, type DriveTreeNode } from '@/lib/drive-tree';
import { formatBytes } from '@/lib/drive-files';
import { DriveFileIcon } from './drive-file-icon';
import { formatDateTime, formatRelative } from '@/lib/time';

/** The table's columns: Name, Last edited, Edited by and the row menu (one width set for the header and the rows). */
const COLUMNS = 'grid-cols-[minmax(0,1fr)_44px] lg:grid-cols-[minmax(0,1fr)_150px_190px_40px]';
/** One indent step; deeper rows stay at level 6. */
const INDENT = 22;
const MAX_INDENT_DEPTH = 6;

const label = (node: DriveTreeNode) => node.title || 'Untitled';
/** Where a document or file opens. */
const hrefOf = (node: DriveTreeNode) => (node.type === 'file' ? `/f/${encodeURIComponent(node.id)}` : `/d/${node.id}`);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

type Row = { key: string; node: DriveTreeNode; depth: number; path: string[] | null };

/** The sort the Name header moves to: A–Z, then Z–A, then back to the drive's own order. */
const nextNameSort = (sort: DriveSort): DriveSort => (sort === 'name-asc' ? 'name-desc' : sort === 'name-desc' ? 'drive' : 'name-asc');

export function DriveTable({
  title, nodes, names, kinds, canEdit, sort, onSort, query, onMove, onDelete, onFileDownload, onFileMove, onFileShare, onFileDelete, onUploadInto, onDropInto,
  onFolderRename, onFolderMove, onFolderDelete, isStarred, onToggleStar,
}: {
  /** The drive's label: the treegrid's accessible name. */
  title: string;
  nodes: DriveTreeNode[]; names: ReadonlyMap<string, string>; canEdit: boolean;
  /** Each editor's kind from /api/members: an agent is drawn as a square. */
  kinds?: ReadonlyMap<string, string>;
  sort: DriveSort; onSort: (s: DriveSort) => void; query: string;
  /** For editors: the row menu's "Move…" and "Delete" (without them it shows Open and Copy link only). */
  onMove?: (id: string) => void; onDelete?: (id: string) => void;
  /** A file row's menu: Download for everyone; Move…, Share outside and Delete for editors (sharing: not guests). */
  onFileDownload?: (id: string) => void; onFileMove?: (id: string) => void; onFileShare?: (id: string) => void; onFileDelete?: (id: string) => void;
  /** For editors while files in drives are on: a folder row's "Upload files here", and files dropped on a folder row. */
  onUploadInto?: (folderId: string) => void; onDropInto?: (folderId: string, transfer: DataTransfer) => void;
  /** For editors: a folder row's menu. */
  onFolderRename?: (folderId: string) => void; onFolderMove?: (folderId: string) => void; onFolderDelete?: (folderId: string) => void;
  /** Drive Home's Favourites: whether a document or file is starred, and the row menu's toggle. */
  isStarred?: (kind: 'document' | 'file', id: string) => boolean | null; onToggleStar?: (kind: 'document' | 'file', id: string) => void;
}): JSX.Element {
  const deftyUserId = useDeftyUserId();
  const [dropFolder, setDropFolder] = useState<string | null>(null);
  const sorted = useMemo(() => sortDriveTree(nodes, sort), [nodes, sort]);
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [active, setActive] = useState<string | null>(null);
  const [menu, setMenu] = useState<DriveTreeNode | null>(null);
  const [status, setStatus] = useState('');
  const grid = useRef<HTMLDivElement>(null);
  const menuAnchor = useRef<HTMLButtonElement | null>(null);

  // Top-level folders start open; everything deeper, and every parent page, starts closed.
  const isOpen = (node: DriveTreeNode, depth: number) => toggled.get(node.id) ?? (depth === 0 && node.type === 'folder');
  const setOpen = (id: string, open: boolean) => setToggled((prev) => new Map(prev).set(id, open));

  const searching = query.trim() !== '';
  const rows = useMemo<Row[]>(() => {
    if (searching) return searchDriveTree(sorted, query).map(({ node, path }) => ({ key: `${node.type}:${node.id}`, node, depth: 0, path }));
    const out: Row[] = [];
    const walk = (list: DriveTreeNode[], depth: number) => {
      for (const node of list) {
        out.push({ key: `${node.type}:${node.id}`, node, depth, path: null });
        if (node.children.length > 0 && (toggled.get(node.id) ?? (depth === 0 && node.type === 'folder'))) walk(node.children, depth + 1);
      }
    };
    walk(sorted, 0);
    return out;
  }, [searching, sorted, query, toggled]);
  const focusKey = rows.some((r) => r.key === active) ? active : rows[0]?.key ?? null;

  const rowElements = () => Array.from(grid.current?.querySelectorAll<HTMLElement>('[data-row]') ?? []);
  const openDocument = (id: string) => {
    grid.current?.querySelector<HTMLAnchorElement>(`a[data-open="${CSS.escape(id)}"]`)?.click();
  };

  const onRowKey = (event: KeyboardEvent<HTMLDivElement>, row: Row) => {
    if (event.target !== event.currentTarget) return;
    const expandable = !searching && row.node.children.length > 0;
    const open = expandable && isOpen(row.node, row.depth);
    if (event.key === 'Enter') {
      event.preventDefault();
      if (row.node.type !== 'folder') openDocument(row.node.id);
      else if (expandable) setOpen(row.node.id, !open);
    } else if (event.key === 'ArrowRight' && expandable && !open) {
      event.preventDefault();
      setOpen(row.node.id, true);
    } else if (event.key === 'ArrowRight') {
      // The row's ⋯ is not a tab stop (final review M4, the treegrid pattern): ArrowRight reaches it, ArrowLeft returns.
      const actions = event.currentTarget.querySelector<HTMLElement>('[data-row-actions]');
      if (actions) {
        event.preventDefault();
        actions.focus();
      }
    } else if (event.key === 'ArrowLeft' && expandable && open) {
      event.preventDefault();
      setOpen(row.node.id, false);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const all = rowElements();
      const at = all.indexOf(event.currentTarget);
      all[at + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
    }
  };

  const copyLink = async (node: DriveTreeNode) => {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}${node.type === 'file' ? hrefOf(node) : `/d/${encodeURIComponent(node.id)}`}`);
      setStatus('Link copied.');
    } catch {
      setStatus('Could not copy the link.');
    }
  };

  const starState = (node: DriveTreeNode) => (node.type === 'folder' || !isStarred ? null : isStarred(node.type, node.id));
  const starred = (node: DriveTreeNode) => starState(node) === true;
  const starItem = (node: DriveTreeNode): AppMenuItem[] => {
    const state = starState(node);
    if (node.type === 'folder' || !onToggleStar || state === null) return [];
    return [{ label: state ? 'Remove from Favourites' : 'Add to Favourites', onSelect: () => onToggleStar(node.type as 'document' | 'file', node.id) }];
  };

  const folderItems = (id: string): AppMenuItem[] => (!canEdit ? [] : [
    ...(onUploadInto ? [{ label: 'Upload files here', onSelect: () => onUploadInto(id) }] : []),
    ...(onFolderRename ? [{ label: 'Rename', onSelect: () => onFolderRename(id) }] : []),
    ...(onFolderMove ? [{ label: 'Move…', onSelect: () => onFolderMove(id) }] : []),
    ...(onFolderDelete ? [{ label: 'Delete', danger: true, separatorBefore: true, onSelect: () => onFolderDelete(id) }] : []),
  ]);
  const menuItems: AppMenuItem[] = !menu ? [] : menu.type === 'folder' ? folderItems(menu.id) : menu.type === 'file' ? [
    { label: 'Open', onSelect: () => openDocument(menu.id) },
    ...(onFileDownload ? [{ label: 'Download', onSelect: () => onFileDownload(menu.id) }] : []),
    { label: 'Copy link', onSelect: () => copyLink(menu) },
    ...starItem(menu),
    ...(canEdit && onFileMove ? [{ label: 'Move…', onSelect: () => onFileMove(menu.id) }] : []),
    ...(canEdit && onFileShare ? [{ label: 'Share outside', onSelect: () => onFileShare(menu.id) }] : []),
    ...(canEdit && onFileDelete ? [{ label: 'Delete', danger: true, separatorBefore: true, onSelect: () => onFileDelete(menu.id) }] : []),
  ] : [
    { label: 'Open', onSelect: () => openDocument(menu.id) },
    { label: 'Copy link', onSelect: () => copyLink(menu) },
    ...starItem(menu),
    ...(canEdit && onMove ? [{ label: 'Move…', onSelect: () => onMove(menu.id) }] : []),
    ...(canEdit && onDelete ? [{ label: 'Delete', danger: true, separatorBefore: true, onSelect: () => onDelete(menu.id) }] : []),
  ];

  const nameSort = sort === 'name-asc' ? 'ascending' : sort === 'name-desc' ? 'descending' : 'none';
  const editedSort = sort === 'edited-desc' ? 'descending' : 'none';
  const headerButton = 'deft-control deft-control-sm inline-flex items-center gap-1 rounded-sm px-1 text-[12px] font-medium';

  return (
    <div className="flex min-w-0 flex-col">
      <div data-drive-list="" className="deft-soft-card min-w-0 px-2 py-1">
      <div ref={grid} role="treegrid" aria-label={title} className="flex min-w-0 flex-col">
        <div role="row" className={`hidden ${COLUMNS} items-center gap-x-2 border-b px-1 lg:grid`} style={{ borderColor: 'var(--ghost-border)', color: 'var(--on-surface-variant)' }}>
          <div role="columnheader" aria-sort={nameSort} className="min-w-0">
            <button type="button" className={headerButton} onClick={() => onSort(nextNameSort(sort))}>
              Name
              {nameSort === 'ascending' && <ArrowUp size={12} aria-hidden="true" />}
              {nameSort === 'descending' && <ArrowDown size={12} aria-hidden="true" />}
            </button>
          </div>
          <div role="columnheader" aria-sort={editedSort} className="min-w-0">
            <button type="button" className={headerButton} onClick={() => onSort(sort === 'edited-desc' ? 'drive' : 'edited-desc')}>
              Last edited
              {editedSort === 'descending' && <ArrowDown size={12} aria-hidden="true" />}
            </button>
          </div>
          <div role="columnheader" className="min-w-0 px-1 text-[12px] font-medium">Edited by</div>
          <div role="columnheader" className="min-w-0"><span className="sr-only">Actions</span></div>
        </div>
        {rows.map((row) => {
          const { node, depth } = row;
          const expandable = !searching && node.children.length > 0;
          const open = expandable && isOpen(node, depth);
          const editor = node.lastEditedBy ? names.get(node.lastEditedBy) : undefined;
          const relative = node.lastEditedAt ? formatRelative(node.lastEditedAt) : null;
          const lineTwo = [relative, editor].filter(Boolean).join(' · ');
          const count = node.type === 'folder'
            ? plural(node.children.length, 'item', 'items')
            : node.type === 'file' ? (node.file ? formatBytes(node.file.sizeBytes) : null)
              : node.children.length > 0 ? plural(node.children.length, 'sub-page', 'sub-pages') : null;
          return (
            <div
              key={row.key}
              role="row"
              data-row=""
              aria-level={depth + 1}
              aria-expanded={expandable ? open : undefined}
              tabIndex={row.key === focusKey ? 0 : -1}
              onFocus={() => setActive(row.key)}
              onKeyDown={(event) => onRowKey(event, row)}
              {...(node.type === 'folder' && canEdit && onDropInto ? {
                onDragOver: (event: ReactDragEvent) => {
                  if (!Array.from(event.dataTransfer.types).includes('Files')) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'copy';
                  if (dropFolder !== node.id) setDropFolder(node.id);
                },
                onDragLeave: () => setDropFolder((current) => (current === node.id ? null : current)),
                onDrop: (event: ReactDragEvent) => {
                  if (!Array.from(event.dataTransfer.types).includes('Files')) return;
                  // This folder takes the drop, not the drive around it.
                  event.preventDefault();
                  event.stopPropagation();
                  setDropFolder(null);
                  onDropInto(node.id, event.dataTransfer);
                },
              } : {})}
              data-drop-target={dropFolder === node.id ? '' : undefined}
              // The hairline lets taps through: a real border would take the row's last pixel from its link.
              className={`relative grid min-h-10 ${COLUMNS} items-center gap-x-2 px-1 before:pointer-events-none before:absolute before:inset-x-0 before:bottom-0 before:h-px before:bg-[var(--ghost-border)] last:before:hidden hover:bg-[var(--bg-hover)] max-[721px]:min-h-[44px] pointer-coarse:min-h-[44px]`}
              style={dropFolder === node.id ? { outline: '2px dashed var(--primary-container)', outlineOffset: -2 } : undefined}
            >
              <div role="gridcell" className="flex min-w-0 items-center gap-1.5" style={{ paddingLeft: Math.min(depth, MAX_INDENT_DEPTH) * INDENT }}>
                {expandable ? (
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-expanded={open}
                    aria-label={`${open ? 'Collapse' : 'Expand'} ${label(node)}`}
                    onClick={() => setOpen(node.id, !open)}
                    className="deft-control deft-control-sm relative z-[1] inline-flex shrink-0 items-center justify-center rounded-md"
                    style={{ color: 'var(--on-surface-variant)' }}
                  >
                    <ChevronRight size={14} aria-hidden="true" className={open ? 'rotate-90 transition-transform' : 'transition-transform'} />
                  </button>
                ) : !searching && depth > 0 ? (
                  // Polish2 P4, fix round 1 (review M2): only a nested row keeps the chevron's width, as part of its tree indent,
                  // so it lines up under its parent's children. A root leaf has no empty slot, beside a folder or not.
                  <span aria-hidden="true" className="w-8 shrink-0 max-[720px]:w-11 pointer-coarse:w-11" />
                ) : null}
                <span aria-hidden="true" data-row-icon="" className="flex w-5 shrink-0 items-center justify-center text-[14px]" style={{ color: 'var(--on-surface-variant)' }}>
                  {node.type === 'folder' ? <Folder size={15} strokeWidth={1.5} />
                    : node.type === 'file' ? <DriveFileIcon name={node.title} mimeType={node.file?.mimeType ?? ''} />
                      : node.icon ?? (node.kind === 'spreadsheet'
                        ? <FileSpreadsheet size={15} strokeWidth={1.5} />
                        : <FileText size={15} strokeWidth={1.5} />)}
                </span>
                <div className="min-w-0 flex-1 py-1">
                  <div className="flex min-w-0 items-baseline gap-2">
                    {node.type !== 'folder' ? (
                      <Link href={hrefOf(node)} data-open={node.id} data-row-kind={node.type} tabIndex={-1} title={label(node)} className="deft-row-link truncate text-[14px]" style={{ color: 'var(--on-surface)' }}>
                        {label(node)}
                      </Link>
                    ) : expandable ? (
                      // The row and the arrow say whether it is open.
                      <button type="button" tabIndex={-1} title={label(node)} onClick={() => setOpen(node.id, !open)}
                        className="deft-row-link truncate text-left text-[14px] font-medium" style={{ color: 'var(--on-surface)' }}>
                        {label(node)}
                      </button>
                    ) : (
                      <span title={label(node)} className="truncate text-[14px] font-medium" style={{ color: 'var(--on-surface)' }}>{label(node)}</span>
                    )}
                    {starred(node) && (
                      <span data-starred="" title="In your Favourites" className="inline-flex shrink-0 self-center" style={{ color: 'var(--warning)' }}>
                        <Star size={12} strokeWidth={1.5} fill="currentColor" aria-hidden="true" />
                        <span className="sr-only">Favourite</span>
                      </span>
                    )}
                    {count && <span className="shrink-0 text-[11px]" style={{ color: 'var(--outline)' }}>{count}</span>}
                  </div>
                  {row.path && row.path.length > 0 && (
                    <div className="truncate text-[12px]" style={{ color: 'var(--outline)' }}>{row.path.join(' / ')}</div>
                  )}
                  {lineTwo && <div data-l2="" className="truncate text-[12px] lg:hidden" title={[node.lastEditedAt && formatDateTime(node.lastEditedAt), editor].filter(Boolean).join(' · ')} style={{ color: 'var(--on-surface-variant)' }}>{lineTwo}</div>}
                </div>
              </div>
              {/* Polish3 P17: a folder fills both columns like a document (its newest edit and editor, from the tree),
                  with "—" where there is nothing, so folders and documents read as one table. A document's unnamed
                  editor still leaves the cell empty (rule C4). */}
              <div role="gridcell" data-col="last-edited" className="hidden truncate text-[13px] lg:block" style={{ color: 'var(--on-surface-variant)' }} title={node.lastEditedAt ? formatDateTime(node.lastEditedAt) : undefined}>
                {relative ?? (node.type === 'folder' ? '—' : null)}
              </div>
              <div role="gridcell" data-col="edited-by" className="hidden min-w-0 items-center gap-2 lg:flex">{editor ? (
                <>
                  <PersonAvatar name={editor} size={24} kind={kinds?.get(node.lastEditedBy!)} isDefty={node.lastEditedBy === deftyUserId} />
                  <span className="truncate text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>{editor}</span>
                </>
              ) : node.type === 'folder' ? (
                <span className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>—</span>
              ) : null}</div>
              <div role="gridcell" className="flex justify-end">
                {(node.type !== 'folder' || folderItems(node.id).length > 0) && (
                  <button
                    type="button"
                    data-row-actions=""
                    tabIndex={-1}
                    onKeyDown={(event) => {
                      if (event.key !== 'ArrowLeft') return;
                      event.preventDefault();
                      event.currentTarget.closest<HTMLElement>('[data-row]')?.focus();
                    }}
                    className="deft-icon-button relative z-[1]"
                    aria-label={`Actions for ${label(node)}`}
                    aria-haspopup="menu"
                    aria-expanded={menu?.id === node.id}
                    onClick={(event) => { menuAnchor.current = event.currentTarget; setMenu(menu?.id === node.id ? null : node); }}
                  >
                    <MoreHorizontal size={16} aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      </div>
      <p role="status" aria-live="polite" className="px-1 pt-2 text-[13px] empty:hidden" style={{ color: 'var(--on-surface-variant)' }}>{status}</p>
      <AppMenu open={menu !== null} onClose={() => setMenu(null)} anchorRef={menuAnchor} items={menuItems} ariaLabel={menu ? `Actions for ${label(menu)}` : 'Actions'} />
    </div>
  );
}

/** Loading: six 44 px rows at the table's column widths. */
export function DriveTableSkeleton(): JSX.Element {
  return (
    <div aria-busy="true" aria-label="Loading" className="deft-soft-card flex flex-col px-2 py-1">
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className={`grid h-10 ${COLUMNS} items-center gap-x-2 px-1 max-[721px]:h-[44px] pointer-coarse:h-[44px]`}>
          <div className="skeleton h-3.5 w-3/5" />
          <div className="skeleton hidden h-3 w-20 lg:block" />
          <div className="skeleton hidden h-3 w-28 lg:block" />
          <div />
        </div>
      ))}
    </div>
  );
}

/** An empty drive: the editor's copy with "New document" (and "Start from a template" once U12b wires it), or the viewer's. */
export function DriveEmptyState({ canEdit, onNewDocument, onStartFromTemplate }: {
  canEdit: boolean; onNewDocument?: () => void; onStartFromTemplate?: () => void;
}): JSX.Element {
  const icon = <FileText size={18} strokeWidth={1.5} style={{ color: 'var(--on-surface-variant)' }} />;
  if (!canEdit) {
    return <EmptyState icon={icon} title="Nothing here yet" description="When someone adds a document, it shows up here." />;
  }
  return (
    <div className="flex flex-col items-center">
      <EmptyState
        icon={icon}
        title="This drive is empty"
        description="Documents and folders you add here are shared with everyone who has access to the drive."
        action={onNewDocument ? { label: 'New document', onClick: onNewDocument } : undefined}
      />
      {onStartFromTemplate && (
        <button type="button" onClick={onStartFromTemplate} className="deft-btn deft-btn-ghost -mt-16 mb-8">Start from a template</button>
      )}
    </div>
  );
}

/** Deleting a document from its row menu: the document page's dialog and copy. */
export function DeleteDocumentDialog({ busy, onConfirm, onClose }: {
  busy: boolean; onConfirm: () => void; onClose: () => void;
}): JSX.Element {
  return (
    <AppDialog
      onClose={onClose}
      title="Delete this document?"
      description="It moves to the drive’s trash with its sub-pages. Someone with edit access can restore it from there for 30 days."
      danger
      footer={(
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="deft-btn deft-btn-secondary">Cancel</button>
          <button type="button" onClick={onConfirm} disabled={busy} aria-busy={busy} className="deft-btn deft-btn-danger">
            {busy ? 'Deleting…' : 'Delete'}
          </button>
        </div>
      )}
    >
      <span />
    </AppDialog>
  );
}

'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import { ChevronRight, FileText, Folder, FolderOpen, Home, Plus, Star, Users } from 'lucide-react';
import { api } from '@/lib/api';
import { DRIVES_KEY, driveTreeKey, ensureMyDrive, fetchJson } from '@/lib/drive-actions';
import { buildDriveTree, driveLabel, SIDEBAR_BRANCH_LIMIT, sidebarDrives, type DocumentDto, type DriveListItem, type DriveTreeNode, type FolderDto } from '@/lib/drive-tree';
import { DRIVES } from '@/lib/document-copy';
import { driveFilesKey, type DriveFileDto } from '@/lib/drive-files';
import { useDriveFavorites } from './drive-favorites';
import { DriveFileIcon } from './drive-file-icon';
import { useDriveFilesCapabilities } from './drive-upload';
import { NewDriveDialog } from './new-drive-dialog';

export { DRIVES_KEY, driveTreeKey };

export function useDrives() {
  return useSWR<{ drives: DriveListItem[]; notes_move_pending?: boolean }>(DRIVES_KEY, fetchJson, { revalidateOnFocus: true });
}

export function useDriveTree(driveId: string | null) {
  return useSWR<{ folders: FolderDto[]; documents: DocumentDto[] }>(driveId ? driveTreeKey(driveId) : null, fetchJson);
}

/** A tree row: 32 px on a desktop pointer, the shared 44 px floor on touch and below 720 px (any width). */
const rowClass = 'deft-control deft-control-sm w-full text-left px-2 flex items-center gap-1.5 relative';

function rowStyle(active: boolean) {
  return {
    background: active ? 'var(--bg-active)' : 'transparent',
    color: active ? 'var(--on-surface)' : 'var(--on-surface-variant)',
    fontWeight: active ? 500 : 500,
    fontSize: '0.8125rem',
    borderRadius: '999px',
  } as const;
}

export function TreeNodes({ nodes, depth, pathname, onNav }: { nodes: DriveTreeNode[]; depth: number; pathname: string; onNav?: () => void }) {
  return (
    <>
      {nodes.map((node) => {
        const href = node.type === 'document' ? `/d/${node.id}` : node.type === 'file' ? `/f/${node.id}` : null;
        const active = href !== null && pathname === href;
        const label = node.title || 'Untitled';
        const Icon = node.type === 'folder' ? Folder : FileText;
        const icon = node.type === 'file' && node.file
          ? <span className="inline-flex" style={{ opacity: 0.5 }}><DriveFileIcon name={node.title} mimeType={node.file.mimeType} size={13} /></span>
          : node.icon ?? <Icon size={13} strokeWidth={1.5} style={{ opacity: 0.5 }} />;
        return (
          <div key={`${node.type}:${node.id}`}>
            {href ? (
              <Link href={href} onClick={onNav} className={rowClass} style={{ ...rowStyle(active), paddingLeft: `${0.5 + depth * 0.75}rem` }}>
                <span className="flex-shrink-0 text-[13px] leading-none">{icon}</span>
                <span className="truncate flex-1">{label}</span>
              </Link>
            ) : (
              <div className={rowClass} style={{ ...rowStyle(false), paddingLeft: `${0.5 + depth * 0.75}rem` }}>
                <Icon size={13} strokeWidth={1.5} className="flex-shrink-0" style={{ opacity: 0.5 }} />
                <span className="truncate flex-1">{label}</span>
              </div>
            )}
            {node.children.length > 0 && <TreeNodes nodes={node.children} depth={depth + 1} pathname={pathname} onNav={onNav} />}
          </div>
        );
      })}
    </>
  );
}

const FILES_FAILED = "Could not load this drive's files.";

/** A branch asks for its files only while it is open and files are on (off, unknown or failed: no request). */
export function branchFilesKey(open: boolean, filesEnabled: boolean, driveId: string): string | null {
  return open && filesEnabled ? driveFilesKey(driveId) : null;
}

/**
 * The files a sidebar branch lists. Like the drive page, any error on the
 * list (a refresh that failed after an earlier success included) shows no
 * file rows, cached or not, and says the files could not load.
 */
export function branchFiles(
  caps: { enabled: boolean; loading: boolean; failed: boolean },
  files: { data?: { files: DriveFileDto[] }; error?: unknown },
): { list: DriveFileDto[]; pending: boolean; failed: boolean } {
  const failed = caps.failed || (caps.enabled && files.error !== undefined);
  return {
    list: caps.enabled && !failed ? files.data?.files ?? [] : [],
    pending: caps.loading || (caps.enabled && !files.data && files.error === undefined),
    failed,
  };
}

function DriveBranch({ drive, label, pathname, onNav }: { drive: DriveListItem; label: string; pathname: string; onNav?: () => void }) {
  const href = `/drive/${drive.id}`;
  const active = pathname === href;
  const [open, setOpen] = useState(pathname.startsWith(href));
  const tree = useDriveTree(open ? drive.id : null);
  // Files in drives (lib/drive-files.ts), only while switched on: listed after
  // the documents, as on the drive page. Until the switch and the list are
  // known an empty branch says Loading, never "Nothing here yet".
  const fileCaps = useDriveFilesCapabilities();
  const files = useSWR<{ files: DriveFileDto[] }>(branchFilesKey(open, fileCaps.enabled, drive.id), fetchJson);
  const { list: fileList, pending: filesPending, failed: filesFailed } = branchFiles(fileCaps, files);
  const nodes = tree.data ? buildDriveTree({ ...tree.data, files: fileList }) : [];
  return (
    <div>
      <div className="flex items-center">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-label={`${open ? 'Collapse' : 'Expand'} ${label}`}
          className="deft-control inline-flex items-center justify-center p-1 rounded flex-shrink-0"
          style={{ color: 'var(--outline)' }}
        >
          <ChevronRight size={12} strokeWidth={1.5} style={{ transform: open ? 'rotate(90deg)' : undefined }} />
        </button>
        <Link href={href} onClick={onNav} className={rowClass} style={rowStyle(active)}>
          <span className="flex-shrink-0 text-[13px] leading-none">{drive.icon ?? <FolderOpen size={14} strokeWidth={1.5} style={{ opacity: 0.5 }} />}</span>
          <span className="truncate flex-1">{label}</span>
        </Link>
      </div>
      {open && (
        <div className="pl-3">
          {tree.error ? (
            <p className="px-2 py-1 text-[0.75rem]" style={{ color: 'var(--outline)' }}>Could not load this drive.</p>
          ) : !tree.data || (nodes.length === 0 && filesPending) ? (
            <p className="px-2 py-1 text-[0.75rem]" style={{ color: 'var(--outline)' }}>Loading...</p>
          ) : nodes.length === 0 ? (
            <p className="px-2 py-1 text-[0.75rem]" style={{ color: 'var(--outline)' }}>{filesFailed ? FILES_FAILED : 'Nothing here yet.'}</p>
          ) : (
            <>
              <TreeNodes nodes={nodes.slice(0, SIDEBAR_BRANCH_LIMIT)} depth={0} pathname={pathname} onNav={onNav} />
              {nodes.length > SIDEBAR_BRANCH_LIMIT && (
                <Link href={href} onClick={onNav} className={rowClass} style={{ ...rowStyle(false), color: 'var(--primary)' }}>
                  <span className="truncate flex-1">{`Show all ${nodes.length}`}</span>
                </Link>
              )}
              {filesFailed && <p className="px-2 py-1 text-[0.75rem]" style={{ color: 'var(--outline)' }}>{FILES_FAILED}</p>}
            </>
          )}
        </div>
      )}
    </div>
  );
}

const sectionLabel = 'text-[0.6875rem] font-semibold uppercase tracking-[0.05em]';

/** Quick access (Drive Home, Wireframe 01): Drive home, ★ Favourites with their count, and Shared with me. */
function QuickAccess({ pathname, onNav }: { pathname: string; onNav?: () => void }) {
  const favorites = useDriveFavorites();
  const count = favorites.ready ? favorites.items.length : null;
  const links = [
    { href: '/drive', label: 'Drive home', icon: <Home size={13} strokeWidth={1.5} style={{ opacity: 0.6 }} /> },
    { href: '/drive/favorites', label: 'Favourites', icon: <Star size={13} strokeWidth={1.5} style={{ color: 'var(--warning)' }} />, count },
    { href: '/drive/shared', label: 'Shared with me', icon: <Users size={13} strokeWidth={1.5} style={{ opacity: 0.6 }} /> },
  ];
  return (
    <nav aria-label="Quick access" className="mb-3">
      <div className="flex items-center justify-between px-2 mb-2">
        <span className={sectionLabel} style={{ color: 'var(--outline)' }}>Quick access</span>
      </div>
      {links.map((link) => (
        <Link key={link.href} href={link.href} onClick={onNav} aria-current={pathname === link.href ? 'page' : undefined}
          className={rowClass} style={rowStyle(pathname === link.href)}>
          <span aria-hidden="true" className="flex-shrink-0 inline-flex w-[14px] justify-center">{link.icon}</span>
          <span className="truncate flex-1">{link.label}</span>
          {link.count ? <span className="text-[0.75rem]" style={{ color: 'var(--outline)' }}>{link.count}</span> : null}
        </Link>
      ))}
    </nav>
  );
}

/** The sidebar's contextual area on /drive and /d/: Quick access, then My drive, your drives and + New drive (not for guests). */
export function DriveSidebarContent({ role, pathname, onNav }: { role?: string; pathname: string; onNav?: () => void }) {
  const { data, error, mutate } = useDrives();
  const [creating, setCreating] = useState(false);
  const [mineFailed, setMineFailed] = useState(false);
  const asked = useRef(false);
  const { mine, others } = sidebarDrives(data?.drives ?? []);
  const isGuest = role === 'guest';

  // Everyone has a My drive: if the list holds none of the caller's own, make it once.
  useEffect(() => {
    if (!data || asked.current) return;
    asked.current = true;
    void ensureMyDrive(data.drives, api).then((outcome) => {
      if (!outcome) return;
      if (outcome.ok) void mutate();
      else setMineFailed(true);
    });
  }, [data, mutate]);
  return (
    <div className="px-3 pt-5 pb-1">
      <QuickAccess pathname={pathname} onNav={onNav} />
      <div className="flex items-center justify-between px-2 mb-2">
        <span className={sectionLabel} style={{ color: 'var(--outline)' }}>
          {DRIVES}
        </span>
      </div>
      {error && !data && <p role="alert" className="px-2 py-1 text-[0.75rem]" style={{ color: 'var(--outline)' }}>Could not load your drives.</p>}
      {!data && !error && <p className="px-2 py-1 text-[0.75rem]" style={{ color: 'var(--outline)' }}>Loading drives...</p>}
      {mineFailed && !mine && <p role="alert" className="px-2 py-1 text-[0.75rem]" style={{ color: 'var(--outline)' }}>Could not open My drive.</p>}
      {mine && <DriveBranch drive={mine} label="My drive" pathname={pathname} onNav={onNav} />}
      {others.map((drive) => <DriveBranch key={drive.id} drive={drive} label={driveLabel(drive)} pathname={pathname} onNav={onNav} />)}
      {!isGuest && (
        <button
          type="button"
          onClick={() => setCreating(true)}
          className={rowClass}
          style={{ ...rowStyle(false), color: 'var(--outline)' }}
        >
          <Plus size={13} strokeWidth={1.5} className="flex-shrink-0" />
          <span className="truncate flex-1">New drive</span>
        </button>
      )}
      {creating && <NewDriveDialog onClose={() => setCreating(false)} onCreated={() => { void mutate(); }} />}
    </div>
  );
}

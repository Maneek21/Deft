'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import { ChevronRight, FileText, Folder, FolderOpen, Home, Plus, Settings, Star, Users } from 'lucide-react';
import { api } from '@/lib/api';
import { DRIVES_KEY, driveTreeKey, ensureMyDrive, fetchJson } from '@/lib/drive-actions';
import { buildDriveTree, driveLabel, SIDEBAR_BRANCH_LIMIT, sidebarDrives, type DocumentDto, type DriveListItem, type DriveTreeNode, type FolderDto } from '@/lib/drive-tree';
import { DRIVES } from '@/lib/document-copy';
import { driveFilesKey, type DriveFileDto } from '@/lib/drive-files';
import { useDriveFavorites } from './drive-favorites';
import { DriveFileIcon } from './drive-file-icon';
import { DriveSettingsDialog } from './drive-settings-dialog';
import { useDriveFilesCapabilities } from './drive-upload';
import { NewDriveDialog } from './new-drive-dialog';
import { OverflowMenu } from '../overflow-menu';

export { DRIVES_KEY, driveTreeKey };

export function useDrives() {
  return useSWR<{ drives: DriveListItem[]; notes_move_pending?: boolean }>(DRIVES_KEY, fetchJson, { revalidateOnFocus: true });
}

export function useDriveTree(driveId: string | null) {
  return useSWR<{ folders: FolderDto[]; documents: DocumentDto[] }>(driveId ? driveTreeKey(driveId) : null, fetchJson);
}

/** A tree row is a place in the side menu: 32 px on a desktop pointer, the 44 px floor on touch and below 720 px. */
const rowClass = 'deft-nav-row';
/** A folder is not a place to go to, so it has no hover or pressed state. */
const folderClass = 'flex min-h-8 w-full items-center gap-2.5 pe-2.5 text-[13px] leading-[18px] text-[var(--on-surface-variant)]';
const indent = (depth: number) => ({ paddingLeft: `${0.5 + depth * 0.75}rem` });
const note = 'px-2.5 py-1 text-[0.75rem] text-[var(--outline)]';

export function TreeNodes({ nodes, depth, pathname, onNav }: { nodes: DriveTreeNode[]; depth: number; pathname: string; onNav?: () => void }) {
  return (
    <>
      {nodes.map((node) => {
        const href = node.type === 'document' ? `/d/${node.id}` : node.type === 'file' ? `/f/${node.id}` : null;
        const active = href !== null && pathname === href;
        const label = node.title || 'Untitled';
        const Icon = node.type === 'folder' ? Folder : FileText;
        const icon = node.type === 'file' && node.file
          ? <DriveFileIcon name={node.title} mimeType={node.file.mimeType} size={14} />
          : node.icon ? <span className="shrink-0 leading-none">{node.icon}</span> : <Icon size={14} strokeWidth={1.5} />;
        return (
          <div key={`${node.type}:${node.id}`}>
            {href ? (
              <Link href={href} onClick={onNav} aria-current={active ? 'page' : undefined} className={rowClass} style={indent(depth)}>
                {icon}
                <span className="truncate flex-1">{label}</span>
              </Link>
            ) : (
              <div className={folderClass} style={indent(depth)}>
                <Icon size={14} strokeWidth={1.5} className="shrink-0" />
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

function DriveBranch({ drive, label, pathname, onNav, onSettings }: { drive: DriveListItem; label: string; pathname: string; onNav?: () => void; onSettings: (drive: DriveListItem) => void }) {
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
          className="deft-control inline-flex items-center justify-center p-1 rounded-sm flex-shrink-0"
          style={{ color: 'var(--outline)' }}
        >
          <ChevronRight size={12} strokeWidth={1.5} style={{ transform: open ? 'rotate(90deg)' : undefined }} />
        </button>
        <Link href={href} onClick={onNav} aria-current={active ? 'page' : undefined} className={rowClass}>
          {drive.icon ? <span className="shrink-0 leading-none">{drive.icon}</span> : <FolderOpen size={14} strokeWidth={1.5} />}
          <span className="truncate flex-1">{label}</span>
        </Link>
        {/* Full access: who may rename and delete it (routes/drives.ts). */}
        {drive.role === 'full' && (
          <OverflowMenu
            className="flex-shrink-0"
            label={`More for ${label}`}
            items={[{ label: 'Drive settings', icon: <Settings size={14} />, onClick: () => onSettings(drive) }]}
          />
        )}
      </div>
      {open && (
        <div className="pl-3">
          {tree.error ? (
            <p className={note}>Could not load this drive.</p>
          ) : !tree.data || (nodes.length === 0 && filesPending) ? (
            <p className={note}>Loading...</p>
          ) : nodes.length === 0 ? (
            <p className={note}>{filesFailed ? FILES_FAILED : 'Nothing here yet.'}</p>
          ) : (
            <>
              <TreeNodes nodes={nodes.slice(0, SIDEBAR_BRANCH_LIMIT)} depth={0} pathname={pathname} onNav={onNav} />
              {nodes.length > SIDEBAR_BRANCH_LIMIT && (
                <Link href={href} onClick={onNav} className={rowClass} style={{ color: 'var(--primary)' }}>
                  <span className="truncate flex-1">{`Show all ${nodes.length}`}</span>
                </Link>
              )}
              {filesFailed && <p className={note}>{FILES_FAILED}</p>}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** The name above a list, as in the rest of the side menu. */
function GroupName({ children }: { children: string }) {
  return (
    <div className="mt-1 flex min-h-8 items-center ps-2.5">
      <span className="deft-label">{children}</span>
    </div>
  );
}

/** Quick access (Drive Home, Wireframe 01): Drive home, ★ Favourites with their count, and Shared with me. */
function QuickAccess({ pathname, onNav }: { pathname: string; onNav?: () => void }) {
  const favorites = useDriveFavorites();
  const count = favorites.ready ? favorites.items.length : null;
  const links = [
    { href: '/drive', label: 'Drive home', icon: <Home size={14} strokeWidth={1.5} /> },
    { href: '/drive/favorites', label: 'Favourites', icon: <Star size={14} strokeWidth={1.5} style={pathname === '/drive/favorites' ? undefined : { color: 'var(--warning)' }} />, count },
    { href: '/drive/shared', label: 'Shared with me', icon: <Users size={14} strokeWidth={1.5} /> },
  ];
  return (
    <nav aria-label="Quick access" className="mb-3">
      <GroupName>Quick access</GroupName>
      {links.map((link) => (
        <Link key={link.href} href={link.href} onClick={onNav} aria-current={pathname === link.href ? 'page' : undefined}
          className={rowClass}>
          {link.icon}
          <span className="truncate flex-1">{link.label}</span>
          {link.count ? <span className="deft-count">{link.count}</span> : null}
        </Link>
      ))}
    </nav>
  );
}

/** The sidebar's contextual area on /drive, /d/ and /f/: Quick access, then My drive, your drives and + New drive (not for guests). */
export function DriveSidebarContent({ role, pathname, onNav, paused = false }: { role?: string; pathname: string; onNav?: () => void; paused?: boolean }) {
  const { data, error, mutate } = useDrives();
  const [creating, setCreating] = useState(false);
  /** Held here and not by the drive's row, so the window stays when the drive leaves the list. */
  const [settingsDrive, setSettingsDrive] = useState<DriveListItem | null>(null);
  const [mineFailed, setMineFailed] = useState(false);
  const asked = useRef(false);
  const { mine, others } = sidebarDrives(data?.drives ?? []);
  const isGuest = role === 'guest';

  // Everyone has a My drive: if the list holds none of the caller's own, make it once. While the workspace is paused, it waits.
  useEffect(() => {
    if (!data || paused || asked.current) return;
    asked.current = true;
    void ensureMyDrive(data.drives, api).then((outcome) => {
      if (!outcome) return;
      if (outcome.ok) void mutate();
      // The pause began before this page heard of it: asked again when it is over.
      else if (outcome.paused) asked.current = false;
      else setMineFailed(true);
    });
  }, [data, mutate, paused]);
  return (
    <div className="px-2 pb-1">
      <QuickAccess pathname={pathname} onNav={onNav} />
      <GroupName>{DRIVES}</GroupName>
      {error && !data && <p role="alert" className={note}>Could not load your drives.</p>}
      {!data && !error && <p className={note}>Loading drives...</p>}
      {data && paused && !mine && <p className={note}>My drive will be here when Deft is open again.</p>}
      {mineFailed && !mine && <p role="alert" className={note}>Could not open My drive.</p>}
      {mine && <DriveBranch drive={mine} label="My drive" pathname={pathname} onNav={onNav} onSettings={setSettingsDrive} />}
      {others.map((drive) => <DriveBranch key={drive.id} drive={drive} label={driveLabel(drive)} pathname={pathname} onNav={onNav} onSettings={setSettingsDrive} />)}
      {!isGuest && (
        <button
          type="button"
          onClick={() => setCreating(true)}
          className={rowClass}
          style={{ color: 'var(--outline)' }}
        >
          <Plus size={14} strokeWidth={1.5} />
          <span className="truncate flex-1">New drive</span>
        </button>
      )}
      {settingsDrive && <DriveSettingsDialog drive={settingsDrive} onClose={() => setSettingsDrive(null)} onRemoved={onNav} />}
      {creating && <NewDriveDialog onClose={() => setCreating(false)} onCreated={() => { void mutate(); }} />}
    </div>
  );
}

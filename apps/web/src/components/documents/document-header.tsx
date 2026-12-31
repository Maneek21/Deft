'use client';

// The document page's header (spec 5.3, mockup 2; plan Task F12): where the
// document lives (breadcrumb), who has it open (presence from the live
// connection's awareness), History and Share for someone who can edit (no
// History for a guest at any role: a guest sees only the current document,
// G2), and a ⋯ menu (copy link for everyone; for editors move, save as or
// remove from templates, and delete: DOCS-UI U12b, design 3.2). Ancestors the
// viewer can't see arrive from the API as one "Shared with you", which is
// never a link (rule C4). The title is on the page under it, so here it is said
// only to a screen reader until the page has scrolled past it (`titleInBar`,
// 170). Under the title: "Edited {time} by {name}" (EditedLine), naming the
// editor only when the viewer may see them.
// Presence (DOCS-UI U13, design 3.2): 28 px PersonAvatars with up to two
// letters, a 2 px ring in the person's caret colour behind a 2 px --surface
// gap, each named by aria-label and title; at most 4 (2 below 640 px), then
// "+n". History, Share and ⋯ use the shared button classes (44 px on touch).
// On a phone (170) the people here show on the page, in the line under the title, because the bar has no room for them.
// Once the title is in the bar, the place above it is an arrow back and History is in the ⋯ menu, so the title can be read.

import { Fragment, useRef, useState, type RefObject } from 'react';
import Link from 'next/link';
import { ArrowLeft, Download, FileDown, History, LayoutTemplate, Link2, MessageSquare, MoreHorizontal, MoveRight, Presentation, Printer, Trash2 } from 'lucide-react';
import { AppMenu, type AppMenuItem } from '@/components/overlay-primitives';
import { PersonAvatar } from '@/components/person-avatar';
import { useIsPhone } from '@/hooks/use-is-phone';
import { formatDateTime, formatRelative } from '@/lib/time';
import type { CollabStatus } from '@/lib/collab-provider';

export type DocRole = 'full' | 'edit' | 'comment' | 'view';
export type BreadcrumbItem =
  | { type: 'drive' | 'folder' | 'document'; id: string; title: string }
  | { type: 'shared'; title: string };
/** Someone else with the document open: a name and caret colour from awareness, nothing more. */
export type PresenceUser = { key: string; name: string; color: string };

export const canEditRole = (role: DocRole | null | undefined) => role === 'edit' || role === 'full';
/** Version history: edit and up (spec 5.6), never for a guest of the workspace (G2, the owner's ruling of 4 Dec 2026). */
export const canSeeHistory = (role: DocRole | null | undefined, guest: boolean) => !guest && canEditRole(role);

const MAX_AVATARS = 4;
/** Below 640 px (Tailwind's `sm`). */
const MAX_AVATARS_PHONE = 2;

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  return (parts.length === 1 ? parts[0]!.slice(0, 1) : `${parts[0]!.slice(0, 1)}${parts[parts.length - 1]!.slice(0, 1)}`).toUpperCase();
}

/** A short word about the live connection, for the header; null while live. */
function statusWord(status: CollabStatus | null): string | null {
  switch (status) {
    case 'offline': return 'Offline';
    case 'connecting': return 'Connecting…';
    case 'busy':
    case 'crowded':
    case 'live_off':
    case 'read_only': return 'Read-only';
    default: return null;
  }
}

/**
 * A breadcrumb link (DOCS-UI verify V20): its text on the header's line, and on touch a 44 px tall target
 * through the shared floor (`deft-control`), centred on that line. The text truncates inside it.
 */
const CRUMB_LINK = 'deft-control inline-flex max-w-full items-center gap-1.5 align-middle hover:text-[var(--on-surface)] hover:underline';

const crumbHref = (item: BreadcrumbItem): string | null =>
  item.type === 'drive' ? `/drive/${item.id}` : item.type === 'document' ? `/d/${item.id}` : null;
const crumbLabel = (item: BreadcrumbItem): string =>
  item.type === 'drive' ? item.title || 'Drive' : item.type === 'document' ? item.title.trim() || 'Untitled' : item.title;

/** The bar of a phone whose page has scrolled past the title: an arrow back to the place above, and the title. */
function PhoneCrumbs({ place, title }: { place: BreadcrumbItem | undefined; title: string }) {
  const href = place ? crumbHref(place) : null;
  return (
    <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center text-[14px] leading-5">
      {place && href && (
        <Link href={href} aria-label={crumbLabel(place)} data-crumb="" className="deft-icon-button flex-shrink-0">
          <ArrowLeft size={18} strokeWidth={1.75} aria-hidden="true" />
        </Link>
      )}
      {place && !href && <span className="sr-only">{crumbLabel(place)}</span>}
      <span aria-current="page" className={`min-w-0 truncate font-semibold ${href ? '' : 'pl-3'}`} style={{ color: 'var(--on-surface)' }}>{title.trim() || 'Untitled'}</span>
    </nav>
  );
}

function Crumbs({ items, title, titleInBar, phone }: { items: BreadcrumbItem[]; title: string; titleInBar: boolean; phone: boolean }) {
  const moreRef = useRef<HTMLButtonElement>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  // The last crumb is the document itself.
  const path = items.length > 0 && items[items.length - 1]!.type === 'document' ? items.slice(0, -1) : items;
  if (titleInBar && phone) return <PhoneCrumbs place={path[path.length - 1]} title={title} />;
  // While the title is on the page (170), the path has the line to itself and starts with an arrow back.
  // Polish3 D6: an ancestor crumb never shrinks below its own text up to a cap (half the line on a phone, where only
  // the nearest shows), so a long title can't squeeze it to a sliver. A capped crumb ends in an ellipsis.
  // Fix round 1 (review I1): on a desktop at most the first and the nearest ancestors show, each capped at
  // min(160 px, 20% of the line); the ones between collapse into one "…" menu. So the title always keeps at least
  // about 60% of the line, however deep or long the path.
  const middle = path.length > 2 ? path.slice(1, -1) : [];
  const shown = path.length > 2 ? [path[0]!, path[path.length - 1]!] : path;
  const moreLabel = `Show ${middle.length} more ${middle.length === 1 ? 'location' : 'locations'}`;
  const moreItems: AppMenuItem[] = middle.map((item) => {
    const href = crumbHref(item);
    return { label: crumbLabel(item), disabled: href === null, onSelect: () => { if (href) window.location.assign(href); } };
  });
  const slash = (className: string) => <span aria-hidden className={className} style={{ color: 'var(--outline)' }}>/</span>;
  return (
    <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden whitespace-nowrap text-[13px] leading-[18px]" style={{ color: 'var(--on-surface-variant)' }}>
      {shown.map((item, index) => {
        const href = crumbHref(item);
        const nearest = index === shown.length - 1;
        const room = titleInBar ? 'max-w-[50%] flex-shrink-0 md:max-w-[min(160px,20%)]' : 'min-w-0';
        return (
          <Fragment key={item.type === 'shared' ? `shared-${index}` : `${item.type}:${item.id}`}>
            {/* At phone width only the nearest ancestor shows. */}
            <span data-crumb="" className={`${nearest ? 'inline' : 'hidden md:inline'} truncate ${room}`}>
              {href ? (
                <Link href={href} className={CRUMB_LINK}>
                  {/* Before the first place shown: on a phone that is the nearest one. */}
                  {!titleInBar && (index === 0 || nearest) && <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" className={`flex-shrink-0 ${index > 0 ? 'md:hidden' : ''}`} />}
                  <span className="truncate">{crumbLabel(item)}</span>
                </Link>
              ) : (
                <span>{item.title}</span>
              )}
            </span>
            {(!nearest || titleInBar) && slash(nearest ? 'inline' : 'hidden md:inline')}
            {index === 0 && middle.length > 0 && (
              <>
                <button ref={moreRef} type="button" aria-label={moreLabel} title={moreLabel} aria-haspopup="menu" aria-expanded={moreOpen}
                  onClick={() => setMoreOpen((value) => !value)}
                  className="deft-control deft-control-sm hidden flex-shrink-0 items-center justify-center rounded-md hover:bg-[var(--bg-hover)] md:inline-flex">
                  <MoreHorizontal size={14} aria-hidden="true" />
                </button>
                {slash('hidden md:inline')}
                <AppMenu open={moreOpen} onClose={() => setMoreOpen(false)} anchorRef={moreRef} items={moreItems} ariaLabel="Path" />
              </>
            )}
          </Fragment>
        );
      })}
      <span aria-current="page" className={titleInBar ? 'min-w-0 truncate font-semibold' : 'sr-only'} style={{ color: 'var(--on-surface)' }}>{title.trim() || 'Untitled'}</span>
    </nav>
  );
}

/** Everyone else with the document open. In the bar; on a phone, in the line under the title. */
export function Presence({ people }: { people: PresenceUser[] }) {
  if (people.length === 0) return null;
  const shown = people.slice(0, MAX_AVATARS);
  const more = people.length - shown.length;
  const morePhone = people.length - Math.min(people.length, MAX_AVATARS_PHONE);
  const chip = 'h-7 min-w-7 items-center justify-center rounded-full px-1 text-[11px] font-semibold';
  const chipStyle = { background: 'var(--surface-container)', color: 'var(--on-surface-variant)', boxShadow: '0 0 0 2px var(--surface)' };
  return (
    <div role="group" aria-label="People here now" className="flex flex-shrink-0 items-center -space-x-1.5 px-1 print:hidden">
      {shown.map((person, index) => (
        // Past the second, an avatar shows only from 640 px; below that it counts in the phone's "+n".
        <span key={person.key} className={index < MAX_AVATARS_PHONE ? 'inline-flex' : 'hidden sm:inline-flex'}>
          <PersonAvatar
            name={person.name}
            initials={initials(person.name)}
            size={28}
            title={person.name}
            ariaLabel={person.name}
            className="font-semibold"
            style={{ boxShadow: `0 0 0 2px var(--surface), 0 0 0 4px ${person.color}` }}
          />
        </span>
      ))}
      {morePhone > 0 && <span className={`inline-flex sm:hidden ${chip}`} style={chipStyle}>{`+${morePhone}`}</span>}
      {more > 0 && <span className={`hidden sm:inline-flex ${chip}`} style={chipStyle}>{`+${more}`}</span>}
    </div>
  );
}

/**
 * True when the New document gallery lists a template in a drive of this kind
 * for the viewer (GET /api/document-templates: open drives they can view and
 * their own My drive; the drive's kind is null when they can't see the drive).
 * A template in a private drive shows in nobody's gallery yet (VID-Q4).
 */
export const templatesListedIn = (driveKind: string | null | undefined): boolean => driveKind === 'open' || driveKind === 'personal';

/**
 * What "Save as template" says (VID-Q4): where the New document gallery shows it, only when it does
 * (templatesListedIn: an open drive for everyone who can view it, a My drive for its owner).
 */
export function templateSavedMessage(driveKind: string | null): string {
  if (!templatesListedIn(driveKind)) return 'Saved as a template.';
  return driveKind === 'personal'
    ? "Saved as a template. It's in your New document gallery."
    : "Saved as a template. It's in the New document gallery.";
}

/**
 * The ⋯ menu (design 3.2): "Copy link" for everyone; for editors "Move…", then "Save as template" (only
 * where the gallery lists it, `templateListed`, VID-Q4, and never for a spreadsheet) or "Remove from templates" (`PATCH { is_template }`),
 * then, after a separator, "Delete".
 */
export function documentMenuItems(i: {
  canEdit: boolean; isTemplate: boolean; templateListed: boolean;
  isSpreadsheet?: boolean;
  exportEnabled?: boolean;
  onPresent?: () => void;
  onCopyLink(): void; onMove(): void; onToggleTemplate(): void; onDelete(): void;
  /** Where the bar has no room for the History button. */
  onHistory?: () => void;
  onExportMarkdown?: () => void; onExportDocx?: () => void; onPrintPdf?: () => void;
}): AppMenuItem[] {
  const exportItems: AppMenuItem[] = i.exportEnabled && !i.isSpreadsheet
    ? [
      ...(i.onExportMarkdown ? [{ label: 'Export as Markdown', icon: <Download size={14} />, onSelect: i.onExportMarkdown, separatorBefore: true }] : []),
      ...(i.onExportDocx ? [{ label: 'Export as Word (.docx)', icon: <FileDown size={14} />, onSelect: i.onExportDocx }] : []),
      ...(i.onPrintPdf ? [{ label: 'Print / Save as PDF', icon: <Printer size={14} />, onSelect: i.onPrintPdf }] : []),
    ]
    : [];
  return [
    ...(i.onHistory ? [{ label: 'History', icon: <History size={14} />, onSelect: i.onHistory }] : []),
    { label: 'Copy link', icon: <Link2 size={14} />, onSelect: i.onCopyLink },
    ...(i.onPresent && !i.isSpreadsheet ? [{ label: 'Present', icon: <Presentation size={14} />, onSelect: i.onPresent }] : []),
    ...exportItems,
    ...(i.canEdit ? [
      { label: 'Move…', icon: <MoveRight size={14} />, onSelect: i.onMove, ...(exportItems.length > 0 ? { separatorBefore: true } : {}) },
      ...(i.isTemplate || (i.templateListed && !i.isSpreadsheet) ? [
        { label: i.isTemplate ? 'Remove from templates' : 'Save as template', icon: <LayoutTemplate size={14} />, onSelect: i.onToggleTemplate },
      ] : []),
      { label: 'Delete', icon: <Trash2 size={14} />, onSelect: i.onDelete, danger: true, separatorBefore: true },
    ] : []),
  ];
}

export function DocumentHeader({
  title, titleInBar = true, breadcrumb, role, guest, driveKind, presence, status, isTemplate, isSpreadsheet = false, exportEnabled = false,
  onHistory, onComments, onShare, onCopyLink, onPresent, onMove, onToggleTemplate, onDelete,
  onExportMarkdown, onExportDocx, onPrintPdf, moreButtonRef,
}: {
  title: string;
  /** Shows the title in the bar. False while the page's own title is in view, so it shows once (170). */
  titleInBar?: boolean;
  breadcrumb: BreadcrumbItem[];
  role: DocRole;
  /** The viewer is a guest of the workspace: no History, whatever their role (G2). */
  guest: boolean;
  /** The document's drive kind, null when the viewer can't see the drive: "Save as template" only where the gallery lists it (VID-Q4). */
  driveKind: string | null;
  presence: PresenceUser[];
  status: CollabStatus | null;
  /** The document is marked as a template (`is_template`): the menu offers "Remove from templates". */
  isTemplate: boolean;
  /** Spreadsheets use their own CSV export rather than Word/PDF/Markdown document export. */
  isSpreadsheet?: boolean;
  /** True when DEFT_DOCS_IMPORT_EXPORT_ENABLED is active on the server. */
  exportEnabled?: boolean;
  onHistory: () => void;
  /** Opens the Comments tab (S6), for everyone who can open the document. */
  onComments?: () => void;
  onShare: () => void;
  onCopyLink: () => void;
  onPresent?: () => void;
  onMove: () => void;
  onToggleTemplate: () => void;
  onDelete: () => void;
  onExportMarkdown?: () => void;
  onExportDocx?: () => void;
  onPrintPdf?: () => void;
  moreButtonRef?: RefObject<HTMLButtonElement | null>;
}) {
  const ownMoreRef = useRef<HTMLButtonElement>(null);
  const moreRef = moreButtonRef ?? ownMoreRef;
  const [menuOpen, setMenuOpen] = useState(false);
  const canEdit = canEditRole(role);
  const history = canSeeHistory(role, guest);
  const word = statusWord(status);
  const phone = useIsPhone();
  /** A phone's bar with the title in it: room for the title comes first. */
  const tight = phone && titleInBar;
  const items = documentMenuItems({
    canEdit, isTemplate, templateListed: templatesListedIn(driveKind), isSpreadsheet, exportEnabled,
    onCopyLink, onPresent, onMove, onToggleTemplate, onDelete, onExportMarkdown, onExportDocx, onPrintPdf,
    onHistory: tight && history ? onHistory : undefined,
  });
  // The shared buttons (U1): at least 44×44 on touch and below 720 px. Share is the larger one, as drawn (170).
  const button = 'deft-btn deft-btn-secondary flex-shrink-0';
  const quiet = `${button} deft-btn-sm text-[var(--on-surface-variant)]`;
  return (
    <header data-print-hide="" className={`flex min-w-0 flex-shrink-0 items-center border-b border-[var(--ghost-border)] pb-2.5 pt-1 print:hidden md:gap-2 md:pl-6 md:pr-[18px] md:pt-4 ${tight ? 'gap-1 pl-1 pr-3' : 'gap-2 px-4'}`}>
      <Crumbs items={breadcrumb} title={title} titleInBar={titleInBar} phone={phone} />
      {word && (
        <span role="status" className="deft-chip hidden sm:inline-flex">
          {word}
        </span>
      )}
      {!phone && <Presence people={presence} />}
      {onComments && (
        <button type="button" onClick={onComments} aria-label="Comments" className={quiet}>
          <MessageSquare size={14} strokeWidth={1.75} />
          <span className="hidden sm:inline">Comments</span>
        </button>
      )}
      {history && !tight && (
        <button type="button" onClick={onHistory} aria-label="History" className={quiet}>
          <History size={14} strokeWidth={1.75} />
          <span className="hidden sm:inline">History</span>
        </button>
      )}
      {canEdit && (
        <button type="button" onClick={onShare} aria-label="Share" className={button}>Share</button>
      )}
      <button
        ref={moreRef}
        type="button"
        onClick={() => setMenuOpen((open) => !open)}
        aria-label="More actions"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        className="deft-icon-button flex-shrink-0"
      >
        <MoreHorizontal size={16} aria-hidden="true" />
      </button>
      <AppMenu open={menuOpen} onClose={() => setMenuOpen(false)} anchorRef={moreRef} items={items} ariaLabel="Document actions" />
    </header>
  );
}

/** What the edited line draws of the editor besides their name. */
export type EditorLook = { kind?: string | null; avatarUrl?: string | null; isDefty?: boolean };

/**
 * "Edited {time} by {name}", beside the editor's picture; without either when the viewer may not see who; nothing before
 * the first edit. While the document is offline (`offline`) nobody knows what was edited just now, so that is not said.
 */
export function EditedLine({ at, by, editor, offline = false }: { at: string | null; by: string | null; editor?: EditorLook; offline?: boolean }) {
  if (!at || (offline && formatRelative(at) === 'just now')) return null;
  return (
    <div className="flex min-w-0 items-center gap-2 text-[13px] leading-[18px] text-[var(--on-surface-variant)] print:text-[12px]">
      {by && <PersonAvatar name={by} kind={editor?.kind} avatarUrl={editor?.avatarUrl} isDefty={editor?.isDefty} size={22} className="print:hidden" />}
      <p className="min-w-0 break-words" title={formatDateTime(at)}>
        {by ? `Edited ${formatRelative(at)} by ${by}` : `Edited ${formatRelative(at)}`}
      </p>
    </div>
  );
}

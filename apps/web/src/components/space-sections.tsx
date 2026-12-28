'use client';

import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type DragEvent, type FormEvent, type ReactNode } from 'react';
import { ChevronRight, FolderPlus, MoreHorizontal, Plus } from 'lucide-react';
import { SectionRefusal, useSpaceSections } from '@/hooks/use-space-sections';
import { api } from '@/lib/api';
import { isSectionNameTooLong, MAX_SECTION_NAME, MAX_SPACE_SECTIONS, partSpaces, SPACE_SECTIONS_PATH as PATH, withChannelIn, withSectionMoved, type SpaceSection } from '@/lib/space-sections';
import ConfirmDialog from './confirm-dialog';
import { AppDialog, AppMenu, type AppMenuItem } from './overlay-primitives';
import { useToast, withdrawToast } from './toast';

type Channel = { id: string; name: string };
/** What is new in a channel, and whether it stays visible under a closed section. */
type News = { unread: number; stays: boolean };
type Menu = { of: 'channel' | 'section'; id: string };
type NameDialog = { rename?: SpaceSection; channel?: Channel };

const note = 'px-2.5 py-1 text-[0.75rem] text-[var(--outline)]';
// The options button of a row shows on hover and focus, and always on touch. While it shows, the row makes room for it
// (--row-options); with a mouse the count gives way to it, on touch both are there.
const rowClass = 'group/options relative hover:[--row-options:1.625rem] has-[[aria-haspopup]:focus-visible]:[--row-options:1.625rem] has-[[aria-haspopup][aria-expanded=true]]:[--row-options:1.625rem] hover:[&_.deft-count]:hidden has-[[aria-haspopup]:focus-visible]:[&_.deft-count]:hidden has-[[aria-haspopup][aria-expanded=true]]:[&_.deft-count]:hidden max-[720px]:[--row-options:2.125rem]! pointer-coarse:[--row-options:2.125rem]! max-[720px]:[&_.deft-count]:inline-block! pointer-coarse:[&_.deft-count]:inline-block!';
const optionsClass = 'absolute top-1/2 -translate-y-1/2 opacity-0 focus-within:opacity-100 group-hover/options:opacity-100 has-[[aria-expanded=true]]:opacity-100 max-[720px]:opacity-100 pointer-coarse:opacity-100';

function OptionsButton({ label, open, right = 0, onOpen, id }: { label: string; open: boolean; right?: number | string; onOpen: (button: HTMLButtonElement) => void; id: string }) {
  return (
    <div className={optionsClass} style={{ right }}>
      <button type="button" data-options-for={id} onClick={(event) => onOpen(event.currentTarget)} aria-label={label} aria-haspopup="menu" aria-expanded={open} className="deft-icon-button">
        <MoreHorizontal size={14} strokeWidth={1.5} />
      </button>
    </div>
  );
}

function SectionNameDialog({ dialog, onClose, onSave }: { dialog: NameDialog; onClose: () => void; onSave: (name: string) => Promise<void> }) {
  const formId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(dialog.rename?.name ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tooLong = isSectionNameTooLong(name);
  const problem = tooLong ? `A name can have up to ${MAX_SECTION_NAME} characters.` : error;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || tooLong || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSave(name.trim());
      onClose();
    } catch (cause) {
      setError(cause instanceof SectionRefusal && cause.message ? cause.message : 'Could not save the section. Try again.');
      setBusy(false);
    }
  };
  return (
    <AppDialog
      onClose={onClose}
      title={dialog.rename ? 'Rename section' : 'New section'}
      description={dialog.rename ? undefined : dialog.channel ? `${dialog.channel.name} goes into it. Only you see your sections.` : 'Sort your channels your way. Only you see your sections.'}
      initialFocusRef={nameRef}
      footer={(
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} className="deft-btn deft-btn-secondary">Cancel</button>
          <button type="submit" form={formId} disabled={!name.trim() || tooLong || busy} aria-busy={busy} className="deft-btn deft-btn-primary">
            {dialog.rename ? 'Save' : 'Create section'}
          </button>
        </div>
      )}
    >
      <form id={formId} onSubmit={submit}>
        <label htmlFor={`${formId}-name`} className="mb-1 block text-[12px] font-medium" style={{ color: 'var(--on-surface-variant)' }}>Name</label>
        <input id={`${formId}-name`} ref={nameRef} value={name} onChange={(event) => setName(event.target.value)}
          aria-invalid={problem ? true : undefined} aria-describedby={problem ? `${formId}-error` : undefined} className="deft-input" />
        {problem && <p id={`${formId}-error`} role="alert" className="mt-2 text-[13px]" style={{ color: 'var(--danger)' }}>{problem}</p>}
      </form>
    </AppDialog>
  );
}

/**
 * The channels of the side menu: the person's own sections, then "Spaces" with every channel in none. A channel moves by
 * dragging, or through its options. `renderSpace` draws a row; it puts `options` in it and leaves `--row-options` free at
 * its end.
 */
export function SpaceSections<T extends Channel>({ spaces, news, header, renderSpace, onFailed }: {
  spaces: T[];
  news: (space: T) => News;
  /** The heading of "Spaces", with `newSection` among its buttons. */
  header: (newSection: ReactNode) => ReactNode;
  renderSpace: (space: T, options: (right?: string) => ReactNode) => ReactNode;
  /** A change was refused: on a phone the menu closes, so the message can be read. */
  onFailed?: () => void;
}) {
  const toast = useToast();
  const { sections, failed, retry, change, create } = useSpaceSections();
  const id = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLElement | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [nameDialog, setNameDialog] = useState<NameDialog | null>(null);
  const [deleting, setDeleting] = useState<SpaceSection | null>(null);
  const [dragged, setDragged] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [said, setSaid] = useState('');
  // Not for ever: a list of sections that does not come leaves the channels in Spaces.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (sections || failed) return;
    const timer = setTimeout(() => setSlow(true), 2000);
    return () => clearTimeout(timer);
  }, [failed, sections]);

  // What was moved, made or deleted is somewhere else now, and its button with it: the keyboard goes on from there.
  const focusNext = useRef<string[] | null>(null);
  useEffect(() => {
    if (!focusNext.current || menu || nameDialog || deleting) return;
    const wanted = focusNext.current;
    focusNext.current = null;
    // After the closing menu or window has put the focus back itself.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const buttons = [...(rootRef.current?.querySelectorAll<HTMLElement>('[data-options-for]') ?? [])];
      wanted.map((one) => buttons.find((button) => button.dataset.optionsFor === one)).find(Boolean)?.focus();
    }));
  });

  // The row of an open menu is gone: its channel or section went, or it is in another list now. Its menu goes too.
  useLayoutEffect(() => {
    if (!menu || anchorRef.current?.isConnected) return;
    focusNext.current ??= [menu.id, 'new'];
    setMenu(null);
  });

  const parted = partSpaces(spaces, sections ?? []);
  /** `what` names the change, so that the message that it was not saved goes once it is, and not with another one. */
  const save = (what: string, next: (now: SpaceSection[]) => SpaceSection[], send: () => Promise<Response>, failed = 'Your sections could not be saved. Try again.') => {
    const once = `sections:${what}`;
    void change(next, send).then(() => {
      withdrawToast(once);
      // Whatever was not saved of a section goes with it.
      if (what.startsWith('delete:')) withdrawToast(`sections:open:${what.slice('delete:'.length)}`);
    }, (cause: unknown) => {
      setSaid('');
      onFailed?.();
      toast({ tone: 'error', message: cause instanceof SectionRefusal && cause.message ? cause.message : failed, once });
    });
  };
  const move = (channel: Channel, sectionId: string | null) => {
    const from = sections?.find((section) => section.space_ids.includes(channel.id))?.id ?? null;
    if (from === sectionId) return;
    setSaid(`${channel.name} moved to ${sections?.find((section) => section.id === sectionId)?.name ?? 'Spaces'}`);
    save(`of:${channel.id}`, (now) => withChannelIn(now, channel.id, sectionId), () => api.put(`${PATH}/channels/${encodeURIComponent(channel.id)}`, { section_id: sectionId }));
  };
  const update = (sectionId: string, fields: { is_open: boolean }) => save(`open:${sectionId}`,
    (now) => now.map((section) => (section.id === sectionId ? { ...section, ...fields } : section)), () => api.patch(`${PATH}/${sectionId}`, fields),
    `The section “${sections?.find((section) => section.id === sectionId)?.name ?? ''}” could not be ${fields.is_open ? 'opened' : 'closed'}. Try again.`);
  const moveSection = (section: SpaceSection, by: -1 | 1) => {
    const ids = withSectionMoved(sections ?? [], section.id, by).map((one) => one.id);
    setSaid(`${section.name} moved ${by < 0 ? 'up' : 'down'}`);
    save('order', (now) => withSectionMoved(now, section.id, by), () => api.put(`${PATH}/order`, { ids }));
  };
  const remove = (section: SpaceSection) => {
    setDeleting(null);
    focusNext.current = ['new'];
    setSaid(`${section.name} deleted`);
    save(`delete:${section.id}`, (now) => now.filter((one) => one.id !== section.id), () => api.delete(`${PATH}/${section.id}`));
  };
  const saveName = async (name: string) => {
    if (nameDialog?.rename) {
      const renamed = nameDialog.rename;
      await change((now) => now.map((section) => (section.id === renamed.id ? { ...section, name } : section)), () => api.patch(`${PATH}/${renamed.id}`, { name }));
      return;
    }
    const channel = nameDialog?.channel;
    const made = await create(name, channel?.id);
    focusNext.current = channel ? [channel.id, made] : [made];
    setSaid(channel ? `${channel.name} moved to ${name}` : `${name} created`);
  };

  const full = (sections?.length ?? 0) >= MAX_SPACE_SECTIONS;
  const menuItems = (): AppMenuItem[] => {
    if (menu?.of === 'channel') {
      const channel = spaces.find((space) => space.id === menu.id);
      if (!channel || !sections) return [];
      const current = sections.find((section) => section.space_ids.includes(channel.id));
      const to = (section: SpaceSection | null) => () => {
        // A closed section may hide the channel: then its own button is next.
        focusNext.current = [channel.id, ...(section ? [section.id] : [])];
        move(channel, section?.id ?? null);
      };
      const items: AppMenuItem[] = [
        ...sections.map((section) => ({ label: section.name, checked: section === current, onSelect: to(section) })),
        ...(sections.length ? [{ label: 'No section', checked: !current, onSelect: to(null) }] : []),
        { label: 'New section', icon: <Plus size={14} strokeWidth={1.5} />, disabled: full, description: full ? `You have ${MAX_SPACE_SECTIONS}, the most there can be.` : undefined,
          separatorBefore: sections.length > 0, onSelect: () => setNameDialog({ channel }) },
      ];
      items[0] = { ...items[0]!, groupLabel: 'Move to section' };
      return items;
    }
    const at = sections?.findIndex((section) => section.id === menu?.id) ?? -1;
    const section = sections?.[at];
    if (!section) return [];
    return [
      { label: 'Rename', onSelect: () => setNameDialog({ rename: section }) },
      { label: 'Move up', disabled: at === 0, onSelect: () => moveSection(section, -1) },
      { label: 'Move down', disabled: at === sections!.length - 1, onSelect: () => moveSection(section, 1) },
      { label: 'Delete', danger: true, separatorBefore: true, onSelect: () => setDeleting(section) },
    ];
  };
  const openMenu = (next: Menu) => (button: HTMLButtonElement) => {
    anchorRef.current = button;
    setMenu((now) => (now?.id === next.id ? null : next));
  };
  const menuName = menu?.of === 'channel' ? spaces.find((space) => space.id === menu.id)?.name : sections?.find((section) => section.id === menu?.id)?.name;

  /** What a section, or "Spaces" (null), needs to take a channel that is dropped on it. */
  const dropOn = (sectionId: string | null) => {
    const key = sectionId ?? 'rest';
    return {
      onDragOver: (event: DragEvent) => { if (dragged) { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; setOver(key); } },
      onDragLeave: (event: DragEvent) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver((now) => (now === key ? null : now)); },
      onDrop: (event: DragEvent) => {
        const channel = spaces.find((space) => space.id === dragged);
        setDragged(null);
        setOver(null);
        if (!channel) return;
        event.preventDefault();
        move(channel, sectionId);
      },
      style: dragged && over === key ? { background: 'var(--surface-container-high)', boxShadow: 'inset 0 0 0 1px var(--primary)' } as CSSProperties : undefined,
    };
  };
  const row = (space: T) => (
    <div key={space.id} className={sections ? rowClass : 'relative'} style={dragged === space.id ? { opacity: 0.5 } : undefined}
      // The row is a link, which a mouse can drag already.
      onDragStart={(event) => { if (sections) { event.dataTransfer.effectAllowed = 'all'; setDragged(space.id); } }}
      onDragEnd={() => { setDragged(null); setOver(null); }}
    >
      {renderSpace(space, (right) => sections && (
        <OptionsButton id={space.id} right={right} label={`Options for ${space.name}`} open={menu?.id === space.id} onOpen={openMenu({ of: 'channel', id: space.id })} />
      ))}
    </div>
  );
  const listClass = 'mx-2 flex flex-col gap-px rounded-[var(--radius-md)]';
  const waiting = !sections && !failed && !slow && spaces.length > 0;

  return (
    <div ref={rootRef} className="flex flex-col pb-1.5">
      {parted.sections.map((section) => {
        const unread = section.spaces.reduce((sum, space) => sum + news(space).unread, 0);
        const shown = section.is_open ? section.spaces : section.spaces.filter((space) => news(space).stays);
        return (
          <div key={section.id} role="group" aria-labelledby={`${id}-${section.id}`} className={listClass} {...dropOn(section.id)}>
            <div className={`${rowClass} mt-1`}>
              <button type="button" onClick={() => update(section.id, { is_open: !section.is_open })} aria-expanded={section.is_open} aria-controls={`${id}-${section.id}-list`}
                className="deft-control flex min-h-8 w-full items-center gap-1.5 rounded-[var(--radius-md)] ps-2.5 text-start" style={{ paddingRight: 'calc(10px + var(--row-options, 0px))' }}>
                <span id={`${id}-${section.id}`} className="deft-label min-w-0 truncate" title={section.name}>{section.name}</span>
                <ChevronRight size={12} strokeWidth={1.5} aria-hidden="true" className="flex-shrink-0" style={{ color: 'var(--outline)', transform: section.is_open ? 'rotate(90deg)' : undefined }} />
                {!section.is_open && unread > 0 && (
                  <span className="ms-auto flex flex-shrink-0">
                    <span aria-hidden="true" className="deft-count">{unread > 99 ? '99+' : unread}</span>
                    <span className="sr-only">{` ${unread > 99 ? '99+' : unread} unread ${unread === 1 ? 'message' : 'messages'}`}</span>
                  </span>
                )}
              </button>
              <OptionsButton id={section.id} label={`Options for section ${section.name}`} open={menu?.id === section.id} onOpen={openMenu({ of: 'section', id: section.id })} />
            </div>
            <div id={`${id}-${section.id}-list`} className="flex flex-col gap-px">
              {shown.map(row)}
              {section.is_open && section.spaces.length === 0 && <p className={note}>No channels here yet.</p>}
            </div>
          </div>
        );
      })}

      <div className={listClass} {...dropOn(null)}>
        {header(sections && (
          <button type="button" data-options-for="new" onClick={() => setNameDialog({})} disabled={full} className="deft-icon-button"
            title={full ? `You have ${MAX_SPACE_SECTIONS} sections, the most there can be` : 'New section'} aria-label="New section">
            <FolderPlus size={14} strokeWidth={1.5} />
          </button>
        ))}
        {failed && (
          <p role="alert" className={note}>
            Could not load your sections.{' '}
            <button type="button" onClick={retry} className="deft-slim font-medium underline" style={{ color: 'var(--primary)' }}>Try again</button>
          </p>
        )}
        {waiting ? <p className={note}>Loading…</p> : parted.rest.map(row)}
      </div>

      <p role="status" className="sr-only">{said}</p>
      <AppMenu open={menu !== null} onClose={() => setMenu(null)} anchorRef={anchorRef} items={menuItems()} ariaLabel={menuName ? `Options for ${menuName}` : 'Options'} />
      {nameDialog && <SectionNameDialog dialog={nameDialog} onClose={() => setNameDialog(null)} onSave={saveName} />}
      {deleting && (
        <ConfirmDialog title={`Delete “${deleting.name}”?`} message="Its channels go back to Spaces. Nothing in them changes." confirmLabel="Delete section" danger
          onConfirm={() => remove(deleting)} onCancel={() => setDeleting(null)} returnFocusRef={anchorRef} />
      )}
    </div>
  );
}

'use client';

// "New document" with the templates gallery (spec 5.5; plan Task M9). A new
// document starts blank or from a template: the built-in ones (meeting notes,
// spec, 1:1, retro, proposal, handbook page), workspace templates (documents
// marked as templates in an open drive) and the person's own (in their My
// drive), from M1's GET /api/document-templates. It is created in the drive
// with POST /api/documents { drive_id, template }, which needs edit on the
// drive; the template's content and title are the defaults.

import { useEffect, useRef, useState, type ReactNode } from 'react';
import useSWR from 'swr';
import { ChevronDown, FileText, LayoutTemplate, Plus } from 'lucide-react';
import { api } from '@/lib/api';
import { driveWrite } from '@/lib/drive-actions';
import { documentTemplatesKey, fetchScopedJson, type SessionScope } from './document-keys';

export type TemplateList = {
  builtin: Array<{ key: string; title: string }>;
  workspace: Array<{ id: string; title: string; drive_name: string | null }>;
  personal: Array<{ id: string; title: string }>;
};

export type TemplateChoice = { builtin: string } | { document_id: string } | null;

/** Creates a document in `driveId`, blank (null) or from a template; answers its id or a message. */
export async function createDocumentFromTemplate(
  client: { post: (path: string, body?: unknown) => Promise<Response> }, driveId: string, template: TemplateChoice,
): Promise<{ ok: true; id: string } | { ok: false; message: string }> {
  const outcome = await driveWrite<{ document?: { id?: string } }>(
    () => client.post('/api/documents', template ? { drive_id: driveId, template } : { drive_id: driveId }),
    'Could not create the document',
  );
  if (!outcome.ok) return { ok: false, message: outcome.message };
  const id = outcome.body.document?.id;
  return id ? { ok: true, id } : { ok: false, message: 'Could not create the document' };
}

function GalleryButton({ title, detail, disabled, onClick }: { title: string; detail?: string | null; disabled: boolean; onClick: () => void }) {
  return (
    <button type="button" disabled={disabled} onClick={onClick}
      className="flex min-h-[44px] w-full min-w-0 items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] disabled:opacity-50 md:min-h-[36px]"
      style={{ color: 'var(--on-surface)' }}>
      <FileText size={14} strokeWidth={1.5} className="flex-shrink-0" style={{ opacity: 0.6 }} />
      <span className="min-w-0 flex-1 truncate">{title || 'Untitled'}</span>
      {detail && <span className="max-w-[40%] flex-shrink-0 truncate text-[11px]" style={{ color: 'var(--outline)' }}>{detail}</span>}
    </button>
  );
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="px-2.5 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-[0.05em]" style={{ color: 'var(--outline)' }}>{label}</p>
      {children}
    </div>
  );
}

/** The gallery's list: a blank document, then each kind of template that has any. */
export function TemplateGallery({ templates, busy, onPick }: {
  templates: TemplateList | undefined; busy: boolean; onPick: (choice: TemplateChoice) => void;
}) {
  return (
    <div className="min-w-0">
      <GalleryButton title="Blank document" disabled={busy} onClick={() => onPick(null)} />
      {!templates ? (
        <p className="px-2.5 py-2 text-[12px]" style={{ color: 'var(--outline)' }}>Loading templates…</p>
      ) : (
        <>
          {templates.builtin.length > 0 && (
            <Section label="Built-in">
              {templates.builtin.map((t) => <GalleryButton key={t.key} title={t.title} disabled={busy} onClick={() => onPick({ builtin: t.key })} />)}
            </Section>
          )}
          {templates.workspace.length > 0 && (
            <Section label="Workspace">
              {templates.workspace.map((t) => (
                <GalleryButton key={t.id} title={t.title} detail={t.drive_name} disabled={busy} onClick={() => onPick({ document_id: t.id })} />
              ))}
            </Section>
          )}
          {templates.personal.length > 0 && (
            <Section label="Yours">
              {templates.personal.map((t) => <GalleryButton key={t.id} title={t.title} disabled={busy} onClick={() => onPick({ document_id: t.id })} />)}
            </Section>
          )}
        </>
      )}
    </div>
  );
}

/**
 * "New document" (blank) and, beside it, the templates gallery. `onCreated`
 * gets the new document's id; a refusal is said under the buttons.
 */
export function NewDocumentMenu({ driveId, scope, disabled, onCreated }: {
  driveId: string; scope: SessionScope; disabled: boolean; onCreated: (documentId: string) => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const root = useRef<HTMLDivElement | null>(null);
  const templates = useSWR<TemplateList>(open ? documentTemplatesKey(scope) : null, fetchScopedJson, { revalidateOnFocus: false });

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => { if (root.current && !root.current.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onPointer); document.removeEventListener('keydown', onKey); };
  }, [open]);

  const create = async (choice: TemplateChoice) => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    const outcome = await createDocumentFromTemplate(api, driveId, choice);
    if (outcome.ok) {
      setOpen(false);
      await onCreated(outcome.id);
    } else {
      setMessage(outcome.message);
    }
    setBusy(false);
  };

  return (
    <div ref={root} className="relative flex flex-col items-end">
      <div className="flex items-center">
        <button
          type="button"
          disabled={disabled || busy}
          onClick={() => { void create(null); }}
          aria-label="New document"
          className="flex min-h-[44px] items-center gap-1.5 rounded-l-full py-1.5 pl-3 pr-2.5 text-[0.8125rem] font-medium text-white disabled:opacity-50 md:min-h-[36px]"
          style={{ background: 'var(--primary-container)' }}
        >
          {/* At 390 px the split button shows "New" (design 3.1); its name stays "New document". */}
          <Plus size={14} strokeWidth={1.5} /><span className="md:hidden">New</span><span className="hidden md:inline">New document</span>
        </button>
        <button
          type="button"
          disabled={disabled || busy}
          aria-label="New from a template"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="flex min-h-[44px] items-center gap-1 rounded-r-full py-1.5 pl-2 pr-2.5 text-white disabled:opacity-50 md:min-h-[36px]"
          style={{ background: 'var(--primary-container)', borderLeft: '1px solid color-mix(in srgb, white 35%, transparent)' }}
        >
          <LayoutTemplate size={14} strokeWidth={1.5} />
          <ChevronDown size={12} strokeWidth={1.8} />
        </button>
      </div>
      {open && (
        <div role="dialog" aria-label="Start from a template"
          className="absolute right-0 top-full z-30 mt-1.5 max-h-[70vh] w-[min(20rem,calc(100vw-2rem))] overflow-y-auto rounded-xl p-1.5 shadow-lg"
          style={{ background: 'var(--surface-container-low, var(--surface))', border: '1px solid var(--outline-variant, var(--border))' }}>
          {templates.error ? (
            <p role="alert" className="px-2.5 py-2 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Could not load the templates.</p>
          ) : (
            <TemplateGallery templates={templates.data} busy={busy} onPick={(choice) => { void create(choice); }} />
          )}
        </div>
      )}
      {message && <p role="alert" className="mt-1 max-w-[16rem] text-right text-[12px]" style={{ color: 'var(--error, #b3261e)' }}>{message}</p>}
    </div>
  );
}

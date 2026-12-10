'use client';

// "New document" with the templates gallery (spec 5.5; plan Task M9; DOCS-UI
// U12b, design 3.11). A new document starts blank or from a template: the
// built-in ones (meeting notes, spec, 1:1, retro, proposal, handbook page),
// workspace templates (documents marked as templates in an open drive) and the
// person's own (in their My drive), from M1's GET /api/document-templates. It
// is created in the drive with POST /api/documents { drive_id, template },
// which needs edit on the drive; the template's content and title are the
// defaults. "More ways to start" opens the gallery dialog.

import { useState } from 'react';
import useSWR from 'swr';
import { ChevronDown, FileSpreadsheet, LayoutTemplate, Plus, Upload } from 'lucide-react';
import { api } from '@/lib/api';
import { driveWrite } from '@/lib/drive-actions';
import { documentCapabilitiesKey, fetchScopedJson, type SessionScope } from './document-keys';
import { DocumentImportDialog } from './document-import-dialog';
import { TemplateGallery, TemplateGalleryDialog, templateChoiceKey, type TemplateChoice, type TemplateList } from './template-gallery-dialog';

// The gallery's body, exported here too for tests.
export { TemplateGallery, type TemplateChoice, type TemplateList };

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

/** Creates a blank spreadsheet in `driveId`; answers its id or a message. */
export async function createSpreadsheetInDrive(
  client: { post: (path: string, body?: unknown) => Promise<Response> }, driveId: string,
): Promise<{ ok: true; id: string } | { ok: false; message: string }> {
  const outcome = await driveWrite<{ document?: { id?: string } }>(
    () => client.post('/api/documents', { drive_id: driveId, kind: 'spreadsheet' }),
    'Could not create the spreadsheet',
  );
  if (!outcome.ok) return { ok: false, message: outcome.message };
  const id = outcome.body.document?.id;
  return id ? { ok: true, id } : { ok: false, message: 'Could not create the spreadsheet' };
}

/**
 * "New document" (blank) and, beside it, "More ways to start": the templates gallery dialog. `onCreated`
 * gets the new document's id. The gallery's open state can be controlled (`galleryOpen` with
 * `onGalleryOpenChange`), so the drive's empty state can open it too. A refusal from the gallery shows in
 * the gallery; one from the blank button shows under the buttons.
 */
export function NewDocumentMenu({ driveId, scope, disabled, onCreated, galleryOpen, onGalleryOpenChange }: {
  driveId: string; scope: SessionScope; disabled: boolean; onCreated: (id: string) => void | Promise<void>;
  /** Controlled gallery open state, so the drive's empty state can open it too. */
  galleryOpen?: boolean; onGalleryOpenChange?: (open: boolean) => void;
}) {
  const [ownOpen, setOwnOpen] = useState(false);
  const open = galleryOpen ?? ownOpen;
  /** The choice being created (its `templateChoiceKey`), or null. */
  const [creating, setCreating] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const capabilities = useSWR<{ sheets_enabled?: boolean; import_export_enabled?: boolean }>(
    documentCapabilitiesKey(scope),
    fetchScopedJson,
    { shouldRetryOnError: false, revalidateOnFocus: false },
  );
  const sheetsEnabled = capabilities.data?.sheets_enabled === true;
  const importEnabled = capabilities.data?.import_export_enabled === true;
  const busy = creating !== null;

  const setOpen = (next: boolean) => {
    if (galleryOpen === undefined) setOwnOpen(next);
    onGalleryOpenChange?.(next);
  };

  const createSheet = async () => {
    if (busy) return;
    setCreating('spreadsheet');
    setRefusal(null);
    setMessage(null);
    try {
      const outcome = await createSpreadsheetInDrive(api, driveId);
      if (outcome.ok) {
        await onCreated(outcome.id);
      } else {
        setMessage(outcome.message);
      }
    } finally {
      setCreating(null);
    }
  };

  const create = async (choice: TemplateChoice, fromGallery: boolean) => {
    if (busy) return;
    setCreating(templateChoiceKey(choice));
    setRefusal(null);
    setMessage(null);
    try {
      const outcome = await createDocumentFromTemplate(api, driveId, choice);
      if (outcome.ok) {
        if (fromGallery) setOpen(false);
        await onCreated(outcome.id);
      } else if (fromGallery) {
        setRefusal(outcome.message);
      } else {
        setMessage(outcome.message);
      }
    } finally {
      setCreating(null);
    }
  };

  return (
    <div className="relative flex flex-col items-end">
      <div className="flex items-center gap-2">
        {importEnabled && (
          <button
            type="button"
            disabled={disabled || busy}
            onClick={() => setImportOpen(true)}
            aria-label="Import documents"
            className="deft-control deft-control-md flex items-center gap-1.5 rounded-full border py-1.5 px-3 text-[0.8125rem] font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50"
            style={{ borderColor: 'var(--outline-variant)', color: 'var(--on-surface)' }}
          >
            <Upload size={14} strokeWidth={1.5} aria-hidden="true" /><span className="hidden md:inline">Import</span>
          </button>
        )}
        {sheetsEnabled && (
          <button
            type="button"
            disabled={disabled || busy}
            onClick={() => { void createSheet(); }}
            aria-label="New spreadsheet"
            className="deft-control deft-control-md flex items-center gap-1.5 rounded-full border py-1.5 px-3 text-[0.8125rem] font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50"
            style={{ borderColor: 'var(--outline-variant)', color: 'var(--on-surface)' }}
          >
            <FileSpreadsheet size={14} strokeWidth={1.5} /><span className="hidden md:inline">New spreadsheet</span><span className="md:hidden">Sheet</span>
          </button>
        )}
        <div className="flex items-center">
        <button
          type="button"
          disabled={disabled || busy}
          onClick={() => { void create(null, false); }}
          aria-label="New document"
          className="deft-control deft-control-md flex items-center gap-1.5 rounded-l-full py-1.5 pl-3 pr-2.5 text-[0.8125rem] font-medium text-[var(--on-primary-container)] disabled:opacity-50"
          style={{ background: 'var(--accent-fill)' }}
        >
          {/* At 390 px the split button shows "New" (design 3.1); its name stays "New document". */}
          <Plus size={14} strokeWidth={1.5} /><span className="md:hidden">New</span><span className="hidden md:inline">New document</span>
        </button>
        <button
          type="button"
          disabled={disabled || busy}
          aria-label="More ways to start"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => { setRefusal(null); setOpen(true); }}
          className="deft-control deft-control-md flex items-center gap-1 rounded-r-full py-1.5 pl-2 pr-2.5 text-[var(--on-primary-container)] disabled:opacity-50"
          style={{ background: 'var(--accent-fill)', borderLeft: '1px solid color-mix(in srgb, var(--on-primary-container) 35%, transparent)' }}
        >
          <LayoutTemplate size={14} strokeWidth={1.5} aria-hidden="true" />
          <ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" />
        </button>
        </div>
      </div>
      <TemplateGalleryDialog
        open={open}
        onClose={() => { setRefusal(null); setOpen(false); }}
        scope={scope}
        creating={creating}
        refusal={refusal}
        onPick={(choice) => { void create(choice, true); }}
      />
      {importEnabled && (
        <DocumentImportDialog
          open={importOpen}
          defaultDriveId={driveId}
          scope={scope}
          onClose={() => setImportOpen(false)}
          onImported={(id) => { void onCreated(id); }}
        />
      )}
      {message && <p role="alert" className="mt-1 max-w-[16rem] text-right text-[12px]" style={{ color: 'var(--danger)' }}>{message}</p>}
    </div>
  );
}

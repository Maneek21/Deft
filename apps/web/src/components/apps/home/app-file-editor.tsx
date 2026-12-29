'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Check, Download, Loader2, Lock, Save, X } from 'lucide-react';
import { ModuleHeldNotice } from '@/components/modules/module-page-hold';
import type { ModuleInstallation } from '@/lib/modules';

/** Pretty-printed active manifest, the text the editor starts from. */
export function appFileText(module: ModuleInstallation): string {
  return `${JSON.stringify(module.manifest.raw, null, 2)}\n`;
}

/** Suggested download name: `<slug>.app.json`. */
export function appFileName(module: ModuleInstallation): string {
  return `${module.slug}.app.json`;
}

/** The JSON Schema editors use to check an app file as you type. */
export const APP_FILE_SCHEMA_URL = 'https://deft.ing/schemas/deft.module.v1.schema.json';

/** The downloaded file: the active app file with a `$schema` line first. */
export function appFileDownloadText(module: ModuleInstallation): string {
  return `${JSON.stringify({ $schema: APP_FILE_SCHEMA_URL, ...module.manifest.raw }, null, 2)}\n`;
}

/** Saves the active manifest as a file in the browser. */
export function downloadAppFile(module: ModuleInstallation): void {
  const url = URL.createObjectURL(new Blob([appFileDownloadText(module)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = appFileName(module);
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** Why an installed app's file can't be edited here, or null when it can. */
export function appFileReadOnlyReason(module: ModuleInstallation): string | null {
  if (module.owningAppInstallationId) return 'This app is part of an App Kit package, so its file changes only with a new version of that package.';
  if (module.source !== 'sideloaded') return 'This app comes with Deft and updates with Deft. To change it, download its file, give it a new "id" and "slug", and upload it as your own app.';
  return null;
}

/** `stopped`: the reminders that the update stops, as a sentence with a space before it, or nothing. */
type CheckResult = { ok: true; version: string; stopped?: string } | { ok: false; lines: string[] };

/** The installed version the editor started from. Save is checked against it, never against a newer one. */
export type AppFileBase = { digest: string; version: string; text: string };
export type AppFileSaveResult = { version: string; source: string; digest: string | null; stopped?: string };

function baseFor(module: ModuleInstallation): AppFileBase {
  return { digest: module.manifestDigest ?? '', version: module.manifest.version ?? '', text: appFileText(module) };
}

export function AppFileEditor({
  module,
  locked = false,
  onGone,
  onClose,
  onCheck,
  onSave,
}: {
  module: ModuleInstallation;
  /** True while another action on the page runs: Save waits. */
  locked?: boolean;
  /** Given once the app is not there any more: called when nothing typed would be lost. */
  onGone?: () => void;
  onClose: () => void;
  onCheck: (source: string, base: AppFileBase) => Promise<CheckResult>;
  /** Saves against `base` (If-Match its digest); resolves with the saved text and digest, or throws readable text. */
  onSave: (source: string, base: AppFileBase) => Promise<AppFileSaveResult>;
}) {
  const name = module.manifest.name || module.slug;
  const readOnlyReason = appFileReadOnlyReason(module);
  const [base, setBase] = useState<AppFileBase>(() => baseFor(module));
  const [source, setSource] = useState(base.text);
  const [result, setResult] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);
  const [busy, setBusy] = useState<'check' | 'save' | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const editorId = useId();
  const hintId = useId();
  const dirty = source !== base.text;
  const latestDigest = module.manifestDigest ?? '';
  const changedElsewhere = latestDigest !== '' && latestDigest !== base.digest;

  useEffect(() => { headingRef.current?.focus(); }, []);
  useEffect(() => { if (onGone && !dirty) onGone(); }, [onGone, dirty]);
  // A newer installed version arrived (someone else saved, or our own save
  // refreshed). With no unsaved edits, follow it; with edits, keep them and
  // say so: Save still checks against the version they started from.
  useEffect(() => {
    if (!changedElsewhere || busy === 'save') return;
    if (readOnlyReason || sourceRef.current === base.text) {
      const fresh = baseFor(module);
      setBase(fresh);
      setSource(fresh.text);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [latestDigest]);

  const loadNewest = () => {
    const fresh = baseFor(module);
    setBase(fresh);
    setSource(fresh.text);
    setResult(null);
  };

  const check = async () => {
    const checking = source;
    setBusy('check'); setResult(null);
    try {
      const checked = await onCheck(checking, base);
      if (sourceRef.current !== checking) return; // edited since: this result is stale
      setResult(checked.ok
        ? { tone: 'success', text: `Looks good. Saving will update ${name} to v${checked.version}.${checked.stopped ?? ''}` }
        : { tone: 'error', text: checked.lines.join('\n') });
    } catch (error) {
      if (sourceRef.current !== checking) return;
      setResult({ tone: 'error', text: error instanceof Error && error.message ? error.message : 'Unable to check this app.' });
    } finally { setBusy(null); }
  };

  const save = async () => {
    setBusy('save'); setResult(null);
    try {
      const saved = await onSave(source, base);
      setBase({ digest: saved.digest ?? '', version: saved.version, text: saved.source });
      setSource(saved.source);
      setResult({ tone: 'success', text: `Saved. ${name} is now v${saved.version}, and every record was kept.${saved.stopped ?? ''}` });
    } catch (error) {
      setResult({ tone: 'error', text: error instanceof Error && error.message ? error.message : 'Unable to save this app.' });
    } finally { setBusy(null); }
  };

  return (
    <section aria-labelledby={`${editorId}-title`} className="deft-soft-card border-[var(--primary-container)]! p-4 md:p-5">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="deft-label text-[var(--primary)]">{readOnlyReason ? 'View app file' : 'Edit app file'}</p>
          <h2 id={`${editorId}-title`} ref={headingRef} tabIndex={-1} className="deft-section-title [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)', outline: 'none' }}>
            {name} <span className="font-normal" style={{ color: 'var(--on-surface-variant)' }}>v{base.version || '—'}</span>
          </h2>
        </div>
        <button type="button" onClick={onClose} disabled={busy === 'save'} aria-label={`Close the ${name} file`} className="deft-icon-button shrink-0">
          <X size={15} aria-hidden />
        </button>
      </div>
      <p id={hintId} className="mt-2 flex items-start gap-2 text-[0.75rem] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
        {readOnlyReason ? <><Lock size={13} aria-hidden className="mt-0.5 shrink-0" /> {readOnlyReason}</> : 'Change fields, options and views, then Check and Save. If you leave the version as it is, Save raises it for you. Changes that would break existing records are refused.'}
      </p>
      <label htmlFor={editorId} className="sr-only">{name} app file</label>
      <textarea
        id={editorId}
        value={source}
        onChange={(event) => { setSource(event.target.value); setResult(null); }}
        readOnly={Boolean(readOnlyReason) || busy === 'save'}
        aria-describedby={hintId}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        rows={18}
        className="deft-input mt-3 block resize-y p-3! text-[0.75rem]! leading-[1.55]!"
        style={{ fontFamily: 'var(--font-mono)', tabSize: 2 }}
      />
      {onGone && <ModuleHeldNotice className="mt-3">This app is not there any more, so nothing can be saved. Your text is still here: copy it before you close.</ModuleHeldNotice>}
      {changedElsewhere && dirty && !readOnlyReason && (
        <div role="status" className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg px-3 py-2 text-[0.8125rem]" style={{ background: 'var(--warning-subtle)', color: 'var(--on-surface)' }}>
          <span className="min-w-0 flex-1">Someone else updated this app after you opened it, so Save will be refused. Copy your changes, then load the newest version.</span>
          <button type="button" onClick={loadNewest} disabled={busy !== null} className="min-h-11 font-semibold underline underline-offset-2 md:min-h-0">Load the newest version</button>
        </div>
      )}
      {result && (
        <p role={result.tone === 'error' ? 'alert' : 'status'} className="mt-3 whitespace-pre-line rounded-lg px-3 py-2 text-[0.8125rem] leading-relaxed" style={{ background: result.tone === 'error' ? 'var(--danger-subtle)' : 'var(--status-done-bg)', color: result.tone === 'error' ? 'var(--error)' : 'var(--status-done-fg)' }}>
          {result.text}
        </p>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => downloadAppFile(module)} className="deft-btn deft-btn-secondary">
          <Download size={14} aria-hidden /> Download
        </button>
        {!readOnlyReason && (
          <div className="ml-auto flex flex-wrap gap-2">
            {dirty && <button type="button" onClick={() => { if (changedElsewhere) loadNewest(); else { setSource(base.text); setResult(null); } }} disabled={busy !== null} className="deft-btn deft-btn-ghost">Undo changes</button>}
            <button type="button" onClick={() => void check()} disabled={busy !== null} className="deft-btn deft-btn-secondary">
              {busy === 'check' ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <Check size={14} aria-hidden />} Check
            </button>
            <button type="button" onClick={() => void save()} disabled={busy !== null || locked || !dirty || Boolean(onGone)} className="deft-btn deft-btn-primary">
              {busy === 'save' ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <Save size={14} aria-hidden />} Save
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

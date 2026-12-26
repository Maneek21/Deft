'use client';

import { useEffect, useRef, useState } from 'react';
import { isComposingKey } from '@/lib/composing-key';

type Visibility = 'org' | 'private';
type Naming = { name: string; handle: string; description: string | null; visibility?: Visibility };

const VISIBILITY_NOTES: Record<Visibility, string> = {
  private: 'Only its members and the workspace’s owners and admins will still see this team.',
  org: 'Every member of the workspace will see this team.',
};

/**
 * Changes the name, handle and description of a team or a mention group, and who can see a team. Only what was changed
 * is sent. `onSave` answers with the reason when it was refused; the form then stays, with what was typed.
 */
export function NamingForm({ label, initial, handleNote, refuseHandle, onSave, onCancel }: {
  label: string;
  initial: Naming;
  /** What another handle means, said once the handle is no longer the old one. */
  handleNote?: string;
  /** Why another handle cannot be taken, or null. */
  refuseHandle?: (handle: string) => string | null;
  onSave: (changes: Partial<Naming>) => Promise<string | null>;
  onCancel: () => void;
}) {
  // What the form was opened with: a list read again behind it does not change what counts as a change.
  const [before] = useState(initial);
  const [name, setName] = useState(before.name);
  const [handle, setHandle] = useState(before.handle);
  const [description, setDescription] = useState(before.description ?? '');
  const [visibility, setVisibility] = useState(before.visibility);
  // After Save or Cancel the keyboard goes back to the button that opened the form, unless it is somewhere else by then.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  const done = useRef(false);
  useEffect(() => () => { if (done.current && document.activeElement === document.body) opener?.focus(); }, [opener]);
  const cancel = () => { done.current = true; onCancel(); };
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState('');

  const changes: Partial<Naming> = {
    ...(name.trim() !== before.name && { name: name.trim() }),
    ...(handle !== before.handle && { handle }),
    ...(description.trim() !== (before.description ?? '') && { description: description.trim() || null }),
    ...(visibility !== before.visibility && { visibility }),
  };

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (Object.keys(changes).length === 0) return cancel();
    const refused = !name.trim() ? 'Enter a name.' : changes.handle ? refuseHandle?.(changes.handle) : null;
    if (refused) return setRefusal(refused);
    setSaving(true);
    setRefusal('');
    done.current = true;
    const reason = await onSave(changes);
    // Without a reason it was saved, and whoever opened the form closes it.
    if (reason) {
      done.current = false;
      setRefusal(reason);
      setSaving(false);
    }
  }

  return (
    <form
      aria-label={label}
      onSubmit={save}
      onKeyDown={(event) => { if (event.key === 'Escape' && !isComposingKey(event) && !saving) cancel(); }}
      className="grid gap-3 sm:grid-cols-2"
    >
      <label className="block min-w-0">
        <span className="deft-label mb-1 block">Name</span>
        <input autoFocus required maxLength={120} value={name} onChange={(event) => setName(event.target.value)} className="deft-input w-full" />
      </label>
      <label className="block min-w-0">
        <span className="deft-label mb-1 block">Handle</span>
        <input
          required
          maxLength={64}
          value={handle}
          onChange={(event) => setHandle(event.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))}
          className="deft-input w-full font-mono"
        />
      </label>
      {handleNote && handle !== before.handle && <p role="status" className="text-[12px] text-[var(--on-surface-variant)] sm:col-span-2">{handleNote}</p>}
      <label className="block min-w-0 sm:col-span-2">
        <span className="deft-label mb-1 block">Description</span>
        <textarea rows={2} maxLength={2000} value={description} onChange={(event) => setDescription(event.target.value)} className="deft-input w-full resize-none" />
      </label>
      {visibility && (
        <label className="block min-w-0">
          <span className="deft-label mb-1 block">Who can see it</span>
          <select value={visibility} onChange={(event) => setVisibility(event.target.value as Visibility)} className="deft-input w-full">
            <option value="org">Org-visible</option>
            <option value="private">Private</option>
          </select>
        </label>
      )}
      {visibility && visibility !== before.visibility && (
        <p role="status" className="self-end text-[12px] text-[var(--on-surface-variant)]">{VISIBILITY_NOTES[visibility]}</p>
      )}
      {refusal && <p role="alert" className="rounded-[10px] bg-[var(--danger-subtle)] px-3 py-2 text-[12px] text-[var(--on-surface)] sm:col-span-2">{refusal}</p>}
      <div className="flex gap-2 sm:col-span-2">
        <button type="submit" disabled={saving} className="deft-btn deft-btn-primary deft-btn-sm">{saving ? 'Saving…' : 'Save'}</button>
        <button type="button" disabled={saving} onClick={cancel} className="deft-btn deft-btn-ghost deft-btn-sm">Cancel</button>
      </div>
    </form>
  );
}

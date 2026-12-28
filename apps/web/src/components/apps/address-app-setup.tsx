'use client';

// Settings, Apps, Runs on your own server: the window that adds an app at its own address, and later changes the
// address. It looks at Deft's own address first, asks for the app's, shows what to type on the server, and lets the
// browser find out whether something answers. Deft's server never asks the address itself.

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Check, Copy, Loader2 } from 'lucide-react';
import { readAppAddress, type AddressApp } from '@deft/shared/address-apps';
import { AppHolder, useAppWords } from '@/components/address-app-holder';
import { BROWSER_REFUSES, nothingAnswers, twoSites, whyApart } from '@/components/address-app-shell';
import { Callout } from '@/components/controls/callout';
import { AppDialog } from '@/components/overlay-primitives';
import type { AddressApps, DeftAddress } from '@/hooks/use-address-apps';
import { api } from '@/lib/api';
import { copyOrShow } from '@/lib/copy-text';
import { read } from '@/lib/settings-request';

const HTTPS_GUIDE = 'https://github.com/Maneek21/Deft/blob/master/docs/self-hosting-vps-domain-https.md';
const PATIENCE_MS = 10_000;

/** The app's name in front of Deft's own; none when Deft is opened by a bare number. */
export function proposedAddress(app: AddressApp, deft: DeftAddress): string {
  const name = new URL(deft.url).hostname;
  return deft.local || /^[\d.]+$|:/.test(name) ? '' : `https://${app.id}.${name}`;
}

function GuideLink({ href, children = 'the guide' }: { href: string; children?: ReactNode }) {
  return <a href={href} target="_blank" rel="noopener noreferrer" className="font-medium underline underline-offset-2">{children}<span className="sr-only"> (opens in a new tab)</span></a>;
}

function Lines({ lines, label }: { lines: string[]; label: string }) {
  const [copied, setCopied] = useState(false);
  const text = lines.join('\n');
  useEffect(() => { setCopied(false); }, [text]);
  return (
    <div className="rounded-[var(--radius-md)] border" style={{ borderColor: 'var(--ghost-border)', background: 'var(--surface-container-low)' }}>
      <pre tabIndex={0} role="region" aria-label={label} className="whitespace-pre-wrap px-3 pt-3 font-mono text-[12px] leading-5 [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>{text}</pre>
      <div className="flex justify-end p-1.5">
        <button type="button" onClick={() => { void copyOrShow(text).then(setCopied); }} className="deft-btn deft-btn-ghost deft-btn-sm">
          {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />} {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  );
}

/** Loads the holder once, out of sight. `onEnd` gets null when the app says that it is there, or why it can't be shown inside Deft. */
function AddressCheck({ app, origin, onEnd }: { app: AddressApp; origin: string; onEnd: (why: string | null) => void }) {
  const { frame } = useAppWords(origin, ({ say }) => {
    if (say === 'ready') onEnd(null);
    if (say === 'own') onEnd(twoSites(app));
  });
  const end = useRef(onEnd);
  useEffect(() => { end.current = onEnd; });
  useEffect(() => {
    const timer = setTimeout(() => end.current(nothingAnswers(origin)), PATIENCE_MS);
    return () => clearTimeout(timer);
  }, [origin]);
  return (
    <div aria-hidden inert className="relative h-0 w-0 overflow-hidden">
      <AppHolder frame={frame} origin={origin} title={app.name} hidden onEmpty={() => onEnd(BROWSER_REFUSES)} />
    </div>
  );
}

type Checked = { origin: string; why: string | null };

export function AddressAppSetup({ app, deft, workspace, current, onSaved, onClose }: {
  app: AddressApp;
  deft: DeftAddress;
  workspace: string;
  /** The address it has, when it was added before. */
  current: string | null;
  onSaved: (apps: AddressApps, origin: string) => void;
  onClose: () => void;
}) {
  const id = useId();
  const [text, setText] = useState(current ?? proposedAddress(app, deft));
  /** The address on its way through the check, and the last answer. */
  const [checking, setChecking] = useState<string | null>(null);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState(false);
  const field = useRef<HTMLInputElement>(null);

  const address = readAppAddress(text, { local: deft.local, taken: [...deft.taken, window.location.origin] });
  const origin = address.ok ? address.origin : null;
  const answer = checked && checked.origin === origin ? checked : null;

  const change = (next: string) => { setText(next); setError(null); setChecking(null); };
  const refuse = () => { if (!address.ok) setError(address.error); field.current?.focus(); };

  const check = () => {
    if (!origin) return refuse();
    setError(null);
    setChecked(null);
    const why = whyApart(app, origin);
    if (why) setChecked({ origin, why });
    else setChecking(origin);
  };

  const save = async () => {
    if (!origin) return refuse();
    if (saving) return;
    setSaving(true);
    setError(null);
    const saved = await read<AddressApps>(api.put(`/api/address-apps/${app.id}`, { address: origin }));
    setSaving(false);
    if (!saved.ok) { setError(saved.reason); return; }
    onSaved(saved.data, origin);
    if (current) onClose();
    else setAdded(true);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (deft.local) void save(); else if (!checking && !saving) check();
  };

  const title = current ? `Change the address of ${app.name}` : `Set up ${app.name}`;
  const words = 'text-[13px] leading-5 text-[var(--on-surface-variant)]';

  if (deft.url.startsWith('http://') && !deft.local) {
    return (
      <AppDialog onClose={onClose} title={title} width={520} footer={<div className="flex justify-end"><button type="button" className="deft-btn deft-btn-secondary" onClick={onClose}>Close</button></div>}>
        <p className={words}>{app.name} needs your Deft to have https first. How: <GuideLink href={HTTPS_GUIDE} />.</p>
      </AppDialog>
    );
  }

  if (added) {
    return (
      <AppDialog onClose={onClose} title={`${app.name} is added`} width={520} footer={<div className="flex justify-end"><button type="button" autoFocus className="deft-btn deft-btn-primary" onClick={onClose}>Done</button></div>}>
        <div className="flex flex-col gap-3">
          <p className={words}>Everybody but guests has it in the menu now.</p>
          <div>
            <h3 className="text-[13px] font-semibold text-[var(--on-surface)]">Keep the key</h3>
            <p className={`mt-1 ${words}`}>Without it nobody can open a backup. {deft.local ? <>How: <GuideLink href={app.guide} />.</> : 'This shows it on your server, in the same folder. Put it into your password manager.'}</p>
          </div>
          {!deft.local && <Lines lines={[app.start.key]} label="What to type to see the key" />}
        </div>
      </AppDialog>
    );
  }

  const saveLabel = answer?.why ? (current ? 'Save it all the same' : 'Add it all the same') : current ? 'Save the address' : deft.local ? 'Add it' : 'Add it for everybody';
  return (
    <AppDialog
      onClose={onClose}
      title={title}
      width={560}
      initialFocusRef={field}
      footer={(
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="deft-btn deft-btn-secondary" onClick={onClose}>Cancel</button>
          {!deft.local && (
            <button type="submit" form={`${id}-form`} aria-disabled={checking !== null} aria-busy={checking !== null} className={`deft-btn ${answer ? 'deft-btn-secondary' : 'deft-btn-primary'}`}>
              {checking && <Loader2 size={14} className="animate-spin" aria-hidden />} {checking ? 'Checking…' : answer ? 'Check again' : 'Check'}
            </button>
          )}
          {(deft.local || answer) && <button type="button" onClick={() => { void save(); }} aria-disabled={saving} aria-busy={saving} className="deft-btn deft-btn-primary">{saving ? 'Saving…' : saveLabel}</button>}
        </div>
      )}
    >
      <form id={`${id}-form`} onSubmit={submit} className="flex flex-col gap-4">
        {deft.local && <p className={words}>{app.name} on this computer: start it with one line (<GuideLink href={app.guide} />), then type the address that it shows. It begins with http://127.0.0.1: and a number.</p>}
        <div>
          <label htmlFor={`${id}-address`} className="mb-1.5 block text-[13px] font-semibold text-[var(--on-surface)]">{deft.local ? `Where is ${app.name}?` : `Where will ${app.name} be?`}</label>
          <input ref={field} id={`${id}-address`} type="text" inputMode="url" autoComplete="off" autoCapitalize="none" spellCheck={false} value={text} onChange={(event) => change(event.target.value)}
            placeholder={deft.local ? 'http://127.0.0.1:' : `https://${app.id}.team.example`} aria-describedby={`${id}-help`} aria-invalid={error !== null} className="deft-input w-full" />
          <p id={`${id}-help`} className={`mt-1.5 ${words}`}>
            {deft.local
              ? `${app.name} keeps its number. Should it ever show another one, change it here.`
              : <>The name must lead to your server, and your proxy must pass it on to {app.name}. How: <GuideLink href={app.start.guide} />. Give it a name next to Deft’s, so that it opens inside Deft.</>}
          </p>
        </div>
        {error && <Callout tone="error" urgent>{error}</Callout>}
        {!deft.local && origin && origin !== current && (
          <div>
            <h3 className="mb-1.5 text-[13px] font-semibold text-[var(--on-surface)]">On your server, type this:</h3>
            <Lines lines={current ? app.start.move({ origin }) : app.start.lines({ deft: deft.url, api: deft.api, origin, workspace })} label="What to type on your server" />
          </div>
        )}
        <div role="status" className={answer ? 'text-[13px] leading-5 text-[var(--on-surface)]' : 'sr-only'}>
          {checking ? `Looking for ${app.name}…` : answer && (answer.why === null
            ? <p className="flex items-center gap-1.5 font-medium" style={{ color: 'var(--status-done-fg)' }}><Check size={16} aria-hidden /> {app.name} answers.</p>
            : <Callout tone="warn">{answer.why}</Callout>)}
        </div>
        <p className={words}>{app.name} is told which member is looking. It gets nothing else from Deft unless that member allows it.</p>
      </form>
      {checking && <AddressCheck key={checking} app={app} origin={checking} onEnd={(why) => { setChecking(null); setChecked({ origin: checking, why }); }} />}
    </AppDialog>
  );
}

'use client';

// An app at its own address, shown in Deft (app/(app)/layout.tsx has it beside the page). The frame is not part of the
// page /apps/at/…: taking a frame out of a page ends all that is in it, and moving it loads it anew. So it is made when
// the person first opens the app, hidden while they are elsewhere in Deft, and taken out with the row, the person or the
// workspace it is for.

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { AppWindow, ExternalLink } from 'lucide-react';
import { isThisComputer, type AddressApp } from '@deft/shared/address-apps';
import { AppHolder, useAppWords } from '@/components/address-app-holder';
import { EmptyState } from '@/components/empty-state';
import { LoadFailed } from '@/components/load-failed';
import { ModuleLoadingState } from '@/components/modules/module-primitives';
import { useTheme } from '@/components/theme-provider';
import { addedApps, useAddressAppRealtime, useAddressApps } from '@/hooks/use-address-apps';
import { onSignOut, signOutWaits } from '@/lib/address-app-leave';
import { ownWindow } from '@/lib/address-app-words';
import { readStoredRefreshToken } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { usePageTitle } from '@/lib/use-page-title';

export const addressAppPath = (id: string) => `/apps/at/${id}`;
const PATIENCE_MS = 10_000;
const FAREWELL_MS = 1_000;
/** Coming back, the list is waited for this long, and after a moment the page says so. Then the app is shown as it was, until the list says otherwise. */
const ASKING_MS = 3_000, A_MOMENT_MS = 400;

const hostOf = (origin: string) => new URL(origin).host;
/** What to do, with a name beside Deft's own. A number has none. */
const nameIt = (app: AddressApp) => `ive it a name next to Deft’s${/^[\d.]+$|:/.test(window.location.hostname) ? '' : `, like ${app.id}.${window.location.hostname}`}.`;

/** Why the app can't be in a frame of Deft, as far as its address says it. */
export function whyApart(app: AddressApp, origin: string): string | null {
  if (isThisComputer(origin)) return `${app.name} is on this computer, where a browser keeps the sign-ins of two addresses apart.`;
  if (new URL(origin).hostname === window.location.hostname) return `It has the same name as Deft. To see it in here, g${nameIt(app)}`;
  return null;
}
export const twoSites = (app: AddressApp) => `Its address and Deft’s belong to two sites, so a sign-in would not hold in here. G${nameIt(app)}`;
export const BROWSER_REFUSES = 'This browser can’t show it inside Deft. A newer one may.';
export const nothingAnswers = (origin: string) => `Nothing answers at ${hostOf(origin)}. Either it is not running, or it belongs to another Deft.`;

/** Opens the app in a window of its own, which keeps no handle to this one. */
export function OwnWindowLink({ href, className, children }: { href: string; className: string; children: ReactNode }) {
  return <a href={href} target="_blank" rel="noopener noreferrer" className={className}>{children}<span className="sr-only"> (opens in a new tab)</span></a>;
}

function Notice({ title, text, children }: { title: string; text?: string; children: ReactNode }) {
  return (
    <div role="status" className="absolute inset-0 flex flex-col items-center justify-center gap-4 overflow-y-auto px-4 py-10 text-center">
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-[var(--surface-container-high)] text-[var(--on-surface-variant)]"><AppWindow size={20} aria-hidden /></span>
      <div className="max-w-[400px] [overflow-wrap:anywhere]">
        <h2 className="deft-section-title text-[var(--on-surface)]">{title}</h2>
        {text && <p className="mt-1 text-[13px] leading-5 text-[var(--on-surface-variant)]">{text}</p>}
      </div>
      <div className="flex flex-wrap justify-center gap-2">{children}</div>
    </div>
  );
}

type Added = { app: AddressApp; origin: string; person: string; workspace: string; here: boolean; again: () => Promise<unknown> };

function AddedApp({ app, origin, person, workspace, here, again }: Added) {
  const router = useRouter();
  const { theme } = useTheme();
  const [opened, setOpened] = useState(here);
  const [wasHere, setWasHere] = useState(here);
  /** Coming back: the frame stays hidden until the list says that the app is still there. */
  const [asking, setAsking] = useState(false);
  const [slow, setSlow] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [apart, setApart] = useState<string | null>(() => whyApart(app, origin));
  const [attempt, setAttempt] = useState(0);
  /** How often the app said that it is there: a frame that loads itself anew says so again. */
  const [ready, setReady] = useState(0);
  const [silent, setSilent] = useState(false);
  const gone = useRef<() => void>(() => undefined);

  if (here !== wasHere) {
    setWasHere(here);
    // It ends with the answer, also when somebody leaves again before that.
    if (here && opened && !asking) { setAsking(true); setSlow(false); }
    if (here) setOpened(true);
    // What kept it out may be over by now: a server that was starting, for one.
    if (here && apart) { setApart(whyApart(app, origin)); setReady(0); }
    if (here && silent) { setSilent(false); setAttempt((count) => count + 1); }
  }
  const shown = here && !asking && !leaving && ready > 0;

  const { frame, tell } = useAppWords(origin, (said) => {
    if (said.say === 'gone') gone.current();
    else if (leaving) return;
    else if (said.say === 'ready') { setReady((count) => count + 1); setSilent(false); }
    else if (said.say === 'own') setApart(twoSites(app));
    else if (said.say === 'open' && shown) router.push(said.to);
  });

  useEffect(() => {
    if (!asking) return;
    let live = true;
    const done = () => { if (live) setAsking(false); };
    const timers = [setTimeout(() => setSlow(true), A_MOMENT_MS), setTimeout(done, ASKING_MS)];
    void again().catch(() => undefined).finally(done);
    return () => { live = false; timers.forEach(clearTimeout); };
  }, [asking, again]);

  const waits = opened && !apart && ready === 0;
  useEffect(() => {
    if (!waits) return;
    const timer = setTimeout(() => setSilent(true), PATIENCE_MS);
    return () => clearTimeout(timer);
  }, [waits, attempt]);

  // Nothing while the list is asked: an app that somebody has removed meanwhile does not hear who looks.
  useEffect(() => {
    if (ready > 0 && !leaving && !asking) tell({ say: 'now', person, workspace, look: theme, shown });
  }, [ready, leaving, asking, tell, person, workspace, theme, shown]);

  // The keyboard goes into the app with whoever pressed its row, so its shortcuts work at once. Not when they have gone
  // on to something else in Deft meanwhile. The holder is a page of Deft, and the frame in it is the app's.
  useEffect(() => {
    if (!shown) return;
    const at = document.activeElement;
    if (at && at !== document.body && at.getAttribute('href') !== addressAppPath(app.id)) return;
    const inside = frame.current?.contentDocument?.querySelector('iframe');
    // From the second time on the holder still has it as its focused element, and focus() alone would do nothing.
    inside?.blur();
    inside?.focus();
  }, [shown, app.id, frame]);

  const framed = opened && !apart;
  useEffect(() => {
    if (!framed) return;
    return onSignOut(() => {
      setLeaving(true);
      return new Promise((done) => {
        gone.current = done;
        tell({ say: 'out' });
        setTimeout(done, FAREWELL_MS);
      });
    });
  }, [framed, tell]);

  const retry = useCallback(() => { setSilent(false); setAttempt((count) => count + 1); }, []);

  if (!opened) return null;
  const href = ownWindow(origin, person, workspace);
  return (
    <section aria-label={app.name} inert={!here} data-address-app={app.id} className="absolute inset-0 flex flex-col" style={{ visibility: here ? undefined : 'hidden', background: 'var(--background)' }}>
      <header className="flex min-h-12 flex-shrink-0 items-center justify-between gap-3 border-b px-4 py-1.5 md:px-6" style={{ borderColor: 'var(--ghost-border)' }}>
        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
          <h1 className="text-[15px] font-semibold" style={{ color: 'var(--on-surface)' }}>{app.name}</h1>
          {/* All of it, on a phone too: its end says whose it is. */}
          <span className="text-[12px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>{hostOf(origin)}</span>
        </div>
        <OwnWindowLink href={href} className="deft-btn deft-btn-ghost deft-btn-sm shrink-0"><ExternalLink size={14} aria-hidden /> Open in its own window</OwnWindowLink>
      </header>
      <div className="relative min-h-0 flex-1">
        {framed && <AppHolder key={attempt} frame={frame} origin={origin} title={app.name} hidden={!shown} onEmpty={() => setApart(BROWSER_REFUSES)} />}
        {apart ? (
          <Notice title={`${app.name} opens in its own window.`} text={apart}>
            <OwnWindowLink href={href} className="deft-btn deft-btn-primary">Open {app.name}</OwnWindowLink>
          </Notice>
        ) : silent ? (
          <Notice title={nothingAnswers(origin)}>
            <button type="button" onClick={retry} className="deft-btn deft-btn-primary">Try again</button>
            <OwnWindowLink href={href} className="deft-btn deft-btn-secondary">Open in its own window</OwnWindowLink>
          </Notice>
        ) : (ready === 0 || (asking && slow)) && <ModuleLoadingState label={`Opening ${app.name}…`} />}
      </div>
    </section>
  );
}

/** One line in the shell. It also reads the list again for everything that shows it (the side menu, Settings, Apps). */
export function AddressAppShell() {
  const { user, org } = useAuth();
  const pathname = usePathname();
  const { data, mutate } = useAddressApps();
  const again = useCallback(() => mutate(), [mutate]);
  useAddressAppRealtime(again);
  // While a sign-out waits, a list that comes in changes no frame: none is added, and those there may still answer.
  // Once another window has signed somebody in, the list counts again.
  const shown = useRef(data);
  if (!signOutWaits() || readStoredRefreshToken()) shown.current = data;
  if (!user || !org) return null;
  return addedApps(shown.current).map(({ app, origin }) => (
    <AddedApp key={[app.id, origin, org.id, user.id].join(' ')} app={app} origin={origin} person={user.id} workspace={org.id} here={pathname === addressAppPath(app.id)} again={again} />
  ));
}

/** The page /apps/at/[app]. An app that was added is shown over it, by AddressAppShell. */
export function AddressAppPage({ id }: { id: string }) {
  const { user } = useAuth();
  const { data, error, mutate } = useAddressApps();
  const added = addedApps(data).find((one) => one.app.id === id);
  usePageTitle(added?.app.name ?? null);
  if (added) return null;
  if (data === undefined && user?.role !== 'guest') {
    return error
      ? <div className="p-4 md:p-6"><LoadFailed what="this app" onRetry={() => { void mutate(); }} /></div>
      : <ModuleLoadingState label="Opening the app…" />;
  }
  return <EmptyState icon={<AppWindow size={20} aria-hidden />} title="This app is not here" description="Nobody added it to this workspace, or it was removed." action={{ label: 'Go to the dashboard', href: '/dashboard' }} />;
}

'use client';

import { useState } from 'react';
import Link from 'next/link';
import { ADDRESS_APPS, isThisComputer, type AddressApp } from '@deft/shared/address-apps';
import { ADDRESS_APP_ICONS } from '@/components/address-app-icon';
import { addressAppPath, OwnWindowLink } from '@/components/address-app-shell';
import { AddressAppSetup } from '@/components/apps/address-app-setup';
import { Callout } from '@/components/controls/callout';
import { AppDialog } from '@/components/overlay-primitives';
import { useAddressApps, type AddressApps } from '@/hooks/use-address-apps';
import { ownWindow } from '@/lib/address-app-words';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { read } from '@/lib/settings-request';
import { SectionHeading } from './apps-home';
import { Description, StatusPill, TileHeading, TileShell } from './app-tiles';

const quiet = 'deft-btn deft-btn-secondary';

/** Those that a search of the page finds. */
export const findAddressApps = (query: string) => ADDRESS_APPS.filter((app) => `${app.name} ${app.about}`.toLowerCase().includes(query.trim().toLowerCase()));

/** Settings, Apps, Runs on your own server. Nothing where there are no such apps: for a guest, and on a hosted install. */
export function AddressAppsSection({ canManage, query }: { canManage: boolean; query: string }) {
  const { user, org } = useAuth();
  const { data, mutate } = useAddressApps();
  const [settingUp, setSettingUp] = useState<AddressApp | null>(null);
  const [removing, setRemoving] = useState<AddressApp | null>(null);
  const [last, setLast] = useState<{ app: AddressApp; origin: string | null } | null>(null);
  const found = findAddressApps(query);
  if (!data || !user || !org || !found.length) return null;

  const originOf = (app: AddressApp) => data.apps.find((one) => one.app === app.id)?.origin ?? null;
  // Read again after it: somebody else may have changed the list while this answer was on its way.
  const keep = (next: AddressApps, app: AddressApp, origin: string | null) => { setLast({ app, origin }); void mutate(next).catch(() => undefined); };
  // What was done last, as long as it is so.
  const said = !last || originOf(last.app) !== last.origin ? '' : last.origin ? `${last.app.name} is at ${new URL(last.origin).host}.` : `${last.app.name} is removed.`;

  return (
    <section aria-labelledby="address-apps-title">
      <SectionHeading id="address-apps-title" title="Runs on your own server" />
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {found.map((app) => {
          const Icon = ADDRESS_APP_ICONS[app.icon];
          const origin = originOf(app);
          return (
            <TileShell key={app.id}>
              <TileHeading icon={<Icon size={20} strokeWidth={1.6} aria-hidden />} name={app.name} status={origin && <StatusPill tone="on">Added</StatusPill>} meta={origin ? new URL(origin).host : 'Not added yet'} />
              <Description text={app.about} />
              <div className="mt-auto flex flex-wrap items-center gap-2 pt-4">
                {origin && (isThisComputer(origin)
                  ? <OwnWindowLink href={ownWindow(origin, user.id, org.id)} className={`${quiet} flex-auto`}>Open</OwnWindowLink>
                  : <Link href={addressAppPath(app.id)} className={`${quiet} flex-auto`}>Open</Link>)}
                {/* One button before and after: when its window closes, the focus comes back to it. */}
                {canManage && data.deft && <button type="button" onClick={() => setSettingUp(app)} aria-label={origin ? `Change address of ${app.name}` : `Set up ${app.name}`} className={origin ? quiet : 'deft-btn deft-btn-primary w-full'}>{origin ? 'Change address' : 'Set up'}</button>}
                {canManage && data.deft && origin && <button type="button" onClick={() => setRemoving(app)} aria-label={`Remove ${app.name}`} className={quiet}>Remove</button>}
                {!canManage && !origin && <p className="text-[0.75rem]" style={{ color: 'var(--on-surface-variant)' }}>Owners and admins add apps.</p>}
              </div>
            </TileShell>
          );
        })}
      </div>
      <p role="status" className={said ? 'mt-3 text-[13px]' : 'sr-only'} style={{ color: 'var(--on-surface-variant)' }}>{said}</p>
      {settingUp && data.deft && (
        <AddressAppSetup app={settingUp} deft={data.deft} workspace={org.id} current={originOf(settingUp)}
          onSaved={(next, origin) => keep(next, settingUp, origin)} onClose={() => setSettingUp(null)} />
      )}
      {removing && <RemoveDialog app={removing} onRemoved={(next) => { keep(next, removing, null); setRemoving(null); }} onClose={() => setRemoving(null)} />}
    </section>
  );
}

function RemoveDialog({ app, onRemoved, onClose }: { app: AddressApp; onRemoved: (next: AddressApps) => void; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remove = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const answer = await read<AddressApps>(api.delete(`/api/address-apps/${app.id}`));
    if (answer.ok) return onRemoved(answer.data);
    setBusy(false);
    setError(answer.reason);
  };
  return (
    <AppDialog
      onClose={onClose}
      title={`Remove ${app.name}?`}
      description={`It goes out of everybody’s menu, and closes where it is open. Nothing on its own server is touched, and you can add it again.`}
      danger
      footer={(
        <div className="flex justify-end gap-2">
          <button type="button" className={quiet} onClick={onClose}>Cancel</button>
          <button type="button" className="deft-btn deft-btn-danger" aria-disabled={busy} aria-busy={busy} onClick={() => { void remove(); }}>{busy ? 'Removing…' : 'Remove'}</button>
        </div>
      )}
    >
      {error ? <Callout tone="error" urgent>{error}</Callout> : <span />}
    </AppDialog>
  );
}

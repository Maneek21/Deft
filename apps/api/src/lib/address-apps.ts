import { eq } from 'drizzle-orm';
import { addressApps } from '@deft/db/address-apps';
import { isThisComputer } from '@deft/shared/address-apps';
import { db } from './db.js';
import { env } from './env.js';
import { apiPublicUrl, appPublicUrl } from './public-url.js';
import { corsAllowedWebOrigins } from './web-origins.js';

/** The origin of a configured address; a live-connection address (ws, wss) counts as the http or https one it is on. */
function originOf(address: string): string | null {
  try { return new URL(address.trim().replace(/^ws(s?):/i, 'http$1:')).origin; } catch { return null; }
}

/** Every origin Deft answers at: what is configured, what stands in when nothing is, and each web address the API accepts. */
export function deftOrigins(): string[] {
  const addresses = [
    env.DEFT_PUBLIC_URL, env.NEXT_PUBLIC_APP_URL, env.NEXT_PUBLIC_API_URL, process.env.NEXT_PUBLIC_WS_URL ?? '',
    ...['3000', '3001', env.API_PORT].flatMap((port) => [`http://localhost:${port}`, `http://127.0.0.1:${port}`]),
    ...corsAllowedWebOrigins(),
  ];
  return [...new Set(addresses.map(originOf).filter((origin) => origin !== null))];
}

/** Deft's pages can only be opened on this one computer: an app may be there too. NEXT_PUBLIC_APP_URL is localhost while only DEFT_PUBLIC_URL is set, so both count. */
export const deftIsOnThisComputer = (): boolean => [appPublicUrl(), env.NEXT_PUBLIC_APP_URL].every(isThisComputer);

/** Where Deft itself is, for the window that sets an app up. `api`: only when the API has an address of its own. `taken`: what no app can have. */
export function deftAddress() {
  const url = originOf(appPublicUrl()) ?? appPublicUrl();
  const api = originOf(apiPublicUrl());
  return { url, api: api === url ? null : api, local: deftIsOnThisComputer(), taken: deftOrigins() };
}

export const readAddressApps = (orgId: string) => db.select({ app: addressApps.app, origin: addressApps.origin })
  .from(addressApps).where(eq(addressApps.org_id, orgId)).orderBy(addressApps.app);

/**
 * The time zones a person can choose from, by their IANA names. Browsers
 * still list a few places under an older name, so those are shown, and saved,
 * under the current one, and found by both.
 */
const CURRENT_NAMES: Record<string, string> = {
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Godthab': 'America/Nuuk',
  'Europe/Kiev': 'Europe/Kyiv',
  'Etc/UTC': 'UTC',
  'Etc/GMT': 'UTC',
  GMT: 'UTC',
};
const OLDER_NAMES = Object.fromEntries(Object.entries(CURRENT_NAMES).filter(([older]) => older.includes('/')).map(([older, current]) => [current, older]));

function known(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The current name of a zone, or the zone as it is where this browser does not know that name. */
export function currentZoneName(zone: string): string {
  const current = CURRENT_NAMES[zone];
  return current && known(current) ? current : zone;
}

/** Every zone this browser knows, once, in order. `extra` is listed even when it does not. */
export function timeZones(extra?: string): string[] {
  const listed = Intl.supportedValuesOf?.('timeZone') ?? [];
  return [...new Set(['UTC', ...listed.map(currentZoneName), ...(extra ? [extra] : [])])].sort();
}

/** The zone this browser is in. */
export function browserZone(): string {
  return currentZoneName(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
}

/** Where a person's choice starts: at their stored zone, or at the browser's while that is still the `UTC` everybody gets at first, or no zone. */
export function startZone(stored?: string | null): string {
  return stored && stored !== 'UTC' && known(stored) ? currentZoneName(stored) : browserZone();
}

export const zoneLabel = (zone: string) => zone.replaceAll('_', ' ');

/** The zones whose name, now or before, has every word typed. */
export function findZones(zones: string[], query: string): string[] {
  const words = query.toLowerCase().split(/[\s,/_]+/).filter(Boolean);
  return zones.filter((zone) => {
    const names = zoneLabel(`${zone} ${OLDER_NAMES[zone] ?? ''}`).toLowerCase();
    return words.every((word) => names.includes(word));
  });
}

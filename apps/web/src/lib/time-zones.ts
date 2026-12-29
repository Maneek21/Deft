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

/** The one name of a zone: what this browser calls it, under its current name. An unknown name stays as it is. */
function oneName(zone: string): string {
  let name = zone;
  try {
    name = new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
  } catch { /* unknown here */ }
  return CURRENT_NAMES[name] ?? name;
}

/** Whether two names are of one zone, also where this browser knows only one of them. */
export const sameZone = (one: string, other: string) => oneName(one) === oneName(other);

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

/** A person's zone as others read it: the place, or the hours from UTC where the zone has none ("Etc/GMT+8" is eight hours behind). */
export function zoneText(zone: string): string {
  const [, sign, hours] = /^Etc\/GMT([+-])(\d{1,2})$/.exec(zone) ?? [];
  if (hours) return Number(hours) === 0 ? 'UTC' : `UTC${sign === '+' ? '-' : '+'}${hours}`;
  return zoneLabel(currentZoneName(zone));
}

/** The zones whose name, now or before, has every word typed. */
export function findZones(zones: string[], query: string): string[] {
  const words = query.toLowerCase().split(/[\s,/_]+/).filter(Boolean);
  return zones.filter((zone) => {
    const names = zoneLabel(`${zone} ${OLDER_NAMES[zone] ?? ''}`).toLowerCase();
    return words.every((word) => names.includes(word));
  });
}

/** "14:05 (GMT+5:30)": what the clock says there, or '' for a zone this browser does not know. */
export function zoneTime(zone: string, now: Date): string {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'shortOffset' }).formatToParts(now);
    const part = (type: string) => parts.find((one) => one.type === type)?.value ?? '';
    return `${part('hour')}:${part('minute')} (${part('timeZoneName')})`;
  } catch {
    return '';
  }
}

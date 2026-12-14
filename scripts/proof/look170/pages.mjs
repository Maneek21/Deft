// The rows of routes170.json a job asks for: page names, group names (the
// "group" list of a row), or "all" for every page at its own address.
import fs from 'node:fs';

export const rows = JSON.parse(fs.readFileSync(new URL('../routes170.json', import.meta.url), 'utf8'));
const isState = (r) => Boolean(r.do || r.late || r.fail || r.storage || r.unchosen || r.answers || r.change || r.call || r.with || r.print || r.stop || r.microphone);
export const names = new Set(rows.flatMap((r) => [r.name, ...(r.group ?? [])]));
export function pick(wanted) {
  if (wanted[0] === 'all') return rows.filter((r) => !r.needs && !isState(r));
  const out = wanted.flatMap((n) => rows.filter((r) => r.name === n || (r.group?.includes(n) && !r.needs)));
  return [...new Set(out)];
}
// Who opens a page, by the part they play in the made-up company.
export const PEOPLE = { owner: 'nadia', admin: 'kai', member: 'mei', guest: 'aria' };

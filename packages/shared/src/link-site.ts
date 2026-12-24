/** How much of an address is shown. */
export const ADDRESS_LENGTH = 32;

const SITES = /(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+\p{L}{2,}|\d{1,3}(?:\.\d{1,3}){3}/gu;
const siteOf = (address: string) => { try { return new URL(address).hostname.replace(/^www\./, ''); } catch { return null; } };

/** Words read as a browser reads an address: full-width signs are plain ones, and signs without a shape are not there. */
export const asAddress = (words: string) => words.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/\u3002/g, '.');

/** The site a link goes to, when its words hold a name with a dot that is not that site; its end is what counts, so that is kept. */
export function otherSite(href: string, words: string): string | undefined {
  const own = siteOf(href);
  if (!own || !(asAddress(words).match(SITES) ?? []).some((name) => siteOf(`http://${name}`) !== own)) return undefined;
  const site = new URL(href).host.replace(/^www\./, '');
  return site.length > ADDRESS_LENGTH ? `…${site.slice(1 - ADDRESS_LENGTH)}` : site;
}

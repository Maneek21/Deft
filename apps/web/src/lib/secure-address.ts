/** What to say where the browser offers no `crypto.subtle` (a plain http address); null where it does. */
export function secureAddressNeeded(what: string): string | null {
  return globalThis.crypto?.subtle ? null : `${what} an https address. Open this workspace with https.`;
}

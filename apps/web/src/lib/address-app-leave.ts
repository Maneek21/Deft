// Signing out while an app at its own address is open: the app is told, and may forget its own session before its frame
// goes (components/address-app-shell.tsx). lib/auth-context.tsx waits for that, and only for that.

type Leave = () => Promise<void>;
const open = new Set<Leave>();
let waits = false;

/** While a sign-out waits, this page has no session any more and is gone in a moment: what it still asks for is not sent (lib/api.ts). */
export const signOutWaits = (): boolean => waits;

/** Set by each open frame: hides it, tells the app, and ends once the app has answered or a second is over. */
export function onSignOut(leave: Leave): () => void {
  open.add(leave);
  return () => { open.delete(leave); };
}

/** Null when no such frame is open: then nothing waits. Until it ends nothing on the page can be pressed. */
export function leaveAddressApps(): Promise<unknown> | null {
  if (open.size === 0) return null;
  const page = document.body;
  waits = page.inert = true;
  return Promise.all([...open].map((leave) => leave())).finally(() => { waits = page.inert = false; });
}

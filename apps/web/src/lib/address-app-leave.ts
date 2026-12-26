// Signing out while an app at its own address is open: the app is told, and may forget its own session before its frame
// goes (components/address-app-shell.tsx). lib/auth-context.tsx waits for that, and only for that.

type Leave = () => Promise<void>;
const open = new Set<Leave>();

/** Set by each open frame: hides it, tells the app, and ends once the app has answered or a second is over. */
export function onSignOut(leave: Leave): () => void {
  open.add(leave);
  return () => { open.delete(leave); };
}

/** Null when no such frame is open: then nothing waits. */
export const leaveAddressApps = (): Promise<unknown> | null => (open.size > 0 ? Promise.all([...open].map((leave) => leave())) : null);

/** Where the server is, when it is not at the page's own address. */
const API_BASE = process.env.NEXT_PUBLIC_API_URL;

/** Whether a picture comes from this Deft, so that showing it asks no other site. */
export function isOwnPicture(src: string | null | undefined, page = typeof window === 'undefined' ? undefined : window.location?.origin): boolean {
  if (!src) return false;
  // The invented host stands for a page whose address is not known, as in a render on the server.
  const here = page && page !== 'null' ? page : 'https://deft.invalid';
  try {
    const { origin, protocol } = new URL(src, here);
    return (protocol === 'https:' || protocol === 'http:') && (origin === here || (Boolean(API_BASE) && origin === new URL(API_BASE!).origin));
  } catch {
    return false;
  }
}

/** What stands for a picture that is not shown. */
export const pictureWords = (alt: string | null | undefined) => (alt?.trim() ? `[Image] ${alt.trim()}` : '[Image]');

export async function readSignInResponse(res: Response, fallback: string) {
  const data = await res.json().catch((error: unknown) => {
    if (error instanceof SyntaxError) {
      throw new Error('Deft is temporarily unavailable. Try again in a moment.');
    }
    throw error;
  });
  if (!res.ok) throw new Error(data?.error || fallback);
  return data;
}

/** The sign-in was right, but the browser does not let this page store it. */
export const STORAGE_REFUSED = 'Your browser does not let Deft store your sign-in. Allow cookies and site data for this address, then sign in again.';

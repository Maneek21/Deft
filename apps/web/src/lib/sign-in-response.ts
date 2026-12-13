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

/**
 * Signs a mounted page in as a real sign-in does: the client and the browser's storage hold the same token, and it names
 * a person, a workspace and a session. A download is saved only for whoever is signed in when it comes.
 */
export const signIn = (page) => page.evaluate(() => {
  const token = `x.${btoa(JSON.stringify({ id: 'u-reader', org_id: 'o1', sid: 'session-1' }))}.x`;
  window.__deftAccessToken = token;
  localStorage.setItem('deft-access-token', token);
});

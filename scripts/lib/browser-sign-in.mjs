// Sign-in steps shared by the browser smoke and evidence scripts.
//
// /login is server-rendered: its form is in the page before React hydrates.
// Text filled into it then is in the fields but not in React's state, so a
// script that fills the form must first wait for hydration. Providers sets
// data-deft-browser-features on <html> in a mount effect, so the attribute
// is there only once React has hydrated.

export const HYDRATED = 'html[data-deft-browser-features]';

/** Waits until React has hydrated the page, so filled fields reach its state. */
export async function waitForHydration(page, timeout = 20_000) {
  await page.locator(HYDRATED).waitFor({ state: 'attached', timeout });
}

/**
 * What can be said about the sign-in form without reading what is in it:
 * whether it would submit, and which fields are empty. Never a field value.
 */
export async function signInFormFacts(page) {
  try {
    return await page.evaluate(() => {
      const form = document.getElementById('login-email')?.closest('form') ?? null;
      const inputs = form ? Array.from(form.querySelectorAll('input')) : [];
      return {
        path: window.location.pathname,
        hydrated: document.documentElement.hasAttribute('data-deft-browser-features'),
        form_found: form !== null,
        form_valid: form ? form.checkValidity() : null,
        empty_fields: inputs.filter((input) => input.value === '').map((input) => input.id || input.name || input.type),
      };
    });
  } catch (error) {
    return { unavailable: error instanceof Error ? error.name : 'Error' };
  }
}

/**
 * After a failed sign-in: a screenshot (a password field shows only dots)
 * and the form facts above, printed to the log. Never a field value.
 */
export async function reportSignInFailure(page, screenshotPath) {
  const facts = await signInFormFacts(page);
  let shot = null;
  if (screenshotPath) {
    try {
      await page.screenshot({ path: screenshotPath, fullPage: true });
      shot = screenshotPath;
    } catch {
      shot = null;
    }
  }
  console.error(`[sign-in] failed: ${JSON.stringify({ ...facts, screenshot: shot })}`);
  return facts;
}

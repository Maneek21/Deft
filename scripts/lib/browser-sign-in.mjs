// Sign-in steps shared by the browser smoke and evidence scripts.
//
// /login is server-rendered: its form is in the page before React hydrates.
// Text filled into it then is in the fields but not in React's state, so a
// script that fills the form must first wait for hydration. Providers sets
// data-deft-browser-features on <html> in a mount effect, so the attribute
// is there only once React has hydrated.
// The marker means the Providers shell hydrated; the sign-in page itself
// (under Suspense) keeps early input on its own mount (adopted email,
// uncontrolled password).

export const HYDRATED = 'html[data-deft-browser-features]';
/** The colour the failure screenshot paints over both sign-in fields. */
export const MASK_COLOR = '#FF00FF';
const FIELDS = ['#login-email', '#login-password'];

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
 * After a failed sign-in: a screenshot with both sign-in fields painted over
 * (by id, whatever their type), and the form facts above, printed to the log.
 * Never a field value.
 */
export async function reportSignInFailure(page, screenshotPath) {
  const facts = await signInFormFacts(page);
  let shot = null;
  if (screenshotPath) {
    try {
      await page.screenshot({
        path: screenshotPath,
        fullPage: true,
        mask: FIELDS.map((selector) => page.locator(selector)),
        maskColor: MASK_COLOR,
      });
      shot = screenshotPath;
    } catch {
      shot = null;
    }
  }
  console.error(`[sign-in] failed: ${JSON.stringify({ ...facts, screenshot: shot })}`);
  return facts;
}

/**
 * The error a script throws after a failed sign-in: the stage and the error's
 * name only. Never its message or call log, which can quote a filled value.
 */
export function signInError(stage, error) {
  const name = error instanceof Error ? error.name : 'Error';
  return new Error(`Sign-in failed at ${stage}: ${name}`);
}

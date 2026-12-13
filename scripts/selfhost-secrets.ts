import { resolveJwtSecrets } from '../apps/api/src/lib/jwt-secrets.js';

type SecretEnv = { JWT_SECRET?: string; JWT_REFRESH_SECRET?: string };

/**
 * Apply the API's production rules to the sign-in secrets. Never returns a
 * secret value. When `checkable` is false (the doctor is pointed at a remote
 * install and these variables belong to that install), unset secrets are a
 * warning instead of a failure.
 */
export function assessSignInSecrets(env: SecretEnv, checkable: boolean) {
  const name = 'Sign-in secrets';
  if (!checkable && !env.JWT_SECRET && !env.JWT_REFRESH_SECRET) {
    return { name, ok: true, warn: true,
      detail: 'JWT_SECRET and JWT_REFRESH_SECRET are not set here, so not checked. Run the doctor on the API host to check them.' };
  }
  try {
    resolveJwtSecrets(env.JWT_SECRET, env.JWT_REFRESH_SECRET, 'production');
    return { name, ok: true, detail: 'JWT_SECRET and JWT_REFRESH_SECRET are set, different, and long enough' };
  } catch (err) {
    return { name, ok: false, detail: err instanceof Error ? err.message : 'Sign-in secrets are not valid' };
  }
}

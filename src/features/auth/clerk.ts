import { m } from '@/i18n';

type ClerkErrorShape = {
  code?: unknown;
  errors?: Array<{ longMessage?: string }>;
  longMessage?: string;
};

/** Message shown for a failed Clerk call. Only a Clerk API response (it has
 * `errors`) carries copy written for users; runtime errors such as a dropped
 * connection hold developer text with URLs. Structural so the file does not
 * depend on @clerk/shared, and because clerk-js loads its own error classes. */
export function clerkMessage(error: unknown): string {
  if (!error || typeof error !== 'object') return m.auth_error_generic();
  const { code, errors, longMessage } = error as ClerkErrorShape;
  if (code === 'network_error') return m.error_network_body();
  if (code === 'clerk_offline') return m.error_offline_body();
  if (!Array.isArray(errors)) return m.auth_error_generic();
  return errors[0]?.longMessage || longMessage || m.auth_error_generic();
}

/** Sign-in page URL that returns to `returnTo` (a same-origin path) after auth. */
export function signInHref(
  returnTo = `${window.location.pathname}${window.location.search}`
) {
  const path =
    returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/';
  return `/sign-in?${new URLSearchParams({ redirect_url: path })}`;
}

/** Same-origin return path after auth, from the `redirect_url` query. A path
 * or an absolute URL reduces to path, search and hash on this origin, anything
 * else to `/`. */
export function redirectAfterAuth(): string {
  const raw = new URLSearchParams(window.location.search).get('redirect_url');
  if (!raw) return '/';
  let url: URL;
  try {
    url = new URL(raw, window.location.origin);
  } catch {
    return '/';
  }
  if (url.origin !== window.location.origin) return '/';
  return `${url.pathname}${url.search}${url.hash}`;
}

export const SSO_CALLBACK_PATH = '/sso-callback';

/** Absolute URLs for Clerk's SSO redirects; the target survives the round trip. */
export function ssoUrls(target: string) {
  const { origin } = window.location;
  return {
    redirectCallbackUrl: `${origin}${SSO_CALLBACK_PATH}?${new URLSearchParams({ redirect_url: target })}`,
    redirectUrl: `${origin}${target}`,
  };
}

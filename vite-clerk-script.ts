import type { Plugin } from 'vite';
import { CLERK_JS_VERSION } from './src/features/auth/clerkVersion';
import { clerkFrontendApi } from './vite-image-policy';

/**
 * The inline script that starts clerk-js with the document for a visitor
 * whose `__client_uat` cookies show a session (any of them not 0, as
 * clerkSession.ts reads them), so Clerk downloads beside the app's entry
 * instead of after it. Clerk's loader adopts a `script[data-clerk-js-script]`
 * already in the page. A signed-out visitor gets no tag: the sign-in form
 * draws without Clerk, whose bytes would only compete with the entry
 * (2026-12-03).
 *
 * A classic tag, without `crossorigin`: Chrome fetches it with credentials,
 * so Clerk's session calls (sent with credentials) reuse its connection
 * instead of opening a second one, ~0.5 s on a cold load from Japan
 * (bench/app-load, 2026-12-02). Errors thrown inside clerk-js then reach
 * Sentry's global handler as "Script error." without a stack.
 */
export function clerkScriptCode(src: string, publishableKey: string): string {
  return `for (const [, v] of document.cookie.matchAll(/(?:^|;\\s*)__client_uat(?:_[\\w-]+)?=([^;]*)/g))
  if (v !== '0') {
    const s = document.createElement('script');
    s.src = ${JSON.stringify(src)};
    s.async = true;
    s.dataset.clerkJsScript = '';
    s.dataset.clerkPublishableKey = ${JSON.stringify(publishableKey)};
    document.head.append(s);
    break;
  }`;
}

/** clerk-js's URL on the frontend API at the pinned version. */
export function clerkScriptUrl(publishableKey: string): string {
  return `https://${clerkFrontendApi(publishableKey)}/npm/@clerk/clerk-js@${CLERK_JS_VERSION}/dist/clerk.browser.js`;
}

/** Puts the early Clerk script first in the app page's head, when Clerk is
 * on. The SPA's script policy allows it by hash (vite-image-policy.ts). */
export function clerkScript(publishableKey: string | undefined): Plugin {
  return {
    name: 'clerk-script',
    transformIndexHtml: (_html, { path: page }) =>
      publishableKey && page === '/index.html'
        ? [
            {
              children: clerkScriptCode(
                clerkScriptUrl(publishableKey),
                publishableKey
              ),
              injectTo: 'head-prepend',
              tag: 'script',
            },
          ]
        : [],
  };
}

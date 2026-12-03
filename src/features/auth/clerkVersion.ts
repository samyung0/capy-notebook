/** The clerk-js build the app loads from Clerk's frontend API, named exactly:
 * the major tag (`@6`) answers every visit with a no-store redirect first
 * (2026-12-03). Bumped by hand; index.html's early tag (vite-clerk-script.ts)
 * and ClerkProvider read it. */
export const CLERK_JS_VERSION = '6.49.0';

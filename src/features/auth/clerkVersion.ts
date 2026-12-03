/** The clerk-js build the app loads from Clerk's frontend API, named exactly:
 * the major tag (`@6`) answers every visit with a no-store redirect first
 * (2026-12-03). Bumped by hand; index.html's early tag (vite-clerk-script.ts)
 * and ClerkProvider read it. */
export const CLERK_JS_VERSION = '6.49.0';
/** The @clerk/react the pin was chosen with: upgrading it fails
 * clerkScript.test.ts until the pin is looked at again. */
export const CLERK_JS_CHECKED_WITH = '6.13.1';

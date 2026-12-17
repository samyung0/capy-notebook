import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Plugin } from 'vite';
import { KLIPY_MEDIA_SOURCE } from './src/features/blocksuite/boardPictureData';
import { posthogApiHost, posthogScriptHost } from './src/lib/posthogHost';

type Env = Record<string, string | undefined>;

const TRAILING_SLASH = /\/+$/;
const KEY_END = /\$$/;
const CLERK_HOST = /^[a-z0-9.-]+$/i;
/** An inline script, as the site Worker finds them (workers/site/handler.ts). */
const INLINE_SCRIPT = /<script\b(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g;
const SCRIPT_SRC = /script-src [^;]*/;

/** What a deployed build's policy cannot leave out: its bucket and where it
 * reports. */
const DEPLOYED_NEEDS = ['B2_BUCKET', 'B2_ENDPOINT', 'VITE_SENTRY_DSN'];

/**
 * The hosts the app's pages draw images from, as a report-only `img-src`
 * policy: the app itself, `data:` and `blob:` URLs, the environment's bucket
 * (addressed as Go's presigner addresses it, `B2_FORCE_PATH_STYLE`), the
 * bank's asset base, Clerk avatars, YouTube posters and, with a KLIPY key, KLIPY's
 * GIF hosts. Any other image or CSS
 * `url()` a page loads is reported to the browser Sentry project's security
 * endpoint when `VITE_SENTRY_DSN` is set; a `uat` or `production` build
 * without it or its bucket fails. Enforcing it means sending the same value
 * as `Content-Security-Policy` once UAT reports stay empty.
 */
export function imagePolicy(env: Env): string {
  if (env.VITE_APP_ENV === 'uat' || env.VITE_APP_ENV === 'production') {
    const missing = DEPLOYED_NEEDS.filter((key) => !env[key]);
    if (missing.length)
      throw new Error(
        `The ${env.VITE_APP_ENV} image policy needs ${missing.join(', ')}.`
      );
  }
  return withReport(env, [imageSources(env)]);
}

/** The environment bucket's origin, as Go's presigner addresses it
 * (`B2_FORCE_PATH_STYLE`), or undefined without one. */
export function bucketOrigin(env: Env): string | undefined {
  if (!(env.B2_BUCKET && env.B2_ENDPOINT)) return;
  const endpoint = new URL(env.B2_ENDPOINT);
  return env.B2_FORCE_PATH_STYLE === 'true'
    ? endpoint.origin
    : `${endpoint.protocol}//${env.B2_BUCKET}.${endpoint.host}`;
}

function imageSources(env: Env): string {
  const sources = ["'self'", 'data:', 'blob:'];
  const bucket = bucketOrigin(env);
  // Path style shares its host with every bucket in the region, so the
  // source names this bucket's path.
  if (bucket)
    sources.push(
      env.B2_FORCE_PATH_STYLE === 'true'
        ? `${bucket}/${env.B2_BUCKET}/`
        : bucket
    );
  if (env.VITE_BANK_ASSETS_URL) {
    // A base under a path (a shared host) allows only that path.
    const bank = new URL(env.VITE_BANK_ASSETS_URL);
    const base = bank.pathname.replace(TRAILING_SLASH, '');
    sources.push(base ? `${bank.origin}${base}/` : bank.origin);
  }
  sources.push('https://img.clerk.com', 'https://i.ytimg.com');
  // The workspace canvas's GIFs show from KLIPY's media hosts (its terms).
  if (env.VITE_KLIPY_KEY) sources.push(KLIPY_MEDIA_SOURCE);
  return `img-src ${sources.join(' ')}`;
}

/**
 * Where the pages the site Worker renders run scripts from: the app itself and
 * this PostHog project's script assets (its remote config and lazy extensions).
 * The paths keep the rest of that host out. None of these pages loads Clerk (Epo
 * 2026-11-06, Q668).
 */
function scriptSources(env: Env): string[] {
  const sources = ["'self'"];
  if (env.VITE_POSTHOG_KEY) {
    const assets = posthogScriptHost(posthogApiHost(env.VITE_POSTHOG_HOST));
    // An empty host loads from the page's own origin, which 'self' covers.
    if (assets)
      sources.push(
        `${assets}/static/`,
        `${assets}/array/${env.VITE_POSTHOG_KEY}/config.js`
      );
  }
  return sources;
}

/** Clerk's frontend API host, named by the publishable key. */
export function clerkFrontendApi(clerkKey: string): string {
  // `pk_{test|live}_` and the base64 of `{frontend API host}$`.
  const host = Buffer.from(clerkKey.split('_')[2] ?? '', 'base64')
    .toString()
    .replace(KEY_END, '');
  if (!CLERK_HOST.test(host))
    throw new Error(
      'VITE_CLERK_PUBLISHABLE_KEY does not name a Clerk frontend API host.'
    );
  return host;
}

/** Clerk's packages on its frontend API; only the SPA loads them. */
function clerkScriptSources(env: Env): string[] {
  const clerkKey = env.VITE_CLERK_PUBLISHABLE_KEY;
  if (!clerkKey) return [];
  return [`https://${clerkFrontendApi(clerkKey)}/npm/@clerk/`];
}

/**
 * The policy the site Worker enforces on the share, summary and error pages
 * it renders, next to the report-only image policy: scripts only from
 * `scriptSources` and never inline or from an event-handler attribute (the
 * Worker adds the hash of each inline script its own template carries,
 * workers/site/handler.ts), workers also from `blob:` (only clerk-js's timers
 * were known to need it; kept for PostHog's lazy extensions, unchecked), frames only for interactive blocks and YouTube, forms posting only to the
 * app, framed only by the app, no plugins and no `<base>`. Styles stay open
 * to inline: the Worker inlines the page's CSS, and MathLive and Mermaid
 * write style attributes.
 */
export function pagePolicy(env: Env): string {
  const frames = [
    env.VITE_EMBED_ORIGIN,
    'https://www.youtube-nocookie.com',
  ].filter(Boolean);
  return withReport(env, [
    `script-src ${scriptSources(env).join(' ')}`,
    "script-src-attr 'none'",
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    `frame-src ${frames.join(' ')}`,
    "form-action 'self'",
    "frame-ancestors 'self'",
    "object-src 'none'",
    "base-uri 'none'",
  ]);
}

/**
 * The SPA's report-only policy: the image sources, and the share pages'
 * script sources plus what only the app loads (Clerk's packages and its
 * Turnstile on sign-up, Google's file picker) and WebAssembly (ManimGX's film
 * engine, src/features/films/engine.ts), so reports show what else the app
 * would need before its scripts are enforced.
 */
export function appPolicy(env: Env): string {
  return withReport(env, [
    imageSources(env),
    `script-src ${[
      ...scriptSources(env),
      ...clerkScriptSources(env),
      'https://challenges.cloudflare.com',
      'https://apis.google.com',
      "'wasm-unsafe-eval'",
    ].join(' ')}`,
    "script-src-attr 'none'",
    "worker-src 'self' blob:",
  ]);
}

/** `policy` with each inline script of `html` added to its `script-src` by
 * SHA-256: in the built index.html, the theme and boot-failure scripts that
 * run before the bundle, and the Office entry's starter and file list
 * (vite-office-prefetch.ts). */
function allowInlineScripts(policy: string, html: string): string {
  const hashes = [...html.matchAll(INLINE_SCRIPT)].map(
    ([, code]) =>
      ` 'sha256-${createHash('sha256').update(code).digest('base64')}'`
  );
  return policy.replace(SCRIPT_SRC, (directive) => directive + hashes.join(''));
}

/** `directives` reporting to the Sentry security endpoint, when there is one. */
function withReport(env: Env, directives: string[]): string {
  const report = sentrySecurityUrl(env.VITE_SENTRY_DSN, env.VITE_APP_ENV);
  return [...directives, ...(report ? [`report-uri ${report}`] : [])].join(
    '; '
  );
}

/** Sentry's CSP report endpoint for a DSN `https://{key}@{host}/{project}`. */
function sentrySecurityUrl(dsn?: string, environment?: string) {
  if (!dsn) return;
  const url = new URL(dsn);
  const slash = url.pathname.lastIndexOf('/');
  const report = new URL(
    `${url.pathname.slice(0, slash)}/api/${url.pathname.slice(slash + 1)}/security/`,
    url.origin
  );
  report.searchParams.set('sentry_key', url.username);
  if (environment) report.searchParams.set('sentry_environment', environment);
  return report.href;
}

/** The app's static files; of these, only worker scripts would apply a policy. */
const STATIC_PATHS = [
  '/assets/*',
  '/icons/*',
  '/mathlive/*',
  '/vendor/*',
  '/favicon.svg',
];

/**
 * Sends the policies with the app's pages. Workers Assets serves the SPA's
 * HTML with `dist/_headers`, which the client build extends with `appPolicy`,
 * report-only, plus the hashes of the built index.html's inline scripts. The
 * SPA answers any path, so the rule is `/*`; `STATIC_PATHS` detach it again,
 * since only documents and workers apply a policy and the header otherwise
 * adds its bytes to every chunk, stylesheet and font. Worker scripts under
 * /assets/ go without it (Epo 2026-10-17). The site Worker's pages read
 * `imagePolicy` (report-only) and `pagePolicy`
 * (enforced) from the share renderer bundle as `IMAGE_POLICY` and
 * `PAGE_POLICY` (src/share/server.tsx). A `uat` or `production` build without
 * its bucket or report endpoint fails here.
 */
export function policyHeaders(env: Env): Plugin {
  const image = imagePolicy(env);
  const page = pagePolicy(env);
  const app = appPolicy(env);
  let headersFile: string | undefined;
  return {
    config: () => ({
      define: {
        __CAPY_IMAGE_POLICY__: JSON.stringify(image),
        __CAPY_PAGE_POLICY__: JSON.stringify(page),
      },
    }),
    configResolved(config) {
      if (config.command === 'build' && !config.build.ssr)
        headersFile = path.resolve(
          config.root,
          config.build.outDir,
          '_headers'
        );
    },
    name: 'page-policies',
    // After Vite copied public/_headers and wrote index.html.
    writeBundle() {
      if (!headersFile) return;
      const html = readFileSync(
        path.join(path.dirname(headersFile), 'index.html'),
        'utf8'
      );
      const detached = STATIC_PATHS.map(
        (rule) => `${rule}\n  ! Content-Security-Policy-Report-Only\n`
      ).join('');
      appendFileSync(
        headersFile,
        `\n# Image and script sources, report-only (vite-image-policy.ts).\n/*\n  Content-Security-Policy-Report-Only: ${allowInlineScripts(app, html)}\n${detached}`
      );
    },
  };
}

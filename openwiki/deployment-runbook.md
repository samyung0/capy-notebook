# Deployment Runbook — manual actions

Everything that cannot be done from this repository. Each step says what breaks
if it is skipped, because several of them fail silently.

Order matters: DNS before Cloudflare rules, Cloudflare before origin lockdown,
origin lockdown before trusting `CF-Connecting-IP`.

Code-side configuration lives in `observability-metering.md` §9.

---

## 0. Release flow and branch policy

Use one protected, long-lived `main` branch. Do not create permanent `uat` and
`prod` branches. Environment branches look simple at first, but they turn
promotion into merging, allow fixes to land in one environment but not the
other, and make it harder to identify the code actually running. Release
branches are justified only when maintaining multiple supported versions; they
are not deployment environments.

This repository defines deployment as follows:

1. **Stage UAT:** push to `main` and let `CI` succeed, then manually dispatch
   **Deploy UAT** from `main` with a full SHA (blank takes the selected main
   revision). It deploys that SHA to the isolated UAT app host and Cloudflare
   Worker resources and calls the reusable **Deterministic UAT quality**
   workflow, which on a deploy only probes that the services answer. Nothing
   stages UAT on push.
2. **Push to production:** manually dispatch **Promote revision to production**
   from `main` with a full 40-character SHA. The workflow re-deploys that SHA
   to UAT and re-runs the deterministic UAT gate and the editor perf budgets;
   all must pass. Only then does it reach the protected `production` GitHub
   environment. Approving that environment is the release action.
3. **Code review and agent scans:** `$review-repository`, the Codex Security
   source scan, and the Strix UAT scan run only on a developer machine when a
   person starts them. Their commit statuses are evidence for the releaser;
   no workflow reads them. See `review-automation.md`.

Configure `main` branch protection to require `CI`. Configure the `uat`
environment without a reviewer so post-CI deployment can run unattended.
Configure `production` to allow only `main` and require a reviewer if the
repository's GitHub plan supports it. A solo maintainer must leave “prevent
self-review” off; otherwise nobody can approve. Manual workflow dispatch is the
fallback approval on plans that do not offer required reviewers for a private
repository.

The deployment pins the same source SHA in UAT and production and verifies
that SHA at the public SPA and gateway. The backend images are built once per
SHA by the reusable workflow's `images` job and pushed to private GHCR
packages tagged with the SHA (`capy-server`, `capy-collaboration`,
`capy-pipeline`); a production promotion finds UAT's tags, builds nothing and
runs the same images. Only the SPA and the Ops image are rebuilt per
environment, because they carry environment-specific public configuration.

The gateway (`server`) and the collaboration service always deploy together
from one revision, as the Compose stack does (collaboration waits for a healthy
`server`). Do not roll back or pin one without the other: their internal
routes change in step. A collaboration service ahead of its gateway can, for
example, misread the gateway's `epoch-reset` answer and keep a discarded room
refused until the gateway catches up.

The release that brings migration `0144` (one line per model) deploys the app,
the ingest host and Ops together, right after the migration (Epo 2026-11-04):
the migration drops `model_capacities.interactive_reserve`, which the previous
release's ingest workers and Ops registry still read, so they fail admissions
and the registry until they run the new release.

The release that brings migration `0153` (the grading slot) deploys the app, the
retrieval pipeline, the ingest host and Ops together, right after the migration:
the previous release's pipeline and ingest workers raise on the new slot, so calls
pinned to 1017's new version fail (ghost text, Make a quiz, page reads), a restart
of the old registry fails, and old Ops refuses the row. Deploying UAT and then
ingest at the same commit leaves those failures for the minutes between the two.

The release that brings migration `0220` (Make a quiz on DeepSeek V4.1 Flash 1214,
Epo 2026-12-15) deploys the app, the retrieval pipeline, the ingest host and Ops
together, right after the migration: the previous release's catalog does not allow
the 1214 slug, so its pipeline refuses Make a quiz and its registry may refuse the
new row until it runs the new release. The migration copies the environment's 1017
capacity row to 1214 (production 84, UAT 16); an environment with no 1017 row gets
none, so set 1214's in Ops before Make a quiz runs there.

The release that brings migrations `0221` and `0222` (chat's default on Muse
Ember 1.1, `openrouter` / `meta/muse-ember-1.1`, at mid, and no per-user chat
model or thinking; Epo 2026-12-15) deploys the app, the retrieval pipeline and Ops
together, right after the migrations, and re-applies `deploy/ops-roles.sql`
([§8](#8-database) step 3, `pnpm uat:ops-roles` on UAT): the previous release's catalog does not allow the slug or certify it
for chat, and its gateway and Ops read and write the users chat columns `0222`
drops, so chats and Ops registry saves fail until the new release runs. `0221`
sets Ember's capacity row to 64 in flight (Epo 2026-12-15) where the environment
has none. It runs on the platform `OPENROUTER_API_KEY`, routed to Meta alone.
`0222` also leaves direct DeepSeek to web search alone (Epo 2026-12-15): where
ghost text, captions or ingest still default elsewhere (a database built from
migrations), it moves ghost text and captions to OpenRouter's DeepSeek V4.1
Flash 1017 at instant and ingest to a DeepSeek V4 Flash 0731 row at UAT's
prices (42 / 12 / 1056) and capacity (32). UAT already runs both, so there it
changes nothing; set 1017's capacity in Ops (`deploy/model-capacities.sql`, 84 in
production) before ghost text runs.

The release that brings MCP's `asset:` note images (Epo 2026-12-02,
`openwiki/mcp.md` Pipeline writes) changes the agent markdown converter in the
collaboration service (then a bundle of `src/features/notes/markdownConvert.ts`
in its image, since 2026-12-11 its Rust port,
`collaboration-rs/crates/notes/src/markdown.rs`): deploy the gateway first and
rebuild the collaboration service in the same release. A
gateway ahead of the converter takes an MCP `![x](asset:<id>)` back as a link
paragraph, so the edit succeeds with no image; a converter ahead of the
gateway hands a chat write's `asset:` image to an older gateway as an image
whose `assetId` is `asset:<id>`, which it stores (`validateMedia` only checks
that it is set), leaving a broken image in the note.

Where the two must be split (a manual rollout, a partial rollback), the
gateway goes first or with the collaboration service, never after it. A text
checkpoint now carries `preview` (2026-10-13, `thumbnails.md`): a gateway
older than that refuses the field with a 422 (`SourceCheckpoint` allows no
other properties), the collaboration service reads a 422 as a permanent
refusal, and every open text room resets and sends its editors to recovery
until the gateway is updated. The other order is safe: an older
collaboration service sends no `preview`, which a newer gateway does not
require.

**Client protocol bumps** (Epo 2026-10-16; when to bump:
[plate-editor "When to bump"](frontend/plate-editor.md#when-to-bump)). A
deploy that raises `CLIENT_PROTOCOL` and a family's minimum starts refusing
that family's open editors (`collaboration-outdated`) the moment the new
collaboration server starts, while the new SPA is only served once the site
job finishes, about 2 to 3 minutes later. In that window a refused editor's
Reload says the update is still being published; its edits stay on the
device. So:

- the deploy request names the bump ("client protocol: material 3 → 4"), so
  the deployer knows that family's stale editors pause for those minutes;
- a site job that fails after a bumping backend deploy leaves that family's
  stale editors blocked until it succeeds: re-run it promptly (its build
  artifact lives one day);
- a rollback to an older SHA lowers the server's own protocol: newer tabs are
  refused as above it and reload into the older SPA once it is served.

The SPA build writes its revision to `dist/release.txt`, served `no-store`
(`public/_headers`). An open tab reads it when it regains focus, at most
once a minute, and a tab whose build differs loads the new SPA at its next
page change ([plate-editor "Client protocol and the release
nudge"](frontend/plate-editor.md#client-protocol-and-the-release-nudge)).
Nothing in the deploy passes it: it ships with the assets, so a tab sees the
new release once the site job has published them.

---

## 1. DNS & hostnames

One Cloudflare Worker serves the static SPA and live `/w/{workspaceId}` summaries. The Go gateway, the Rust collaboration server, the Python
retrieval service, the ingest worker, and the operator dashboard are separate
processes. The table gives intended production hostnames; production services
still need provisioning. Cloudflare Access protects the
operator hostname before traffic reaches its origin.

| Hostname           | Serves                                             | Public DNS | Proxied              |
| ------------------ | -------------------------------------------------- | ---------- | -------------------- |
| `app.capynotebook.com`     | SPA and workspace SSR (Cloudflare Worker)                    | yes        | yes                  |
| `office.capynotebook.com`  | isolated Office file runtime                       | yes        | yes                  |
| `capynotebook.com`         | future separate static public site                | yes        | yes                  |
| `www.capynotebook.com`     | future redirect to apex                                   | yes        | yes                  |
| `api.capynotebook.com`     | Go gateway (`server`, :8080)                       | yes        | yes                  |
| `collab.capynotebook.com`  | capy-sync WebSocket (`collaboration`, :1234)       | yes        | yes                  |
| `mcp.capynotebook.com`     | Go gateway's MCP endpoint (`server`, :8080, host-gated, §2.5) | yes | yes            |
| `ops.capynotebook.com` | Go ops API + static dashboard (`ops`, :8082)       | yes        | yes, Access required |
| retrieval :8001    | Python chat/generate                               | **no**     | —                    |
| ingest host        | parser + ingest worker + embed                     | **no**     | —                    |
| Postgres / Redis   | —                                                  | **no**     | —                    |

The browser talks to the gateway at same-origin `/api` (`src/api/client.ts`
hard-codes `API_BASE = '/api'`; `VITE_API_URL` is only the Vite **dev** proxy).
So the site hostname must route `/api/*` to the Go process, **and**
`api.capynotebook.com` must still exist as its own hostname for Clerk/Stripe webhooks
(`POST /webhooks/clerk`, `POST /webhooks/stripe`). Retrieval is reached only
from the gateway over the docker network (`PIPELINE_URL=http://retrieval:8001`).

If the domain is **already** on Cloudflare, skip nameserver migration.

1. **Site.** Deploy `wrangler.jsonc` with `--env uat` or `--env production`.
   Every wrangler file sets `workers_dev: false` and `preview_urls: false` at
   its top level and in each environment, so even a deploy without `--env`
   publishes no `workers.dev` or preview URL (developer decision 14b).
   The Worker serves `dist/`, renders `/w/{workspaceId}` from the live Go summary
   endpoint. The UAT zone routes `/api/*` directly through the tunnel as described
   in §1.0.1; production must provision the same tunnel and scriptless route
   before its first deployment. `APP_ORIGIN`
   is the canonical browser origin. CI supplies both from the GitHub deployment
   URLs. `SHARE_LINK_SECRET` (manifest secret, targets `app` and `workflow`,
   at least 32 characters, `openssl rand -hex 32`) signs `/w/` links in Go and
   verifies them in the Worker; CI renders the same GitHub secret into the app
   host's env file and passes it to `wrangler deploy --secrets-file`, and `wrangler.jsonc` lists it under
   `secrets.required`. Changing it invalidates every shared link, including
   quiz and flashcard links.
   `ALIBABA_MODELSTUDIO_KEY` (secret) and `ALIBABA_MODELSTUDIO_URL`
   (variable) also reach the app target for chat voice input, which the API
   calls itself (the same Singapore workspace and key as uploaded audio,
   below); without both, voice input answers 503 `voice_unavailable`, and
   with only one, or a URL not ending in `/compatible-mode/v1`, the API
   refuses to start. Both app environments use exact Worker Routes in `wrangler.jsonc`,
   with DNS pointing at their tunnel. Do not attach either app as a Worker
   Custom Domain; that would replace the tunnel destination. The apex and
   `www` remain reserved for the future public site, whose implementation is
   deferred. Help and credits stay in the app until public pages exist.
   The app host serves the backend, not the site. Rendered summaries are
   `public, s-maxage=300, max-age=0, must-revalidate`, and so are the
   `/share/*` pages and `/p/*` images. Workers Cache (`cache.enabled` in
   `wrangler.jsonc`) holds them for five minutes in front of the Worker,
   keyed by path, query string and Worker version (each deploy starts cold),
   never by cookies or headers, so a render must not read the request; hits
   carry `CF-Cache-Status: HIT` and `Age`. Zone cache rules do not apply to it.
   Its two tiers are built in (a lower tier in the visitor's data center, an
   upper tier every lower tier asks on a miss), so the zone's Tiered Cache
   topology does not govern it; the host is not part of the key, so both UAT
   app hosts share entries; a hit is served before the Worker's placement
   region applies. With Workers Cache on, every request to the Worker is
   billed at the Workers request rate, its static files included, while hits
   and static files use no CPU time (Cloudflare's Workers Cache pricing).
   A query string makes its own entry, so each new one renders once. Failure
   pages stay `no-store`. UAT routes `/robots.txt` through the Worker to disallow all crawling.
   Production serves `public/robots.txt`, which excludes only `/api/` and advertises
   `https://app.capynotebook.com/sitemap.xml`. The Worker serves the sitemap from
   `/api/public/sitemap.xml` with the same five-minute cache as share pages,
   a missing page's 404 included. Each read signs the visitor's address, so the
   gateway's anonymous limit counts each crawler on its own.
   The index links to numbered pages of up to 10,000 signed URLs for public
   workspaces and standalone notes, quizzes and sets. Both hosts check the
   configured production app origin. Switching to link-only removes the listing
   after cache expiry but keeps existing links usable. Only public shares on
   `https://app.capynotebook.com` opt into indexing. UAT and link-only shares carry
   `noindex, nofollow` in the HTML and response headers. The
   `/p/*` routes serve signed-out shared quizzes', flashcards' and notes'
   images under the same signature check. The Worker inlines only the CSS
   rules a page's HTML uses (`workers/site/usedCss.ts`) and preloads the full
   stylesheets, which the page applies before it hydrates. A shared page's check skips
   the Worker and posts to `/api/public/quizzes/{token}/grade` directly, since
   Worker subrequests reach the API without the visitor's IP. There is no
   KV/R2 cache. Only the `run_worker_first` paths reach the Worker; every other
   request, SPA fallbacks included, is served by the asset layer without an
   invocation. `public/_headers` marks the avatar/workspace `/icons/*`
   `max-age=31536000, immutable` (stable artwork, kept names) and
   `/release.txt` `no-store` (open tabs compare it with their own release, so
   no cache may answer it, and as a real file it never gets the SPA
   fallback) and the content-hashed `/assets/*` bundles
   `max-age=31536000, immutable` (Vite renames a changed file and never
   reuses a name); everything else keeps the Workers Assets default of
   `public, max-age=0, must-revalidate` with an `ETag`. Every app host's
   `/assets/*` is the route of a separate assets Worker
   (`wrangler.assets.jsonc`; the route is more specific than the app Worker's
   `/*`, so it wins). Its static files are the build's `dist/assets` with
   `dist/_headers`, and its script (`workers/site/assets.ts`) runs only when
   no file matches: an empty 404 with `no-store`. The SPA fallback therefore
   never answers a chunk's URL, which it did during deploys while the app
   Worker served `/assets/*`, and which a year-long header would have pinned.
   The deploy stages `dist/assets` and `dist/_headers` and publishes this
   Worker right before the app Worker, so a new `index.html` never names a
   chunk the edge cannot serve. In the minute between the two, a fresh load
   gets the old `index.html`, whose entry chunk 404s: `index.html`'s own boot
   script then replaces the loading spinner with the reload message
   ([error-handling](frontend/error-handling.md#boundary-tiers)), and an open
   tab that lazy-loads an old chunk shows the app's. A reload once the app
   Worker is live loads the new release. The deploy checks the app Worker's
   secrets before publishing either Worker, and when the app Worker step
   fails after the assets Worker went live, it rolls the assets Worker back
   to its previous deployment (`wrangler rollback --config
   wrangler.assets.jsonc --env <env>`): the old `index.html`, still served,
   names chunks only that deployment has. It first reads the app host's
   `/release.txt` up to 3 times over about 30 s
   (`scripts/deploy/assets-rollback-check.sh`; a failed request, an error
   status or a body that is no revision is no read) and rolls back only when
   a read succeeded and every successful read shows the old revision. When a
   read shows the new revision (the app Worker step failed after its new
   version went live, in a later part such as its routes), the new
   `index.html` needs the new assets, and when no read succeeds the step
   cannot tell: either way it leaves both Workers and fails for the manual
   rollback. An assets Worker step that
   fails after its version went live gets no automatic action either (Epo
   2026-10-17). Roll back by hand the same way,
   both Workers back to back (`capy-notebook-<env>` and
   `capy-notebook-assets-<env>`, in the dashboard or with `wrangler
   rollback`), never one alone; redeploying a previous SHA moves both.
   `scripts/deploy/verify-release.sh` checks the
   404 `no-store` after every deploy. The assets Worker has no Workers Cache
   block, so its static hits stay free requests. The app Worker keeps
   `dist/assets` as well: share pages read their stylesheets through its
   `ASSETS` binding. The first deploy creates the routes with the same token
   and zone permissions the app Worker's routes use. On that first deploy
   the assets Worker has no earlier version, so the automatic rollback fails
   ("Could not find stable Worker Version to rollback to"): if the app Worker
   step failed there, rerun the site job, or remove the assets Worker's
   routes so the app Worker, still on the old release, serves `/assets/*`
   again.
   The Office viewer/editor needs its own cookie-less hostname in production,
   such as `office.capynotebook.com`. Serve only the built
   `office-runtime.html` and its `/assets/*` there (404 other routes), set
   `VITE_OFFICE_RUNTIME_ORIGIN=https://office.capynotebook.com` when building the SPA,
   and set `OFFICE_ALLOWED_PARENT_ORIGINS` to the exact comma-separated HTTPS
   parent origins in GitHub. `workers/office` stages the runtime HTML and assets
   from the same build as the SPA, replaces inherited headers, and publishes
   before the SPA. UAT uses `uat-office.capynotebook.com` and allows
   `https://uat.capynotebook.com,https://local.uat.capynotebook.com`.
   Production uses the `office.capynotebook.com` custom domain configured in
   `wrangler.office.jsonc` and permits only `https://app.capynotebook.com`. The Worker
   handles runtime HTML with `no-store`, supplies the matching `frame-ancestors`
   policy, allows embedded blob fonts, and rejects other routes. Existing
   `/assets/*` bundles bypass the Worker and use
   `public, max-age=31536000, immutable`; staging copies the dedicated
   `workers/office/_headers` policy, including `nosniff`, `no-referrer`, noindex,
   and a CSP that prevents framing asset URLs. The exceptions are the WASM
   modules and the uncompressed fonts (`.wasm`, `.ttf`): staging
   (`workers/office/stage.mjs`) compresses each once with brotli at quality
   11 into `<name>.br` and removes the original, and `run_worker_first`
   sends `/assets/*.wasm` and `*.ttf` to the Worker, which serves
   the `.br` file whole with `Content-Encoding: br` (`encodeBody: "manual"`,
   so the runtime does not compress it again), its real type
   (`application/wasm`, `font/ttf`), the same year-long immutable
   caching and the Worker's security headers. It reads the `.br` file by GET
   with no validators or range whatever the request asks, so a conditional
   or HEAD request on a cache miss still gets the full `200` (the runtime
   drops a HEAD's body; Workers Cache converts a HEAD on a cold cache to a
   GET and stores the full file, per Cloudflare's Workers Cache "Cache keys"
   and "Limitations" pages),
   never a `304` or an empty body that the cache could keep for a year; the
   cache answers conditional requests from its stored copy. The static layer would
   recompress them on the fly at about quality 4: quality 11 is 20-25%
   smaller for WASM and 12-18% for fonts (the CJK faces 16-18%; a 2026-09
   build's 55 files: 19.0 MB → 15.1 MB), and costs about a minute of the
   deploy's site job.
   WOFF/WOFF2 are compressed inside and stay static files. A client that
   does not accept brotli gets the bytes decoded by Cloudflare's edge, which
   on a Workers Cache hit decodes the stored copy without running the Worker
   (Cloudflare's Workers `fetch` documentation; local workerd answers an
   `Accept-Encoding: identity` request with the plain WASM; the UAT checklist
   checks it on a hit). Only these
   requests and the runtime HTML run the Worker, and Workers Cache
   (`cache.enabled` in `wrangler.office.jsonc`, every environment) keeps the
   brotli files for a year in its tiers, so a hit skips the Worker
   (`CF-Cache-Status: HIT`) and each deploy fills it once per file (its key
   includes the Worker version); the runtime HTML and every refusal are
   `no-store` and bypass it. With it on, every Office-host request, the
   static scripts included, is billed at the Workers request rate, with no
   CPU time for hits and static files. Missing assets still
   reach the Worker's rejection checks, and a missing `.br` file is a 404
   `no-store`; the static layer rejects unsupported methods on existing
   assets with 405. Do not proxy `/api`, issue authentication cookies, or set
   parent-domain cookies on this hostname. The Office host transfers protected
   bytes by exact-origin `postMessage`; it does not need CORS access to the API.
2. **API + collab.** Docker Compose behind a Cloudflare Tunnel (§1.1); §1.2
   public A records is the alternative. Retrieval, worker, Postgres, and Redis
   stay off public DNS in every option.
   The collaboration Docker build reads Binaryen's version and archive checksum
   from the pinned BetterOffice checkout's `.github/actions/wasm-toolchain/action.yml`,
   also used by frontend CI. Update the BetterOffice commit pin to update that
   optimizer configuration. The current checksum covers Linux x86_64, which is
   what the deploy's `images` job builds (`linux/amd64`).
3. **Same-origin API.** Deployed app hosts bypass the Worker for `/api/*`
   using §1.0.1. The retained fallback forwards `/api/*` only to its explicit
   `API_ORIGIN` and streams request/response bodies. It passes Go's file redirects
   back to the browser without following them with credentials. `/webhooks/*`
   stays on the API hostname. Do not attach the cookie-less Office hostname to
   this Worker; it must expose only Office assets as described above.

4. **Always Use HTTPS** and **HSTS** (start with a short max-age). SSL/TLS mode
   depends on how the origin is reached — see the option you picked.

> **Both the SPA and the API must be proxied.** Proxying only the SPA leaves
> `api.capynotebook.com` publicly resolvable, which is where the WAF, the edge rate
> limiting rule (§2) and the origin's anonymity actually matter.

### 1.0.1 UAT API routing without Workers

The browser uses `https://uat.capynotebook.com/api/*`; the edge sends these
requests directly to `capy-uat` and its tunnel to Go. Static assets and workspace
summary renders keep using the existing `capy-notebook-uat` deployment.

| Setting | UAT value |
| --- | --- |
| Proxied `uat` CNAME | `3abcfdb8-68f3-4b11-b475-7b0379a1affe.cfargotunnel.com` |
| Worker Route | `uat.capynotebook.com/*` → `capy-notebook-uat` |
| More-specific zone route | `uat.capynotebook.com/api/*` → **None**, no script |
| More-specific Worker Route | `uat.capynotebook.com/assets/*` → `capy-notebook-assets-uat` (from `wrangler.assets.jsonc`) |
| Tunnel ingress | Host `uat.capynotebook.com`, path `^/api/`, service `http://127.0.0.1:8080` |

The ingress goes straight to the gateway's loopback port; Go reads the Host
header only to tell the MCP hosts apart (§2.5), so no `httpHostHeader`
override is needed, and none may name an MCP host. Keep this ingress
before the tunnel's final `http_status:404` entry and preserve every other
ingress. There is no public VM port. Keep `uat-api.capynotebook.com` for local
Vite, server-rendered summary fetches, and Clerk/Stripe webhooks.

The scriptless zone route is managed in Cloudflare's **Workers Routes**, outside
Wrangler: Wrangler's `routes` list assigns every entry to its Worker and cannot
declare a no-script exclusion. Its deploy updates routes belonging to the site
Worker and leaves the scriptless route in place. Keep `/api/*` in the Worker's
`run_worker_first` list for the existing proxy handler; the zone exclusion
bypasses that asset/script routing altogether. Removing it from that list alone
would serve the SPA fallback, not the API.

Two zone rules preserve the API behavior previously supplied by the Worker.
Both are in `deploy/cloudflare/rules.json` (§2), and during the hostname
transition both match the old and new UAT hosts as well as the production
app host:

```text
http.host in {"app.capynotebook.com" "uat.capynotebook.com"} and starts_with(http.request.uri.path, "/api/")
```

- **Cache Rule** `capy_app_api_bypass_cache`: bypass cache (`cache: false`).
- **Response Header Transform Rule** `capy_app_api_no_store_nosniff`: set
  `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.

Save the current DNS, Worker routes, tunnel configuration and these rules
before editing. Add the new host's ingress and extend the zone rules, then add
its proxied CNAME, site Worker Route and scriptless API route. Preserve the old
host's equivalent entries during §1.0.2. On the canonical host only, removing
the scriptless route restores the Worker's existing API proxy. The fallback
checks the request against `APP_ORIGIN`, so it cannot serve the old host once
that binding points at the new app.

Verify the SPA and a static asset, workspace summary HTML,
anonymous API 401, authenticated API JSON, and an authenticated SSE connection
through at least one heartbeat. Check API `no-store`/`nosniff` headers and cache
bypass. Tail the site Worker with uniquely marked requests: a summary render
must appear, and requests to `/api/*` must not. Read back both Worker routes and
the tunnel configuration. Local `pnpm dev:uat` still sends `/api` directly to
`uat-api`; its HTTPS hostname, Clerk instance, and summary renderer are unchanged.

Verified on the old `uat.capynotebook.com` host on 2026-09-10: authenticated `/api/me` returned 200 through the UAT site,
direct API hostname, and local Vite. Notification SSE delivered its connection
frame and 25-second heartbeat through both the site and Vite. Marked summary
requests appeared in the site Worker tail; marked API requests did not. The
private summary fixture returned HTML 404 and its legacy link redirected with
301; the SPA and a built asset returned 200. `wrangler triggers deploy --env uat`
preserved the scriptless route. This check used local Vite directly; local Caddy
and a browser sign-in were not started.

### 1.0.2 App hostname transition

The approved UAT app is `https://uat.capynotebook.com` (Q291, 2026-10-24). It
is the UAT Clerk instance's primary domain and one level under the zone, so
Universal SSL covers it. It replaces `app.uat.capynotebook.com`, which needed
the advanced `*.uat` certificate (and had itself replaced `uat` in 2026-09).
A sibling host such as `uat-app` does not work: Clerk accepts application URLs
only on its primary domain and that domain's subdomains. Production is prepared
for `https://app.capynotebook.com`, with `capynotebook.com` and `www` reserved for
a separate public deployment. Astro with fully static output is the preliminary
choice; building that site is deferred. See the [landing-site handoff](landing-site-handoff.md).
Keep `/support`, `/help-and-legal`, credits, and existing auth links in the app
until real public destinations and approved documents exist. `/w/{workspaceId}`
stays on the app Worker.

1. Save the current public environment values, Clerk application/return URLs,
   DNS, routes, tunnel ingress and edge rules for rollback. Finish existing UAT
   journey cleanup before changing targets; saved run manifests bind to their
   original app URL and must not be rewritten to bypass cleanup checks.
2. Universal SSL covers `uat`; no UAT host needs an advanced certificate.
   Add the new DNS, ingress, Worker route, scriptless API exclusion and edge
   rules from §1.0.1 while retaining the old hosts. Exclude every UAT app
   host from search indexing at the edge; production's public summaries retain
   their existing visibility rules.
3. Before sending users to the new app, add its origin to CORS, collaboration
   and Office parents. During overlap, configure the following values in the
   ignored `deploy/.env.uat` and sync the approved GitHub `uat` variables through
   §12.7. Preserve all unrelated entries and credentials.

   | Setting | Transition value |
   | --- | --- |
   | `APP_URL`, `DEPLOYMENT_APP_URL`, `UAT_APP_URL` | `https://uat.capynotebook.com` |
   | `UAT_ALLOWED_HOSTS` | `uat.capynotebook.com,uat-api.capynotebook.com,uat-collab.capynotebook.com,uat-ops.capynotebook.com` |
   | `CORS_ALLOWED_ORIGINS` | `https://uat.capynotebook.com` |
   | `COLLABORATION_ALLOWED_ORIGINS`, `OFFICE_ALLOWED_PARENT_ORIGINS` | `https://uat.capynotebook.com,https://local.uat.capynotebook.com` |

   `VITE_APP_URL` and Worker `APP_ORIGIN` derive from `DEPLOYMENT_APP_URL`; rebuild
   rather than editing generated assets. UAT B2's checked-in CORS file
   lists every app origin during overlap; apply it after changing them.
   Production B2, CORS, collaboration and Office parents use only the production
   app origin. The future public site has no app API or blob permissions.
4. Keep UAT Clerk's primary domain, FAPI, account portal, keys and issuer. Update
   its application home and return destinations to the new app. Preserve custom
   `/sign-in`, `/sign-up`, `/forgot-password` and `/sso-callback` paths; if Clerk's
   optional subdomain allowlist is enabled, include the app and existing local
   origin. Google and Microsoft sign-in callbacks remain on
   `https://clerk.uat.capynotebook.com/v1/oauth_callback`; retain the existing
   development callbacks too. The separate OneDrive FilePicker SPA registration
   needs `https://uat.capynotebook.com/msal-redirect.html` before UAT cutover
   and the production app equivalent before launch, keeping old entries during
   overlap. Add `local.uat` separately if local OneDrive use is wanted.
5. Deploy backend/collaboration configuration and rebuild the SPA and Office
   from one reviewed revision. API, collaboration, Office and local-development hostnames
   remain unchanged. `APP_URL` changes new invitation/email links and Stripe
   Checkout/portal returns; existing issued links retain their original URLs.
   Clerk/Stripe webhooks remain on `uat-api`, and product mail still sends from `uat`.
   This hostname change requires no database or ingest migration.
6. Run the [activation checks](uat-activation-checklist.md#app-hostname-cutover).
   Keep old browser pages accessible until pending source drafts reach Saved or
   are exported. IndexedDB is origin-specific; a redirect cannot move browser
   drafts, language or theme preferences. Do not clear the old host's storage.
7. Once old browser-only work is recovered and the new host passes checks,
   temporarily redirect old page navigations to the new app with path and query
   preserved. Exclude `/api` and `/api/*` from the redirect so old tabs and email
   unsubscribe GET/POST requests keep using the original backend route. Check
   bookmarks containing `redirect_url`: relative destinations survive, while an
   absolute old-host value is rejected by the app's same-origin auth guard and
   returns to `/`. Resolve those destinations before making redirects permanent.
   Keep old API DNS, ingress and scriptless routing until old tabs/links no longer
   need them. Remove the temporary old app origins only when that support ends.

As of 2026-09-14, the app migration is deployed and the user confirmed there are
no files or browser-only drafts to recover. Cloudflare ruleset
`243013591162487eaa11f79f78c9a07f`, rule `650c35e45f5448ebade28397169e6c01`
(`capy_uat_app_temporary_redirect`), temporarily redirects old-host GET/HEAD
requests with HTTP 302 and preserves path/query. `/api` and `/api/*` are
excluded; the old API routing and overlap origins remain. Disable this one rule
to restore old-host page access without removing the API routes.

The Q291 move (Epo, Q304–Q306, Q336) finished on 2026-10-25: the 2026-09
redirect above was removed so `uat` serves the app again, a full uat-quality
passed there, and `app.uat` was then retired without waiting out its 7-day 302
(Epo: no one used it). Its DNS, routes, ingress, rules entries and origins are
gone, `dev-sam.uat` is deleted, and the advanced `*.uat` certificate is
cancelled. `inbox.uat` (MX only) and `local.uat` (no public DNS) stay; neither
needs it.

Rollback restores the saved canonical app values, Clerk return paths and page
routing together, then rebuilds/redeploys so generated origins agree. DNS alone
cannot restore billing/email URLs, summaries, iframe policies or the Worker's
API-origin check. Keep both origins and API routes available during rollback.

Production route names in `wrangler.jsonc`, `wrangler.office.jsonc` and the env
example are preparation only. Provision its backend/tunnel, DNS, scriptless
`app.capynotebook.com/api/*` route, API edge rules, bucket, identity/provider
settings and GitHub environment before first deployment. The public site remains
a separate future deployment; no app wildcard route may capture its apex or `www`.

### 1.1 Docker Compose and Cloudflare Tunnel

Each app host runs two Compose projects from images CI built: `capy`
(`deploy/docker-compose.prod.yml`: `db`, `capy-redis`, `migrate`, `server`,
`collaboration`, `retrieval`) and `capy-ops` (`deploy/docker-compose.ops.yml`,
below). Nothing builds on a host and there is no dashboard (Epo 2026-10-23;
Coolify was removed). `cloudflared` runs as a systemd service, connects out to
Cloudflare and reaches the stack on loopback ports; nothing listens publicly
except SSH (22) and WireGuard (51820/udp). The prod file runs `/migrate` once
per deploy and starts the API with `MIGRATE=false`.

#### How a deploy runs

1. **Deploy UAT** or a promotion calls `deploy-environment.yml`. Its `build`
   job builds the SPA; in parallel, its `images` job builds `capy-server`,
   `capy-collaboration` and `capy-pipeline` for `linux/amd64`, labelled
   `org.opencontainers.image.revision=<sha>` and
   `org.capynotebook.compose.sha256=<SHA-256 of deploy/docker-compose.prod.yml
   at the SHA>`, and pushes them to private GHCR packages tagged with the
   full SHA. A tag that already exists is not rebuilt, so a promotion or a
   rollback to an earlier SHA builds nothing. Each image's digest (the one
   pushed, or the one the existing tag names) is recorded as
   `CAPY_*_IMAGE=ghcr.io/samyung0/<image>@sha256:<digest>`. The only layer
   cache is a GHCR registry cache (`:buildcache`, `mode=max`) that only
   deploy jobs write; CI's Actions cache scopes are never read, since jobs
   running third-party install and build code also write them (Epo
   2026-10-23).
2. The `deploy` job (permissions `contents: read, packages: read`) renders
   `app.env` with `config.py render` and runs
   `scripts/deploy/app-host-release.sh` in two steps, each holding only its
   own secrets. `configure` installs a pinned `cloudflared` (checked against
   its SHA-256) and writes the deploy key, the pinned host key
   (`APP_HOST_KNOWN_HOSTS`) and an SSH config whose `ProxyCommand` is
   `cloudflared access ssh`. `deploy app` sends a tar of exactly three files on
   stdin, `compose.yml` (the compose file at the deploy SHA), `stack.env`
   (`app.env` plus the recorded `CAPY_*_IMAGE` digests) and `ghcr-token` (the
   actor and the job's own token), to the host's forced command
   `deploy app <sha>`, through the Access service token in
   `TUNNEL_SERVICE_TOKEN_ID`/`_SECRET`. No secret is in an argument, a log or
   an image. A promotion hands production the digests its UAT run deployed,
   and production refuses to deploy without them, so it runs exactly what UAT
   ran even if a tag has moved since.
3. On the host, `capy-app-deploy` (`scripts/deploy/app-host-deploy.sh`, run as
   root through sudo) accepts only `deploy app|ops <full lowercase SHA>` and an
   upload of at most 1 MiB holding exactly those three regular files (no
   links). `stack.env` must hold only literal `KEY='value'` lines whose
   value has no single quote and does not end in a backslash (otherwise
   Compose reads a second assignment out of the line, or runs the value on
   into the next one; review R1, so `config.py` refuses such values rather
   than escaping them), set no `COMPOSE_*` or `DOCKER_*` variable, carry this
   SHA's `RELEASE_SHA` and name each app image as its GHCR repository at a
   digest. Before any Compose
   call it logs in to GHCR with a throwaway `DOCKER_CONFIG` under `/run`,
   pulls the anchor image by a name built from the SHA alone
   (`capy-server:<sha>`, or `capy-ops:<sha>-<environment>` for Ops), and
   refuses a `compose.yml` whose SHA-256 is not the anchor's compose label,
   and a `CAPY_SERVER_IMAGE` (`CAPY_OPS_IMAGE`) digest the anchor tag does not
   name. It then checks the Compose configuration without printing it,
   requires Compose's resolved images (`config --images`) to be exactly the
   verified digests plus the digest-pinned images `compose.yml` names
   (Postgres, Redis), requires every port Compose resolves as published
   (`config --format json`) to bind `127.0.0.1` or the host's WireGuard
   address from `/etc/capy/private-bind-address` (Epo 2026-10-23), pulls the
   app images only (`migrate server collaboration retrieval`, or `ops`),
   deletes the login and the token, and checks that every image is present at
   its digest with the deploy SHA's revision label. Nothing has changed up to
   here.
4. It then stops `collaboration` and runs
   `docker compose up -d --wait --wait-timeout 600 --remove-orphans`, checks
   that every service runs the SHA (`migrate` exited 0, the others running
   and healthy), keeps the release under `/opt/capy/app/releases/<sha>`
   (`current` points to it), prunes, and prints one line per service: name,
   state, health, exit code, revision. It never prints logs or configuration
   values.
5. The `site` job publishes the Workers and `verify-release.sh` checks
   `X-Capy-Release` on the gateway and collaboration (both read `RELEASE_SHA`,
   the same value that tags their images) and the SPA's `capy-release` tag.

The order is deliberate (Epo 2026-10-23). Collaboration flushes its Office
source rooms through the gateway when it stops
(`collaboration-rs/crates/sources/src/gateway.rs`), and Compose on its own
would stop the gateway first and start nothing until collaboration had
drained. So collaboration stops while the old gateway still serves; `up` then
stops the old gateway and retrieval before `migrate` runs (the old stack stops
before migrations, as the cutover reset below requires), and starts
collaboration only once the new gateway is healthy (`depends_on`, with a probe
a second while they boot). Old and new containers never overlap: the
gateway's boot sweep and the single collaboration instance need that.
The in-place Yjs collection requires one collaboration process per database
(Q400): never scale `collaboration` to replicas, roll it out start-first, or
point another collaboration server (a developer's) at an environment's
database. Agent edits rely on it too (Q403): they are admitted by the room
loaded on this process and never forwarded, so while two processes overlap
a direct write does not reach a room loaded on the other one. A fold collects nothing while it sees another process's heartbeat
in that Redis (within a minute) or cannot read the registry, and reports
each cause once per process: a Sentry event and a `captured error` log line,
`in-place collection withheld: <cause>` with the other id or the Redis
error, tagged `file_id` with the note whose fold first saw it. A stopping
process removes its heartbeat, so folds after
a deploy collect at once; after a crash its last heartbeat holds collection
off for up to a minute.
Postgres and Redis are not restarted. Expect the API to be down for about
2-12 s (the gateway's drain, up to 10 s with open SSE streams, plus `migrate`)
and collaboration for about 4-35 s (its flush plus the API gap), against
19.3 s and 45.6 s measured under Coolify.

A failed deploy exits non-zero naming the step and, after `up`, each
service's state. A failure before the stop changes nothing. There is no
automatic rollback: migrations are forward-only, so rolling back is
dispatching **Deploy UAT** (or the promotion) with the previous SHA, whose
images are still on the host. An older `migrate` accepts newer applied files
(`server/internal/store/migration_plan.go`), so an older SHA starts cleanly.
SHAs from before the Coolify removal cannot be redeployed: their compose
file builds instead of pulling.

`migrate` applies pending `NNNN_*.sql` files and exits 0; `server` and
`retrieval` wait on `service_completed_successfully`. Its logs
(`docker logs capy-migrate-1` as root) show `pending NNNN_*.sql` or only
`migrations applied`. Applied files are checksum-ledgered and never edited;
schema changes are new forward-only files.

#### Host layout and the deploy user

| Path or name | What |
| --- | --- |
| `/usr/local/sbin/capy-app-deploy` | the deploy command, root `0755`, installed by the app-host playbook's `deploy` tag (re-run it after changing the script) |
| `/etc/capy/private-bind-address` | root `0644`, the WireGuard address, written by the `deploy` tag; the only address besides `127.0.0.1` a release may publish on |
| `/opt/capy` | root `0700`; `app/` and `ops/` each hold `releases/<sha>/{compose.yml,stack.env}` (root `0600`, the newest 3 kept), `current` and `.lock` |
| `capy-deploy` | system user, no password, in no group (so not `docker`); home `/var/lib/capy-deploy`, root-owned |
| `/var/lib/capy-deploy/.ssh/authorized_keys` | root-owned, one line: `restrict,from="127.0.0.1,::1",command="/usr/bin/sudo -n /usr/local/sbin/capy-app-deploy" <key>` |
| `/etc/sudoers.d/capy-deploy` | `capy-deploy` may run exactly that script, with no arguments, keeping only `SSH_ORIGINAL_COMMAND` (checked with `visudo -cf`) |
| network `capy`, volumes `capy-pgdata`, `capy-collaboration-sources`, `capy-board-assets` | fixed names, independent of the project name; Redis's anonymous `/data` volume is reused across deploys |
| containers `capy-<service>-1`, `capy-ops-ops-1` | stable names; logs are `docker logs capy-server-1` as root, never in Actions logs (public) |

`restrict` turns off forwarding, PTYs and the agent; `from=` makes the key
work only through the tunnel, while port 22 stays open for root
administration (§3.1); the forced command means no shell, and the user is not
in the `docker` group. Root then runs only what CI built: the compose file
whose hash CI put on the SHA's image, and CI's images by digest. So the deploy
key with the Access service token can redeploy a release CI built, with an
env file of its choosing (its values reach the containers' environment, the
address the published ports bind and collaboration's `cpuset`), and nothing
else (review H1, 2026-10-23). Postgres and
Redis are pinned by digest in the compose file and are never pulled by a
deploy, so an upstream republish never restarts Postgres; upgrading either is
a commit (the next `up` pulls the new pin). The Compose plugin must be the
system package (`/usr/libexec/docker/cli-plugins`): the deploy runs it with a
temporary `DOCKER_CONFIG`, which hides plugins under `~/.docker`.

Each successful deploy prunes: it keeps the newest 3 release directories and
the image tags and digests they name, removes the stack's other tags and
digests, and runs `docker image prune -f`. Release builds run off host.
There is no prune cron. A manual benchmark build can still leave a large
cache. Check `docker system df` and `docker buildx du` after a test.
Shared layers count under both images and cache, so verify any savings
with `df -h /`. Preserve the two named cache volumes even between deploys.

Production's `/etc/systemd/journald.conf.d/60-capy-size.conf` sets
`SystemMaxUse=1G` under `[Journal]` (2026-12-18). Check the effective
value with `systemd-analyze cat-config systemd/journald.conf` and the
current use with `journalctl --disk-usage`. The cap covers the persistent
system journal. Docker container logs and other files have separate
lifecycles. The production swap file remains 12 GiB.

**Deploy access, once per host** (the GitHub environment matches the host):

1. Make a key: `ssh-keygen -t ed25519 -N '' -C capy-deploy-github-<env> -f capy-deploy-<env>`.
   Put the public half in the app-host inventory as `app_deploy_ssh_public_key`
   and run `ansible-playbook playbook.yml --tags deploy`. The tag also writes
   `/etc/capy/private-bind-address` (root `0644`), the host's WireGuard
   address from `app_wireguard_address` without its prefix: the deploy
   command refuses a release that publishes a port on anything but
   `127.0.0.1` and that address (Epo 2026-10-23). Check that
   `cat /etc/capy/private-bind-address` prints it; re-run the tag after
   changing the WireGuard address.
2. In the host's tunnel, add the SSH hostname (`uat-deploy.capynotebook.com`,
   or `deploy.capynotebook.com` for production) with service
   `ssh://127.0.0.1:22`, and a self-hosted Access application on it whose only
   policy is **Service Auth** for a dedicated service token.
3. Read the host key on the host:
   `awk -v h=<ssh hostname> '{print h, $1, $2}' /etc/ssh/ssh_host_ed25519_key.pub`.
4. In the ignored `deploy/.env.<env>`, set `APP_HOST_SSH_HOSTNAME`,
   `APP_HOST_KNOWN_HOSTS` (that line), `APP_HOST_SSH_PRIVATE_KEY` (the private
   half, double-quoted with `\n` escapes), `APP_HOST_ACCESS_CLIENT_ID` and
   `APP_HOST_ACCESS_CLIENT_SECRET` (the service token), then `pnpm env:push`
   (§12.7).
5. Verify through the tunnel, with the service token in
   `TUNNEL_SERVICE_TOKEN_ID` and `TUNNEL_SERVICE_TOKEN_SECRET` (not in
   arguments): `ssh -o ProxyCommand='cloudflared access ssh --hostname %h'
   -i capy-deploy-<env> capy-deploy@<ssh hostname> …`. `deploy` alone and `bash` answer the usage
   error with exit 2, `-L` forwarding is refused, the same key against the
   host's public address is refused (`from=`), and `sshd -t` passes as root.
   As root, `DOCKER_CONFIG=$(mktemp -d) docker compose version` must work.
   Then check that Access refuses a client without the service token: with
   `TUNNEL_SERVICE_TOKEN_*` unset, `cloudflared access ssh --hostname <ssh
   hostname>` fails at Access, and `curl -sI https://<ssh hostname>` answers
   with the Access login redirect or a 403. If either gets through, sshd is on
   the internet through the tunnel, where every connection comes from
   127.0.0.1 and passes `from=`.

#### Tunnel ingress

`cloudflared` is installed by hand on each host and runs as a systemd unit
(`cloudflared service install <tunnel token>`, remotely managed); it is not in
any compose file, so no stack restart drops the hostnames. Point every
service at `127.0.0.1`, never `localhost`, which can resolve to `::1` where
Compose does not bind:

| Hostname (UAT / production) | Service |
| --- | --- |
| `uat-api` / `api` | `http://127.0.0.1:8080` |
| `uat-collab` / `collab` | `http://127.0.0.1:1234` |
| `uat-ops` / `ops` (Access, §2.1) | `http://127.0.0.1:8082` |
| `uat` / `app`, path `^/api/` (§1.0.1) | `http://127.0.0.1:8080` |
| `mcp-uat` / `mcp` (§2.5, no `httpHostHeader`) | `http://127.0.0.1:8080` |
| `uat-deploy` / `deploy` (Access, service token only) | `ssh://127.0.0.1:22` |
| anything else | `http_status:404` |

Cloudflare creates the proxied CNAMEs to the tunnel; do not also create A or
AAAA records for these hostnames. Cloudflare terminates TLS and the tunnel is
encrypted, so SSL/TLS **Full** is enough. The gateway does not compress
responses itself; the Cloudflare edge compresses for browsers. Client
addresses come from `CF-Connecting-IP`, which `cloudflared` passes through.
The gateway and collaboration publish on `127.0.0.1` for the tunnel and Ops
on `127.0.0.1:8082` behind Access; Postgres, Redis and the gateway also
publish on the WireGuard address for the ingest host's import worker (§2.2).
`:8001` (retrieval) is never published. App env vars still use `https://` /
`wss://`, which is what browsers, Clerk and Stripe see (§1.3).

#### The collaboration service

Run exactly one `collaboration` container per environment. A redeploy
(`docker compose up`) replaces it: the old container gets SIGTERM, flushes
its rooms and exits before the new one starts, so two never serve at once.
The Rust collaboration server keeps documents and awareness in its own
rooms; Redis only carries evictions, relays and handoff, so a second
instance would not share document or awareness state with the first. A
clean stop removes its entry in the instance registry; after a crash the
stale entry lingers up to 60 s, which only slows
an eviction or handoff in that window (they wait for its acknowledgement and
retry). Scaling out later means document-sticky routing, every connection
to a room reaching the instance that holds it, not Redis fan-out.

Production pins `collaboration` to cores 2-3 of its 4 vCPU with `cpuset`.
`scripts/env/config.py render` sets `COLLABORATION_CPUSET=2,3` for
production and leaves it blank for UAT, and the compose file passes it as
`cpuset: ${COLLABORATION_CPUSET:-}`. Blank means no `cpuset`, so UAT's 2
vCPU stay unpinned. Every other service stays unpinned and can use all four
cores, so a busy collaboration service never takes the gateway, Postgres or
retrieval off a core. The
second core gives the Office engines their own core: in the
2026-10-05 capacity run (`bench/collaboration/reports/2026-10-05-prod-capacity.md`)
it roughly halved small-room p95 and moved the small-room limit from about
80 to 160 rooms of 5. Docker refuses to start a container whose `cpuset`
names a core the host does not have, so change the value with the host
size. Check after a promotion:

```bash
docker inspect -f '{{.HostConfig.CpusetCpus}}' $(docker ps -qf name=collaboration)
```

It prints `2,3` in production and nothing on UAT.

The collaboration service has a share of the host's memory, RAM and swap
(todo-collab-memory.md, Epo 2026-12-11): production 6 GiB (2 GiB RAM + 4 GiB
swap), UAT 2.5 GiB (614 MiB + 1.9 GiB), with a reserve its room loads leave
to transients (pictures, markdown children, agents' board work, and the
document built for an agent's read, a replace-block or an Undo's replay,
Epo 2026-12-11) of about 1.4 and 1.06 GiB (1432 and 1082 MiB, the sum of
its parts: the 500 MiB board work pool, the two picture draws at their
100 MiB cap each, one 32 MiB markdown child, 100 MiB of joins and no-room
edits in flight and about a tenth of the share; Epo 2026-12-11 and, for the
draws, 2026-12-12),
rendered by `scripts/env/config.py` as
`COLLABORATION_MEMORY_SHARE_BYTES` and `COLLABORATION_MEMORY_RESERVE_BYTES`
(required; the server refuses to start without them). Admission keeps it
inside: a room load, an agent's work on a board, a question picture or a
markdown child that does not fit is refused "Server busy" (503
`collaboration_busy`), and the editor keeps the edits on the device. Its
container has `mem_limit` (the RAM part) and `memswap_limit` (the share plus
10%, Epo 2026-12-11), rendered as `COLLABORATION_MEM_LIMIT` and
`COLLABORATION_MEMSWAP_LIMIT` (`614m`/`2816m` on UAT, `2048m`/`6758m` in
production), so collab swaps its own pages and never Postgres's or the
gateway's. Admission stops at the share, so "Server busy" always comes
first and the 10% catches only what admission underestimated: past the share
Sentry hears "collaboration memory past its share" and Ops' card turns red,
and past the limit the container is killed and `restart: unless-stopped`
brings it back, every client rejoining (decision 4 B, replacing the
2026-10-08 no-limit decision). Ops reads collab's `/metrics` for its Health
page's memory card on the shared `capy` network
(`OPS_COLLABORATION_URL=http://collaboration:1234`) with
`COLLABORATION_METRICS_SECRET`, a secret that opens `/metrics` and nothing
else (Epo 2026-12-11; Ops holds no `COLLABORATION_SECRET`). Collab requires
it too, so it is set in the UAT and production GitHub environments before
any app, ingest or Ops deploy. Change the share with the host size, in
`scripts/env/config.py`.

Each collaboration process admits two concurrent cold material room loads
and queues up to 256 more rooms in arrival order for up to 20 seconds
([`loads.rs`](../collaboration-rs/crates/server/src/loads.rs),
[UAT measurements](../bench/collaboration/reports/2026-12-13-load-scheduling.md)).
The slot covers the first query through replay and validation, including
any wait for board work. Two boards can therefore delay a cold note.
Joins to the same room share one load. Open rooms, source files and the
short child pass after a committed edit bypass this queue.

The queue holds no load memory charge. A full queue or expired wait
returns the existing busy response. Track active and waiting rooms on
`/metrics` with `capy_collaboration_load_active` and
`capy_collaboration_load_waiting`. The `capy_collaboration_load_` counters
`full_total`, `timeout_total` and `abandoned_total` count rooms separately
from memory refusals. The `room_load` log's `ms` includes `queue_ms`.

A new load must fit both the room allowance and the total share including
outstanding loads and transient work. These checks and the reservation
happen under one lock. A board trial counts stored, pending and incoming
updates. Question draws reserve request buffers before reading the body,
including chunked requests. Canceling the request releases those buffers
and stops the draw. A room that is already open can still accept edits
when admission refuses a new room.

Each collaboration process runs at most two full canvas edit trials at
once. Trials wait for a slot before entering the 500 MiB board work pool.
A trial waiting for a slot holds no pool bytes. The queue metrics and
five-second warning include both waits. This limits concurrent rebuilds
without pinning CPU cores. Recheck the [two-host measurements](../bench/collaboration/reports/2026-12-12-trial-scheduling.md)
when changing the CPU allocation.

At disconnect, the server checks the board's durable log under the
material lock. Only a board with pending updates queues for an
`unload_fold` memory permit. The room can leave the active room count
before the fold and projection finish. To measure how soon those writes
settle, check the update rows and projected versions as in the
[disconnect benchmark](../bench/collaboration/reports/2026-12-13-clean-board-unload.md).

Its Office engines are child processes of the same binary, each with its
own data cap (`RLIMIT_DATA`, `COLLABORATION_ENGINE_MEMORY_LIMIT_BYTES`) and
`oom_score_adj` 1000, so under memory pressure the kernel kills an engine
child first; the room's call fails as transient and a new process starts.
Postgres and the gateway run at `oom_score_adj` -500
(`docker-compose.prod.yml`). Size a host for the collaboration budget:
the engines (production 2 save + 1 background at 4 GiB each, UAT 1 + 1 at
3 GiB, rendered by `scripts/env/config.py`; none on either host while files
are view-only, Epo 2026-12-11), the server itself (~0.7 GiB) and its agent
markdown conversions, child processes of the same binary since V8 went
(2026-12-11): at most `COLLABORATION_MARKDOWN_PROCESSES` at once, each capped
by `RLIMIT_DATA` at `COLLABORATION_MARKDOWN_MEMORY_LIMIT_BYTES`, at nice 19
and at `oom_score_adj` 1000, waiting up to `COLLABORATION_MARKDOWN_WAIT_MS`
for a slot and killed at `COLLABORATION_MARKDOWN_DEADLINE_MS` once started
(15 at 32 MiB, a 5 s wait and 10 s on both hosts, 480 MiB when all run, Epo
2026-12-11); a real page's conversion needs 1–15 MiB of that cap
(todo-markdown-rust.md). Each child then takes the Office engines' sandbox
(Landlock and seccomp; a production server already refuses to start
without Landlock's scoping). A child that cannot apply the cap, the
priority, the `oom_score_adj` or the sandbox converts nothing: every agent
markdown write then fails with "markdown conversion failed; nothing was
changed", and Sentry
carries "markdown limits not applied: …" or "markdown sandbox not applied:
…" (the image's `nobody` user can apply all three limits).
Production has
7.6 GiB of RAM and 12 GiB of swap, UAT 3.9 GB and 6 GiB, so the engine caps
lean on swap; they bound a runaway call, not the expected footprint.

The retrieval container has `mem_limit` and `cpus` (Epo 2026-10-24, rate-limit
audit): production 3 GiB and 2 CPUs, UAT 1.5 GiB and 1 CPU, rendered by
`scripts/env/config.py` as `RETRIEVAL_MEM_LIMIT` and `RETRIEVAL_CPUS`. Measured
in the retrieval image: the idle service holds about 85 MiB; a 12-slide deck
export runs about 4 s of CPU in ppt-master subprocesses of about 75 MiB; a
page render adds about 25 MiB. An image capture decodes reduced only from a
JPEG (Q239): at Pillow's pixel limit (89 megapixels) a JPEG capture adds about
90 MiB, a PNG, GIF or TIFF 0.4 to 0.8 GiB and a WebP 1.3 GiB; a 12-megapixel
photo about 55 MiB; at the 5-megapixel source limit (Q286) a capture adds at
most about 130 MiB (a WebP). Two render threads (`retrieval/limits.py`) bound
the decodes running at once. A chat turn holds its history and captures while
it waits or runs tools (7.4 MiB with 16 page captures, 1.6 MiB near the
context window, 0.1 MiB for a typical turn) and its model call adds the
encoded request while it runs (about 21 MiB with 16 captures); 64 call slots
bound the calls in flight and the turn slots the turns in progress: 96 in
production and 48 on UAT (Epo 2026-10-24, Q338, Q343), rendered by
`scripts/env/config.py` as `RETRIEVAL_TURN_SLOTS`, which compose passes as
`CAPY_TURN_SLOTS`. Production's worst case, 96 turns with 16 captures each,
64 of them in a call, beside two 5-megapixel captures, is about 2.4 GiB
live; such a load peaked at 2.7 to 3.2 GiB in the measurement. Retrieval runs
with the collaboration service's allocator settings below (Q343), which cut
the idle level after 64 capture-heavy calls from 2.97 to 2.24 GiB. Captures
check no pixel size of their own (Q342): until the 5-megapixel upload check is
live, Pillow's 89-megapixel limit stands, where one WebP capture adds
1.3 GiB. UAT's 1.5 GiB holds one worst-case capture beside the idle service,
not beside many turns with captures. Docker lets a container with
`mem_limit` and no `memswap_limit` use as much swap again, so the kill comes
later than the RAM figure. A container over its limit is killed and restarted
(`restart: unless-stopped`), failing only its own streams. Check after a
deploy that changes them:

```bash
docker inspect -f '{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}}' $(docker ps -qf name=retrieval)
```

It prints `3221225472 2000000000` in production and `1610612736 1000000000` on UAT.

The collaboration service runs with `MALLOC_ARENA_MAX=2`,
`MALLOC_TRIM_THRESHOLD_=131072` and `MALLOC_MMAP_THRESHOLD_=131072`
(`docker-compose.prod.yml`, UAT and production; the engine processes
inherit them, Epo 2026-10-17), and retrieval with the same three (both
compose files, Q343). Room loads replay on tokio's blocking
threads, each with its own glibc arena, and glibc raises its mmap
threshold as large blocks are freed, so without them memory freed after
peers leave stays in the process: 411-467 MiB kept, against ~90 MiB with
them, and a peak of ~180 MiB instead of ~520, at the same marker latency
(`bench/collaboration/reports/2026-10-17-collaboration-allocator.md`).
After a deploy that changes them, compare the container's memory
(`docker stats --no-stream $(docker ps -qf name=collaboration)`) at idle
and after a busy period with the numbers from before.

When material rooms close together, freeing idle Yrs trees can fault
swapped pages back into RAM. The server releases up to two trees at a
time on Tokio's blocking pool while final session writes and folds run
independently. A note or flashcard set that still needs projection hands
its tree to the existing blocking projection task instead. Boards use saved
bytes and quizzes project from storage. Pending releases
still count toward the admission check through RSS and swap, even after
the active room count falls to zero.

Those settings return only a heap's top, so the collaboration server also
gives memory back itself (Epo 2026-11-24). Measured on the production box
with production's settings (the room-memory reports
[2026-11-23-room-memory-prod](../bench/collaboration/reports/2026-11-23-room-memory-prod.md)
and [2026-11-24-room-memory-prod-2](../bench/collaboration/reports/2026-11-24-room-memory-prod-2.md);
the bench behind them is
[2026-11-22-room-memory](../bench/collaboration/reports/2026-11-22-room-memory.md)):

- **A trim after each load and unload** (`crates/server/src/trim.rs`, its
  entry `give_back`). Once a room loaded (what its load decoded and built
  besides the room: the stored state's decode, the projection it measures,
  a quiz's other document; todo-collab-memory.md, 2026-12-11), once a room
  unloaded and its projection and fold ended, or once a discard moved its
  lineage, glibc's `malloc_trim(0)` runs on a blocking thread. On material
  unload and discard the trim request also waits for the room to release
  its tree. `/metrics` counts the requests
  (`capy_collaboration_trim_requests_total`), merged or not. glibc
  holds each arena's lock while it trims it, and production runs two arenas
  (`MALLOC_ARENA_MAX=2`), so a trim stalls allocations server-wide: trims run
  one at a time and at least `TRIM_SPACING` (5 s, Epo 2026-11-24) apart, end
  to start. Unloads during a trim or its spacing ask for
  exactly one more, run once the spacing passed, so a burst of loads and
  unloads costs one trim per 5 s. The same request also follows each board's whole-board
  work (`work.rs`: a load, a fold, a projection, an update's trial on the
  board's replica or a joiner's answer behind its base, whose 25 to 90 MiB
  peak otherwise stays resident on glibc),
  spaced with the
  unloads' trims. A trim that panics leaves later ones running. Each trim
  logs one Info line, `memory trimmed`, with `ms`, `released`,
  `rss_before_kib` and `rss_after_kib` (`VmRSS` of `/proc/self/status`, from
  the kernel's counters: `smaps_rollup` walks every page under the mmap lock,
  which allocations of 128 KiB or more wait on). A live-built 4 MiB board left
  176 MiB above idle after its unload without it, 16 MiB with it; 8 boards
  unloading together, 444 against 21 MiB. One trim took 5 to 31 ms, the first
  of 8 at once up to 45 ms. It runs only on Linux with glibc, the image's: a
  platform cfg, not a fallback, so macOS development never trims. It is the
  server's one `unsafe` call, which is why the workspace denies `unsafe_code`
  rather than forbidding it.
- **A pooled database connection closes after a large message.** A
  connection keeps its read, write and bind buffers at about twice the
  largest message it carried (8 MiB each after a 4 MiB board), and the pool
  (10 connections) never closes an idle one: up to an estimated 240 MiB at
  the board cap, out of a trim's reach. A connection whose largest message
  (a state or row read, a state written, a material's content JSON) was over
  1 MiB (`LARGE_ROW_BYTES`, `crates/sources/src/pool.rs`) is closed instead of
  going back, on every exit, refusals and errors included (`Pooled`'s `Drop`):
  note loads, stores, folds and quiz projections, the agent's reads and
  writes of a note, a source's stored rows, its fold, and a refresh
  candidate's state. A refusal rolls its transaction back first; an error
  with one open closes it mid-transaction, which Postgres logs as an
  unexpected EOF. The next call opens a new connection (est. a few ms).

After a deploy, `docker logs capy-collaboration-1 2>&1 | grep 'memory trimmed'`
as root shows the trims; `rss_after_kib` after rooms unload should sit near
the idle process's RSS.

Open source rooms keep their original files, seeds and baselines on disk,
not in memory (Epo 2026-10-17; the disk store in
[office-files](frontend/office-files.md)). The folder is the image's
`/var/lib/capy/sources` (`COLLABORATION_SOURCE_DISK_DIR`, set in
`collaboration-rs/Dockerfile`) on the named volume
`capy-collaboration-sources` (`docker-compose.prod.yml`): disk-backed, never
tmpfs. Docker creates the volume with the image folder's owner (the
service user `nobody`) and mode 0700. The server deletes the files it wrote
there when it stops gracefully, once the rooms stored (a crash leaves them),
and wipes them at every start. One collaboration process per environment uses
it. The image sets the folder because the path is the image's layout, the
same in every environment; the cap has no default, and the server refuses
to start without it. The cap is `COLLABORATION_SOURCE_DISK_BYTES`, rendered
by `scripts/env/config.py`: production 10 GiB (10737418240), UAT 5 GiB
(5368709120); the local compose files use UAT's. Nothing is set by hand:
every Deploy UAT and production promotion renders `app.env` (the cap
included) in `deploy-environment.yml`'s deploy job, and the host's deploy
command refuses a configuration without it (the compose file's
`${COLLABORATION_SOURCE_DISK_BYTES:?}`) before anything stops. Size the disk for the
cap: at the decision production had 50 of 75 GB free and UAT 29 of 78 GB. When loaded
rooms' files fill the cap, new source rooms are refused
(`capy_collaboration_source_disk_refusals_total` on `/metrics`, a
`source room refused: disk store full` warn line);
`capy_collaboration_source_disk_held_bytes` shows how much of the cap the
open rooms hold. Raise the cap only with the free space to back it. To
check the folder after a deploy:

```bash
c=$(docker ps -qf name=collaboration)
docker exec "$c" sh -c 'stat -c "%U %a" /var/lib/capy/sources; du -sh /var/lib/capy/sources'
```

It prints `nobody 700` and the bytes on disk: the open rooms' files plus
idle ones still in their 3-minute grace (a few KB right after a restart).

Every client socket, gateway call and database connection is an open
file. The compose files give the collaboration service `nofile` 524288,
and the server raises its soft limit to the hard one at startup, as Go and
Node do, logging `open_files_limit`. If the raise fails, the server exits
instead of serving. Docker's default soft limit of 1024 held it near 1,000
connections in the production capacity run. The line names the soft limit
it reached, which is the container's hard limit: a value far below 524288
(1024, say) means the compose `ulimits` did not apply, and the server will
stop accepting connections near that number. To check:

```bash
docker exec $(docker ps -qf name=collaboration) sh -c 'grep "open files" /proc/1/limits'
```

The Office engine children run sandboxed (Epo 2026-10-20; the policy in
[office-files](frontend/office-files.md)). The compose files give the
collaboration service `cap_drop: [ALL]` and
`security_opt: [no-new-privileges:true]`; the server runs as `nobody` and
needs no capability. Each engine sets its own limits (64 descriptors, no
core file, the data cap above), Landlock and seccomp, and keeps only
`CAPY_ENGINE_*`, `MALLOC_*`, `APP_ENV` and `LOG_FORMAT` from the server's
environment; the server makes itself non-dumpable, so processes of the
same uid cannot read its environment or memory. The engine sandbox
needs Landlock with its signal and abstract Unix-socket scoping (ABI 6,
Linux 6.12 or later) in the host kernel: with `APP_ENV=production` (UAT
included) the server exits at start with `captured error` naming Landlock
(stage `engine_sandbox`) instead of serving without it. Before the first
deploy of this to a host, check that the kernel has it:

```bash
grep -o landlock /sys/kernel/security/lsm; uname -r
```

It must print `landlock` and a kernel of 6.12 or later. The engine's
seccomp filters also refuse every x32 call, so the host's x32 setting does
not matter. The non-dumpable server's `/proc/1` files belong to root inside the
container: `docker exec … cat /proc/1/environ` as the service user fails by
design, while `/proc/1/limits` and `/proc/1/status` stay readable.

Each WebSocket has an 8 KiB read buffer (`READ_BUFFER` in `http.rs`;
tungstenite's default is 128 KiB). An idle connection costs about 30 KiB
in all, measured on a local stack with 2,000 idle connections; Node used
27 KB per connection in the production run. A connection's buffers grow to
a large frame it sends or receives (a viewer joining a 2 MB note is sent
the whole note; a writer may send a large paste, a peer up to the frame
cap) and give that room back once the frame is through: the server vendors
tungstenite with that patch (`collaboration-rs/third_party/tungstenite`,
`THIRD-PARTY-NOTICES.md`; upstream keeps the capacity, about 2.3 MiB per
viewer of the 2 MB test note, and a received frame's size per socket, Epo
2026-10-11 and 2026-10-12). A write buffer keeps at most 64 KiB; a read
buffer keeps about 72 KiB (a frame of up to 64 KiB plus one 8 KiB read).
When peers leave, the process keeps the small allocations they freed and
reuses them for later joins, so RSS stays near its peak instead of falling
back.

Each user's SYNC, awareness and query messages, over all their sockets
and draft sends, have an allowance kept in the process (Epo 2026-10-18,
[plate-editor](frontend/plate-editor.md#connection-lifetime-and-refusals)):
a burst of `COLLABORATION_UPDATE_BURST` messages or
`COLLABORATION_UPDATE_BURST_BYTES`, then
`COLLABORATION_UPDATES_PER_SECOND` and
`COLLABORATION_UPDATE_BYTES_PER_SECOND`. They default to 10,000 messages
or 8 MiB, then 200 and 2 MiB a second, the same in every environment, so
nothing renders or sets them. The byte burst may not be set below 8 MiB,
the largest update a room takes (the server refuses to start). A user
over it is timed out (3 s to 5 minutes) and shows as
`capy_collaboration_timeouts_total` on `/metrics` and a `user timed out`
warn line naming the room, socket and user. A count from many users means
real editing reaches it: measure with `pnpm bench:rates` before raising a
value in the compose environment. Never lower one: the client paces by
the defaults, so every tab would time out. Each user's open budget for
full-document answers (`COLLABORATION_OPEN_BYTES`, 80 MiB, refilled over
`COLLABORATION_OPEN_REFILL_SECONDS`, 300) slows opens past it and is also
left unset.

A client address holds at most `COLLABORATION_SOCKETS_PER_ADDRESS` sockets
(500, `capy_collaboration_seat_refusals_total` counts refusals) and a user
at most `COLLABORATION_JOINED_PER_USER` joined documents (22) and
`COLLABORATION_CONNECTIONS_PER_DOCUMENT` connections to one document (4;
one more closes their oldest, counted in
`capy_collaboration_oldest_closed_total`), also left unset, as are
`COLLABORATION_PING_SECONDS` (30) and `COLLABORATION_SILENT_SECONDS` (60):
every socket is pinged and one that sends no byte that long closes, freeing its places. A tab sends its own heartbeat every 20 s too (protocol 41, `HEARTBEAT_MS`), from a worker built from an inline blob (no file a deploy can take away) so a hidden tab's timer throttling does not slow it, and the server reads it even while a long send to the tab holds back the pings; the time the server spends sending counts for nothing. Measured 2026-11-24 in Chrome for Testing 151 on macOS with a local probe (no automation attached: Playwright keeps its pages focused and visible): in a tab behind another tab of its window, the page's own 20 s `setInterval` came at gaps of 52, 60 and 60 s once the tab had been hidden about 5 minutes, while a dedicated worker's 20 s ticks, and the page's message handler for them (where the heartbeat is sent), stayed at 20 s throughout, 25 ticks over 8.5 minutes. To check a hidden tab on UAT end to end, leave a tab hidden for more than 5 minutes with a file open, then close it and read the collaboration server's logs (`docker logs capy-collaboration-1 2>&1 | grep 'socket heartbeats'` as root): each socket logs one Info line at close, `socket heartbeats`, with its `beats` and `longest_beat_gap_ms` (about 20,000 on time; a minute or more means its heartbeat was throttled; `null` under two beats), and no metric. `COLLABORATION_GROUP_SLACK_MS` (90,000, Epo 2026-11-23) is left unset too: an unfinished group of pieces is dropped once it waited that long past what the update allowance takes to carry its room's group cap, unless a message (or a draft piece's body) is still arriving for it, so a slow but live uplink lands any piece, or, while its first piece waits for its acknowledgement (which a long send to the tab can hold back), the tab's heartbeat came. The collaboration server refuses to start with `COLLABORATION_SILENT_SECONDS` or `COLLABORATION_GROUP_SLACK_MS` under two heartbeats (40 s, 40,000 ms). While the server takes a tab's frames during a long send to it, the socket's other work (token timers, closings, auth and join answers) waits for the send to end; the room still refuses an update or stateless event whose token has expired, and the writer recheck (every 30 s on a writer's updates) still enforces access, so an expired token only stretches its grace. `COLLABORATION_SLOWEST_UPLINK_BYTES` (8,000 bytes a second, the slowest uplink a group must land on, Epo 2026-11-23) is left unset as well: a draft group waits for its next piece the slack plus one 2 MiB piece at that rate, a busy group keeps its place in its user's line one such piece longer, and a channel's group lives at most its room's group cap at that rate plus the slack, however long its socket keeps hearing bytes. Each user has at most one unfinished group at a time across rooms (Epo 2026-11-23), so what one user holds is bounded by one room's group cap, with no setting of its own. The address is the gateway limiter's
(`CF-Connecting-IP`, else the first `X-Forwarded-For` entry, else the
peer's; an IPv6 one by its /64), so the cap holds only while the origin is
reachable through the Cloudflare tunnel alone, as it is for the gateway's
own limits. A school behind one address would need the address cap
raised.

A load test whose peers share one user or one address (the local stress
stack's `u_owner` from one machine, `docker-compose.stress.yml`) shares
one allowance and one address cap: its compose file raises
`COLLABORATION_UPDATE_BURST`, `COLLABORATION_UPDATES_PER_SECOND`,
`COLLABORATION_OPEN_BYTES`, `COLLABORATION_SOCKETS_PER_ADDRESS`,
`COLLABORATION_JOINED_PER_USER` and
`COLLABORATION_CONNECTIONS_PER_DOCUMENT`.
A UAT stress run from one machine needs the address cap raised on UAT
for the run.

The host needs swap: the Office engine caps above lean on it (6 GiB on UAT,
12 GiB on production). Provision it as in section 7 step 5:

```bash
fallocate -l 6G /swapfile && chmod 600 /swapfile && mkswap /swapfile
swapon /swapfile
grep -q '^/swapfile none swap sw 0 0$' /etc/fstab || \
  printf '%s\n' '/swapfile none swap sw 0 0' >> /etc/fstab
```

#### Root's commands on the host

Redeploying a kept release by hand, for example when GitHub is down (the
images of the last three releases are still local):

```bash
cd /opt/capy/app/releases/<sha>    # or /opt/capy/app/current
docker compose -p capy -f compose.yml --env-file stack.env stop collaboration
docker compose -p capy -f compose.yml --env-file stack.env up -d --wait --remove-orphans
docker compose -p capy -f compose.yml --env-file stack.env ps
```

Storage and Stripe reconciliation is scheduled and claimed by the gateway's
database-backed runner. To queue today's runs and drain pending work from a
one-off container:

```bash
cd /opt/capy/app/current
docker compose -p capy -f compose.yml --env-file stack.env --profile reconcile run --rm reconcile
```

The command and gateway share `reconcile_runs`, so concurrent invocations are
safe and do not create a second run for the same UTC schedule slot. Never run
`down -v` on either project: it deletes the database volume.

#### Coolify is gone

Coolify was removed from UAT, production and the ingest host on 2026-10-29
(Epo), ending the soak early, so there is no way back to it. UAT keeps the
pre-cutover volumes `9kx3durs3sxyfotgy20scemv_capy-pgdata` and
`9kx3durs3sxyfotgy20scemv_capy-collaboration-sources`, which no container
uses, until Epo decides what happens to them.

#### Board asset cache

Collab draws a question canvas's picture itself (Epo 2026-12-10, its picture
renderer, `collaboration-rs/crates/picture`; openwiki/mcp.md, Question
canvases), but it has no bucket client: the gateway reads the pictures a
board holds and sends them with each draw. It reads them through a disk
cache (`server/internal/assetcache`), keyed by object path and evicting the
least recently used past its byte cap. Objects are never overwritten, so a
cached file is never stale, and the blob reaper, which runs in the same
gateway process, drops a file when it deletes its object
(`assetcache.Cache.Drop`). The folder is the image's
`/var/lib/capy/board-assets` (`BOARD_ASSET_CACHE_DIR`, set in
`server/Dockerfile`) on the named volume `capy-board-assets`; Docker creates
it with the folder's owner (`app`) and mode 0700. The cache keeps its files
across restarts and drops half-written ones at start.

Concurrent draws share a read of the same path, including the first download.
The row's byte count sizes the buffer. The reader still enforces its file
limit on the actual bytes. A waiting request can leave independently. If
the request doing the download is canceled, a remaining caller can fetch
the object under its own deadline. Deletion invalidates any ongoing fill.

The cap is `BOARD_ASSET_CACHE_BYTES`, a GitHub environment variable with no
default (`deploy/env-manifest.json`, required for the app): the gateway
refuses to start without it, and the host's deploy command refuses a
configuration without it (the compose file's `${BOARD_ASSET_CACHE_BYTES:?}`)
before anything stops. Epo's size is about 15-20 GB; the examples carry
16 GiB (17179869184). Check the disk before setting or raising it, beside the
collaboration source store's cap (above) and Postgres:

```bash
df -h /var/lib/docker
docker system df -v | grep -E 'capy-(board-assets|collaboration-sources|pgdata)'
```

Check space on the filesystem backing each volume. On production the two
caches share a separate disk (below). On UAT both use the Docker data disk.
To see what the cache holds after a deploy:

```bash
c=$(docker ps -qf name=capy-server)
docker exec "$c" sh -c 'stat -c "%U %a" /var/lib/capy/board-assets; du -sh /var/lib/capy/board-assets'
```

It prints `app 700` and the bytes held. First rollout, once per environment:
set `BOARD_ASSET_CACHE_BYTES` in the GitHub environment (push
`deploy/.env.uat` or `.env.prod` with the value) before the first deploy of a
release that reads it, or the render refuses it.

#### Gateway database pool

`scripts/env/config.py render` derives `GATEWAY_DATABASE_URL` from the main
database URL. Production adds `pool_max_conns=8` for the gateway’s main pgx
pool. UAT retains pgx’s default. The migration job, collaboration and
retrieval keep the original URL. No GitHub variable is needed for this
setting. After deploying, the gateway’s `db pool waits` log lines should
show `max=8` on production when a request waits for a connection. See the
[browsing comparison](../bench/gateway/reports/2026-12-18-browsing-phases.md).

#### Production cache disk

On 2026-12-18 we provisioned the two named volumes below on the production
host before its first deploy. PostgreSQL stays on the original disk.
[Disk measurements](../bench/gateway/reports/2026-12-18-cache-disk.md)
explain the placement. The board cache still needs its GitHub environment
setting. The caps apply independently of where Docker mounts the files.

The ext4 disk is mounted by ID in `/etc/fstab` with `nofail`. A boot can
therefore succeed without it. Check the mount before deploying or investigating
missing cache paths. The volume directories exist only on the mounted disk.
If the mount is absent, restore it before starting the services. Creating the
directories on the root filesystem would silently put cache traffic there.

```bash
disk=/mnt/HC_Volume_107931168
findmnt -M "$disk" -S /dev/disk/by-id/scsi-0HC_Volume_107931168 -t ext4
df -h "$disk" /var/lib/docker
docker volume inspect capy-board-assets capy-collaboration-sources \
  --format '{{.Name}} {{json .Options}}'
stat -c '%u:%g %a %n' "$disk"/capy-{board-assets,collaboration-sources}
```

On a **fresh production host only**, mount the intended disk and provision
both names before Compose creates ordinary local volumes. Use the actual
device ID and mount path on a replacement host. These commands expect absent
directories and absent Docker volume records. Keep existing volumes during
normal updates and avoid pruning unused volumes between deploys.

```bash
set -eu
disk=/mnt/HC_Volume_107931168
findmnt -M "$disk" -S /dev/disk/by-id/scsi-0HC_Volume_107931168 -t ext4
for name in capy-board-assets capy-collaboration-sources; do
  test ! -e "$disk/$name"
  if docker volume inspect "$name" >/dev/null 2>&1; then exit 1; fi
done
for name in capy-board-assets capy-collaboration-sources; do
  case "$name" in
    capy-board-assets) uid=10001 ;;
    capy-collaboration-sources) uid=65534 ;;
  esac
  install -d -m 0700 -o "$uid" -g "$uid" "$disk/$name"
  docker volume create --driver local --opt type=none --opt o=bind \
    --opt device="$disk/$name" --label com.docker.compose.project=capy \
    --label "com.docker.compose.volume=${name//-/_}" "$name"
done
```

The labels match project `capy` and the keys in `deploy/docker-compose.prod.yml`.
The gateway uses UID 10001 and collaboration uses UID 65534. Each volume's
device should point to its own directory under the mount. Verify the running
containers' mount paths after first deploy.

### 1.2 A/AAAA instead of a tunnel

`A`/`AAAA` for `api.capynotebook.com` and `collab.capynotebook.com` to the VPS, **orange cloud
on**, then firewall :80/:443 to Cloudflare IPs and enable Authenticated Origin
Pulls. Grey-cloud (DNS only) publishes the origin and makes `CF-Connecting-IP`
forgeable. SSL/TLS **Full (strict)**. "Flexible" terminates TLS at Cloudflare
and speaks plain HTTP to the origin — anyone between them reads every bearer
token.

### 1.3 App URLs and env

Same values whether the origin is the tunnel or A records. The tunnel reaches
the containers over plain `http://`; these vars stay `https://` / `wss://`. Copy the rest from
`deploy/.env.example` (Clerk, Stripe, Sentry DSNs, provider keys).
`APP_ENV` is required: the gateway and Ops refuse to start without it (Epo
2026-10-20). `deploy/docker-compose.prod.yml` and `deploy/docker-compose.ops.yml`
set `production` (UAT included), `deploy/docker-compose.e2e.yml` sets `e2e`, and
local setup sets `development` (`deploy/docker-compose.yml`, `deploy/.env.example`).
`RATE_LIMIT_AI_PER_HOUR` defaults to 200; the 15/minute AI burst and
120/minute editor class are not env-overridable. Configure model capacity in the
Ops model catalog before allowing platform model calls. Each environment stores
its own provider/model limits in `model_capacities`; new databases start
without limits and missing capacity fails explicitly; migration `0222` removed
GLM-5.3-Flash and MiniMax 3.1 Flash with their capacity rows (Epo 2026-12-15).
Rows already in a database keep their values, so change them in Ops.
Production's Qwen embedding is 200.
A total is the model's whole capacity, shared by every use with no reserve
(Epo 2026-11-04); calls past it wait their turn. DeepSeek V4.1 Flash 1017
(`openrouter` / `deepseek/deepseek-v4.1-flash-1017`) shares one OpenRouter
account's 100 in flight between environments: set it in Ops at deploy to 84 in
production and 16 in UAT; local development is not counted (Epo 2026-11-04).
DeepSeek V4.1 Flash 1214 (`openrouter` / `deepseek/deepseek-v4.1-flash-1214`, Make
a quiz alone from migration `0220`) takes the same 84 and 16, copied by the
migration. Muse Ember 1.1 (`openrouter` / `meta/muse-ember-1.1`, chat's
default from migration `0221`) takes 64, set by the migration; UAT and
production call the same free Meta endpoint.
UAT and full local development must use limits appropriate to their own
provider accounts.
`deploy/model-capacities.sql` is an opt-in bootstrap after migrations. It inserts
only missing enabled platform-model capacities using the documented DeepSeek
and DeepInfra concurrency limits, and the GLM and DeepSeek 1017 limits measured
on OpenRouter on 2026-10-21. Its source links and
allocation assumptions are in the SQL. Existing operator values are preserved.
Apply to one explicitly selected database with
`psql -v ON_ERROR_STOP=1 -f deploy/model-capacities.sql`. If environments share
an account, divide its quota among them before applying the script.

Migration `0134_alibaba_rerank.sql` makes Alibaba `qwen3-rerank` the `rerank`
default with a capacity of 64, replacing DeepInfra
`Qwen/Qwen3-Reranker-4B` from `0030_rerank_slot.sql`. It reuses the
environment's `ALIBABA_MODELSTUDIO_KEY` and `ALIBABA_MODELSTUDIO_URL` (the
Singapore workspace's `.../compatible-mode/v1` base), now also passed to the
retrieval and Ops services; the key needs rerank enabled in Model Studio.
Without the key, the URL or a capacity row every search logs `rerank failed;
keeping fused order` and returns unreranked results. To turn reranking off, remove
the reranker from the `rerank` column in the Ops model catalog and save;
running retrieval processes stop reranking within one registry poll
(10 minutes). That save disables the reranker row, so turning reranking back
on needs a new catalog version: clone the row into a draft in Ops, assign it
to the `rerank` column as its default, and save.

Rollout order for `0030`: an older pipeline registry fails on the unknown
`rerank` slot (running workers stop picking up catalog changes; a restarted
worker or retrieval service does not start). **Deploy ingest** refuses a
revision the backend does not serve yet, so deploy the app (its migration
applies `0030`, and the retrieval service ships with it), then that
environment's ingest lane immediately after at the same revision; in between,
running workers keep the catalog they loaded. This coupling is specific to
`0030` (a migration writing catalog content older pipeline code cannot
read), not to every deploy, and ends once every lane runs that code. The
gateway migrates at startup unless `MIGRATE=false`, so developers run a local
gateway build containing `0030` with `MIGRATE=false` (or not at all) until
`worker-local` runs that code.

Migration `0010_deepseek_flash.sql` moves Flash Vision catalog entries and user
preferences to `deepseek-flash`, carries over existing credit rates and capacity,
and retains historical rows for pinned messages/jobs. Deploy the API/Ops build
containing the new exact-slug agentic-loop certification with this migration.
Migration `0011_retire_deepseek_pro.sql` removes V4 Pro's catalog and operational
configuration directly. Its original seed remains in frozen `0001`; fresh
databases replay the removal before serving traffic.
`pnpm model:certify --provider deepseek --model deepseek-flash` records/replays
two live tool turns on DeepSeek's API (`DEEPSEEK_API_KEY`; last recorded on
the UAT host 2026-10-29); `pnpm model:certify --provider openrouter --model
meta/muse-ember-1.1` does the same on OpenRouter's Meta endpoint
(`OPENROUTER_API_KEY`; recorded 2026-12-15); `uv run --extra test python pipeline/scripts/smoke_deepseek_flash.py`
makes two additional small paid calls for image input and max thinking.

The initial schema in `0001_init.sql` creates the capacity table. Apply the Ops
role grants in §8, then enter each environment's limits through Ops before
allowing traffic. Runtime admission reads current limits without worker restarts.
Do not copy production capacity into another environment automatically.

Gateway env once those hostnames exist:

```
APP_URL=https://app.capynotebook.com
CORS_ALLOWED_ORIGINS=https://app.capynotebook.com
COLLABORATION_URL=wss://collab.capynotebook.com
COLLABORATION_ALLOWED_ORIGINS=https://app.capynotebook.com
```

Outside development and e2e the gateway refuses to boot when
`CORS_ALLOWED_ORIGINS` is empty or contains a `*` anywhere (a bare `*` or a
wildcard origin such as `https://*.example.com`): list exact origins.

Ops uses one read/auth role and one shared admin-actions role. The admin pool
opens lazily only after the application authorizes a registry Save or a
reconciliation request:

```
OPS_DATABASE_URL=postgres://capy_ops:<password>@<private-postgres-host>:5432/capy?sslmode=require
OPS_ADMIN_DATABASE_URL=postgres://capy_ops_admin:<password>@<private-postgres-host>:5432/capy?sslmode=require
OPS_INGEST_PRIMARY_ENVIRONMENT=production
# Optional: the same column-limited capy_ops role in the other app databases.
OPS_INGEST_UAT_DATABASE_URL=postgres://capy_ops:<password>@<uat-postgres-host>:5432/capy?sslmode=require
OPS_INGEST_LOCAL_DATABASE_URL=postgres://capy_ops:<password>@<local-postgres-host>:5432/capy?sslmode=require

`OPS_INGEST_PRIMARY_ENVIRONMENT` names which environment wrote the rows in
`OPS_DATABASE_URL`, and must equal the `CAPY_INGEST_ENVIRONMENT` of the queue
consumers pointed at that database: `production` here, `uat` in the UAT
resource, `local` in the local compose stack. Every ingest attempt, provider
call, and host sample is filtered on it. A mismatch is not rejected at startup
and raises no error: the ingest pages render one tab of zeros while the queue
counters, which are not environment-scoped, keep reporting real depth. Startup
does reject the secondary DSN that duplicates the primary, so leave
`OPS_INGEST_UAT_DATABASE_URL` unset when the primary is `uat`, and
`OPS_INGEST_LOCAL_DATABASE_URL` unset when it is `local`. Sharing one ingest
host does not merge the labels: the nonproduction project runs separate local
and UAT consumers that write `local` and `uat` into their own databases.
OPS_CF_ACCESS_ISSUER=https://<team-name>.cloudflareaccess.com
OPS_CF_ACCESS_AUDIENCE=<Access application AUD>
# OPS_CF_ACCESS_JWKS_URL defaults to <issuer>/cdn-cgi/access/certs
OPS_ACCESS_DISABLED=false
OPS_AUTH_DISABLED=false
OPS_UNSAFE_DEVELOPMENT=false
```

`OPS_ADMIN_DATABASE_URL` is stored as configuration at startup, but its shared
pool opens lazily from admin-only handlers. Viewer requests are rejected before
the credential is used.

Use `db` as the Postgres host: the Ops container joins the main stack's `capy`
network, where `db` is the database. A managed database must use its private
hostname. Do not add a public Postgres DNS record or tunnel hostname. The ops process does not run
migrations and must never receive the database owner URL. Deploy the gateway
migration first, then start ops.

Startup verifies both database sessions against their privilege contracts. It
rejects superusers, owner sessions with broad writes, inherited roles,
customer-content reads, direct operator-table writes, direct reconciliation
queue writes, table-level writes on any public relation, unexpected
column-level `INSERT`/`UPDATE`/`REFERENCES`, and `model_configs` DELETE. Missing
required column grants also stop startup. Local owner URLs are accepted only with
`APP_ENV=development` and `OPS_UNSAFE_DEVELOPMENT=true`. Auth bypasses also
require their individual `OPS_ACCESS_DISABLED=true` or
`OPS_AUTH_DISABLED=true` switch. None of these unsafe settings is accepted
outside development.

Set `VITE_CLERK_PUBLISHABLE_KEY` at image build time and `CLERK_SECRET_KEY` at
runtime. They must belong to the same Clerk instance as the product. Start the
service through **Deploy Ops**. Local development still uses the compose
`ops` profile. Do not set any database URL in browser
build arguments.

In Clerk, add `https://ops.capynotebook.com` to the production instance's allowed
origins and redirect URLs alongside `https://app.capynotebook.com`. The future
public site needs neither app API access nor a separate Clerk application. Do not create a second Clerk instance: the Clerk
subject must continue to match `users.id` and `operators.user_id`. The Clerk
webhook remains `https://api.capynotebook.com/webhooks/clerk`; ops does not accept
webhooks. Stripe remains `https://api.capynotebook.com/webhooks/stripe`. B2 CORS
`allowedOrigins` is the SPA origin, not `api.` or `ops.`.

Clerk's hosted Account Portal stays on (Clerk can switch off only the whole
portal) and Capy links to none of its pages (Q377). On the production instance,
and the same on UAT (§12.3):

1. In the user profile settings, turn off "delete account", so an account is
   deleted only through Capy's Settings with its 30-day grace; a Clerk-side
   deletion purges at once (Q375). It is off in the UAT app; set it on the
   production app at its setup.
2. Leave multi-factor authentication off: two-step verification waits until
   production launch is planned, since Clerk offers its factors only on a paid
   plan, and then needs Clerk's page linked or an in-app setup (Q373).
3. Leave Clerk's new-device check off, so sign-in has no device-trust step.

---

## 2. Cloudflare — rules

The zone's WAF custom rules, rate limiting rules, cache rules and response
header transform rules are code. One zone holds production and UAT, and
[`deploy/cloudflare/rules.json`](../deploy/cloudflare/rules.json) lists every
rule of those four phases for both environments. Applying the file to the
live zone is a deploy step: a commit that changes it is live only once someone
runs the apply below (then `--check`), with a ruleset-editing token for the
zone at deploy time.
`scripts/deploy/cloudflare_rules.py` applies the file or checks the zone
against it:

```bash
# A token for the capynotebook.com zone with Zone: Read, Zone WAF: Edit,
# Transform Rules: Edit and Cache Rules: Edit. The script never prints it.
export CLOUDFLARE_API_TOKEN=...
python3 scripts/deploy/cloudflare_rules.py --check   # exit 1 on any drift; writes nothing
python3 scripts/deploy/cloudflare_rules.py           # replace each drifted phase's rules with the file's
```

The file owns each phase it lists: the phase's entry point ruleset must hold
exactly the file's rules, in the file's order, matched by `ref`, and nothing
else. `--check` prints every difference: `+` a rule the zone lacks, `~` a rule
whose fields differ (both versions printed), `-` a live rule the file does not
list, or a changed order. An apply rewrites only the phases that drifted, then
reads them back. It refuses to delete a live-only rule unless given `--prune`:
fold a rule made in the dashboard into the file first (keep its live `ref`, so
it keeps its id), or prune it on purpose. If the readback still differs, the
API stores a field the file leaves out (a default it adds); copy that field
from the printed live version into the file. Change these rules only in the
file, through a commit, then apply; run `--check` after any dashboard visit.
Phases the file does not list stay manual: redirect rules (the old UAT host's
redirect in §1.0.2), configuration rules and Managed Transforms.

Before an apply that removes or replaces rules, save each phase's live rules
for rollback; rolling back is a `PUT` of the saved `rules` to the same entry
point. The file holds the UAT hosts' search-indexing exclusion from §1.0.2
(`capy_uat_app_noindex`, its live `ref`).

```bash
zone=$(curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  "https://api.cloudflare.com/client/v4/zones?name=capynotebook.com" | jq -r '.result[0].id')
for phase in http_request_firewall_custom http_ratelimit http_request_cache_settings http_response_headers_transform; do
  curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
    "https://api.cloudflare.com/client/v4/zones/$zone/rulesets/phases/$phase/entrypoint" > "before-$phase.json"
done
```

**Rate limiting rule** (Epo 2026-10-24, Q303; 2026-11-06, Q641). The zone is on
Cloudflare Free, which allows one rate limiting rule, counting 10 s and
blocking for 10 s; `scripts/deploy/test_cloudflare_rules.py` refuses a second.
It counts per IP with the data centre (`cf.colo.id`).

- `capy_public_api_rate_limit` covers `/api/public/` on every host of both
  environments: 100 requests in 10 s from one address, then blocked for 10 s.
  `/api/public/` is the costliest path a signed-out caller reaches (a public
  note read is up to about 2 MiB). It stops floods before
  the tunnel and Redis. It covers direct `/api/public/` calls only: the site
  Worker's own reads of `/api/public/` reach the origin without passing the
  zone's rate-limit phase (a same-zone subrequest, the Worker has no
  `global_fetch_strictly_public`); the Worker signs the visitor's address
  into each read and Go counts it per visitor and shared page, 300 a minute
  (Q244; [observability-metering.md](observability-metering.md#6-rate-limiting)).
Shared pages (`/share/`, `/w/`, `/p/`) have no edge limit, as Q310 first
decided: the gateway's per-visitor share-read class bounds what they read.
Everything else has no edge limit either. A rule must leave `/webhooks/` out: Stripe
and Clerk burst deliveries and retries from small sets of IPs, and rate
limiting them can lose subscription or identity events. Super Bot Fight Mode
and the managed WAF rulesets stay off until they are tested on chosen routes
(Q324).

**WAF custom rules.** `capy_block_internal_paths` blocks `/api/internal/` and
`/internal/` on every public host of both environments (`api`, `uat-api`,
`app`, `uat`, `collab`, `uat-collab`, `mcp`, `mcp-uat`). Nothing legitimate reaches
them through Cloudflare: retrieval and collaboration call the gateway on the
Docker network, the ingest hosts over WireGuard (`GATEWAY_URL` on the private
address), and the local lane over its private routes. A caller that needs an
internal route through a public host is a configuration error to fix, not a
rule to widen.

`capy_webhooks_skip_security`: requests under `/webhooks/` on the API hosts
(`api`, `uat-api`) from Stripe's or Svix's published webhook addresses skip
every security rule (the remaining custom rules, rate limiting, managed rules,
Super Bot Fight Mode, and Zone Lockdown, User Agent Blocking, Browser
Integrity Check, Hotlink Protection and Security Level). Clerk delivers its
webhooks through Svix, and its docs link Svix's whole list, so every region
is listed. A webhook from any other address gets the zone's ordinary rules.
The addresses come from:

- Stripe: <https://stripe.com/files/ips/ips_webhooks.json> (`WEBHOOKS`)
- Svix: <https://docs.svix.com/webhook-ips.json> (every region's list)

**Refresh at each deploy.** Before applying the rules, run
`python3 scripts/deploy/webhook_ranges.py`. It reads both published lists
and compares their union with the rule's `ip.src in {...}` set: exit 0 in
sync, 1 when they differ (each missing or extra address printed, then the
whole published union), 2 when a list cannot be read (retry; do not apply on
a guess). On a difference, replace the set at the end of the rule's
expression with the printed union (addresses and CIDRs separated by
spaces), run `python3 scripts/deploy/test_webhook_ranges.py` and
`python3 scripts/deploy/test_cloudflare_rules.py` (update the fixture lists
in the first to the new published lists), commit, and apply. Do the same
when either provider announces a change. A provider address missing from the
set shows up as challenged or blocked webhook deliveries in the provider's
dashboard and in Security → Events.

**Do not enable Bot Fight Mode.** It cannot be skipped per-path, so it
challenges webhook deliveries, which cannot solve a JavaScript challenge.

**Keep script injection off on the app zone:** Web Analytics' automatic
beacon (`static.cloudflareinsights.com`), Zaraz and Rocket Loader each add a
script to every page, which the public pages' script policy (§2.4) blocks
with a console error.

**Cache rules:** `capy_backend_hosts_bypass_cache` bypasses the cache for the
API, collaboration and ops hosts of both environments (`api`, `collab`, `ops`,
`uat-api`, `uat-collab`, `uat-ops`) entirely. A cached SSE or WebSocket
response breaks streaming. Cached operator responses can disclose one
operator's data to another. `capy_app_api_bypass_cache` does the same for the
app hosts' same-origin `/api/` (§1.0.1).

**Worker caching checks** (read-only; nothing here is set by Wrangler):

- Workers Routes for the zone list each app host's `/assets/*` on the
  assets Worker (`capy-notebook-assets-uat` / `-production`), the host's
  `/*` on the app Worker and `/api/*` on no script (§1.0.1).
- No Cache Rule, Page Rule or Compression Rule matches the app hosts'
  `/assets/*` or the Office host, and no Transform Rule adds
  `Cache-Control: no-transform` there: the edge decodes the Office Worker's
  brotli files for a client without brotli only while the response allows
  transforms.
- Caching → Tiered Cache governs only zone-cached, proxied origins (the
  bank assets host, for one); Smart Tiered Cache is available on every plan
  and is the setting to keep on. Workers Cache and Workers static assets
  tier on their own, and Regional Tiered Cache is an Enterprise add-on.

**Response header rules:** `capy_ops_no_store_noindex` sets
`Cache-Control: private, no-store` and
`X-Robots-Tag: noindex, nofollow, noarchive` on both ops hosts. Keep the
dashboard's HTML `robots` meta tag too. These headers prevent accidental cache
and search indexing; they are not access controls.
`capy_app_api_no_store_nosniff` sets the app hosts' `/api/` headers (§1.0.1).

### 2.1 Cloudflare Access for ops

Create a self-hosted Access application for `https://ops.capynotebook.com/*`.
Use an Allow policy that names each operator email, or a company identity
provider group that contains only operators. Do not use `Emails ending in` for
a mixed-use domain, and do not add a Bypass or Everyone policy. A short session
duration, such as eight hours, limits a forgotten browser session.

Add a second, `Service Auth` policy that allows only the smoke service token
(Zero Trust → Access → Service Auth). Its client id and secret go in
`UAT_OPS_ACCESS_CLIENT_ID`/`UAT_OPS_ACCESS_CLIENT_SECRET`; `pnpm review:uat:smoke`
sends them to prove the gate lets an allowed caller through. The token carries
no email, so the ops service treats it like any other Access identity and Clerk
still applies.

Copy the application audience tag from the Access application's overview into
`OPS_CF_ACCESS_AUDIENCE`. Copy the Zero Trust team domain, for example
`acme.cloudflareaccess.com`, and use it as the issuer:

```
team domain:          acme.cloudflareaccess.com
OPS_CF_ACCESS_ISSUER: https://acme.cloudflareaccess.com
```

The service derives the JWKS URL as
`https://acme.cloudflareaccess.com/cdn-cgi/access/certs`.
The audience is application-specific. The team domain is account-specific.
Using the account id, zone id, application name, or hostname in either field
causes every request to fail JWT verification.

Access is the first gate, not the application identity. The ops service verifies
the signed `Cf-Access-Jwt-Assertion` against the remote JWKS, including issuer,
audience, and time claims, before it serves static files or API responses. The
static shell must load before Clerk can produce a bearer token. Clerk and the
`operators` check therefore apply to `/api/ops/*`, not to the static shell. An
API request must pass all three checks.

The Access identity and Clerk identity are intentionally independent. Access
decides who may reach the origin. Clerk supplies the product user id checked
against `operators`. Their email addresses are not required to match, so either
gate can be revoked without coupling the two identity systems.

Keep the Access application in front of static files and `/api/*`. Do not
add a bypass policy for `/healthz` at Cloudflare. Docker calls the health route
on the private container network. The public hostname still requires Access.

Test both failure paths before granting an operator row (`pnpm review:uat:smoke`
covers 1 and 2 with the service token):

1. An email outside the Access policy must stop at Cloudflare.
2. An allowed Access identity without a Clerk session can load the sign-in
   shell, but `/api/ops/session` must receive `401`.
3. A valid Clerk user missing from `operators` must receive `403`.
4. A `viewer` without `write_registry` must receive `403` from registry Save
   without opening the writer database pool.

**Timeouts:** the default 100 s orange-cloud proxy read timeout will cut long
chat streams. Upload bytes go to the bucket, not through the API host.
Parser traffic stays on WireGuard and does not cross Cloudflare. The tunnel
reaches the gateway directly, with no proxy and no read timeout of its own in
between.

### 2.2 Drive import worker

Google Drive and OneDrive imports run on the ingest host as the `import` job
type of the pipeline's Postgres `jobs` queue (`import-worker` in
`deploy/docker-compose.ingest-host.yml`, `import-worker-local` / `-uat` in the
nonprod stack). The gateway writes the import row, its upload reservation and
the queue job in one transaction; the worker asks the gateway for a download
grant, streams the provider file into the attempt's incoming B2 object with the
host's own B2 credentials, and reports completion so the gateway finalizes the
file and enqueues the normal parse or ingest job. A parse or ingest job only
exists once the bytes are in B2, and import work takes its own capacity slot so
a slow download never holds an ingest slot.

The worker reaches the gateway's `/api/internal/import/*` routes with
`GATEWAY_URL` and the gateway's `PIPELINE_SECRET`. Production publishes the
gateway on `CAPY_PRIVATE_BIND_ADDRESS:8080` next to Postgres and Redis, so the
ingest host uses `http://10.77.0.1:8080`; the nonprod queue env files carry each
environment's own gateway URL and secret. That publication exposes the whole
gateway API to the ingest host, not only `/api/internal/`; the host is trusted
infrastructure, so no further gate is added. An empty `PIPELINE_SECRET` on the
gateway disables new imports with `503` instead of creating stranded
reservations.

The parse coordinator carries the same two values in every environment, for
the handoff of a converted legacy Office file
(`POST /api/internal/files/convert`,
[agentic-retrieval.md](agentic-retrieval.md#legacy-office-conversion)).
`deploy/docker-compose.ingest-host.yml` requires both on `parse-coordinator`,
the nonprod coordinators read them from their environment's queue env file as
the import workers do, and the local `deploy/docker-compose.yml` sets them on
its coordinator. The secret is not scoped to that route: it opens every
`/api/internal/*` route of that environment's gateway (the agent's writes,
trash, imports, provider-call settlement), and the retrieval service requires
the same value on its inbound requests. The coordinator calls only the
conversion route. A coordinator without either value converts nothing: each
attempt fails as a retryable fault before LibreOffice runs, so a legacy file
ends `failed` once the parse job's two attempts are spent and waits for its
owner's Retry processing. Production's compose file refuses to start the
coordinator without them.

Deployment order for this change: the ingest host goes before the gateway. A
gateway with the conversion route queues `legacy_convert` jobs, and a
coordinator from before the change refuses that plan as unknown, which fails
every legacy upload for good. A new coordinator in front of an old gateway is
harmless, since the old gateway queues no such job. **Deploy ingest** deploys
only the revision the backend already serves (it verifies the running
backend), so where the workflows are used, stop the environment's parse
coordinator before the app deploy and keep it stopped until **Deploy ingest**
activates the matching release, as §4 does for migration `0038`; parse jobs
queued meanwhile wait as pending.

Every pipeline process (retrieval, the ingest, parse and import workers) refuses
to start with a `PIPELINE_SECRET` or `PARSER_TOKEN` set shorter than 32
characters, and the parser with a shorter `PARSER_TOKEN`, unless `APP_ENV` is
`development` or `e2e`; a missing `APP_ENV` is checked (`pipeline/config.py`
`secret`, `parser/app.py`; Epo 2026-10-24, the gateway's own rule). UAT, the
shared non-production parser and production all run with `APP_ENV=production`,
so their values must be at least 32 characters (`openssl rand -hex 32`) before a
release with this rule deploys; local development keeps `dev-pipeline-secret`.

Retry scheduling lives on the `jobs` row (three attempts, 30 s doubling
backoff, `CAPY_IMPORT_JOB_TIMEOUT` per attempt). The gateway's twelve-minute
attempt lease only fences stale callbacks: a retryable failure releases it before
the requeue, a terminal failure or an exhausted budget closes the import and
releases its reservation, and a worker that finds the lease still held by a
reaped predecessor waits out the remaining lease (the gateway's `Retry-After`)
without spending an attempt. A `too_many_ingest_leases` answer at completion also
waits without spending an attempt: the worker releases the gateway lease and
backs off by `Retry-After`; the object is already promoted, so the next claim
resumes at completion without downloading again. Import upload sessions expire after one hour, so the
upload-session sweeper frees within the hour a reservation whose worker died
with its budget spent. One import request carries at most 20 files, the
per-actor ingest lease cap.

Download URLs the gateway did not build itself (Microsoft's preauthenticated
URL, every redirect) are checked per hop: the host must match a suffix in
`CAPY_IMPORT_DOWNLOAD_HOSTS`, every resolved address must be public, and the
connection goes to that validated address with the hostname as SNI so a second
lookup cannot redirect it. A redirect that changes origin drops the bearer
token. Providers move download tiers without notice (OneDrive personal answers
on `microsoftpersonalcontent.com`), so extend the host list in the environment
rather than in code.

### 2.3 Interactive block frame

A note's interactive HTML block runs its snippet in a sandboxed iframe that
loads `embed/index.html` from a Cloudflare Pages project. `pages.dev` is a
public suffix, so the frame is a site of its own: the browser gives it its own
process, and a runaway snippet cannot freeze the app's tab. `embed/_headers`
sends the CSP (inline script and style, scripts, stylesheets and fonts from
`https://cdnjs.cloudflare.com`, `https://cdn.jsdelivr.net`, `https://esm.sh`
and `https://unpkg.com`, `data:` and `blob:` images, `data:` fonts, no worker
and no other request; SECURITY.md path 11 has the residual risk), `nosniff`,
`no-referrer` and `X-DNS-Prefetch-Control: off`. Every place that serves the
frame reads this one file: Pages, `vite-embed.ts` and the playground's
`/embed/`. It sets no `frame-ancestors`: the same file
serves both environments and every per-deployment URL, and the frame holds
nothing another site could take.

`deploy-environment.yml` uploads `embed/` with `wrangler pages deploy` in the
`site` job, at the deployed revision and before the SPA Worker, so promotion
carries it to production too. One project serves both environments: production
deploys to the project's production branch `production`
(`https://capy-embed.pages.dev`), UAT to the branch `uat`, whose alias is
`https://uat.capy-embed.pages.dev`. The SPA build reads the frame origin from
`VITE_EMBED_ORIGIN`.

First setup, once, by hand:

1. Create the project:
   ```bash
   npx wrangler@4.149.0 pages project create capy-embed --production-branch production
   ```
   If `capy-embed.pages.dev` is taken, Cloudflare adds a suffix to the
   subdomain. Use the hostname shown under Workers & Pages → `capy-embed` in
   step 3. The `uat` alias appears with the first UAT deploy.
2. Give the deploy token (`CLOUDFLARE_API_TOKEN`, both GitHub environments) the
   account permission **Cloudflare Pages: Edit** next to its Workers
   permissions.
3. Set the GitHub variables in both environments through `deploy/.env.uat`,
   `deploy/.env.prod` and `pnpm env:push` (§12.7):

   | Variable | `uat` | `production` |
   | --- | --- | --- |
   | `EMBED_PAGES_PROJECT` | `capy-embed` | `capy-embed` |
   | `VITE_EMBED_ORIGIN` | `https://uat.capy-embed.pages.dev` | `https://capy-embed.pages.dev` |

   The SPA build fails without `VITE_EMBED_ORIGIN` and the frame step without
   `EMBED_PAGES_PROJECT`. `VITE_EMBED_ORIGIN` is a bare origin with no
   trailing slash; the app loads `${VITE_EMBED_ORIGIN}/`.
4. Turn off Cloudflare Access on the project's preview deployments: Workers &
   Pages → `capy-embed` → Settings → General → Access policy → disable (or
   delete its application under Zero Trust → Access → Applications). The `uat`
   alias is a preview deployment, and Cloudflare puts previews behind Access by
   default; Access answers with a login page that sends
   `frame-ancestors 'none'`, so the browser refuses to frame it and every
   interactive block on UAT is blank. The production branch is not covered by
   that policy. Previews hold nothing private, so they stay public. A custom
   domain under `capynotebook.com` is not an alternative: it is the same site
   as the app.

Local development: `pnpm dev` serves `embed/` at `VITE_EMBED_ORIGIN` when that
is a loopback `http` origin (`vite-embed.ts`), with the headers from
`_headers`. `deploy/.env.example` uses `http://127.0.0.1:5180` while the app
runs on `localhost`; another port alone would be the same site. The Playwright
configs serve their own frame on `localhost` next to the app's `127.0.0.1`.

### 2.4 App page policies

Two content security policies, both built once per SPA build by
`vite-image-policy.ts` from configuration the deploy already has:

- **Images, report-only, everywhere.** The SPA's pages and the pages the site
  Worker renders are sent with `Content-Security-Policy-Report-Only` listing
  the only places a page may draw an image or CSS `url()` from: `'self'`,
  `data:`, `blob:`, the environment's bucket, the `BANK_ASSETS_URL` base,
  `https://img.clerk.com` (avatars), `https://i.ytimg.com` (YouTube
  posters) and, in a build that has `VITE_KLIPY_KEY`, `https://*.klipy.com`
  (the workspace canvas's GIFs and stickers, §11.1). It stays report-only.
- **Scripts, enforced on the Worker's pages.** The share, summary and error
  pages the site Worker renders are also sent with an enforced
  `Content-Security-Policy` (`pagePolicy`):
  - `script-src` names only `'self'` and this
    PostHog project's script assets (`/static/` and
    `/array/{VITE_POSTHOG_KEY}/config.js` on the host posthog-js loads them
    from, `src/lib/posthogHost.ts`: `https://{eu|us}-assets.i.posthog.com` for
    PostHog Cloud, the proxy itself otherwise). No `'unsafe-inline'` and no
    `'unsafe-eval'`: the Worker adds the SHA-256 of each inline script its own
    template holds, so markup a render writes into the page never runs. A
    build's `share.html` and `summary.html` (the error pages' template) hold
    one, the classic theme script, kept inline so the page paints in the
    chosen style and theme from the first frame instead of after its bundle
    loads (Epo 2026-10-17; Vite would bundle a module script into the entry).
    The templates are never pages of their own: `/share.html`, `/summary.html`
    and `/summary` run the Worker first and answer the 404 page.
    The dev server's templates also carry React's refresh preamble. The SPA's
    and the share pages' scripts set Zod to `jitless` first
    (`src/lib/zodJitless.ts`, on the global settings zod reads when it loads,
    so the entry imports no zod), so Zod never probes `new Function` (the
    summary and error pages' script builds no schema);
  - `script-src-attr 'none'` (no event-handler attributes),
    `worker-src 'self' blob:` (only clerk-js's timer worker was known to need
    `blob:`; the pages run clean without it locally, and it stays for PostHog's
    lazy extensions, which only a deployed page can check),
    `style-src 'self' 'unsafe-inline'` (the Worker inlines the page's CSS;
    MathLive and Mermaid write style attributes),
    `frame-src` `VITE_EMBED_ORIGIN` and `https://www.youtube-nocookie.com`,
    `form-action 'self'`, `object-src 'none'` and `base-uri 'none'`;
  - `frame-ancestors 'self'`: only the app may frame these pages, and
    nothing in it does today, so an outside site (an LMS, a blog) cannot
    embed a shared quiz or note;

  The SPA gets the same `script-src` report-only, inside its image header,
  plus Clerk's packages on its frontend API (`https://{host}/npm/@clerk/`, the
  host decoded from `VITE_CLERK_PUBLISHABLE_KEY`, and a key that names no plain
  host fails the build; no page the Worker renders loads Clerk, Epo 2026-11-06,
  Q668), `https://challenges.cloudflare.com` (Clerk's Turnstile on sign-up) and
  `https://apis.google.com` (the Drive picker) and `'wasm-unsafe-eval'`
  (ManimGX's film engine compiles WebAssembly in `/films/engine-frame.html`),
  to learn what the app itself would need before anything there is enforced.

Go's own HTML behind `/api/*` (the unsubscribe page) has no images and no
policy. The values reach the pages two ways:

- Workers Assets serves the SPA's HTML, so the client build appends a `/*`
  rule to `dist/_headers` (after `public/_headers`) with the report-only
  `appPolicy`. With `html_handling: "none"`, every SPA page, `/` included, is
  the single-page-application fallback, so the whole SPA's policy rests on
  Workers Assets applying `_headers` to that fallback, which only a deployed
  check can see (UAT checklist §7). If it does not, the fallback plan is to
  run the site Worker first on every path but the static files
  (`run_worker_first` with exclusions such as `!/assets/*`) and set the
  header there, at the cost of one Worker call per page load. Rules after it
  detach the header (`! Content-Security-Policy-Report-Only`) from the static
  files (`/assets/*`, `/icons/*`, `/mathlive/*`, `/favicon.svg`): only
  documents and workers apply a policy, and on every chunk, stylesheet and
  font it cost about 18 KB of headers per shared page. The worker scripts
  under `/assets/` (drafts, source analysis and PDF.js, CSV, DOCX, export,
  the Office engine) therefore run without it.
- Worker responses get no `_headers`, so the share, summary and error pages
  the site Worker renders read both values from the share renderer bundle
  (`IMAGE_POLICY` and `PAGE_POLICY`, `src/share/server.tsx`) and set them in
  `workers/site/handler.ts`, on GET and HEAD alike.

Nothing is set by hand. The hosts come from configuration:

- the bucket from `B2_BUCKET` and `B2_ENDPOINT`, addressed like Go's
  presigner: `https://{bucket}.{endpoint host}`, or the bucket's path on the
  endpoint when `B2_FORCE_PATH_STYLE=true`. The manifest gives these three to
  the `build` target;
- the bank from `VITE_BANK_ASSETS_URL`, which `scripts/env/config.py` builds
  from `BANK_ASSETS_URL`: its origin, or its path on the host when the base
  has one (a shared host such as `f003.backblazeb2.com/file/…`);
- Clerk, PostHog and the embed frame from the variables the SPA build already
  reads (`VITE_CLERK_PUBLISHABLE_KEY`, `VITE_POSTHOG_KEY`,
  `VITE_POSTHOG_HOST`, `VITE_EMBED_ORIGIN`);
- reports from both policies go to the `capy-web` Sentry project's security
  endpoint, derived from `VITE_SENTRY_DSN` and tagged with `VITE_APP_ENV`
  (`https://{host}/api/{project}/security/?sentry_key=…&sentry_environment=…`).

A `uat` or `production` build (`VITE_APP_ENV`) fails when `B2_BUCKET`,
`B2_ENDPOINT` or `VITE_SENTRY_DSN` is empty, so a deployed policy always names
its bucket and reports somewhere. Local and e2e builds may leave them out; a
policy without a DSN only logs to the browser console. Each report carries the
page's full path, so a report from a shared page includes its link token;
Sentry scrubs those paths (§5 step 9).

A new image host goes into `imageSources` (and its test) before any page uses
it; a new script or frame host on a public page goes into `scriptSources` or
`pagePolicy` (and `workers/site/scriptPolicy.test.ts`) first, never as
`'unsafe-inline'` or `'unsafe-eval'`. A blocked script shows in the console as
`Refused to load the script` or `Refused to execute inline script`, and as a
`capy-web` security report. The HTML embed frame, the Office runtime and Ops
keep their own policies (§2.3, `workers/office/_headers`, the Ops application
below).

### 2.5 MCP hosts and Clerk OAuth

The MCP endpoint for outside agents (`openwiki/mcp.md`) runs in the gateway
process on its own hosts: `mcp-uat.capynotebook.com` for UAT and
`mcp.capynotebook.com` for production (D4). Nothing in this section is done by
a deploy; do it once per environment, UAT first, in this order.

1. **Clerk: OAuth applications** (the environment's Clerk instance, Dashboard
   → OAuth applications → Settings; Clerk's names, checked against its docs
   on 2026-12-01, not against the dashboard):
   - Under **Client onboarding**, turn on **Publish CIMD support** (Client ID
     Metadata Documents; Claude and ChatGPT use them) and **Publish DCR
     support** (dynamic client registration; Cursor and VS Code register only
     this way). Both are open to any client, with no allowlist (D20). Keep **Require PKCE** on (S256)
     and the consent screen on; Clerk keeps it on for CIMD and DCR clients.
   - Keep JWT access tokens on ("Generate access tokens as JWTs"): the
     gateway verifies tokens itself and cannot read opaque ones.
   - Add the custom scopes `capy:read` (read the user's Capy content) and
     `capy:write` (change it), and no others (D5).
   - Check afterwards that the instance's
     `https://<frontend api>/.well-known/oauth-authorization-server` lists
     `"client_id_metadata_document_supported": true`, a `registration_endpoint`,
     `"none"` in `token_endpoint_auth_methods_supported` (Claude needs both
     CIMD values or it falls back to DCR) and the two scopes in
     `scopes_supported`. On 2026-12-01 the dev and UAT instances listed
     `"none"` and `authorization_response_iss_parameter_supported: true`, but
     neither CIMD, a registration endpoint nor the scopes.
2. **Clerk: the MCP server entry** (Dashboard → Agents → MCP servers): add
   the server with resource URL `https://mcp-uat.capynotebook.com/mcp`
   (production `https://mcp.capynotebook.com/mcp`), exactly as users will
   type it, with no trailing slash. Clerk then puts it in each token's `aud`;
   the gateway compares it byte for byte with `MCP_RESOURCE_URL`.
3. **Environment.** Generate the download links' key first: add the `app`
   secret `MCP_LINK_SECRET` (`openssl rand -hex 32`, one value per
   environment, held by the gateway alone and never given to the site Worker)
   to `deploy/.env.<env>` and push it (`pnpm env:push`, secret-rotation.md).
   Then set the three `app` variables in the GitHub environment
   (`deploy/.env.uat.example` and `.env.prod.example` hold the values):
   `MCP_HOSTS` (the MCP host name), `MCP_RESOURCE_URL` (the URL from step 2)
   and `MCP_CLERK_ISSUER` (the instance's Frontend API origin,
   `https://clerk.uat.capynotebook.com` or `https://clerk.capynotebook.com`).
   All three or none; with them the gateway refuses to start without a
   `MCP_LINK_SECRET` of at least 32 characters or without `SUPPORT_EMAIL`
   (the `app` variable `support@capynotebook.com`, where `send_feedback`'s
   4-hourly digest goes), and needs `CLERK_SECRET_KEY`, through which it
   reads the instance's signing keys.
4. **DNS and tunnel.** Add a public hostname `mcp-uat` (`mcp`) on the
   environment's tunnel with service `http://127.0.0.1:8080`, like the API
   host (§1.1 Tunnel ingress); Cloudflare creates the proxied CNAME. Set no
   `httpHostHeader`: the gateway sends a request to the MCP handler only when
   its `Host` is an MCP host, and every other host answers 404 to `/mcp`,
   `/dl/*`, `/ul/*` and `/.well-known/*`; `/healthz` answers on every host.
   The gateway must keep running in its container (not host networking): the
   MCP SDK refuses a non-loopback `Host` on a connection that arrives on a
   loopback address. One gateway process serves the MCP hosts: an upload
   link's claim lives in that process's memory (`openwiki/mcp.md`, Upload
   links), so a restart forgets the links of the last 15 minutes (their PUT
   answers 404 asking the agent for a new link), and a second gateway replica
   behind the tunnel would answer 404 to the links the other minted. Moving to
   replicas needs the claims in a shared store first.
5. **Edge rules.** `capy_block_internal_paths` in `deploy/cloudflare/rules.json`
   lists both MCP hosts; apply the file and run `--check` (§2). The MCP hosts
   are not in `capy_backend_hosts_bypass_cache`: none of their responses has a
   cacheable extension.
6. **Claude's egress.** Claude's requests, OAuth discovery included, come from
   `160.79.104.0/21`. No rule may challenge or block that range on the MCP
   hosts or on the Clerk Frontend API host (Bot Fight Mode, a WAF rule, a
   challenge), and the `Mcp-Method`, `Mcp-Name` and `MCP-Protocol-Version`
   request headers must reach the origin unchanged. Claude allows 10 s for
   discovery, registration and token calls.
7. **Check** (UAT): `curl -si https://mcp-uat.capynotebook.com/mcp -X POST`
   answers 401 with `WWW-Authenticate: Bearer resource_metadata="https://mcp-uat.capynotebook.com/.well-known/oauth-protected-resource"`;
   that URL answers the metadata naming the Clerk issuer;
   `POST https://uat-api.capynotebook.com/mcp` answers Go's 404 (the gateway
   serves MCP on the MCP hosts only; the app host's `/mcp` is the Worker's
   page, not Go). Then connect Claude.ai, ChatGPT, Claude Code and Cursor with
   a test account, call `list_workspaces`, revoke the connection in Settings →
   Connected apps and confirm the next call, and one with a freshly refreshed
   token, answer 403 `connection_revoked` (phase 0's done-when,
   `todo-mcp.md`). Clerk's sign-in and consent run on the account portal
   (`accounts.uat`), behind Clerk's own Cloudflare: a headless or embedded
   browser gets a "not a robot" box there, so sign in from an ordinary
   browser. First done 2026-12-03 with a scripted DCR client.

---

## 3. Origin lockdown

Until this is done, `CF-Connecting-IP` is forgeable and every IP-keyed rate
limit — edge and application — can be bypassed by hitting the origin directly.

Pick one:

- **Cloudflare Tunnel (what both app hosts use).** §1.1: the tunnel reaches
  `127.0.0.1:8080` / `:1234` / `:8082` and sshd. The origin needs no inbound
  ports for the app and its IP is never published.
- **Firewall allowlist.** Restrict :80/:443 to Cloudflare's published IP ranges
  and enable **Authenticated Origin Pulls**. Requires re-checking the ranges
  periodically.

### 3.1 Host lockdown: SSH and firewalls

Both hosts' SSH and firewall settings are code: `deploy/ansible/app-host`
(UAT's app host, and production's) and `deploy/ansible/ingest-host`.
A rebuilt host gets them back from one playbook run, and a host changed by
hand drifts back on the next one.

**SSH, both hosts: key-only.** Both playbooks install
`deploy/ansible/shared/sshd-key-only.conf` as
`/etc/ssh/sshd_config.d/10-capy-key-only.conf`: `PasswordAuthentication no`,
`KbdInteractiveAuthentication no`, `PermitRootLogin prohibit-password` and
`X11Forwarding no`. sshd keeps the first value it reads and Debian's
`sshd_config` includes its drop-ins before its own settings, so this file wins
over the stock `PermitRootLogin yes` and over a cloud image's
`50-cloud-init.conf`. The copy is checked with `sshd -t -f`, and the handler
runs `sshd -t` on the whole configuration before it reloads sshd; a reload
keeps open sessions. The play refuses while root has no authorized key. On the
ingest host it also removes the old `90-capy-ingest.conf`, which kept password
logins on. Port 22 stays open to all: restricting it to an admin or WireGuard
range is not decided. Ansible itself connects as root with a key.

**App host firewall: ufw.** The playbook installs ufw and enables it at boot,
denying inbound by default and allowing outbound. What stays reachable:

- SSH on 22, from anywhere, IPv4 and IPv6. The CI deploy key works only from
  loopback, through the Access tunnel (§1.1); root logs in directly.
- WireGuard on UDP 51820, from the ingest host's public address only.
- Loopback and established traffic (ufw's built-in rules). `cloudflared` only
  connects out, and reaches sshd and the ports the stack publishes on
  `127.0.0.1`. Nothing else: the playbook deletes the rule that let Docker
  networks reach the host, which only Coolify's Sentinel needed.
- The database, Redis and gateway published on the WireGuard address, which
  the ingest host reaches over the link (and GitHub runners through it, by SSH
  to the ingest host). Docker forwards published ports before ufw sees them,
  so ufw neither blocks nor protects them.

That last point is why the public interface needs its own rule. The playbook
appends a `DOCKER-USER` block to ufw's `after.rules` (IPv4) and `after6.rules`
(IPv6) that drops every new connection arriving on the public interface (the
default route's, `eth0` on the UAT VM) for any container, whatever the port or
protocol, including any port a compose file publishes later. Replies to the
containers' own outbound connections, the cloudflared tunnel among them, are
not new and pass. ufw creates and refills the chain at
boot and on every reload, and Docker keeps the chain's rules when it restarts, so the rule
survives both. The WireGuard address's services, traffic between containers
and the tunnel's loopback hop are not on the public interface.

**Ingest host firewall: nftables.** `templates/nftables.conf.j2` stays the only
firewall there (no ufw beside it). Its input chain drops by default and accepts
loopback, established traffic, ICMP, SSH on 22 (open to all), the WireGuard UDP
port and everything arriving on `wg0`. Its forward chain's drop policy keeps
any port a container publishes closed, TCP and UDP, IPv4 and IPv6: the job
DOCKER-USER does on the app host. `nftables.service` loads it at boot and Docker
never edits the table. The output chain's parser rule is §7.4.

`pipeline/tests/test_host_hardening.py` keeps all of this in the playbooks.

**Ptrace, both hosts.** Both playbooks set `kernel.yama.ptrace_scope=1` in
`/etc/sysctl.d/60-capy-ptrace.conf`: a process can trace only its own
descendants. On the app host the task carries the `sysctl` tag, so
`ansible-playbook playbook.yml --tags sysctl` applies it alone; check it with
`sysctl kernel.yama.ptrace_scope`.

**Applying, lockout-safe.** Run from the playbook's directory with its ignored
`inventory.yml` (the README lists the values). The `ssh` and `firewall` tags
apply only these tasks. Use them on hosts that already run: a full ingest-host
run also rewrites `/etc/docker/daemon.json` and restarts Docker when it differs.

1. Prove the key works before anything else:
   `ssh -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no root@<host> true`.
2. Open a root session on the host and keep it open until step 5. An
   established session survives the sshd reload and ufw's enable. The
   provider's console is the fallback.
3. Review, then apply:
   ```bash
   ansible-playbook playbook.yml --tags ssh,firewall --check --diff
   ansible-playbook playbook.yml --tags ssh,firewall
   ```
   A check run cannot evaluate the ufw tasks on a host without ufw. Install
   it first there (`apt-get install ufw`); it stays inactive until the play
   enables it.
4. In a second terminal, log in again with the key, and confirm a password
   login is refused before it asks: `ssh -o PubkeyAuthentication=no root@<host>`
   answers `Permission denied (publickey)`.
5. Verify, then close the first session:
   - `sshd -T | grep -E '^(permitrootlogin|passwordauthentication|kbdinteractiveauthentication) '`
     prints `without-password`, `no`, `no`.
   - App host: `ufw status verbose` shows `active`, `deny (incoming)`, 22/tcp
     open to all (v4 and v6) and 51820/udp from the ingest host;
     `iptables -S DOCKER-USER` and `ip6tables -S DOCKER-USER` each list one
     `--ctstate NEW` drop on the public interface; from outside, port 8000 and
     443/udp on the host's public address time out while the app hostnames
     still load through the tunnel; from the ingest host,
     `curl --fail http://<app WireGuard address>:8080/healthz` answers;
     `pnpm review:uat:smoke` passes and a Deploy UAT runs;
     `ss -ltn` shows Docker publishing only on `127.0.0.1` and the WireGuard
     address.
   - Ingest host: `nft list table inet capy_ingest_filter` is unchanged, and
     the next Deploy ingest (SSH as the service account) succeeds.

**Rolling back.** SSH: delete `/etc/ssh/sshd_config.d/10-capy-key-only.conf`
and `systemctl reload ssh` from the open session or the console. ufw:
`ufw disable` stops filtering inbound; it also sets the `FORWARD` policy to
`ACCEPT`, so put Docker's back with `iptables -P FORWARD DROP` and
`ip6tables -P FORWARD DROP`. The `DOCKER-USER` drops stay until
`iptables -F DOCKER-USER` and `ip6tables -F DOCKER-USER`; remove the
`CAPY DOCKER-USER` block from `/etc/ufw/after.rules` and `after6.rules` to keep
them off after a reboot. The ingest host's nftables rules are unchanged by this
playbook revision.

---

## 4. User-file bucket (Cloudflare R2)

Each environment keeps its uploads, sources, thumbnails and caches in its own
private R2 bucket (Q474). The settings keep their `B2_*` names, and after the
cutover those names point at the R2 bucket (Q487). The knowledge-base and
question-bank buckets stay on Backblaze B2 (§4.1, §7.3). UAT reads its B2
bucket `capy-notebook-uat` until the cutover, and that bucket stays afterwards
until Epo deletes it by hand (Q486). Until then the UAT journeys and verifier
accept a `*.backblazeb2.com` endpoint as well. The gateway always accepts one,
because the bank buckets use the same constructor, and the pipeline has no host
check. Production has no user-file bucket yet: create it from these steps when
production is set up (Q485).

1. Create the bucket in the R2 dashboard: jurisdiction EU, Standard storage
   class. Keep its public access off, with no r2.dev URL and no custom domain.
   A public bucket makes every presigned URL pointless.
2. Create an account API token (R2 → Manage API tokens) with **Object Read &
   Write** on that bucket only, and no admin permissions (Q488). Its S3 access
   key ID and secret access key become `B2_KEY_ID` / `B2_APP_KEY`. The secret
   is shown once. The app, the ingest queue and the UAT verifier share the
   environment's pair. A token that can read or change bucket settings is never
   a runtime key.
3. Set `B2_ENDPOINT` to the S3 API URL without the bucket
   (`https://<account>.eu.r2.cloudflarestorage.com` for an EU bucket),
   `B2_REGION` to `auto`, and `B2_BUCKET`. R2 takes virtual-hosted and
   path-style addressing, so `B2_FORCE_PATH_STYLE` can stay unset. Keep
   `B2_PRESIGN_TTL` at its default 900 s: the lifetime of a browser upload's
   presigned PUT (Epo 2026-12-02: a 15-minute link in a one-hour upload) and
   of the PUT the collaboration service writes a source refresh candidate
   with. Set `B2_LINK_TTL` (default 300 s: read links, which the browser
   fetches as soon as they land). Browser uploads PUT their bytes straight to
   the bucket and the API only checks and promotes them
   ([backend-storage-quota](backend-storage-quota.md#reservations-and-clones)),
   so no upload body crosses the API host's Cloudflare proxy and nothing is
   held in the API's memory: an API instance can restart or scale out without
   losing an upload. A complete that reads an upload back (Office, images,
   films, text) spools it to the container's temp directory for the length of
   that one request; a process that dies mid-complete leaves the spool until
   the next start clears it (`RemoveUploadSpools`).
4. **CORS policy on the bucket.** The browser reads the bucket through
   presigned GETs and writes its uploads through presigned PUTs (Epo
   2026-12-02), so the bucket itself must allow the SPA origin. Paste the file
   for the bucket's environment into its CORS policy (Settings → CORS Policy)
   rather than hand-writing rules. It lists each origin exactly (Q484) and
   allows GET, HEAD and PUT, with the `content-type` header a PUT signs:

   | Bucket                | File                      | Origins                                                                            |
   | --------------------- | ------------------------- | ---------------------------------------------------------------------------------- |
   | UAT (local shares it) | `deploy/r2-cors.uat.json` | UAT SPA, `https://local.uat.capynotebook.com`, `localhost:5173`, `127.0.0.1:5173` |
   | production            | written with the bucket   | the same rule with only `https://app.capynotebook.com`                             |

   An expired or refused read link answers 403 without CORS headers, so the
   browser sees a failed fetch instead of a readable 403. The viewers already
   treat any failed fetch of a link as the retryable file error, and a refused
   upload PUT reads as an upload that did not finish (`upload_incomplete`).

   **UAT: done 2026-12-02.** UAT's R2 bucket `capynotebook-uat` (EU
   jurisdiction) carries `deploy/r2-cors.uat.json`: GET, HEAD and PUT for its
   four origins. A PUT preflight from `https://uat.capynotebook.com` answers
   204 and one from another origin 403. **Production: to do** when its bucket
   exists.

   Direct uploads land after UAT's R2 cutover (Epo 2026-12-02): UAT's B2
   bucket has no PUT rule. Epo's check that R2 enforces a presigned PUT's
   signed shape passed on 2026-12-02, run on `capynotebook-uat` with UAT's
   credentials: a PUT presigned by `blob.PresignPut` for an 11-byte
   `text/plain` body under `incoming/` was refused (403) with another
   `Content-Type`, with a 12-byte body and with a 10-byte body, and taken
   (200) with the signed shape; the object was deleted afterwards. The Go
   suite checks the same refusals against its stand-in S3
   (`server/internal/blob/blobtest`), which is not R2.

5. **Two lifecycle rules** (Settings → Object lifecycle rules):
   - prefix `incoming/`: delete objects 1 day after upload. These are browser
     uploads and drive imports that were never promoted, and converted legacy
     Office files (`incoming/legacy-convert/`) whose handoff the gateway did
     not take. The reaper normally deletes the first two a day after their
     upload expires, but the rule is required, not a backstop: a browser's
     PUT link stays valid 15 minutes, so one used again after its upload
     completed or was released writes a pending key no row queues, and only
     this rule deletes it.
   - the whole bucket: abort incomplete multipart uploads after 1 day. Edit
     R2's default rule down from 7 days. An aborted multipart upload is billed
     and never shows in the bucket listing.

   **UAT: done 2026-12-02** on `capynotebook-uat` (both rules).
   **Production: to do** when its bucket exists.

   R2 keeps no object versions, so a reaper delete frees the bytes at once and
   no version rule is needed.
6. **Read links set the response headers.** A short-lived read link asks the
   bucket for `response-content-type` and `response-content-disposition`
   (`blob.ReadHeaders`): the type from the key's extension, `inline` for PDF,
   raster images and audio, `attachment` for everything else. The bucket has to
   honour both overrides, or a file comes back with the type its uploader
   declared. Check it after each deploy that changes `server/internal/blob`
   ([UAT checklist §5](uat-activation-checklist.md#5-data-and-money)) with a
   GET that prints only the headers, `curl -s -o /dev/null -D - "$url"`: the
   link is signed for GET, so a HEAD (`curl -I`) is refused with a 403. The
   bucket also appears in the app's image policy (§2.4), so `B2_BUCKET`,
   `B2_ENDPOINT` and `B2_FORCE_PATH_STYLE` reach the SPA build too.

Do **not** put a current-object lifecycle rule on `captions/` or
`derived-text/`. Their database references and the blob reaper own cleanup;
unused reuse caches default to 90 days. The retired `previews/` and
`parse-bundles/` prefixes remain covered by the report-only orphan sweep.
Migration `0038` releases registered parse bundles through the deletion outbox
with a 15-minute reader grace.
For this migration, finish the measurement baseline and its cleanup, verify the
target environment has no pending/running parse, ingest or source-refresh jobs,
then stop its old parse coordinator and ingest worker before deploying the app.
Keep them stopped until **Deploy ingest** activates the matching new release.
Preparation accepts existing stopped consumers only at the recorded previous
SHA; the parser and newly activated consumers must still be running.
An old coordinator could otherwise upload a ZIP after migration deleted the
cache rows, fail the new cache-kind constraint, and leave an unregistered object.
The existing rule requiring local consumers to stop before changing the shared
nonproduction parser still applies. If deployment fails after migration 0038
commits, keep old consumers stopped while recovering the new release.

The required parse ZIP handoff stays in the parser/worker shared local volume.
The coordinator validates the local ZIP before handing it to ingest and never
copies it to B2. A job retains its verified source, and the ingest continuation
its bundle, across capacity waits and retries, then deletes them after
committed success or terminal failure. The worker's 5-minute idle sweep removes
leftovers older than `CAPY_PARSE_SPOOL_TTL_HOURS` (default 2) that no pending or
running job names. This release replaces `CAPY_PARSE_ZIP_TTL_HOURS` and
`CAPY_PARSE_SOURCE_TTL_HOURS`; delete either from GitHub environment variables
or host env files if it was ever set.

### 4.1 Knowledge-base bucket

The shared knowledge library's book PDFs live in their own bucket, not a prefix
of the app bucket, because the library is shared by UAT and production. The
deployed retrieval service holds a read-only key; only the loader on the
developer PC holds a key that can write.

1. Create the bucket `capy-notebook-knowledge-base`, **private**. It holds one
   object per book at `books/<sha256>.pdf` and one JPEG per shown figure at
   `figures/<sha256>/<page>_<box>.jpg`, which the loader stores at publish
   (Epo 2026-11-04); nothing else writes into it.
2. Two application keys, each **scoped to that bucket only**; each secret is
   shown once:
   - **Reader**, `listFiles` and `readFiles`: the retrieval service's
     `KNOWLEDGE_BASE_B2_KEY_ID`/`KNOWLEDGE_BASE_B2_APP_KEY`, in UAT and
     production alike. Because the bucket is shared, a writable key here would
     let either environment change the books every tenant renders.
   - **Writer**, `readFiles` and `writeFiles`: only in the developer PC's
     ignored `.env.local` as `KNOWLEDGE_BASE_B2_WRITER_KEY_ID` and
     `KNOWLEDGE_BASE_B2_WRITER_APP_KEY`, for the builder's source upload and
     the loader's figure crops (the read key lists the bucket for them). It
     never goes to GitHub or a host; a CI test fails if any deploy
     file names these variables.

   To rotate (and when moving from the former single writable key): create the
   new key, push it, redeploy retrieval in UAT and production, confirm a
   library page capture works, then delete the old key in B2.
3. Endpoint `https://s3.eu-central-003.backblazeb2.com`, region
   `eu-central-003`.
4. No CORS rules and no lifecycle rule. The browser never touches this bucket:
   `capture_library_page` renders a page server-side, Go proxies a figure's
   stored crop, and the books are permanent. Stale crops (a box moved at a
   republish, or a figure hidden later) stay unreachable; `crops --verify` in
   the loader lists them.
5. The five variables are **all or none**, enforced at import of
   `pipeline.config`: set all five and `capture_library_page` is offered;
   set none and the tool is simply unoffered. A **partial set raises while the
   module is imported**, so the retrieval service — the only service that
   declares these five, under `retrieval` in both Compose files — fails to
   start, which stops chat and generate in that environment. The ingest
   host's workers never receive them, so ingest keeps running. Paste all five in
   one save, or none:

   | Variable                     | Value                                        |
   | ---------------------------- | -------------------------------------------- |
   | `KNOWLEDGE_BASE_B2_ENDPOINT` | `https://s3.eu-central-003.backblazeb2.com`  |
   | `KNOWLEDGE_BASE_B2_REGION`   | `eu-central-003`                             |
   | `KNOWLEDGE_BASE_B2_BUCKET`   | `capy-notebook-knowledge-base`               |
   | `KNOWLEDGE_BASE_B2_KEY_ID`   | the reader key's id                          |
   | `KNOWLEDGE_BASE_B2_APP_KEY`  | the reader key's secret                      |

   All five carry the manifest targets `app` and `local` and are
   `required_for` `app`, so a UAT or production render fails when any is
   missing from GitHub; only `KNOWLEDGE_BASE_B2_KEY_ID` and
   `KNOWLEDGE_BASE_B2_APP_KEY` are manifest secrets, the other three are plain
   variables. Push them with `scripts/env/config.py push` from a file that
   holds only the keys being set (a blank value deletes the GitHub entry);
   `deploy/.env` carries them for the local stack. The library builder and
   loader on the developer PC read the same five names, plus the two writer
   variables, from the ignored project-root `.env.local`. Nothing else in the
   stack needs them.

### Ingest worker replicas

The dedicated-host Compose file defaults to four `worker` containers. Each
claims only `ingest` rows and runs exactly one direct-route or post-parse job.
Each has a 1 CPU, 1 GiB RAM, 1.25 GiB memory-plus-swap, and 128-process hard
ceiling. Embedding and summary calls are sequential inside each job; their
host-wide concurrency is at most four. PDF jobs open the source or repaired PDF
with PyMuPDF for heading retention and extraction confidence. Office jobs use
the page evidence frozen in the PDF-free v5 bundle. These are limits, not reserved
capacity; idle containers use little CPU or memory. The legacy app-host
debugging profile still defaults to one worker.

One `parse-coordinator` container supervises four child processes, each
claiming one `parse` row. Its container limit is 1 CPU, 512 MiB RAM, 768 MiB
memory-plus-swap, and 128 processes. A child spends most of its lifetime
waiting on the parser. It has two-connection sync and async pool ceilings; each
ingest worker retains the ordinary four/eight limits. `claim_job` filters by
type and uses `FOR UPDATE SKIP LOCKED`, so the pools never consume one another's
work.

Provider rate limits scale only with ingest workers. Parse coordinators have no
provider keys and accept only exact-vector donor reuse, so a donor requiring
re-embedding stays on the parse path and is handled later by ingest.

> Bucket reads are **not** in `usage_events` — the browser fetches presigned
> URLs directly and the gateway never sees the transfer. After the cutover R2
> charges no egress; its own operation counts in the Cloudflare dashboard are the
> only source. Set a billing notification.

---

## 5. Sentry

1. Create the organization in the **EU region**. The storage location is fixed
   at creation, projects cannot be transferred between regions, and moving
   means a whole new organization.
2. Create two projects: `capy-web` (browser) and `capy-backend`, shared by
   `SENTRY_DSN_GATEWAY`, `_RETRIEVAL`, `_WORKER`, `_COLLABORATION`, and the
   ingest host's `SENTRY_DSN`. Those four separate by the `service` tag each
   already sets. Add `capy-ops` when the Ops application is deployed (§8) — operator
   failures must not share product alert rules — and set `SENTRY_DSN_OPS` for
   the Go process and `VITE_SENTRY_DSN_OPS` for its browser build. A browser
   DSN is public and belongs only to a browser project.
3. UAT and production share these projects and separate by environment. Set
   `SENTRY_ENVIRONMENT=uat` in the UAT resource: its `APP_ENV` stays
   `production` (§12.2), so without this its errors land in production's
   bucket. Scope every alert rule to an environment.
4. For source map upload, set the `uat` / `production` environment secret
   `SENTRY_AUTH_TOKEN` (scopes: `project:releases`, `org:read`) and the
   variables `SENTRY_ORG`, `SENTRY_PROJECT=capy-web`, and
   `SENTRY_URL=https://de.sentry.io/`. The EU region needs that host; the US
   default uploads nothing the organization can resolve. Without maps every
   browser stack trace is minified and useless. `RELEASE_SHA` must be set
   for the upload to attach to a release.
5. Turn on **"Prevent Storing of IP Addresses"** in Security & Privacy. The
   SDK's `send_default_pii: false` stops the client sending one; confirm the
   server is not inferring it from the request.
6. Set an **inbound filter** for `AbortError` as a second line of defence
   behind the client-side `ignoreErrors`.
7. Set a spend cap. Default sampling can burn a month's quota in a day during
   an incident, which is exactly when reporting must not stop.
8. The app's page policies (§2.4) report to `capy-web`'s security endpoint,
   tagged by environment. Keep the project's default ignored sources for CSP
   reports on (Settings → Security Headers: browser extensions and local
   schemes), so extensions that inject images do not file reports. A report
   carries the full path of the page it came from, and on a shared page
   (`/share/{kind}/{token}`, `/w/{id}.{signature}`) that path holds the
   link's token.
9. Scrub share-link tokens before Sentry stores them: Settings → Security &
   Privacy → Advanced Data Scrubbing → Add Rule, method **Replace**, data
   type **Regex Matches**, source `$string`, regex
   `/(?:share|p)/(?:quizzes|flashcards|notes)/[^/?#\s"]+|/w/[^/?#\s"]+`.
   Do it once per project that receives browser reports (`capy-web`), before
   the first deploy that sends the policy; a report from a shared page should
   then show `[Filtered]` where the path was.
10. Sentry autofix (`.github/workflows/sentry-autofix.yml`): a new or
    regressed issue opens a GitHub issue that Claude answers with a draft fix
    PR or a comment with its findings. Sentry's own *Create a GitHub issue*
    alert action needs its Business plan, so the alert posts to a Worker
    instead (`workers/sentry-autofix`, `wrangler.sentry-autofix.jsonc`,
    `https://sentry-autofix.capynotebook.com`), which checks Sentry's
    signature, opens the issue and then adds the label `sentry-autofix`
    (repository label, already created). One open GitHub issue per Sentry
    issue: a repeat alert while it is open adds nothing.
    - **Deploy UAT** deploys the Worker; before that first deploy,
      `npx wrangler deploy --config wrangler.sentry-autofix.jsonc` does it by
      hand.
    - Make a fine-grained GitHub token for the Worker: repository
      `samyung0/capy-notebook` only, permission Issues read and write, with an
      expiry. Its issues are opened under your account, which the workflow
      accepts as the owner. Set it with
      `wrangler secret put GITHUB_TOKEN --config wrangler.sentry-autofix.jsonc`.
    - In Sentry (Settings → Custom Integrations → Create New Integration →
      Internal Integration): name it `Capy autofix`, webhook URL
      `https://sentry-autofix.capynotebook.com/`, turn on **Alert Rule
      Action**, no permissions or webhook subscriptions. Copy its Client
      Secret into
      `wrangler secret put SENTRY_CLIENT_SECRET --config wrangler.sentry-autofix.jsonc`.
    - Claude signs in by Workload Identity Federation, so no API key secret
      reaches the action. In the Claude Console (Settings → Workload
      identity), register the issuer `https://token.actions.githubusercontent.com`,
      create a service account in the workspace that pays for the runs, and a
      federation rule for it whose subject is
      `repo:samyung0/capy-notebook:ref:refs/heads/main` and audience
      `https://api.anthropic.com`.
    - In the repository, add the variables `ANTHROPIC_FEDERATION_RULE_ID`
      (`fdrl_…`), `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_SERVICE_ACCOUNT_ID`
      (`svac_…`) and `SENTRY_AUTOFIX_MODEL` (the model id), and install the
      Claude GitHub App, whose token opens the PR so CI runs on it. Protect
      `main` with a ruleset that blocks direct pushes.
    - Create one Alert per environment (`uat` now, `production` at launch),
      projects `capy-backend` and `capy-web`. When: *A new issue is created*
      or *The issue changes state from resolved to unresolved*. If (all):
      issue type is Error, level ≥ error. Then: *Send a notification via
      Capy autofix*. Action interval: one day.
    - The repository is public, so each GitHub issue shows the error's
      message, in-app stack frames, environment and release to anyone. Step
      9's scrubbing applies to what Sentry stores, not to the issue text.

---

## 6. PostHog

No project exists for local or UAT, and none is needed: an unset
`VITE_POSTHOG_KEY` leaves capture, identify, pageviews, and flags inert. Do this
at production launch.

1. Create a project on the **EU** host. A region move afterwards is a support
   ticket on a paid tier.
2. Set `VITE_POSTHOG_KEY` and `VITE_POSTHOG_HOST`.
3. Under project settings, **enable "Authorized URLs"** for `https://app.capynotebook.com`
   only, or anyone can post events into your project with the public key.
4. Do **not** enable autocapture or session replay defaults in the UI; both are
   configured in code and the UI settings will override intent silently.
5. Verify once before launch — `identify`, one `$pageview`, one custom event —
   with a throwaway key, since nothing has exercised this path before.

---

## 7. Dedicated ingest host

The Netcup ingest host runs the parse coordinator, ingest workers, parser, and
host sampler, and the Drive/OneDrive import worker. Browser uploads stream
through the Go gateway, which writes each to B2 in one PUT (Epo 2026-10-22);
imported files are streamed into B2 by the import worker here.
Coordinator, worker, and parser containers mount the same `parse_spool` volume.
The compose init service gives the unprivileged pipeline user access before
those services start.

1. Apply `deploy/ansible/app-host/playbook.yml` to build the app side of the
   point-to-point WireGuard service network (it also sets the app host's
   firewall and key-only SSH, §3.1), then put its displayed public key
   in the ingest-host inventory. The app host uses `10.77.0.1/32` and the ingest host
   uses `10.77.0.2/32`. Netcup's
   [community WireGuard guide](https://community.netcup.com/en/tutorials/how-to-setup-wireguard-ubuntu)
   covers the provider-specific setup and applies to Debian. Do not add a
   default route, DNS override, NAT, or forwarding: this tunnel carries only
   parser HTTP, Postgres, Redis, and the gateway's `:8080` for the import
   worker.
2. On the app host, set `CAPY_PRIVATE_BIND_ADDRESS=10.77.0.1` before deploying
   this branch. The app-host playbook stops the confirmed-unused native
   PostgreSQL cluster but preserves its files under `/var/lib/postgresql`.
   `deploy/docker-compose.prod.yml` publishes Capy Notebook Postgres and Redis only on
   WireGuard. The default bind address is loopback, never the public interface.
3. Copy `deploy/ansible/ingest-host/inventory.example.yml` to ignored
   `inventory.yml`, restrict it to mode `0600`, and follow that directory's
   README. Ansible provisions the host, network, service account and selected
   watchdogs. GitHub workflows own release checkouts and application secrets.
   Choose `ingest_watchdog_stacks: [nonprod]` for UAT; production provisioning
   is a separate authorized action. Ansible refuses an active legacy stack unit.
4. Fill the matching `deploy/.env.uat` or `deploy/.env.prod` using the complete
   example and upload it with `pnpm env:push` as described in §12.7. The workflow
   derives `DATABASE_URL`, `REDIS_URL`, and `GATEWAY_URL` from that environment's
   `POSTGRES_PASSWORD` and `CAPY_PRIVATE_BIND_ADDRESS`. It supplies `PIPELINE_SECRET`
   to the import
   worker and the parse coordinator (§2.2). The worker also needs
   `DEEPINFRA_API_KEY` for the seeded Qwen
   embedding route, `OPENROUTER_API_KEY` for the file-descriptor pin
   (DeepSeek V4 Flash 0731 on Reka, DigitalOcean or StreamLake), the captioning pin (DeepSeek
   V4.1 Flash 1017 on Wafer's US endpoint, then InferenceNet, then Cloudflare: standalone-image captions
   and the VLM read of text-less document pages) and GLM-5.3-Flash, the same
   key the app host's `retrieval` and `ops` containers carry (Ops reads it too,
   to flag a missing credential). No Z.AI key is read since 2026-10-21. The
   GitHub environment secret `ZAI_API_KEY` stays until someone deletes it by
   hand, and a `ZAI_API_KEY=` line left in a
   local env file (`deploy/.env.uat`, `deploy/.env.prod`) makes `pnpm env:push`
   and `pnpm env:check` fail with "unknown configuration keys: ZAI_API_KEY":
   delete the line, and put the OpenRouter key in `OPENROUTER_API_KEY`. The
   `production` environment needs `OPENROUTER_API_KEY` before a production
   deploy, since the renderer writes an empty key without it. OpenRouter's
   Sensitive Info guardrail stays off on every key the platform uses, UAT and
   production alike: its redaction rewrites the request text the model reads,
   such as SVG coordinates turned into `[PHONE]`, and the model then rewrites
   correct work (Epo 2026-10-30). Uploaded audio
   needs `ALIBABA_MODELSTUDIO_KEY` (secret) and `ALIBABA_MODELSTUDIO_URL`
   (variable, the workspace's `…/compatible-mode/v1` URL with no trailing
   slash; the pipeline refuses to start with any other ending) from an Alibaba
   Model Studio workspace in Singapore (`ap-southeast-1`), with the key
   restricted to the `qwen-audio-3.1-asr-flash*` models. Both reach the
   production worker and each environment's queue workers (manifest targets
   `ingest-production`, `ingest-queue`) and the app host's API for chat voice
   input (target `app`); set both or neither, and without them an audio
   upload fails terminally and voice input answers 503. Production needs
   both in its GitHub environment before a deploy whose API serves voice
   input; local development reads them from `deploy/.env` like any app key.
   The worker hands Alibaba a ten-minute signed GET link for the one source
   object, so nothing else needs bucket access. Check the workspace's
   Filetrans quota before launch: each environment runs at most 12 tasks
   across its workers (a task holds its slot while its job re-pends between
   polls), and Flash answered 429 from about 20 requests in flight (chat voice
   input calls Flash from the app host, one request a recording, at most 60
   an hour per user). Audio needs no worker or service of its own: the ingest
   workers submit and poll in short claims. Filetrans calls happen on this
   ingest host after it
   downloads the B2 object, never in Go. The parser binds only to
   `PARSER_BIND_ADDRESS`; its bearer token remains defense in depth. The
   parser is OpenDataLoader 2.5.7 plus the refined repairs (`parser/odl/`);
   it renders text-less pages for the worker's VLM and holds no OCR model, so
   the image needs no model files or model volume.
   Configure its platform model capacities through Ops (§1.3) before ingest.
   `CAPY_PARSE_COORDINATOR_CONCURRENCY` is a production-only input listed in
   `.env.prod.example` and `ingest-host.env.example`; local/UAT Compose fixes it at one.
   So is `CAPY_VLM_PAGES_PER_JOB`, the page reads one job sends at once:
   production 40 (the production ingest Compose's value when the GitHub
   variable is blank), local/UAT Compose fixes 10. Across jobs page reads wait
   in 1017's line with its other calls; the `CAPY_VLM_PAGE_CAPACITY` gate is
   gone (Epo 2026-11-04), so delete that GitHub variable if it is set.
   Production limits are eight coordinator processes, seven parse children
   (`CAPY_PARSE_WORKERS`), parser depth 8 (`CAPY_PARSE_QUEUE_DEPTH`, parsing
   plus waiting) and 500 text-less pages per document
   (`CAPY_PARSE_OCR_PAGE_CAP`, a name older than the VLM read; more fails as
   `parse_too_many_scanned_pages`). `CAPY_PARSE_MAX_PAGES` (1,400)
   caps pages per document. Both page caps are GitHub environment variables
   rendered into the app host's env file (the API serves them in the upload
   policy) and to the
   ingest host (the parser enforces them), so one value feeds both; the
   manifest marks them required for both targets, and the API, the prod
   Compose and the ingest Compose refuse to start without
   `CAPY_PARSE_MAX_PAGES`. Set `CAPY_PARSE_MAX_PAGES=1400` and
   `CAPY_PARSE_OCR_PAGE_CAP=500` in the `uat` and `production` GitHub
   environments before deploying this change. The default time hierarchy is
   a 600-second per-document deadline (`CAPY_PARSE_DOCUMENT_TIMEOUT`), a
   1,320-second parser request (`PARSER_TIMEOUT`: one 600 s wait for a parse
   child, the 600 s parse and 120 s, see agentic-retrieval's Parse capacity)
   and a 1,500-second parse job (`CAPY_PARSE_JOB_TIMEOUT`). Its ingest continuation has a separate
   20-minute bound. Queue wait does not spend the parse deadline. The job worker
   refuses to start with a `PARSER_TIMEOUT` that is not below `CAPY_PARSE_JOB_TIMEOUT`;
   retrieval, which holds no parser setting since Office files lost their page capture (Q283), does not check it. The parser container
   gets 8 CPUs, 14 GiB RAM, 18 GiB memory plus swap and a per-document JVM
   heap of `CAPY_PARSER_JVM_MAX_HEAP` (1g; 1g to 8g made no speed difference on
   15 to 1,220 pages). The coordinator writes the raw source to
   `parse_spool` while hashing it, the parser atomically publishes the
   fingerprint zip there, and an ingest worker extracts it locally. There is no
   parse method knob; `parseMode` is `fast` or `none`.
5. Provision a persistent 24 GiB swapfile as emergency headroom for large
   documents. The steady-state target is still zero swap use:

   ```bash
   fallocate -l 24G /swapfile
   chmod 600 /swapfile
   mkswap /swapfile
   swapon /swapfile
   grep -q '^/swapfile none swap sw 0 0$' /etc/fstab || \
     printf '%s\n' '/swapfile none swap sw 0 0' >> /etc/fstab
   ```

   Verify with `swapon --show --bytes` and `free -h`. Do not interpret available
   swap as permission to raise the queue depth or run documents concurrently.

6. On the first **Deploy ingest** run, select `bootstrap`. That workflow warms
   the candidate parser, then activates its matching coordinator, ingest worker,
   import worker and sampler. It refuses unless the backend already serves the
   same SHA, so deploy the app first.
   Verify parser `/healthz` through WireGuard. It must return HTTP 200 with `ok=true`,
   `state=ready`, and a `release_sha` equal to the app's deployed revision. No
   parser port may listen on the public address.
7. Parse the lab corpus through the new service and compare block sequences
   with the refined outputs under
   `/opt/capy-odl-third-pass-20260909/refined-final-r1/<source>/` on the ingest
   host; every source must match. Record wall time (the 610-page textbook is
   about four minutes), peak RAM and swap.
8. App deployment and ingest are separate workflows: **Deploy UAT** builds the
   site and the backend images, deploys the backend on the app host and publishes the
   Workers, and never touches the ingest host. Deploy the app first, then run
   **Deploy ingest**, leaving `revision` blank so it resolves the SHA from the
   backend's own `X-Capy-Release`; it then verifies the backend still reports
   that revision before it pauses consumers. Name a revision only to override
   that, and expect it to fail unless the backend already serves it. Prepare and activate share one job
   and one release owner, so its exit trap settles any pending release the run
   created — either activating the candidate or restoring the previous snapshot
   from the live backend SHA. A run killed before that trap leaves pending
   behind for `reclaim_pending` to adopt. For `production`, the run first
   calls the **Parser budget** workflow on the same revision (about 25
   minutes; `bench/parsers/README.md`, "Parser budget") and does not touch
   the host unless it passes; UAT runs skip it.

The ingest checkout, Compose files, and config renderer stay pinned to the
backend revision. The SSH release wrapper and remote release script come from
the immutable commit that dispatched the workflow, so recovery fixes can run
against an older application release. After pushing a release-script fix,
start a new **Deploy ingest** run from `main`; rerunning an old Actions run
keeps its old workflow commit. To recover an existing pending release, keep
the backend on that release's candidate or previous SHA and select
`reclaim_pending`.

Each stack has its own checkout and durable release state:

| Target | Checkout | State |
| --- | --- | --- |
| Production | `/opt/capy-ingest/app` | `/opt/capy-ingest/releases/production` |
| UAT | `/opt/capy-ingest/app-nonprod` | `/opt/capy-ingest/releases/nonprod` |

`active` contains the committed SHA. `current` points to an immutable
`config-<run-id-attempt>` directory. `pending` records its owner, candidate,
previous SHA and snapshot links; `operation.lock` serializes mutations. The
workflow never invents a previous SHA or prunes another stack's images/volumes.
Every release builds a new `<project>-parser:<sha>` / `<project>-pipeline:<sha>`
pair on the host; activation then removes this stack's other tags, keeping
only `active` and `previous` (rollback). Removed tags stay in the BuildKit
cache; activation then runs `docker builder prune -f --filter until=72h`, which
drops build cache older than three days (the next release still builds warm).
The ingest host's `/etc/docker/daemon.json` also sets `builder.gc` to 20 GB, so
BuildKit trims the cache past that size between releases. The ingest-host
playbook writes it (a hand fix on 2026-10-19 restored it after a playbook run
had dropped it; the file from before is kept as
`daemon.json.before-builder-gc-20261019`).
Bootstrap only clones into an absent/empty checkout and records active after
verification. A failed bootstrap stops candidate services and retains evidence.

Docker `restart: unless-stopped` restarts the deployed containers with their
existing images and environment after a reboot. There is no second systemd
Compose launcher. The per-stack watchdog checks the same active/pending state
and lock before restarting an unhealthy existing parser.

For a failed or canceled deployment, check that the app deploy's workflow run
has finished and read the live backend revision before invoking recovery with the original run owner.
Cancelling a run does not signal the remote script (no tty), but its next
parser poll write fails and exits through cleanup, so `operation.lock` is free
within about 15 seconds. `pending` keeps the original owner, so the next run
stops at `another release is pending`. Re-dispatch Deploy ingest with
`reclaim_pending` ticked: every workflow that can own a pending ingest release
shares one concurrency group, so that owner is a finished run, and the host applies the
usual recovery rules under it before preparing. A backend at the candidate
resumes preparation using the candidate configuration: stop consumers, start
the parser, wait for health, then activate consumers. This also covers a failure
before the previous consumers stopped or `current` switched snapshots. Every
candidate Compose command, including `stop`, uses the candidate env snapshot
because Compose interpolates the checked-out file before executing commands.
A bootstrap without a matching backend, or a backend at the previous revision,
rolls back; anything else stops. Compose query errors fail immediately rather
than being reported as a pending parser. A parser that restarts three times
also fails the wait immediately; read its logs on the host.
Do not delete pending state or blindly roll back only ingest. After committed
activation, promote the previous compatible revision through the whole app
workflow; this does not reverse database migrations automatically.

### 7.1 Production and non-production ingest-host storage

Production keeps the explicitly named `capy-ingest_parse_spool` volume. The one
local/UAT project uses `capy-ingest_nonprod_parse_spool` through
`deploy/docker-compose.ingest-host.nonprod.yml` and never mounts the production
volume. Docker named volumes grow only as files are written, so this setup
reserves no fixed number of bytes for nonproduction. The ordinary
source/artifact sweeper bounds retained data by age instead.

Local and UAT keep separate databases, Redis instances, B2 buckets, and
provider credentials. Their queue consumers run in one nonproduction Compose
project and point to one parser process. Each profile also runs a sampler
against its own database. It reports that environment's durable queue and the
shared parser pool, but deliberately omits physical-host CPU, RAM, disk, and
network so the same host is not attributed to both environments. Queue consumers take role-specific
file locks on the shared spool before claiming a row. Across local and UAT,
only one parse job and one ingest job can run at a time. A
consumer that cannot take its role lock leaves the database row pending. The
lock descriptor closes automatically if its process or container dies.

Compose hard-codes per-consumer coordinator concurrency to one and the parser
queue depth to two. It also hard-codes the shared capacity-lock path,
so environment files cannot raise the global parse or ingest limit. The parser
gets 2 CPUs, 6 GiB RAM, 8 GiB total memory plus swap and a 3g JVM heap. Each coordinator gets
0.5 CPU, 384 MiB RAM, and 512 MiB total. Each worker gets 1 CPU, 1 GiB RAM, and
1.25 GiB total. Local and UAT each need an idle queue consumer because one
process cannot connect to two databases, but the locks allow only one consumer
per role to do job work. These resource values are hard container ceilings,
not reservations.

The UAT workflow writes `nonprod.env` and `uat.queue.env` into the current
immutable snapshot. Keep only the local lane's `local.queue.env` at
`/opt/capy-ingest/local.queue.env`, mode `0600`, owned by `capy-ingest`. Its
private Postgres/Redis routes, test B2 bucket and provider credentials belong to
local development. UAT deployment never overwrites that file.

After a UAT release is active, local consumers can use its same parser revision:

```bash
cd /opt/capy-ingest/app-nonprod
export CAPY_INGEST_UAT_ENV_FILE=/opt/capy-ingest/releases/nonprod/current/uat.queue.env
docker compose -p capy-ingest-nonprod \
  --env-file /opt/capy-ingest/releases/nonprod/current/nonprod.env \
  -f deploy/docker-compose.ingest-host.nonprod.yml --profile local \
  up -d --no-build --no-deps parse-coordinator-local worker-local import-worker-local host-sampler-local
```

Stop those four local consumers before the next UAT release. The workflow
refuses to change their shared parser while they run. Resuming them afterwards
uses the newly committed revision; it never rebuilds or changes the parser.
The standalone full-local Docker Compose lane remains available for schema work.

Do not add `-v` to `down`: that would request deletion of project volumes. The
shared spool has an explicit name, but treating destructive volume flags as safe
would be a bad operational habit. The default app-host Compose worker is behind
the `app-host-ingest` profile; normal local ingest must use this ingest-host stack so the
worker and parser actually see the same filesystem.

A hard-timeout or OOM marker lives under `quarantine/{fingerprint}.json` in the
owning spool. It makes the offending file terminal for that exact parser
version while Docker restarts the parser container for collateral jobs. Do not
manually clear the marker just to force a retry. Reproduce and fix the parser,
then deploy a new release; the versioned fingerprint changes automatically.
Manual removal is only for an operator-confirmed false marker where the
underlying parser version has not changed.

### 7.2 Parser capacity and failure handling

The parser parses five documents at once (`CAPY_PARSE_WORKERS`, one per parse
child). Depth 8 counts the documents in a parse child plus the waiting ones;
one more concurrent request gets `429`, and the coordinator re-pends it as a
capacity wait. A parse child renders a document's text-less pages as JPEGs
into the bundle; the ingest worker's captioning-slot VLM reads them (at most 20
calls in flight across the host), so the parser has no OCR stage or OCR
backlog. The parse child counts each document's pages before parsing it, and
the API process opens no source, and no file a child wrote, with MuPDF. A
document with more than 500 text-less pages fails as
`parse_too_many_scanned_pages` (terminal), one with more than 1,400 pages
as `parse_too_many_pages`, and one past the element limits (figures, vector
shapes, Office rows or shapes; `odl/elements.py`) as `parse_too_many_elements`. The OpenDataLoader accuracy record is the September 2026 series
under `bench/parsers/reports/` (`2026-09-09-odl-accuracy-third-pass.md` and the
per-repair experiments it cites); the acceptance oracle is the refined corpus
on the ingest host. The capacity run found CPU and the deadline, not memory,
to be the limit: no OOM up to eight slots, about 1.45 GiB per 1,216-page book,
and at 8 slots the old 256-process limit made Java fail `pthread_create`, so
the parser's `pids_limit` is 512. The shared non-production parser keeps one
child and depth 2. The v11 stress run
(`2026-09-28-parser-v11-stress.md`) measured, with a 1g heap, Java at 0.24–1.28
GiB, a parse child at 1.46–2.12 GiB and the whole cgroup at 1.8–3.9 GiB per
document; a trimmed idle child holds about 0.55 GiB. The v14 rerun
(`2026-10-15-parser-v14-stress.md`, same shape and inputs, still with the
RapidOCR process) peaked at 8.6 of 14 GiB with five 1,400-page books and a
150-page scan at once (v11: 13.1). Each book finished in under 400 s of the
900 s deadline. One parse or OCR child
reached 1.44 GiB RSS and 4.91 GiB virtual size; most of that was the RapidOCR
process, which left the parser on 2026-10-15. With `MALLOC_ARENA_MAX=2` a parse
child peaked at 0.64 GiB of virtual size, alone on the 1,400-page book and with
five of them beside a 150-page scan (scenario C on a 14 GiB, 8-CPU container:
6 of 6 parsed, peak 7.0 GiB), and LibreOffice at 0.88 GiB, so each child runs
under a 2 GiB address-space limit (Java lifts it; its heap is bounded by
`-Xmx`).

Each of the four production ingest workers has a 1 CPU, 1 GiB RAM, 1.25 GiB
total memory-plus-swap, and 128-process ceiling. A separate 120 MiB
content-list edge test needed about 518 MiB and failed under a 512 MiB no-swap
cgroup. The 1 GiB ceiling leaves room for that allowed shape while bounding the
four-worker pool to 4 GiB of resident memory. A no-swap fault injection killed
worker PID 1 with exit 137 and Docker restarted it. The lease reaper retries
that post-parse job once from its artifact; an OOM never quarantines the file.

The production parse coordinator is a separate 1,280 MiB/1,536 MiB-total
container with eight child processes and no LLM credentials: nine Python
processes of about 81 MiB after imports, plus about 55 MiB per child while it
validates a 1,220-page content list. Eight children hold up to 32 Postgres
connections (two sync and two async each). A coordinator timeout durably
requeues its claim and exits that child; the supervisor replaces only that
child. If the kernel kills a coordinator child, its lease expires and follows
the same one-retry rule. This differs from a parser OOM: when a parse child or
its JVM dies by SIGKILL, or its LibreOffice conversion fails, while the parser
cgroup's `oom_kill` count rises, the parser writes a `parse_oom` marker for
that child's document and respawns only that child. Parse children run at
`oom_score_adj` 1000 and the API at 0, so the kernel picks a parse child first.

The picture step of a converted legacy Office file runs inside this
coordinator. By the budget above the coordinator has about 110 MiB of its
1,280 MiB to spare with eight jobs, and for one 20 MiB deck that step peaked
at 158 MiB in a container of its own
([report](../bench/parsers/reports/2026-11-11-legacy-office-conversion.md)).
The limits stay as they are (Epo 2026-11-11: swap takes the excess, and a
killed process is restarted). Past 1,280 MiB the container has the 256 MiB
of swap its memory-plus-swap limit leaves it, whatever swap the host holds.
Past that the kernel kills a process in the container: the supervisor
starts a child again within a second (`parse_worker.main`), compose restarts
the container if the supervisor itself dies (`restart: unless-stopped`), and
the job is claimed again once its lease expires, under the one-retry rule
above, converting from the start.
The nonprod coordinator (one job at a time, 384 MiB, 117 MiB idle) fits that
deck.

`restart: unless-stopped` recovers PID 1 kills, cgroup OOM kills, a Docker
daemon restart, and a full VM reboot. Ansible installs
`capy-ingest-watchdog@.service` for explicitly selected stacks. It restarts an
existing parser after three unhealthy Docker health observations. The
per-document deadline owns stuck-work detection; the watchdog does not
independently time active work. It skips absent containers and planned release
cutovers. A restart drops in-flight connections, but ordinary parser errors get
one retry and the client recovers an atomically published spool artifact when
publication completed before the disconnect.

Each document has a 600-second limit that begins when it leaves the queue,
before LibreOffice normalisation and the Java run, and ends when the API has
read the child's result, page renders included. A timed-out document is
quarantined (`parse_hard_timeout`) and its parse child is killed with its
session (Java, LibreOffice) and respawned; the other children keep running. A
LibreOffice conversion past `CAPY_OFFICE_CONVERT_TIMEOUT` is final the same
way. Hard-timeout and OOM fingerprints
are terminal without a retry. An OOM marker covers only the document whose
process the kernel killed; with several slots the kernel picks the largest
process, which may be a large document rather than the one whose allocation
tipped the cgroup over. Queued documents and all other retryable failures get
one retry.

Once parsing publishes an artifact and hands off an `ingest` row, all timeout,
OOM, provider, database, and worker-death failures use the ingest job's one
retry. Exhaustion fails that job but creates no problematic-file marker, so a
later operator/user re-ingest remains valid. A missing or corrupt handoff bundle
is removed and sent through parsing once; a second invalid bundle is terminal
to prevent a repair loop.

### 7.3 Shared library database

The knowledge library (pre-ingested open textbooks) lives in one dedicated
pgvector Postgres on this host, `capy-library-db`, shared by UAT and
production over WireGuard. It is separate from every app database and from
the lab containers, and it is not part of the release workflows: it is a
stateful service managed by hand from `/opt/capy-library-db`. It holds one
live library that every environment reads: versions are per book, so a
republished book swaps its own pointer atomically and retires the previous
version (its content rows go, its version row and receipts stay). Nothing is
pinned per environment.

1. Copy `deploy/docker-compose.library-db.yml` to
   `/opt/capy-library-db/docker-compose.yml` together with
   `deploy/library-db-init.sh` and `deploy/library-db-backup.sh`. Strip CR line
   endings if copied from Windows and mark both scripts executable.
2. Create `/opt/capy-library-db/.env` (mode 0600) from
   `deploy/library-db.env.example`, generating both passwords on the host with
   `openssl rand -hex 24`. `LIBRARY_DB_BIND_ADDRESS` is the host's WireGuard
   address `10.77.0.2`; the port is `5433` so it never collides with an app
   database. The container uses host networking like the parser, because the
   host firewall drops forwarded traffic into Docker bridges; Postgres itself
   listens on the WireGuard address and loopback, never the public interface.
   Verify with `ss -tlnp | grep 5433` and a refused probe of the public
   address from the host.
3. `docker compose up -d`, then wait for `docker inspect --format
   '{{.State.Health.Status}}' capy-library-db` to report `healthy`. The init
   hook runs once on the empty volume: it creates the `vector` extension and
   the read-only role `capy_library_reader`, with default privileges so every
   table the owner creates later is readable without a second grant step.
4. Roles and URLs. The owner `capy_library` belongs to the library loader and
   is the only role that writes. App environments use the reader:
   `postgres://capy_library_reader:<pw>@10.77.0.2:5433/library?sslmode=disable`
   (WireGuard already encrypts the hop, matching the app database URLs). The
   developer PC is not a WireGuard peer; it loads the library through an SSH
   tunnel via this host:

   ```bash
   ssh -i ~/.ssh/capy_ingest_159_195_61_195 -N -L 15433:10.77.0.2:5433 root@159.195.61.195
   ```

   and then `postgres://capy_library:<pw>@localhost:15433/library?sslmode=disable`.
   Read the passwords from the host's `.env`; they are never stored in the
   repository or in chat.
5. Backups. `/etc/cron.d/capy-library-db` runs `library-db-backup.sh` at
   03:15 Europe/Berlin (01:15 UTC during summer, 02:15 UTC during winter): a
   custom-format `pg_dump` of the library and of the bank into
   `/opt/capy-library-db/backups`, each uploaded to the private bank bucket
   (step 5 of the bank setup), keeping the two newest of each on the host.
6. Sizing. The host has 15 GiB and the parser is capped at 6 GiB; the
   container is capped at 3 GiB with `shared_buffers` 768 MB and
   `maintenance_work_mem` 512 MB. Raise `LIBRARY_DB_MAINTENANCE_WORK_MEM` for
   large HNSW builds and drop it back afterwards. Disk is on the root volume
   (about 390 GB free at setup).
7. Application access. The ops dashboard reads the library through
   `OPS_LIBRARY_DATABASE_URL` (manifest secret, target `ops`, required): put
   the `capy_library_reader` URL there and restart ops to get the read-only
   Library section; leave it empty and every `/api/ops/library` route answers
   404 `library_unconfigured`. That pool skips the app role contract because
   the library has its own schema and its own reader role. The retrieval
   service reads the same database through `LIBRARY_DATABASE_URL` (manifest
   secret, targets `app` and `local`, required for `app`); both hold
   the same reader URL. The loader keeps the owner URL through the tunnel in
   project-root `.env.local` under the same `LIBRARY_DATABASE_URL` name, so
   never copy one into the other. There is no pin variable, because UAT and
   production read the same live books.
8. Loading. The loader runs on the developer PC through the tunnel with the
   owner URL: `schema` creates the schema as `LIBRARY_SCHEMA` writes it,
   `publish --run <run> [--book <id>]` loads each book as its next version,
   retires the previous one (content rows dropped, version row and model-run
   receipts kept) and swaps its pointer, refusing a corpus identity the current
   version already holds; `remove --book` deletes a book; and `status` lists the
   books with their history. There is no rollback: undo a bad publish by
   republishing from the book's saved run. There is no migration path: a changed `LIBRARY_SCHEMA`
   means dropping the `library` database, running `schema` again and
   republishing every book. That costs one loader run and no model calls,
   because the builder's output is on the developer PC. Added columns are
   the exception: `schema` adds them in place. The vector table's generated
   `bits` code (2026-11-10) rewrites that table once under an exclusive
   lock, during which library searches wait, and library search orders by
   it: run `schema` before releasing a pipeline that reads the column, or
   every library search with no subject or role fails on the missing column.
   The column needs pgvector 0.7 or later (`binary_quantize`); the library
   reported 0.8.6 on 2026-11-10, and `CREATE EXTENSION IF NOT EXISTS` never
   upgrades an installed extension, so check `extversion` first on any
   other library database. The live library got the column on 2026-11-10:
   94 seconds for 206,776 vectors, and the rewrite shrank the table from
   2.4 GB to 1.3 GB.

#### Question bank database and backups

The `bank` database shares `capy-library-db`; it has its own numbered
`server/bankmigrations` ledger. The local publisher owns `capy_bank`, while
production's API uses `capy_bank_editor`, restricted to updating question content
and review columns. UAT and local API use only `capy_library_reader`. Keep bank
schema and question-format changes readable by production before publishing new
content. Never point the ordinary app migrator at `bank`.

1. Run `deploy/bank-db.sql` as `capy_library` with `bank_password` and
   `bank_editor_password` psql variables. It creates the database and roles.
   Through the existing 15433 tunnel, set `BANK_OWNER_DATABASE_URL` in the
   publisher's ignored `.env.local` and run `go run ./cmd/bank migrate` from
   `server`, then `go run ./cmd/bank exams ../lab/questions/syllabi` to write
   the exams before publishing under them. Re-run `bank-db.sql` after migration
   to apply the column grants.
2. Set `BANK_DATABASE_URL` to the reader URL in each environment. Configure
   `BANK_EDITOR_DATABASE_URL` only in production. Hand-grant editor accounts
   in the production app database with `INSERT INTO bank_editors(user_id,note)
   VALUES ('production-user-id','review scope');`. Delete the row to revoke.
   Suspended, deleted and deletion-pending users cannot edit.
   The existing `LIBRARY_DATABASE_URL` reader resolves source book/version
   attribution for bank questions that have sources. Source-free pilot questions
   do not open that connection; unresolved credits fail explicitly.
3. Create two distinct bank B2 buckets. Public figures use content-hash names
   and a Cloudflare hostname supplied as `BANK_ASSETS_URL`. Configure the
   `BANK_PUBLIC_B2_ENDPOINT`, `REGION`, `BUCKET`, `KEY_ID`, and `APP_KEY` names
   with the full `BANK_PUBLIC_B2_` prefix in production and the local publisher.
   The API uploads on behalf of editors; credentials never reach browsers.
   Private references, run records and dumps use a separate bucket and keys;
   no private-bucket credentials belong in the API environment.

   The September 2026 setup uses `capy-notebook-question-bank-public` and
   `capy-notebook-question-bank-private` in `eu-central-003`, with S3 endpoint
   `https://s3.eu-central-003.backblazeb2.com`. `BANK_ASSETS_URL` is
   `https://bank-assets.capynotebook.com`. Its proxied CNAME targets
   `f003.backblazeb2.com`. A Cloudflare URL Rewrite Rule matching only that
   hostname rewrites the path with
   `concat("/file/capy-notebook-question-bank-public", http.request.uri.path)`
   and preserves the query. A Configuration Rule for the same hostname sets
   origin SSL to Full (strict). Stored asset URLs use the hostname root plus
   the content-hash filename. For public 3D bank figures allow cross-origin
   GET of the public JSON companion from the app and shared page origins.
   Check Open 3D on a published figure from each origin. The image can load
   even when CORS blocks the JSON. Verify a published object in a browser: HTTP 200,
   the expected image content type, immutable cache headers and a Cloudflare
   cache hit after warming.
4. Production comments require `BANK_COMMENT_EMAIL` and the existing email
   backend, sender identity and `APP_URL`. Comments are stored and emailed as
   one digest per recipient every 4 hours
   ([question-bank.md](question-bank.md#comments)).
5. Install the updated `library-db-backup.sh` only after the bank exists. Add
   the `BANK_PRIVATE_B2_*` entries from `deploy/library-db.env.example` to the
   host's mode-0600 `.env`. Use a bucket-scoped write-only backup key. The script
   runs rclone in a container and writes `backups/library-<UTC>.dump` and
   `backups/bank-<UTC>.dump`. Apply a
   **backups-prefix-only** lifecycle rule retaining 30 days; keep references
   and run records. Verify one dump upload and restore it to a disposable
   database with `pg_restore` before relying on the cron.

Questions are retracted, never deleted, because learners' progress in each app
database names their ids. Retraction is an owner SQL operation:
`UPDATE questions SET retracted_at=now() WHERE id=...` (setting it back to
NULL restores the question). Every read skips retracted questions; the row,
shared public assets and private run records remain. Backups are the recovery
path for production edits. Restore roles with `bank-db.sql`, then restore a
selected dump as owner; restoring a dump replaces bank content with that
snapshot and requires an operator maintenance window.

### 7.4 Parser egress and LibreOffice conversion

The parser converts untrusted Office uploads with LibreOffice (7.4.7 from
Debian bookworm in `parser/Dockerfile`, out of upstream support, so security
fixes come only from Debian). A document can link images or text from a URL or
a local file, so the conversion is fenced in the image, the container and on
the host:

- **In the parser image.** `parser/odl/document.py` converts an Office file
  only from the container its suffix names (ZIP for `.docx/.xlsx/.pptx`, OLE2
  for `.doc/.xls/.ppt`) and through that format's pinned import filter
  (`--infilter`), never LibreOffice's own type detection; other bytes are
  refused before LibreOffice starts, as the terminal `422 parse_format_mismatch`
  (the coordinator fails the file without a retry). Every conversion gets a
  fresh LibreOffice profile in a job directory under the parse child's slot
  directory, which is also LibreOffice's `TMPDIR` and holds its IPC pipe
  (`-env:OSL_SOCKET_PATH`), so a killed conversion's files go when the slot is
  wiped. LibreOffice puts the pipe in `/tmp` or `/var/tmp` whenever it may
  write there, so the image leaves both unwritable for the parser user. A
  socket path holds 107 bytes, so the parser refuses to start when
  `CAPY_PARSE_WORK_DIR` is too long for the pipe's path in a job folder (the
  default leaves a few bytes spare). Its
  `registrymodifications.xcu` blocks links from documents outside trusted
  locations (there are none), disables macros at the highest security level and
  sets Writer and Calc link updates to never. LibreOffice starts as
  `soffice.bin` itself, through the decoder sandbox (§7.5), so it can start no
  process to leave behind. A conversion that exceeds
  `CAPY_OFFICE_CONVERT_TIMEOUT` (180 s) is killed with its whole process group,
  and the document fails as
  `parse_hard_timeout` with its fingerprint quarantined, like a parse past its
  deadline. Ingest and
  Drive/OneDrive imports (which reach the parser as ordinary parse jobs) both
  convert through this one function, a PowerPoint file keeping its hidden
  slides (Q276). The conversion of an uploaded `.doc`, `.xls` or `.ppt` to
  `.docx`, `.xlsx` or `.pptx` (`convert_legacy`,
  [agentic-retrieval.md](agentic-retrieval.md#legacy-office-conversion)) is
  the same LibreOffice run under the same fence: the OLE2 check, the suffix's
  pinned import filter, a fresh profile in the job directory, the sandbox and
  the 180 s timeout. Only its `--convert-to` value (LibreOffice's OOXML export
  filter) and its output cap (`CAPY_MAX_SOURCE_BYTES`, 100 MiB) differ. It
  ships with the parser image; nothing to
  apply by hand.
- **In the container.** Both ingest compose files run the parser with
  `cap_drop: [ALL]`, `no-new-privileges:true`, Docker's default seccomp
  profile and `read_only: true`. Its writable places are a 64 MiB tmpfs HOME
  (`/run/capy-parser/home`, also the parser user's passwd home, which Java
  reads), the `parse_spool`
  volume and the disk-backed `parser_work` volume at `/run/capy-parser/work`
  (slot directories, transfers, Office jobs, and the image's `TMPDIR`, so
  spooled uploads stay off RAM; startup empties it). There is no `/tmp`
  mount: `/tmp` stays the image's (root, mode 0755). A writable tmpfs there
  would draw LibreOffice's pipe into it, where the sandbox refuses it, and
  every Office conversion would fail. The release script runs
  `parse-spool-init` before every candidate parser, not only at bootstrap, so
  the volumes get their directories and owner (uid 10001) from init rather
  than from the image. The Parser budget workflow runs the image under the
  same flags. `pipeline/tests/test_ingest_compose.py` keeps both files and the
  budget's `docker run` to this and checks that every `${VAR:?}` they use is
  required by `deploy/env-manifest.json` for that deploy target. After a
  release, `docker exec "$parser" stat -c %u /run/capy-parser/work` prints
  `10001`.
- **On the host.** `deploy/ansible/ingest-host/templates/nftables.conf.j2`
  rejects every new outbound connection from uid 10001 (the `parser` user)
  except TCP to 8090 (production) and 8091 (nonprod) over loopback. Both
  parsers use host networking, so this one rule in the host output chain covers
  both. Loopback is also the route to the host's own WireGuard address, so the
  containers' healthchecks keep working. Replies to coordinator requests are
  established traffic and pass. The rule rejects rather than drops, so a
  blocked link fails at once instead of holding the conversion until its
  timeout. Nothing else in the parser needs the network: it holds no models
  and downloads none, the Java and LibreOffice steps run locally, and the
  parser sends no Sentry events. Scanned pages are read by the ingest worker,
  not the parser. If `PARSER_PORT` ever moves off 8091, change
  the template in the same release or the nonprod healthcheck fails.
- **Process isolation.** The parser's API process makes itself non-dumpable
  at startup (`prctl(PR_SET_DUMPABLE, 0)`), so its children, which run as the
  same user, can neither trace it nor read its memory or environment. It holds
  `PARSER_TOKEN` in a constant, removes it from its environment at import,
  before any child starts, and refuses to start, or a request, without one
  (or to start with one under 32 characters outside development and e2e);
  its children run under the decoder sandbox (§7.5). The
  playbook also sets `kernel.yama.ptrace_scope=1`
  (`/etc/sysctl.d/60-capy-ptrace.conf`): a process may trace only its own
  descendants. Check it with `sysctl kernel.yama.ptrace_scope` after applying
  the playbook. The container's PID 1 is the image's own init, Debian's
  `tini`, installed execute-only (root, mode `0711`) as the entrypoint; the
  compose files set no `init: true`. A binary the user cannot read runs
  non-dumpable, so the parser user cannot read PID 1's environment either
  (`PARSER_TOKEN`), and tini still reaps the `soffice.bin` a conversion
  timeout kills. After a deploy,
  `docker exec "$parser" cat /proc/1/environ` and the same for uvicorn's pid
  answer `Permission denied`.

Apply the host rules with the provisioning playbook (see the
[ingest-host README](../deploy/ansible/ingest-host/README.md) for the inventory):

```bash
cd deploy/ansible/ingest-host
ansible-playbook playbook.yml --tags firewall --check --diff   # review the output-chain change
ansible-playbook playbook.yml --tags firewall
```

SSH is key-only (§3.1), so Ansible connects with a key.

The template task checks the file with `nft -c` before installing it, and the
handler reloads nftables. The reload replaces the `capy_ingest_filter` table in
one transaction. Existing connections keep their conntrack state.

Verify on the host (nonprod shown; production uses project `capy-ingest` and
port 8090):

```bash
nft list chain inet capy_ingest_filter output
parser=$(docker ps -q --filter label=com.docker.compose.project=capy-ingest-nonprod \
  --filter label=com.docker.compose.service=parser)
docker exec "$parser" curl -sS --max-time 5 http://1.1.1.1         # fails at once: connection refused
docker exec "$parser" curl -sS --max-time 5 https://example.com    # fails at once: could not resolve host
docker exec "$parser" curl -fsS http://10.77.0.2:8091/healthz      # 200
docker inspect --format '{{.State.Health.Status}}' "$parser"       # healthy
curl -sS -o /dev/null -w '%{http_code}\n' https://example.com      # root on the host keeps egress
```

### 7.5 Decoder sandbox

Every process that decodes an uploaded file runs under one policy (decision
2026-10-20), applied by `pipeline/capy_sandbox.py`; the parser image copies the
same file. Each child gets an empty environment plus an allowlist, a
non-dumpable parent, `no_new_privs`, a seccomp filter (no non-Unix sockets, no
io_uring, no cross-process calls such as ptrace, `process_vm_readv`,
`pidfd_getfd` or `process_madvise`, and no `setsid`/`setpgid` or new processes
where the child never needs them), a Landlock ruleset limiting its files to its
own code and job folder and scoping its signals and abstract Unix sockets to
its own domain (no signal to, or socket of, a process outside it), rlimits
sized from the S0 measurements, its own process group killed whole at its
wall-clock timeout, and death with its parent. Children keep their parent's
non-root uid. A per-job child starts through a trampoline (a fresh interpreter
applies the policy to itself, then execs the target); the persistent parse
child confines itself right after its `setsid`.

| Child | Environment | Memory | CPU | Descriptors | File size | Also blocked | Files |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Parse child (persistent) | the API's, without `PARSER_TOKEN` | 2 GiB soft address space | none (600 s per document) | 256 | 512 MiB | `setsid` | reads its code, the system trees and Java's jars; writes its slot folder |
| LibreOffice (`soffice.bin`) | `PATH`, `LANG`, `HOME` and `TMPDIR` (its job folder), `MALLOC_ARENA_MAX=2` | the parse child's, inherited | 180 s | 256 | 256 MiB | `setsid`, `setpgid`, new processes | reads the system trees; writes its job folder, its IPC pipe included |
| Java (OpenDataLoader) | `PATH`, `HOME`, `LANG`, `MALLOC_ARENA_MAX=2`; `-XX:ActiveProcessorCount` from the container's CPU quota, `-XX:TieredStopAtLevel=1` | 2 GiB data, address space lifted | 2,400 s behind the 600 s deadline | 256 | 512 MiB | `setsid`, `setpgid`, new processes | reads the system trees, its jars and its PDF; writes its output folder |
| Ingest decode helper (`pipeline/ingest/decode.py`), and ffmpeg measuring an audio upload (`decode.audio_seconds`) | `PYTHONPATH` | 768 MiB data | 120 s, 120 s deadline | 64 | 0 (answers on a pipe, at most 32 MiB; ffmpeg's progress report at most 1 MiB) | `setsid`, `setpgid`, new processes | reads its code and its one input file |

Core dumps are off for all of them. The ingest worker never imports MuPDF or
Pillow: PDF page text and heading evidence, image captions and card thumbnails
all come from the helper, and an audio upload's length from ffmpeg under the
helper's policy. The helper has no network through seccomp; the
worker's uid gets no nftables rule, which would cut the worker's own traffic.
The parser's uid-10001 rule (§7.4) stays as its outer layer. The sandboxed JVM
reads neither `/sys` nor `/proc`, so the parser reads the container's CPU quota
(`/sys/fs/cgroup/cpu.max`, rounded up, at most the CPUs it may run on) at
import and passes it as the JVM's CPU count, which sizes its GC and compiler
threads.

**What the parents read back.** A child's answer can come from a compromised
decoder, so its parent bounds and checks it. The launcher reads a child's
stdout only up to the cap its caller sets, counting what is still in the pipe
when the child exits, and keeps the last 64 KiB of its stderr; past the cap it
kills the group, as it does when it cannot start the threads that read the
child. The decode helper's cap is 32 MiB:
the largest real answer measured, a 1,475-page PDF's page texts, is 4 MiB, and
the densest page, 22 KiB, fits 1,400 times. The worker accepts only the JSON
shape each mode answers (page texts as strings, heading indices as integers,
images as base64, a pixel limit as which limit applied, logged with the
worker's own message); anything else, like an answer past the cap, fails the
decode as an ordinary error, retried as the job's policy says. The parse child
may write its slot folder, so the API writes a document's transfer file only
through the descriptor it created and opens a result there only as a regular
file, never through a link and never waiting on a FIFO. Card thumbnails shrink
while they decode, as captions do, so an image near Pillow's 89 Mpx limit fits
the helper's 768 MiB.

**Landlock.** A deployed host (`APP_ENV=production`, as rendered for UAT and
production) without Landlock ABI 6 (kernel 6.12 or later, which scopes signals
and abstract sockets) refuses to start: the parser API at startup and every
ingest-host worker process (ingest worker, parse coordinator, import worker).
Local and e2e run the decoders with whatever ABI the kernel has, or without
the Landlock layer and log `Landlock unavailable`; off Linux (local
development) the launcher keeps only the environment and the timeout. Check a
host with `grep -o landlock /sys/kernel/security/lsm` and its ABI with
`python3 -c 'import ctypes; print(ctypes.CDLL(None).syscall(444, None, 0, 1))'`
(6 or more).

**Containers.** Both ingest compose files run the pipeline services (parse
coordinator, ingest worker, import worker, host sampler) as the image's
`capy-ingest` user, uid 10002 in the spool's group (gid 10001, the parser's),
with `cap_drop: [ALL]` and `no-new-privileges:true`; the parser keeps its own
flags (§7.4). `parse-spool-init` still makes the spool directories setgid 10001
with mode 2770 on every release, so what either side writes the other may read
and remove. The role locks in the nonprod capacity folder are opened read-only
(`flock` needs no write), so a lock file init gave to uid 10001 with group read
still locks. The pipeline image makes its sources and retrieval diagnostics
readable to that user (the ingest host builds under umask 077), and the worker
makes itself non-dumpable at startup. The local `deploy/docker-compose.yml`
runs its worker, parse coordinator and import worker with the same user and
flags. `pipeline/tests/test_ingest_compose.py` and
`pipeline/tests/test_decoder_sandbox.py` keep these rules.

Verify after a release (nonprod shown; production's services are `worker`,
`parse-coordinator`, `import-worker` and `host-sampler`):

```bash
worker=$(docker ps -q --filter label=com.docker.compose.service=worker-uat | head -1)
docker exec "$worker" grep -E '^(Uid|Gid|CapEff|NoNewPrivs)' /proc/1/status  # 10002, 10001, 0, 1
docker logs "$worker" 2>&1 | grep -c 'Landlock unavailable'                   # 0
docker logs "$parser" 2>&1 | grep -c 'Landlock unavailable'                   # 0
docker exec "$parser" sh -c 'test -w /tmp || echo read-only'                  # read-only
```

---

### 7.6 Layout service

Make a quiz finds figures with PP-DocLayout_plus-L's ONNX export under
onnxruntime, its convolutions in int8 (`layout/app.py`). One pool runs on this
host and serves UAT and production together, with no split and no queue of its
own (Epo 2026-11-04). The service is stateless: a JPEG in, regions out, nothing
stored, only counts and timings logged. It is its own compose project under
`/opt/capy-layout`, outside the UAT and production projects, built and rolled
by **Deploy ingest services** (below); Deploy ingest leaves it alone. The image holds the model:
`layout/Dockerfile` adds the float export from a pinned Hugging Face revision
and checks its SHA-256 at build, and a build stage makes the int8 model from it
(`layout/quantise.py`, with the calibration ranges in
`layout/calibration-ranges.json`; no page is read). Only the int8 model reaches
the runtime image, which has no quantisation package. So the build needs the
network and the running service does not. The int8 file's bytes differ between
build machines (the Mac's and this host's differ, and agree on 99.9% of
regions), and the timings are of this host's build, so build here, as the
workflow does. It runs at a low CPU weight (`cpu_shares: 128`, no `cpus` cap) with
onnxruntime's spinning off, so the parser beside it keeps the cores when both
are busy; sizes come from the
[capacity test](../bench/extraction/reports/2026-11-04-layout-capacity.md),
which ran the float model. With int8
([report](../bench/extraction/reports/2026-11-10-layout-int8.md)) a page costs
528 CPU-ms at one thread an inference, the same at two and 11% more at four, so
a higher `LAYOUT_THREADS` only shortens one page's wait; one process running a
page at a time peaks at 425 MB, 544 MB with the float model.

**Deploy ingest services** (`.github/workflows/deploy-ingest-services.yml`,
Epo 2026-12-15) builds and restarts one shared ingest-host service, `layout` or
`formula` (§7.7), at a full SHA on `main`. Dispatch it from `main` whenever
`layout/`, `formula/` or the service's compose file
(`deploy/docker-compose.<service>.yml`) changes; Deploy ingest neither builds
nor restarts either. It runs in its own concurrency group, `ingest-services`,
apart from the app and ingest releases, so a long build never holds them up;
a Deploy ingest release may build on the host at the same time. It reaches the
host with the `uat` environment's ingest SSH key and address
(`INGEST_HOST_KNOWN_HOSTS`, `INGEST_HOST_SSH_PRIVATE_KEY`, `INGEST_HOST`,
`INGEST_HOST_USER`, `INGEST_HOST_SSH_PORT`), as `capy-ingest`: no sudo, Docker
through its `docker` group.

`scripts/deploy/ingest-service-release.sh` follows Deploy ingest's pattern. It
ships the revision's `deploy/docker-compose.<service>.yml` and `<service>/`
into a staging directory beside `/opt/capy-<service>/src` and builds
`capy-<service>:<sha>` from it on every dispatch (quick from the host's build
cache when nothing changed). A failed build leaves `src` and the running
container as they were. It refuses, before changing anything, when the
service's container runs an image other than `capy-<service>:<sha>`, since it
would have nothing to restore. Then the old `src` moves aside, the staging copy
becomes `src`, and `docker compose up -d --force-recreate --wait` restarts the
service from it and waits for its health check. If the check fails, the run
puts the old `src` back, starts the image it replaced and waits for that to be
healthy, then fails naming both revisions; with nothing to replace (a first
install) it just fails. On success it records the replaced revision in
`/opt/capy-<service>/previous` (a same-revision redeploy leaves that file as it
was), prints the running, replaced and previous releases, and removes the
service's other image tags. For layout it also copies `.env` to `.env.running`
after each healthy roll, and a restore starts the replaced image with that
file, as Deploy ingest restores its previous configuration; until the first
healthy roll a restore uses the current `.env`.

To roll back by hand, dispatch the previous release. That dispatch rebuilds:
from the host's build cache when the cache is still there, otherwise a full
build that needs the network (and for layout may give a different model hash);
only a restore inside a failed run starts a kept image without building. A
same-revision dispatch rebuilds its tag first, so if that rebuild changed the
image and it fails its health check, the restore starts the same failing image
(Deploy ingest has the same gap). Don't cancel a run after its build: a cancel
or timeout during the start or restore can leave the service stopped or on the
wrong release with the old `src` back (as with Deploy ingest); if it happens,
check `docker ps` on the host and dispatch the release that should run. A run
interrupted between its two renames leaves the last release's source in
`/opt/capy-<service>/.old.*`. The next run removes such leftovers only while
`src` exists; with `src` missing it stops and names the leftover, so move its
`src` back to `/opt/capy-<service>/src` before dispatching again.

1. Once, as root on the host, give the deploy user the directory and its
   configuration. On a new host:

   ```bash
   install -d -m 0700 -o capy-ingest -g capy-ingest /opt/capy-layout
   ```

   then create `/opt/capy-layout/.env` from `deploy/layout.env.example`,
   owned by `capy-ingest`, mode 0600: `LAYOUT_BIND_ADDRESS` is the host's
   WireGuard address `10.77.0.2` and `CAPY_LAYOUT_TOKEN` comes from
   `openssl rand -hex 32`. The file names no revision: the workflow passes
   `LAYOUT_REVISION` and refuses a file that sets it. The current host's
   service was installed by hand as root before the workflow, so there:

   ```bash
   chown capy-ingest:capy-ingest /opt/capy-layout /opt/capy-layout/.env
   chown -R capy-ingest:capy-ingest /opt/capy-layout/src
   sed -i '/^LAYOUT_REVISION=/d' /opt/capy-layout/.env
   ```

2. Dispatch **Deploy ingest services** with `service: layout` and the revision.
3. Check it. The run prints the built model's SHA-256 before it swaps the
   service in, and never refuses on it. Compare it with the measured model,
   `9f8d9c6d53b2051b3ab8620c5881c9741df1bf71cc9b8a6266862fb267083304`, the
   build that was timed. Another value is a model nobody measured (a new CPU,
   onnxruntime or pin) that is already serving: roll back by dispatching the
   previous release, score the gold figures with the new build
   ([report](../bench/extraction/reports/2026-11-10-layout-int8.md)) and
   record its hash here before rolling it again. The
   measurements are from CPUs with VNNI, as this host's; x86 without it can
   saturate the int8 convolutions. `docker inspect --format '{{.State.Health.Status}}' capy-layout`
   reports `healthy`, `curl http://10.77.0.2:8092/healthz` answers `ok`, `ss -tlnp
   | grep 8092` shows the WireGuard address alone, and a probe of the public
   address is refused. The container uses host networking like the parser, because
   the host firewall drops forwarded traffic into Docker bridges.
4. Give both environments the service. In `deploy/.env.uat` and `deploy/.env.prod`
   set `CAPY_LAYOUT_URL=http://10.77.0.2:8092` and the same `CAPY_LAYOUT_TOKEN`,
   then push them (§12.7) and deploy the app. Retrieval makes the calls, over
   WireGuard, as it reads the library database.

The container runs as uid 10003 with no capabilities, no privilege gain, Docker's
default seccomp profile, a read-only root and `pids_limit: 128`. The body is capped
by `LAYOUT_MAX_BYTES` and the image by `LAYOUT_MAX_PIXELS`.

**Without it, nothing breaks.** Past `LAYOUT_QUEUE_DEPTH` requests in the service,
the next is answered 429; the client waits about 2 s and tries again, 4 tries in
all. A page whose request fails, stays busy or runs out of time, or any page while
`CAPY_LAYOUT_URL` is unset, takes the box call for its figures: one more
model call a page, with looser crops (68 whole, 64 tight and 56 both of 80, against 76, 73 and 70)
([report](../bench/extraction/reports/2026-11-04-figure-matching.md)). `/healthz`
counts `served`, `busy` and each refusal; a rising `busy` means the pool is short.

### 7.7 Formula OCR

Run one [formula service](../deploy/docker-compose.formula.yml) on the
ingest host before rolling out the ingest workers. Production, UAT and local
share the same four RapidLaTeXOCR processes. This is a separate Compose
project like layout, built and rolled by **Deploy ingest services** (§7.6)
with `service: formula`; Deploy ingest leaves it alone. Once, as root on the
host, give the deploy user the directory and create the socket directory. On a
new host:

```sh
install -d -m 0700 -o capy-ingest -g capy-ingest /opt/capy-formula
install -d -m 0750 -o 10004 -g 10001 /opt/capy-formula/run
```

The current host's service was installed by hand as root before the workflow,
so there, leaving `run` as it is (the hand install's build log is not used):

```sh
chown capy-ingest:capy-ingest /opt/capy-formula
chown -R capy-ingest:capy-ingest /opt/capy-formula/src
rm -f /opt/capy-formula/build.log
```

Then dispatch the workflow. It refuses to run without `run` (Docker would
create an empty root-owned one in its place), and its wait is the container's
health check, which asks the socket for `/healthz`; a failed check restores
the previous release (§7.6). The deploy user cannot
read `run`; as root,
`curl --fail -i --unix-socket /opt/capy-formula/run/ocr.sock http://localhost/healthz`
answers HTTP 204. The build needs package and model downloads. The running
service has no network, credentials or document store. Only ingest workers
mount the socket directory read-only. Keep the directory permissions above
because Uvicorn creates a world-writable socket inside it. The coordinators
use the same `CAPY_FORMULA_OCR_SOCKET` value for donor selection. Outside
these Compose projects, leaving it unset disables enrichment.

After deploying UAT, ingest a PDF with picture equations. Check the worker's
`formula OCR` counts and inspect the indexed passages for `[OCR estimate]`.
The pool admits eight requests including running work. A busy response
keeps the crop at the client within the 120 s document budget. Watch
`incomplete=True`, parser latency, service restarts, memory and sustained
swap I/O. The service has 1536 MiB RAM and up to 512 MiB swap at 128 CPU
shares. If needed reduce `FORMULA_WORKERS` to two in the compose file and
dispatch the workflow at that commit.

Keep the model, filtering rules and the ingest [OCR version](../pipeline/pipeline/ingest/formula.py)
in sync. Coordinate upgrades across environments. To roll back a healthy
release, dispatch the previous release the run printed; the dispatch rebuilds
it (§7.6). To take it offline, restore the previous worker and coordinator releases in each
environment before running
`docker compose -p capy-formula -f /opt/capy-formula/src/deploy/docker-compose.formula.yml down`
on the host with `FORMULA_REVISION` exported as the running revision. Leaving the service
offline while clients remain enabled produces incomplete enrichment on
eligible PDFs. Existing indexes stay in place.

Create `/opt/capy-formula/run` once and keep it. Workers that were running
when it was deleted and re-created keep the old directory in their mounts and
see no socket until they are recreated, so every PDF ends incomplete. The
daily Audit runs pip-audit on `formula/requirements.txt` and scans the
formula image with the others; bump its `OS_PACKAGES` date when the scan
flags a fixed OS advisory, then dispatch the workflow at that commit.

## 8. Database

1. Apply migrations with `/migrate` from the **same image / git SHA** as the
   API. `deploy/docker-compose.prod.yml` does this as the `migrate` service
   before `server` starts (`MIGRATE=false`). Local docker keeps `MIGRATE=true`
   on the API. The ops service does not run migrations.
   `docker compose … run --rm migrate -status` prints pending files versus
   `schema_migrations`. Do not `psql -f` a migration against a kept database —
   that skips the ledger.
2. **Grant operator access by hand.** Have the operator sign in to the product
   once so `users.id` exists. Copy their Clerk user id, then either run
   `pnpm uat:grant-operator user_2abc... admin`, which refuses when that sign-in
   has not happened, or use a database owner session directly:

   ```sql
   INSERT INTO operators (user_id, role, note)
   VALUES ('user_2abc...', 'admin', 'initial operator');
   ```

   Use `viewer` unless the person must save registry changes or queue
   reconciliation. Those writes are tokens on `ops_permissions` for that role,
   not a second grant API. Seeded map: both roles have `read_all`; `admin` also
   has `write_registry` and `execute_reconciliation_job`. Give a viewer a write
   without promoting them:

   ```sql
   INSERT INTO ops_permissions (role, permission)
   VALUES ('viewer', 'execute_reconciliation_job');
   ```

   Revoke access with `DELETE FROM operators WHERE user_id='user_2abc...'`.
   There is no operator membership API by design.

3. Create two roles with independent random passwords. `pnpm uat:ops-roles`
   applies `deploy/ops-roles.sql` for UAT, taking both passwords from the
   configured DSNs so they match by construction; edit those DSNs first and
   `env:push` them after. Re-running only resets the passwords and re-grants, so
   it is also the way to pick up a migration that adds a column Ops reads. The grants name every
   readable column. In particular, neither role can read `messages` columns,
   file names, content or blob paths, job `payload`, email recipients or
   `payload`, or `usage_events.metadata`. The exception is the
   `ops_assistant_turns` view below: its tool details can carry a chat search
   query or a file title. Apply them as the database owner:

   ```bash
   docker exec -i capy-db-1 psql -U capy -d capy \
     -v ops_password="$READ_PASSWORD" -v ops_admin_password="$ADMIN_PASSWORD" \
     < deploy/ops-roles.sql
   ```

   [`deploy/ops-roles.sql`](../deploy/ops-roles.sql) holds every statement and is
   the only copy to edit. Run it as the database owner after migrations have
   applied; the grants name tables and fail when the schema is absent. Re-running
   is safe and resets both passwords to the supplied values. Column grants do not
   extend to columns added later, so re-run it after a migration that adds a
   table or column ops reads. The ops boot probe skips a forbidden column that a
   migration has since dropped, so an older ops build still starts; do not roll
   ops back past a release that dropped a column it names.

   Ops validates the ten `plan_limits` column grants before it loads the
   startup catalog. A missing grant therefore fails as a role-contract error,
   rather than as a later plan-catalog query error.

   `ops_assistant_turns` (migration 0014) exposes an assistant message id,
   owning user id, lifecycle status, trace id and timestamp, plus each tool
   call's name, outcome and detail capped at 240 characters, as decided
   (human/observability-metering.md, 2026-09-13). A detail can quote what the
   tool was given or found, such as a chat search query or a file title, so
   operators can see those. Do not replace that view grant with `SELECT` on
   `messages`.

   `edit_incidents` holds ids, kinds, reason tokens and sizes, never content.
   Migration 0066 grants `capy_ops` `SELECT` on it where the role already
   exists, and this file grants it where the role is created later. Ops
   requires the grant on its own database. On a secondary database
   (`OPS_INGEST_UAT_DATABASE_URL`, `OPS_INGEST_LOCAL_DATABASE_URL`) that has not
   run 0066 yet, it logs one line and boots; once the table exists there, the
   grant is required too.

   `touch_operator_seen`, `request_reconciliation`, and
   `record_registry_audit` are `SECURITY DEFINER`.
   The read/auth role cannot update `operators` directly. The admin-actions
   role cannot write the reconciliation queue or `operator_audit_events`
   directly. The two action functions check the operator token again and append
   the audit event inside the mutation transaction. Audit triggers reject
   `UPDATE`, `DELETE`, and `TRUNCATE`, including attempts by the database owner.
   `model_configs_thinking_ok` is the CHECK helper for registry inserts; grant
   EXECUTE to `capy_ops_admin` only. Do not grant `UPDATE` on `operators`,
   table-level `UPDATE`, any other update column, or `DELETE` on `model_configs`,
   audit-table writes, schema creation, sequence access, or generic
   `ALL TABLES IN SCHEMA` privileges.
   Registry saves serialize on the `model_registry_state` row; they do not need
   a table-level `model_configs` lock.

   PostgreSQL grants function execution to `PUBLIC` by default. The two
   `REVOKE EXECUTE` statements above close that path for existing and future
   functions. Database owners keep their implicit privileges. If another
   production service uses a non-owner database role, grant that role the exact
   functions it calls before applying the global revoke.

4. Put the two URLs in `OPS_DATABASE_URL` and `OPS_ADMIN_DATABASE_URL`. Restart
   ops, verify `current_user` through both pools, and check that neither role
   belongs to a broader role. Viewer mutation requests must fail before the
   application opens the admin pool.

5. **Ligature and sub/superscript keyword vectors (one-off, decisions
   2026-09-24).** After the pipeline release whose `tokenize_for_search` maps
   `ﬀ ﬁ ﬂ ﬃ ﬄ ﬅ ﬆ` and printed sub- and superscripts (`H₀`, `s²`) is live,
   rebuild the lexical vector of chunks indexed before it with
   `pipeline/scripts/reindex_ligatures.py`. It rewrites only `search` on rows
   whose `indexed_text` holds one of those characters and whose vector is
   stale, prints `{"candidates", "stale"}` as JSON, and is safe to rerun: a
   second run reports `"stale": 0`. Run `--dry-run` first each time. An
   environment already run for ligatures alone needs one more run after the
   sub/superscript release. The shared library and the pilot database were
   done on 2026-09-24.
   - UAT and production: on the app host, in the retrieval container, which
     already holds `DATABASE_URL`:
     `docker exec capy-retrieval-1 python pipeline/scripts/reindex_ligatures.py app --dry-run`,
     then the same command without `--dry-run`.
   - Local: from the repository root against the full-local database,
     `uv run python pipeline/scripts/reindex_ligatures.py app`
     (`DATABASE_URL` defaults to the compose database on `localhost:5432`).
   - Shared library (§7.3): from the developer PC through the tunnel, with the
     owner URL from `.env.local`,
     `PGHOSTADDR=127.0.0.1 PGCONNECT_TIMEOUT=10 uv run --env-file .env.local python pipeline/scripts/reindex_ligatures.py library`.
     It covers every stored book version. Also run `pilot` with
     `DATABASE_URL` set to the builder's pilot database
     (`data/knowledge-base/config.json`), since `publish` copies vectors from
     there; otherwise a later publish from a run indexed before the mapping
     brings the old vectors back.

---

## 9. Changing models in the registry

Most slots are safe to retarget from the ops dashboard: chat,
editor, ingest, extraction and captioning all resolve a pin per request or per job, so a new
default applies to the next one and everything in flight keeps what it had.

The dashboard deliberately disallows aliases: each grid row is the natural
`(provider_slug, model_slug)` identity. Each slot cell may still select a
different immutable version of that identity. User preferences store the same
two slugs, so there is no second hidden key namespace.

Retrieval is not one of those, and neither is deleting any row.

### Retargeting the embedding default

Every workspace pins an embedding model at creation and keeps it for life, so
a new default reaches **only workspaces created after the change**. Existing
workspaces keep using their own. Nothing breaks and nothing is migrated. Before
changing it, be sure you accept:

- **The two populations diverge permanently.** There is no reindex job (see
  [agentic-retrieval.md](agentic-retrieval.md)), so retrieval quality is now a
  function of when a workspace was created. Anything you conclude from search
  quality afterwards has to account for that.
- **The old model must keep working forever.** Every existing workspace still
  resolves it on every search and every upload. Postgres refuses
  `enabled=false`, `DELETE`, stripping or adding the retrieval slot, and
  in-place changes to the pin, `model_slug`, or `params`
  (`protect_embedding_model_configs`). Same width from another model is a
  different space and a different table. Add a `rag_chunk_vectors_*` table,
  an allowlist entry in both languages, a `model_configs` row with
  `params.vector_table`, then in one transaction clear the old
  `is_default_for` and mark the new row (Postgres refuses two defaults for
  the same slot). Bump `model_registry_state.version`. Old workspaces
  stay on the old pin. If a vendor drops the model, create a new version
  with a different exact `model_slug` that serves the **same weights**.
- **Deprecating a table is not possible.** Every embedding row stays
  enabled, and every pin in use keeps its table.
- **A new model is a migration, not a config change.** Even at 2560-d.
  Without the table, `CreateWorkspace` refuses the default pin, which is
  the intended failure: discovering a missing table at ingest time would
  mean a workspace whose vectors have nowhere to go.

### Disabling or deleting rows

`enabled = false` is the safe control for chat/generate/editor: users holding
that preference fail with `model_unavailable` rather than being silently
downgraded, which is the intended behaviour. It is not allowed on embedding
rows. Rows are never deleted, because a pinned `(key, version)` is resolved
forever, by assistant messages, by queued jobs, and by workspaces.
Embedding rows are the ones the database will actually reject a delete of.

---

## 10. Post-deploy verification

| Check                                                                        | Expected                                         |
| ---------------------------------------------------------------------------- | ------------------------------------------------ |
| `curl -sI https://api.capynotebook.com/healthz`                                      | `x-request-id` header present                    |
| `curl -sI https://api.capynotebook.com/docs` (and `/openapi.json`)                   | `404`: API docs exist only in local development  |
| Send a chat turn, then `SELECT * FROM usage_events ORDER BY id DESC LIMIT 5` | rows with non-zero `output_tokens`               |
| Same `trace_id` searched in Sentry and in gateway logs                       | both return the request                          |
| `SELECT * FROM provider_sessions WHERE status='open' AND expires_at < now()` | empty after a minute (sweeper is running)        |
| Open Ops Overview after sending a chat turn                                  | current-month usage appears within 30 seconds    |
| `curl -sI https://ops.capynotebook.com` without Access credentials               | Cloudflare Access login or denial, never the app |
| Sign in through Access + Clerk as a user absent from `operators`             | `403` from the ops service                       |
| Sign in as an operator with `role='viewer'`, then submit registry Save       | `403`; registry writer pool remains unopened     |
| `curl -sI http://127.0.0.1:8082/healthz` on the host                         | `200`; :8082 is not reachable from another host  |
| Fire >200 AI requests in an hour, or 16 in a minute                          | `429` with `code: "ai_rate_limited"`             |
| Open 6 platform-paid AI calls at once                                        | 6th returns `429 too_many_streams`               |
| Hit the origin IP directly                                                   | connection refused                               |
| `ss -ltn` on the app host                                                    | Docker publishes only on `127.0.0.1` (8080, 1234, 8082) and the WireGuard address; nothing on 80, 443 or 8000 |

If `usage_events` stays empty while chat works, the usual cause is a streamed
completion without `stream_options={"include_usage": True}` — the request
succeeds and reports nothing.

**API docs are local only** (Epo 2026-10-19). The gateway registers Huma's
`/docs`, `/openapi.*` and `/schemas/*` routes, and the `$schema` link and
`Link: rel="describedBy"` header on its bodies, only with `APP_ENV=development`
(`Config.APIDocs`; `humaConfig` in `server/internal/httpapi/huma_register.go`).
Deployed environments, UAT included, run `APP_ENV=production` and the e2e stack
`APP_ENV=e2e`, so those paths answer 404 there and error bodies carry no
`$schema`. The contract is the checked-in `openapi.yaml`: `pnpm gen:openapi`
builds it offline (`server/cmd/openapi`, with the local-development config, so
its schemas keep the optional read-only `$schema` field) and `pnpm api:docs`
serves it locally.

---

## 11. Google Drive and OneDrive pickers

Cloud import uses two OAuth clients per provider. Clerk holds the download
token. The browser picker uses a second public client (Google Picker API key
plus app id, or an Entra SPA for OneDrive File Picker v8). Do not reuse the
Clerk Microsoft token in the OneDrive picker. That token is Graph `Files.Read`.
The picker needs a SharePoint-audience token (`{resource}/.default` for work,
`OneDrive.ReadOnly` for personal).

Skip this section and the import tab stays connect-only or fails closed.

### Clerk custom credentials

Clerk's shared Google and Microsoft credentials cannot add extra scopes.

1. Create a Google Cloud OAuth web client. Use it as Clerk's Google custom
   credentials.
2. On the Clerk Google connection, keep the baseline login scopes. Remove
   `https://www.googleapis.com/auth/drive.readonly` from global extra scopes
   if previously added; configure it on the Google OAuth consent screen.
3. Create a Microsoft Entra web app (or reuse one) for Clerk. Add Graph
   delegated `Files.Read` and `offline_access`.
4. On the Clerk Microsoft connection, keep the baseline login scopes. Remove
   `Files.Read` and any `offline_access` manually added for imports from global
   extra scopes; leave Clerk's built-in defaults intact.

Clerk's global extra scopes apply during login/signup. Import permissions are
requested only when a signed-in user explicitly connects for cloud import:
`useProviderConnect` passes Google `drive.readonly` or Microsoft `Files.Read`
and `offline_access` as `additionalScopes` to `createExternalAccount` or
`reauthorize`. These per-user scopes do not need to be global Clerk scopes.
See [Clerk's per-user scope guide](https://clerk.com/blog/implement-per-user-oauth-with-clerk).

Keep the existing Google/Microsoft OAuth apps, credentials, redirect URIs and
provider-side permission declarations. Declaring a permission in the provider
console does not request it on every login; the authorization request's scopes
control when consent is requested.

The importer checks `googleDriveReadonly` / `microsoftFilesRead` in
`GET /api/integrations` before opening a picker. A linked login account alone
does not prove file access. Check on each import entry, including after another
login, because Clerk's token grant can change. Consent returns to the current
page; the user reopens the importer. Declining file access does not remove the
Capy login session. Microsoft's separate MSAL picker consent still occurs when
the OneDrive picker opens.

The Go gateway downloads with Clerk's token wallet. Same Google Cloud project
must own the Picker API key, the Picker app id, and the Clerk Google client.
`setAppId` identifies that project when Picker opens selected files.

### Google Picker

1. Enable **Google Picker API** and **Google Drive API** on that project.
2. Create an API key. Restrict it to the Picker API.
3. Copy the **project number** (not the project id). That is the app id.
4. Set on the SPA build:

```
VITE_GOOGLE_PICKER_API_KEY=...
VITE_GOOGLE_PICKER_APP_ID=...
```

Missing the API key or a non-numeric app id shows a toast and reports a
`source-picker` error to frontend Sentry before opening the picker.
`VITE_GOOGLE_PICKER_APP_ID` is the numeric project number, never the project
name/id. UAT uses project number `648035563420` for `gen-lang-client-0126099102`.
These are build-time values: changing `deploy/.env.uat` also requires syncing
the UAT GitHub environment and rebuilding the SPA.

Google folder import uses `drive.readonly`, which can read and download every
Drive file the account can access. It is a restricted scope: configure it in
the Google OAuth consent screen, request it at import time, and complete
Google's restricted-scope verification/security assessment before a public
production rollout. Existing per-file (`drive.file`) connections must grant
the new scope through reconnect. Keep the normal `openid`, email and profile scopes.

Google's OAuth app can remain in Testing for UAT. Add accounts that will import
Drive files to Test users. Drive authorizations and refresh tokens expire after
seven days in this mode; baseline identity-only login is exempt. See
[Google's app audience rules](https://support.google.com/cloud/answer/15549945).

Check each Clerk instance separately: Capy production, UAT development, and UAT
production. Development needs custom Google credentials to add the Drive scope.
The app id, API key and OAuth client must belong to the same Google Cloud project
in each environment. Updating one Clerk instance does not update the others.
The `/v1/environment` public config reports enabled providers but not global
scopes; inspect baseline scopes in the Clerk dashboard or with a Platform API token
authorized for instance configuration.

### OneDrive File Picker v8 (MSAL)

Create a **second** Entra app. This is a single-page application, not the Clerk
web app.

1. Authentication. Platform **Single-page application**. Redirect URIs are
   `{SPA origin}/msal-redirect.html`, for example
   `http://localhost:5173/msal-redirect.html`,
   `https://uat.capynotebook.com/msal-redirect.html`, and
   `https://app.capynotebook.com/msal-redirect.html`. Leave **Implicit grant and hybrid
   flows** unchecked: `@azure/msal-browser` v5 uses auth code + PKCE, and the
   SPA platform already enables the CORS-enabled token endpoint.
2. Supported account types. Choose personal, work and school, or both. The
   picker uses the `consumers` authority for `driveType=personal` and
   `organizations` for work.
3. API permissions (delegated only):
   - Microsoft Graph `Files.Read`
   - SharePoint `MyFiles.Read`
4. Do **not** add `Files.Read.All` or `AllSites.Read` unless My files cannot
   open without them.
5. Set `VITE_MSAL_CLIENT_ID` on the SPA build to this app's client id.
   If a school tenant rejects `common` / `organizations`, set
   `VITE_MSAL_AUTHORITY=https://login.microsoftonline.com/<tenant-id>`.

The host URL comes from Graph `GET /me/drive` (Clerk token, server-side), not
from the user's email.

- Personal. `https://onedrive.live.com/picker`
- Work. `{origin of webUrl}/_layouts/15/FilePicker.aspx`

The browser probes MSAL (`acquireTokenSilent`, then a popup) before the picker
page loads. `AADSTS65001`, `AADSTS90094`, `consent_required`, `access_denied`,
and an `InteractionRequiredAuthError` that the popup cannot complete become a
toast that the connected account cannot use the picker. School tenants often
need admin consent. `integrations.microsoft === true` is not enough.

MSAL cache is `sessionStorage` and is cleared when the picker closes. Picker
`postMessage` handlers check `event.origin` against the computed picker origin.

### After pick

Import stays `POST /api/workspaces/{id}/sources/import` with `fileIds` and,
for OneDrive, optional `driveIds` of the same length. Download uses
`/drives/{driveId}/items/{id}` when `driveId` is present, otherwise
`/me/drive/items/{id}`.

## 11.1 KLIPY GIF and sticker search

The workspace canvas's GIF and Sticker tiles search KLIPY from the student's
browser (`src/features/blocksuite/boardKlipy.ts`). Nothing passes through the
gateway, so the setup is KLIPY's partner panel and one build value. Skip this
section and both tiles open on "GIF search is off: this app has no KLIPY key
yet"; the rest of the canvas works, uploading a GIF included.

1. In KLIPY's partner panel (partner.klipy.com) create the app and copy its app
   key.
2. On that key turn ads off and set the strictest content filter. The browser
   also asks for `content_filter=high` on every search.
3. Production access waits (Epo 2026-11-10). The key was registered with the
   UAT site and is a test key: KLIPY's pages (read 2026-11-10) give a test key
   100 calls a minute, a limit on the key that every student's browser shares,
   and say production status, after its review, lifts the limit on the key
   picked in the panel. That same key is expected to serve production once
   promoted, so `deploy/.env.prod` carries the same value when production is
   set up. KLIPY's pages do not say outright that the key string stays the
   same: compare it with the stored variable after promotion.
4. Set on the SPA build:

```
VITE_KLIPY_KEY=...
```

The manifest lists it as a GitHub **variable** (targets `workflow` and
`build`), not a secret: the key ships in the browser bundle. It is a build-time
value, so put it in the environment's local env file (`deploy/.env.uat`,
`deploy/.env.prod`), run `pnpm env:push` (§12.7) and redeploy to rebuild the
SPA. A `VITE_KLIPY_KEY=` line left empty in that file, as the examples have it,
makes `pnpm env:push` delete the stored variable, and the next build ships with
GIF search off: the real file must carry the key before any later push.

A build that has the key adds `https://*.klipy.com` to the report-only image
policy on its own (§2.4). No Cloudflare rule, bucket CORS entry or gateway
setting is involved.

KLIPY's terms the code is built on; read them again before changing any of it:

- searches and media load from the browser straight from KLIPY, at the links it
  returns: no proxy, cache or copy in the bucket, and a placed GIF stays a KLIPY
  link;
- results show in KLIPY's order and none is removed (the picker drops only a
  result whose media is off `*.klipy.com`);
- the search field's placeholder is "Search KLIPY" in every language, with
  "Powered by KLIPY" under the results.

The typed words and the per-browser customer id stay out of Sentry
([observability-metering.md](observability-metering.md)). Replacing the key is
the same variable and a redeploy; placed GIFs hold KLIPY's media links, not the
key, and keep showing.

---

## 12. UAT review environment and external-service sandboxes

The manual heavy lifecycle gate is configured in the [UAT journey guide](../e2e/uat/journeys/README.md). It documents verifier-role setup, provider read credentials, fixed-code Clerk signup, same-revision ingest checks, committed fixtures and resumable cleanup. Apply the dedicated verifier SQL, and then the journeys' functions (`scripts/uat/journey-credits.sql`: the credits journey's raise, Q496, and the account chat journey's kept-results read, Q537), only to UAT after migrations. Apply the functions file again whenever it changes; reapplying replaces them in place. From the developer PC, as the database administrator in the UAT db container (the host, key and container lookup of `scripts/uat/apply-ops-roles.sh`):

```bash
ssh -i ~/.ssh/id_ed25519_capy_uat root@159.195.250.206 \
  'docker exec -i "$(docker ps -q --filter label=com.docker.compose.project=capy --filter label=com.docker.compose.service=db)" psql -X -U capy -d capy -v uat_database=capy -v operatorapply=true' \
  < scripts/uat/journey-credits.sql
```

This section is the manual counterpart to the repository's review automation.
There is no deployed UAT system yet, so complete it only when rapid local
development has settled enough to keep an environment running. Until then,
source review and local tests work normally; remote smoke, authenticated
authorization tests, and Strix UAT scans must remain disabled.

Start the guided setup from the repository root:

```bash
scripts/review/setup-uat.sh
```

The setup command creates the ignored `deploy/.env.uat` from its example if
missing, sets mode `0600`, and validates known keys. Fill it before uploading
through the shared manifest-backed `env:push` command in §12.7. Service and
DNS provisioning are separate from environment upload.

### 12.1 Isolation model

UAT should resemble production without sharing durable application state or
credentials with it. The only local/UAT exception is the short-lived,
fingerprint-addressed nonproduction parser spool described in §7.1; production
never mounts that volume.

| Resource            | Local development                    | UAT                                                                                         | Production                                      |
| ------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| App compute         | local compose                        | the UAT app host's Compose projects                                                         | the production app host's Compose projects      |
| Postgres and Redis  | disposable/local                     | dedicated UAT instances/volumes                                                             | production instances/volumes                    |
| Blob storage        | local/test bucket                    | dedicated private UAT bucket and key                                                        | production private bucket and key               |
| Ingest host         | shared nonprod project, local queue consumers | same nonprod project, UAT queue consumers; one global `1/1/1` capacity with local | production project and `capy-ingest_parse_spool` |
| Clerk               | development instance                 | separate Clerk application, Production instance                                             | production application's Production instance    |
| Stripe              | `Capy Notebook Dev` sandbox, `stripe listen` | named UAT sandbox with a registered endpoint                                             | live mode                                       |
| Product mail        | log backend, no credentials          | Cloudflare Email Service from `uat.capynotebook.com`; journey inbox on `inbox.uat`          | Cloudflare Email Service on the production domain |
| Users and content   | developer fixtures                   | synthetic accounts and fixtures only                                                        | real users and content                          |
| Scanner credentials | local only                           | GitHub `uat` environment                                                                    | never supplied to scanners                      |

Do not clone a production database, user table, object bucket, Clerk users, API
keys, or webhook secrets into UAT. Never set `AUTH_DISABLED`,
`E2E_AUTH_ENABLED`, `OPS_ACCESS_DISABLED`, `OPS_AUTH_DISABLED`, or
`OPS_UNSAFE_DEVELOPMENT` in UAT. The E2E bypass in
`deploy/docker-compose.e2e.yml` is for disposable CI only and is not a UAT
authentication strategy.

### 12.2 Create the UAT deployment

1. Prepare a separate app host: Docker with the Compose plugin, the app-host
   playbook (including its `deploy` tag), `cloudflared` with its own tunnel,
   and the deploy access in §1.1. Do not reuse the production host.
2. Provision separate Postgres and Redis state. A separate database on the same
   managed cluster is acceptable only if it has a distinct owner, database
   name, credentials, backup policy, and no cross-database application grants.
3. Create a separate private R2 bucket and its Object Read & Write token, with
   the `deploy/r2-cors.uat.json` CORS policy and the two lifecycle rules (§4).
   Do not point UAT at the production bucket.
4. Use `uat.capynotebook.com`, the Clerk primary domain, for the app, next to
   `uat-api`, `uat-collab`, `uat-office` and `uat-ops`. Every proxied UAT host is
   one level under the zone, so Universal SSL's `*.capynotebook.com` covers it; a
   host under `*.uat.capynotebook.com` would need an advanced certificate. Configure DNS, tunnel routing,
   origin lockdown, cache bypass, WebSocket support, and `/api` using §§1–3.
   Review tooling uses exact hosts, never a wildcard. Existing deployments
   follow the transition steps in §1.0.2.
5. Copy `deploy/.env.uat.example` to ignored `deploy/.env.uat`, fill only UAT
   values and upload them to the GitHub `uat` environment using §12.7. Set `APP_ENV=production`; UAT must exercise production safety
   checks. Set `SENTRY_ENVIRONMENT=uat`, which is the only thing keeping UAT
   errors out of production's Sentry bucket. Set
   `OPS_INGEST_PRIMARY_ENVIRONMENT=uat` and leave
   `OPS_INGEST_UAT_DATABASE_URL` unset. The standalone Ops renderer requires the
   primary environment to match the deployment target (§8). Use the UAT origins in `APP_URL`, CORS, collaboration, OAuth, Sentry,
   and browser build variables. Set `COLLABORATION_UAT_PUBLICATION_HOLD=true`
   for the Office refusal journey: collaboration then holds a publication (text
   or Office) after its capture, before it reads the latest save, while its
   file's name contains
   `[hold-publication]` (at most 60 s, then that publication fails with 503
   and the ingest worker retries it once). The journey sets and clears the
   marker through the file rename API, so it holds only files its actor can
   edit. It is UAT-only: the manifest scopes it to `uat`, production renders
   it blank, and the renderer refuses a production value.
   Set `RETRIEVAL_UAT_SCRIPTED_TOOLS=true` for the chat journey's scripted
   tool turns (`openwiki/agentic-retrieval.md`, Configuration surface); it is
   UAT-only in the same way, and retrieval refuses to start with it unless
   `SENTRY_ENVIRONMENT=uat`.
   For the partial-ingest and scanned-PDF journeys, set
   `CAPY_UAT_FAIL_PARTS=true` (a file named with `[uat-fail-summary]` or
   `[uat-fail-pages]` gets a descriptor or VLM page failure) and
   `INGEST_UAT_SCRIPTED_VLM=true` (a file named with `[uat-scripted-vlm]` has
   its text-less pages read as fixed text, charged as normal), both with no
   provider call (`openwiki/agentic-retrieval.md`, Configuration surface).
   They render into `uat.queue.env`, so they reach the UAT ingest workers on
   the next **Deploy ingest**; the manifest scopes them to `uat`, a production
   render with either set fails, and a pipeline process refuses to start with
   one unless `SENTRY_ENVIRONMENT=uat`.
6. The deployment publishes Worker `capy-notebook-assets-uat` (the app hosts'
   `/assets/*`), then Worker `capy-notebook-uat` with the built assets and
   live summary handler. Attach only the UAT site domain after verifying it,
   following the route and hostname transition order in §1. No summary storage service is needed.
7. Deploy once, inspect `docker logs capy-migrate-1`, and verify all public routes
   resolve through Cloudflare. This initial deployment may use a unique random
   temporary Clerk webhook secret until the public UAT webhook URL exists.
   Replace it with Clerk's actual endpoint signing secret and redeploy before
   creating fixtures.
8. Give the ingest VM private routes to the UAT Postgres, Redis and gateway
   ports. Select `bootstrap_ingest` on the first **Deploy UAT** run; it renders
   the queue configuration from GitHub and starts only UAT consumers after
   backend verification. Local consumers remain an explicit operator action.
   Do not start an ingest worker on the UAT app host.

Give UAT a visible banner. It shares Sentry projects with production and
separates by `SENTRY_ENVIRONMENT` (§5); it has no PostHog project at all (§6).
Budget alerts and conservative rate limits belong on UAT too: automated
security exploration can generate more traffic and LLM work than a human test.

### 12.3 Clerk: a separate UAT application

Create a separate Clerk application named `Capy Notebook UAT`. Use its Production
instance for UAT so custom domains, production-key behavior, cookies, webhook
verification, and browser restrictions match production. This does not mean
sharing the real production Clerk application: UAT and production must have
different user directories and keys. Within the real production environment,
the product and ops dashboard still use the same production Clerk instance as
required by §1.3.

In the Clerk dashboard:

1. Activate the UAT application's Production instance with primary domain
   `uat.capynotebook.com`. The browser app runs at that primary domain;
   keep FAPI `clerk.uat.capynotebook.com`, account portal
   `accounts.uat.capynotebook.com`, and their existing keys and DNS records.
2. Enable the same sign-in methods, session lifetime, organization settings,
   and restrictions intended for production. If Google or Microsoft OAuth is
   enabled, create separate UAT OAuth credentials and UAT redirect URLs.
3. Add the UAT SPA and ops origins to the instance's allowed origins and
   redirect URLs. Do not add production origins unless the provider explicitly
   requires them.
4. Create `https://uat-api.capynotebook.com/webhooks/clerk`, selecting the same
   events as production. Copy its signing secret into UAT
   `CLERK_WEBHOOK_SECRET` and redeploy.
5. Put the UAT publishable key in the SPA build as
   `VITE_CLERK_PUBLISHABLE_KEY`, and the UAT secret key in the server as
   `CLERK_SECRET_KEY`. The GitHub authenticated tests receive the same values
   as `CLERK_PUBLISHABLE_KEY` and the protected `CLERK_SECRET_KEY` environment
   secret. Never put the secret key in a repository variable or browser build.
6. Set up the account settings as on production (§1.3): "delete account" off
   in the user profile (Q375), multi-factor authentication off until
   production launch is planned (Q373), and the new-device check off.

The gateway refuses startup when normal Clerk authentication has either a
blank `CLERK_SECRET_KEY` or a blank `CLERK_WEBHOOK_SECRET`. Development with
`AUTH_DISABLED=true` and the disposable E2E identity mode are the only
exemptions. In every mode it also refuses a `CLERK_WEBHOOK_SECRET` that is set
but is not a Svix signing secret (`whsec_` followed by base64).

#### Running the SPA locally against UAT

Use `https://local.uat.capynotebook.com`, mapped to `127.0.0.1` on each developer's
machine. Local Caddy provides HTTPS on port 443 with its internal CA and proxies
to Vite on loopback port 5173. `pnpm dev:uat` configures that hostname, HMR, and
the UAT API proxy; `pnpm dev` retains the full-local localhost lane. The deployed
UAT site remains reachable normally. No public DNS or UI tunnel is needed.

Follow [the macOS and Windows setup commands](../scripts/dev/README.md).
`pnpm dev:hosts` edits the system hosts file, with administrator privileges,
backing it up and preserving existing entries. Both `pnpm dev:hosts` and
`pnpm dev:https` request privileges automatically through macOS sudo or Windows
UAC. Run `pnpm dev:uat` in a separate normal terminal as your regular user.

The local hostname sits under the UAT Clerk primary domain, so it uses the UAT
production instance's subdomain sessions. Set these in `deploy/.env`:
`VITE_USE_MSW=false`, `VITE_API_URL=https://uat-api.capynotebook.com`, and the UAT
`pk_live` in `VITE_CLERK_PUBLISHABLE_KEY`. `pnpm dev:uat` rejects other values.
Add `https://local.uat.capynotebook.com` to both
`COLLABORATION_ALLOWED_ORIGINS` and `OFFICE_ALLOWED_PARENT_ORIGINS` in GitHub UAT
and the ignored UAT file. Deploy the gateway, the collaboration service and the
Office Worker to apply those settings: the gateway accepts Clerk session tokens
only from `COLLABORATION_ALLOWED_ORIGINS` (their `azp`). `deploy/r2-cors.uat.json` lists this origin
exactly. Clerk needs an additional allowlist entry only
if its optional subdomain allowlist is enabled.

For full-local development, the gateway, database and UI run locally using the
Clerk development keys. Open `http://localhost:5173` with `pnpm dev`. Clerk
webhooks are not delivered to a laptop and the development instance has no
webhook endpoint: the first authenticated request provisions the user
(`admitClerkIdentity`), and webhook handling is checked on UAT, whose Clerk
production instance delivers to `uat-api`. The local gateway still needs a
`whsec_`-shaped `CLERK_WEBHOOK_SECRET` to start.

This lane shares one UAT database and bucket, and it cannot change the
backend. The migrator records a checksum per migration and refuses to run when
an applied file changes (`server/internal/store/migrate.go`), so schema work
needs a database the developer can drop or migrate forward: the gateway,
Postgres and Redis run locally on the Clerk development instance for that.

Create four synthetic accounts. Dedicated inbox aliases are sufficient if the
mail provider routes them separately:

- owner: creates the private fixture;
- editor: invited with edit access;
- viewer: invited with view access;
- other: never invited, used to check cross-tenant denial.

Use no real customer identity or content. Playwright uses the Clerk Backend API
to mint a short-lived, one-time sign-in token for the selected synthetic user;
CI does not need account passwords and the Clerk secret never enters the
browser. Keep MFA requirements consistent with production, but verify that the
sign-in-token flow works before enabling unattended runs. Suspended and
over-quota accounts are useful future fixtures but are not required by the
initial UAT workflow.

### 12.4 Stripe: a UAT sandbox and a separate local lane

Stripe's dashboard view switch does not turn a live integration into a test
integration. Live mode and each named sandbox carry
separate API keys, customers, products, prices, events, and webhook secrets.

The split matters because Stripe fans every event in an environment out to
every endpoint registered in that environment, with no filtering by which API
key created the object. Share one environment and a local checkout delivers to
the UAT endpoint while every UAT subscription change delivers to whoever is
listening locally. The gateway tolerates it — an unresolved customer leaves
`userID` empty and the case returns 200 without an error
(`server/internal/httpapi/webhooks.go`) — but each foreign event is still
claimed into both databases, and `stripeSubscriptionUser` returns
`store.ErrConflict` when its identity sources disagree, which is a signal that
should never fire on cross-environment noise.

Three lanes, none of them shared:

| Lane       | Stripe environment                                  | Delivery                     |
| ---------- | --------------------------------------------------- | ---------------------------- |
| production | live mode, `Capy Notebook`, `acct_1U8DjUFAFTXFg4S6` | registered endpoint          |
| UAT        | `Capy Notebook UAT`, `acct_1U8Djl2ZZopeANOe`        | registered endpoint          |
| local dev  | `Capy Notebook Dev`, `acct_1UC8tXFKth3QfmPW`        | `stripe listen`, no endpoint |

The live account belongs to Stable Studio Limited (Hong Kong) and carries the
Capy Notebook public name; it is the only Stripe account, so Stable Studio's own
work does not bill through it.

**Tax.** Stripe Tax is active in all three lanes with the same settings: head
office at the company address in Tsim Sha Tsui, Hong Kong; default tax behavior
`exclusive` (customers pay the USD price plus their local tax); default tax code
`txcd_10105001` (AI as a Service, cloud, personal use), also set on each Pro
product. Hong Kong has no VAT/GST and there are no registrations, so tax is zero
and Stripe charges no Tax fee until a registration is added under
Tax → Registrations. Threshold monitoring runs on live payments only. All prices
are USD.

**Failed payments.** Set by hand in live and the UAT sandbox (the API cannot read
them). Billing → Invoices → Retries → Card payments: a custom schedule of three
retries one day apart for one-off invoices (auto-reload), separate from the
subscription retries under Revenue recovery; after the last failure the invoice is
marked uncollectible, so a stale reload cannot be paid later from the hosted link.
Billing → Revenue recovery → Retries → Subscriptions: if all retries fail,
**Cancel the subscription** and mark the invoice uncollectible, in live and UAT.
The app's grace model assumes it: "Mark as unpaid" would leave a second Pro
Checkout open next to the unpaid subscription, and "Leave as past due" keeps
Pro without payment, since `past_due` still entitles.
Failed-payment emails link to the Stripe-hosted page, and the 3DS confirmation
link email is on. Public details: name `Capy Notebook`, descriptor
`CAPY NOTEBOOK`, support `support@capynotebook.com`.

**UAT sandbox.** `Capy Notebook Pro` (`prod_VBvlTdsu2tTdkK`) with a monthly
USD 8.00 price, `price_1UBXuV2ZZopeANOehrbUr1Qx`. The endpoint is
`we_1UFazI2ZZopeANOeYbwCk8PA` at
`https://uat-api.capynotebook.com/webhooks/stripe`. Pin its payload API version to
`2025-08-27.basil`, matching `stripe-go/v82` in `server/go.mod`. The account
default may be newer; `ConstructEvent` rejects incompatible release families
before recording the event, and the gateway returns HTTP 400. Revisit this pin
when upgrading the SDK. [Stripe endpoint creation](https://docs.stripe.com/api/webhook_endpoints/create)
accepts `api_version`; changing request headers in the test runner does not
change the webhook payload version. Put the sandbox
`sk_test_…`, that endpoint's signing secret, and the price ID into the GitHub
`uat` environment (§12.7) as `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and
`STRIPE_PRICE_PRO`. There is no publishable-key setting: checkout is a
server-side redirect to Stripe's hosted page (`CreateCheckoutSession` returns
the URL) and the SPA never loads Stripe.js.

**Local dev.** `Capy Notebook Pro` (`prod_VCY2Q2oiYYu0lf`), price
`price_1UC8wXFKth3QfmPWxTiKOqC1`, same USD 8.00 monthly shape. Register no
webhook endpoint here. Each developer runs

```
stripe listen --forward-to localhost:8080/webhooks/stripe
```

which prints the `whsec_…` for that session's `STRIPE_WEBHOOK_SECRET` and
needs no tunnel. Nothing persists in the
dashboard, so there is no endpoint to auto-disable while a laptop is off and
no per-developer secret to rotate. Other developers' events still arrive,
because the fan-out is per environment; only per-developer sandboxes would
stop that, and that is not worth the setup today.

The event selection in every lane is exactly what the handler switches on:
`checkout.session.completed`, `customer.subscription.created`,
`customer.subscription.updated`, `customer.subscription.deleted`,
`invoice.payment_failed`, `invoice.paid`, `charge.refunded`,
`charge.dispute.created`, `charge.dispute.closed`,
`checkout.session.async_payment_succeeded` and `setup_intent.succeeded`. The
five before the last came with credit top-ups and auto-reload; add them to an
existing endpoint. `setup_intent.succeeded` saves the auto-reload card from a
SetupIntent carrying setup Checkout's reload metadata, which the CI credits
journeys create through Stripe's API since the hosted setup page answers them
with an hCaptcha (Q760 A). Add it to UAT's endpoint before those journeys run,
and to production's before the release with it deploys there; the hosted page
keeps saving cards without it, through `checkout.session.completed`. Anything
else is delivery the gateway discards.

**Credit top-ups and auto-reload.** No product or price is needed: top-ups and
reloads charge an ad-hoc USD amount. The dashboard settings they depend on, set
in live and UAT on 2026-10-16: one-off invoices retry the card 3 times a day
apart and are then marked uncollectible (the Subscription tab still shows a
Pay link, and paying later credits it); failed-payment emails with the hosted
invoice link and 3D Secure confirmation links are on. Card and Link must be
enabled payment methods. The reload worker runs only where
`STRIPE_SECRET_KEY` is set.

Plan credit limits are data, not migrations: the Free monthly allowance is
300 credits (`UPDATE plan_limits SET credit_limit_micros = 300000000 WHERE
plan_tier = 'free';`, Epo 2026-10-30), and the one-off 800-credit starter grant
comes with the first saved card (migration 0109, no setting). A database built from
migrations still seeds the older values, so set the row by hand in each
environment, **before** the deploy that restarts the API and the ingest worker:
both read `plan_limits` once at startup (or restart them after the change).

There is no Team product in any environment and no `STRIPE_PRICE_TEAM`
setting: `plan_limits` restricts `plan_tier` to `free` and `pro`
(`server/migrations/0001_init.sql`). Add the price and the variable together
when the schema grows a tier to hold one.

Exercise one successful subscription, update, cancellation, failed payment,
duplicate webhook delivery, and out-of-order delivery using synthetic
customers. Confirm plan state, idempotency, and reconciliation before the
first production release.

Stripe credentials are GitHub environment deployment secrets. Keep the matching
sandbox values in ignored `deploy/.env.uat` and upload through `env:push`; each
deploy renders them into the app host's env file. Scanner-only credentials remain local.

Leaving the gateway's Stripe secret, webhook secret, and Pro price blank keeps
billing disabled. If either `STRIPE_WEBHOOK_SECRET` or `STRIPE_PRICE_PRO` is
configured, the gateway refuses startup without `STRIPE_SECRET_KEY`. This
keeps Stripe optional for local deployments without allowing a partially
configured billing deployment to skip provider-authoritative deletion checks.

### 12.5 Mail: Cloudflare Email Service and the UAT journey inbox

Product mail sends through Cloudflare Email Service (beta). Workers Paid
includes 3,000 emails a month for the whole account, then $0.35 per 1,000.
Reputation and the suppression list follow the sending domain, so UAT and
production never share one: UAT sends from `uat.capynotebook.com`; production
takes `capynotebook.com`, or a `mail.` subdomain under it, when it exists.

Local development needs no credentials. `newEmailSender`
(`server/cmd/api/email.go`) uses the log backend when `CLOUDFLARE_EMAIL_TOKEN`
is empty and refuses `cloudflare` outright under `APP_ENV=e2e`. Setting
`EMAIL_BACKEND=cloudflare` without the token or `CLOUDFLARE_ACCOUNT_ID` fails
gateway startup rather than degrading.

**What sends.** Templates are Maily JSON sources in `emails/templates/`,
edited by hand (the template editor is gone, developer decision 2026-10-20);
`pnpm email:build` regenerates the Go copies the API embeds; `emailTemplateData` in `server/cmd/api/email.go` formats each
outbox payload for the recipient's locale. Clerk sends its own sign-up and
password-reset codes with its unchanged templates, so they cost this quota
nothing; share and comment mentions are in-app only.

| Template | Sent when | Opt-out |
| --- | --- | --- |
| `welcome` | the starter workspace is provisioned, once per account; skipped for Clerk test addresses (`+clerk_test@`, the UAT journey actors and seeds) | none |
| `workspace-invite` | an owner invites someone (an acceptance tells the owner in-app only) | workspace invitations |
| `subscription-started` | a Pro subscription first entitles, once per subscription | billing |
| `subscription-cancelled` | cancel-at-period-end turns on, once per period end | billing |
| `subscription-over-quota`, `subscription-frozen` | the over-quota sweep: lapse, T-7 and T-3, then freeze | billing |
| `account-deletion-requested`, `account-deletion-cancelled` | deletion is requested or support restores the account | none |
| `office-maintenance` | `office-maintenance announce` without `--reminder`, recent Office editors only | none |

**Sending domain.** In Compute → Email Service → Email Sending, onboard
`uat.capynotebook.com`. Cloudflare writes its own records: MX and SPF on
`cf-bounce.uat`, DKIM at `cf-bounce._domainkey.uat`, DMARC at `_dmarc.uat`.
Create an account API token with Email Sending permission, scoped as narrowly
as the dashboard allows, and set in the GitHub `uat` environment (deploys render
them for the gateway): `EMAIL_BACKEND=cloudflare`, `CLOUDFLARE_EMAIL_TOKEN`,
`EMAIL_FROM=Capy Notebook <notifications@uat.capynotebook.com>`, and a fresh
32-byte `EMAIL_UNSUBSCRIBE_SECRET`. `CLOUDFLARE_ACCOUNT_ID` is the variable
the deploy workflows already use; the deployment renderer also passes it to
the gateway.

Verified 2026-10-13: a send shaped like the gateway's (display-name `From`,
`reply_to`, both unsubscribe headers) was delivered at once and reached the
journey inbox in about a second, with DKIM passing for `d=uat.capynotebook.com`
(selector `cf-bounce`), DMARC passing, and `Reply-To` set from `reply_to`. The
API's `message_id` is exactly the `Message-ID` header the recipient sees; the
account journey matches the outbox row to its inbox copy by it.

The send API takes no idempotency key: if the gateway dies between a
successful send and marking the outbox row sent, the retry delivers a second
copy. A synchronous permanent bounce or suppressed recipient comes back as an
error and is retried like any other failure, within the outbox's six attempts.
`Reply-To` must travel in the API's `reply_to` field; Cloudflare rejects the
whole request when it appears among custom headers. `List-Unsubscribe` and
`List-Unsubscribe-Post` are accepted as headers.

Cloudflare publishes `message.delivered`, `message.bounced`,
`message.complained` and related events per sending domain through Event
Subscriptions to a Queue. The gateway consumes none of them, so adding bounce
or complaint handling reopens the same per-environment question Stripe has.

Onboarding wrote `_dmarc.uat` as `v=DMARC1; p=reject;`, so mail claiming the
UAT domain without Cloudflare's signature is refused. `capynotebook.com` itself
was onboarded on 2026-10-16 so the support Gmail can send as
`support@capynotebook.com` through Email Service SMTP
(`smtp.mx.cloudflare.net:465`, user `api_token`), and that wrote
`_dmarc.capynotebook.com` as `v=DMARC1; p=reject;` too. Subdomains without a
record of their own (such as `inbox.uat`) inherit it, and anything else sending
as the root domain must sign with its own aligned DKIM, as Clerk does through
`clk._domainkey` and `clkmail`. Incoming `support@capynotebook.com` is an Email
Routing rule forwarding to `support.capynotebook@gmail.com`. That Gmail's
"Send mail as" entry authenticates with the same token as UAT's
`CLOUDFLARE_EMAIL_TOKEN`, so rotating or revoking it also stops support replies.

**Resend is retired.** The account journey passed on Cloudflare on 2026-10-13
(UAT quality run 38359470612), and the GitHub `uat` entries `RESEND_API_KEY`,
`UAT_RESEND_FROM` and `UAT_RESEND_READ_KEY` and the UAT app's `RESEND_API_KEY`
were deleted that day. The DNS records TXT `resend._domainkey.uat` and MX/TXT
`send.uat` go with the Resend key.

**UAT journey inbox.** Journeys register actors as
`journeys+uat-<run>-<label>-<id>+clerk_test@inbox.uat.capynotebook.com`
(`UAT_ACTOR_EMAIL_DOMAIN`). Clerk still treats the double-`+` address as a test
address with the fixed code. Catch-all rules exist only on a zone apex, so
Email Routing on the `capynotebook.com` zone has subaddressing on and one rule,
`journeys@inbox.uat.capynotebook.com` → Worker `capy-notebook-uat-inbox`, which
every `journeys+…` address matches. Enabling routing on the zone added
Cloudflare's MX (`route1`–`route3.mx.cloudflare.net`) and SPF at
`capynotebook.com` and at `inbox.uat`, and the DKIM key `cf2024-1._domainkey`;
mail to any address without a rule is rejected. Set up 2026-10-13.

The Worker (`workers/uat-inbox`, `wrangler.uat-inbox.jsonc`, deployed for UAT
by `deploy-environment.yml`) rejects envelope senders outside
`uat.capynotebook.com`, keeps each message for a day in the KV namespace
`capy-notebook-uat-inbox`, and serves
`GET https://uat-inbox.capynotebook.com/messages?to=<address>` to
`Authorization: Bearer <READ_TOKEN>`. The Worker secret `READ_TOKEN` and the
GitHub `uat` secret `UAT_INBOX_TOKEN` hold the same value; set the Worker side
with `wrangler secret put READ_TOKEN --config wrangler.uat-inbox.jsonc`. KV
reads elsewhere can trail a write by about a minute, which the journey's poll
absorbs. R2 is not enabled on the account, hence KV.

### 12.6 Create the authorization fixture

After Clerk webhooks are healthy and the UAT deployment is stable:

1. Sign in as the synthetic owner and create one private workspace and one
   small, non-sensitive material.
2. Invite the editor and viewer with their matching roles. Sign in
   as each account and accept every invitation.
3. Leave the `other` account uninvited. It must receive the same not-found
   response as any unrelated tenant rather than learning that the fixture
   exists.
4. Record the workspace and material IDs in `deploy/.env.uat` and upload them. Do not put fixture
   content, session cookies, invitation tokens, or passwords in GitHub.
5. Reset or recreate the fixture whenever a scanner changes it. Keep the IDs
   current; stale IDs are failed setup, not passing authorization tests.

The authenticated UAT suite checks read visibility, owner-only statistics, and
collaboration token modes for all five roles. Extend this fixture later for
suspension, over-quota, deletion, billing, import, and asynchronous lifecycle
tests; each extension should use bounded synthetic data and deterministic
cleanup.

### 12.7 GitHub Actions configuration

Create GitHub environments `uat` and `production`, restricted to `main`. Keep
UAT without a reviewer for post-CI deployment and retain production's release
approval protection. Codex Security and Strix still run locally; Actions checks
their commit statuses and never receives local scanner credentials.

`deploy/env-manifest.json` classifies each supported input as a GitHub variable
or secret and names its deployment targets. Both complete examples include
backend, browser, provider and ingest inputs. Keep the real files ignored and
mode `0600`. Use `CLERK_PUBLISHABLE_KEY` for deployments; the SPA render and
the Ops image job derive their `VITE_` forms. Local development continues using `deploy/.env`.
The renderer takes manifest variables from GitHub's whole `vars` context
(`CAPY_GITHUB_VARS`), ignoring unrelated settings, and each secret from its own
step variable `CAPY_SECRET_<KEY>: ${{ secrets.<KEY> }}`. Every render step
(`render-build`, `render`, `render-ops`) names exactly the secrets its render
reads, because GitHub holds a run whose workflow passes `toJSON(secrets)` for
approval. A manifest secret added without wiring fails CI
(`scripts/env/test_config.py`); add its line to each render step the failure
names. An unset GitHub secret arrives blank and renders as missing. A manifest
secret stored as a variable fails the render. Deploys cannot see a manifest
variable stored as a secret, so `pnpm env:push` checks for it instead: it
lists the target environment's secret names (never values) and refuses to run,
naming each such key, before it changes anything. Local env files reject
unknown keys.

The deploy workflows run from `main` but render with the target revision's
`scripts/env/config.py`. Revisions before 00724c461 read every secret from
`CAPY_GITHUB_SECRETS`, which today's workflows no longer pass, so a deploy or
rollback of such a revision fails at its render step. To roll back to one,
tag the old SHA and dispatch that revision's own workflow from the tag
(`gh workflow run deploy-uat.yml --ref <tag> -f revision=<sha>`, and likewise
Deploy Ops and Deploy ingest). That workflow still passes `toJSON(secrets)`,
so GitHub holds the run until someone with write access approves it on the
run page.

Set `DEPLOYMENT_OPS_URL` in each GitHub environment and its local environment
file. Deploy Ops requires it: the render passes it to the Ops container as
`OPS_ORIGIN`, the only `azp` the Ops API accepts on a Clerk session token, and
Ops refuses to start with Clerk on outside development without it, or when it
is not spelled as a browser writes an origin. Write it as a bare `https` origin
in lower case (`https://ops.capynotebook.com`): no trailing slash, path, user
or `:443`. The UAT
edge check and local review scripts use the same name; there is no
repository-level ops URL fallback.

```bash
pnpm env:check --file deploy/.env.uat
pnpm env:push --file deploy/.env.uat --environment uat --repo samyung0/capy-notebook
```

The uploader needs `gh auth login` with repository/environment administration
access. It sends secrets through stdin, rejects unknown/duplicate keys, and
does no shell expansion. An explicit blank deletes that key in GitHub; omitted
keys are left alone. Review-only `STRIX_*`, `LLM_API_KEY`, tunnel/dev controls,
and derived release values remain local. Double-quoted `\n` escapes can hold
an SSH private key. Do not put actual multiline shell fragments in the file.

Every deployment reads GitHub's environment values afresh and renders private
runner files: `app.env` for the app host (single-quoted literal values, which
Compose never interpolates; a multi-line value fails the render), `ops.env`
for Ops and the ingest files. The deploy job sends the env file to the host,
where it is kept root `0600` with its release; nothing else stores the
configuration, and the render prints neither values nor fingerprints. Empty
optional values remain literal blanks. The Cloudflare token needs Worker scripts/assets deployment access and
Cloudflare Pages edit access for the interactive block frame (§2.3). Retire
`CLOUDFLARE_PAGES_PROJECT` and `CLOUDFLARE_PAGES_BRANCH` in GitHub before the
first new deployment; they are rejected as unknown inputs.

**Workflow hardening.** Third-party actions are pinned by full commit SHA
with the release in a comment. Dependabot (`.github/dependabot.yml`) opens one
grouped weekly pull request that moves the pins and comments together, the
composite actions under `.github/actions/` included. Every workflow declares
its token scope, and every checkout sets `persist-credentials: false`: no step
needs the token for git (the submodule and fork fetches are public, `gh` reads
`GH_TOKEN`). A run script never expands `${{ }}`; values reach it through the
step's `env`. Secrets sit only on the steps that use them, never in a
workflow or job `env` or on an install or action step: the UAT journey job's
secrets sit on its tunnel, ingest-check, journey and cleanup steps, and Deploy
each deploy job's app-host SSH key and pinned host key sit only on its
"Configure SSH through Access" step and the Access service token only on its
deploy step; the image jobs name no secret at all and pass only public build
arguments. No file under
`.github` uses `toJSON(secrets)`: since 2026-07-28 GitHub holds such runs on
public repositories until someone approves them, and the step would see every
secret; the render steps name theirs instead (§12.7). The SPA build
job renders only the build values (`config.py render-build`); the deploy job
renders the app host and ingest configuration, so it is never on disk while
third-party build code runs. `SENTRY_AUTH_TOKEN` stays in the build values
(developer decision 6b). The deploy job sends the env file and the job's own
GHCR token to the host on stdin, never as an argument.
`scripts/ci/hardening.test.mjs` (in `pnpm test:deployment`) holds these rules.

**Dependency vulnerabilities.** `.github/workflows/audit.yml` runs on every
push and pull request and again daily (03:17 UTC), so an advisory published
against an unchanged lockfile still fails a run, and a failed scheduled run
emails the repository's watchers. It runs one job per ecosystem and fails on a
known advisory: `audit_rust` (`cargo deny check advisories` on
`collaboration-rs`), `audit_go` (govulncheck on `server`, with the Go release
the gateway and Ops images build with; it prints its counts and also fails on a
listed id it no longer reports), `audit_pnpm` (`pnpm audit --prod`) and
`audit_python` (pip-audit over `uv.lock`'s runtime set, `parser/requirements.txt`
and `pipeline/ppt-master-requirements.txt`). An advisory that has to wait goes
on that ecosystem's commented ignore list, with its reason:
`collaboration-rs/deny.toml`, `server/govulncheck-ignore.txt`,
`auditConfig.ignoreGhsas` in `pnpm-workspace.yaml` and `pip-audit-ignore.txt`.
Prefer a version bump or a commented `overrides` entry (the developer's rule,
2026-10-20); an advisory stays listed only when its fix breaks something, and
the entry says what. Drop an entry when its fix lands.

**Image scan.** The same workflow's daily run (and a manual dispatch) builds
the seven app images (server, ops, collaboration, layout, formula, pipeline, parser) and
pulls the upstream images `deploy/docker-compose.prod.yml` runs as they are
(Postgres, Redis), and scans their OS packages with Trivy
(`scripts/ci/trivy-image.sh`, the `aquasec/trivy` image pinned by digest, not
`trivy-action`). A fixed HIGH or CRITICAL advisory fails; the language
dependencies are left to the jobs above.

The app images upgrade their OS packages at build (`apk upgrade`,
`apt-get upgrade`), so the usual fix is a date: bump `ARG OS_PACKAGES` in the
flagged image's Dockerfile (server, ops, collaboration, layout, formula, pipeline). The
date keys the deploy registry layer cache, which would otherwise keep the
first upgrade forever. Layout and formula take the fix when **Deploy ingest
services** is dispatched at that commit (§7.6). The parser installs from a dated Debian snapshot
(`parser/debian.sources`) and upgrades within it, so its fix is a newer
snapshot. A newer base image digest works too.

An advisory that has to wait goes on an ignore list with its reason, and with
`exp:YYYY-MM-DD` when an upstream rebuild is expected: `.trivyignore` for the
app images, `.trivyignore.upstream` for Postgres and Redis. The upstream list
is kept apart so it never hides the same advisory in an app image.

**Secret rotation.** Which secrets to rotate, how often and in what order:
`openwiki/secret-rotation.md`.

**Go release.** `server/go.mod`'s `go` line names the exact Go release (1.26.12
since 2026-12-11). `server/Dockerfile` and `ops/Dockerfile` pin the same
`golang` Alpine image and the Alpine runtime by version and digest, and both CI
Go jobs read the version from `go.mod`. A Go upgrade moves the three together;
the `golang` image sets `GOTOOLCHAIN=local`, so an image older than `go.mod`
fails its build. Upgrades go ahead without asking (developer decision,
2026-10-21); the images rebuild with the next deployed SHA.

Required families include application origins, Clerk/webhook keys, Postgres,
B2, collaboration/pipeline secrets, actual provider/mail/billing keys, the app
host's SSH and Access credentials (`APP_HOST_*`, §1.1), Cloudflare
credentials, and ingest SSH/token/network settings. Runtime
DSNs derive from the selected environment's private address and URL-encoded
Postgres password. Never copy a development bucket or production secret into
UAT merely to fill a missing input.

Deterministic quality URLs, authorization flag, synthetic account emails and
fixture IDs belong in the GitHub `uat` environment and use the same upload
path. The local scanner authorization flag still requires explicit permission
to scan that UAT target.

Use **Deploy UAT** for the app/backend/site release, **Deploy ingest** for the
ingest host against an already matching backend SHA — leave its `revision` blank
and it takes whatever the backend reports, which is the only revision it can
safely run, and is usually not the head of `main` — and **Deploy Ops** for the
independent dashboard and its Go backend, which resolves a blank `revision` the
same way because it reads the database the backend migrates. Name the revision
explicitly on a UAT Ops run you intend to promote: the promotion gate finds the
prior UAT run by its title, and a blank run's title carries no SHA. The three are isolated: neither the
ingest host nor Ops can fail a **Deploy UAT** run, and its quality gate checks
only that what it deployed is answering. **Deploy ingest services** rebuilds the
ingest host's shared layout or formula OCR service, which every environment
uses, at a named `main` revision when `layout/`, `formula/` or the service's
compose file changes, in its own concurrency group (§7.6); Deploy ingest
leaves both alone. The authenticated Playwright suite is
opt-in: it runs on a manual **Deterministic UAT quality** dispatch and as the
production promotion gate, not on every deploy. All
apply their selected GitHub configuration on every run, and nothing deploys
on push. Production promotion retains the UAT,
editor-perf, and protected-environment gates.

### Independent Ops application

The Ops dashboard sends a strict content security policy, widened only for
Clerk: its browser bundle and API calls, `img.clerk.com` avatars, the worker it
spawns, and the Cloudflare challenge frame bot protection renders at sign-in.
The origin comes from decoding `VITE_CLERK_PUBLISHABLE_KEY`, so it follows the
environment; an unreadable key leaves the policy at `'self'` and the dashboard
reports that Clerk failed to load. The SPA's policies are report-only
(§2.4), which is why the same Clerk setup works there without
configuration.

Ops is its own Compose project, `capy-ops`, on the same app host as the main
stack, from `deploy/docker-compose.ops.yml`. Its image,
`ghcr.io/samyung0/capy-ops:<sha>-<environment>`, holds the dashboard and the
Go Ops API; Deploy Ops's `image` job builds it on every run from the four
public `VITE_*` values the dashboard needs (`CLERK_PUBLISHABLE_KEY`,
`VITE_SENTRY_DSN_OPS`, the environment and the SHA), so a changed variable
reaches the next run of the same SHA. The main stack owns Postgres and
migrations. Ops joins the main stack's network `capy` (external in the Ops
file), so its database URLs use the host `db`; no database port is published
for it. It publishes `127.0.0.1:8082` for the tunnel's Access-protected
`uat-ops` / `ops` hostname (§1.1).

One-time setup per environment:

1. Deploy the main stack (it creates the `capy` network) and complete the Ops
   database roles/grants in §8.
2. Set `OPS_DATABASE_URL` and `OPS_ADMIN_DATABASE_URL` using their restricted
   database roles and the host `db`. Configure Access issuer/audience, Clerk,
   and optional telemetry/provider values through the same GitHub environment.
   Ops-specific keys target only `ops.env`; the renderer excludes the
   application owner's Postgres password, billing credentials, ingest SSH
   keys, and development auth bypasses.
3. Route the Ops hostname to `http://127.0.0.1:8082` in the host's tunnel and
   keep its Cloudflare Access protection (§2.1).
4. Run **Deploy Ops** from `main`, select the environment, and choose a full
   commit SHA or leave it blank to use the running backend's revision. UAT and
   production Ops deployments run independently of CI results.

Each run builds the image, renders `ops.env`, and sends it with the Ops
compose file to the host's deploy command as `deploy ops <sha>` (§1.1), which
pulls the image, checks its revision label and brings `capy-ops` up healthy;
it never stops the main stack. On UAT the run then probes the Ops edge
(`scripts/review/ops-smoke.sh`). Verify dashboard sign-in and an authenticated
read after the first deployment. Ops does not run migrations or redeploy the
main app, ingest workers, or frontend Workers.

Production additionally requires a successful **Deploy Ops uat** run for the
same SHA and the GitHub production environment protection. The workflow shares the main promotion
concurrency group so it cannot restart Ops during an app migration. Ops may
use a newer code revision than the main app for schema-compatible changes;
changes requiring new database tables/columns must deploy the main migrations
first. Roll back compatible Ops changes by selecting a previous passing SHA.

### 12.8 Baseline, automation, and release gate

1. Manually dispatch **Deploy UAT** from `main`. It deploys the selected SHA and
   automatically calls **Deterministic UAT quality**, which probes the SPA,
   gateway and collaboration health and verifies the released SHA. For the
   authenticated authorization evidence, dispatch
   **Deterministic UAT quality** yourself with `browser_suite`, which promotion
   also requires. Leave `revision` blank to resolve the running UAT backend's
   SHA once, matching the Ops and ingest defaults. The smoke, browser, and
   lifecycle jobs all check out that revision, and release checks expect it.
   An explicit SHA, including one passed by Deploy UAT or promotion, remains
   the required target. A failed backend lookup stops the run.
2. Repair the fixture and tune only documented budgets or exclusions. Do not
   weaken authorization assertions or allow-host guards to make a run green.
3. Dispatch **Performance** (`perf.yml`) once so later runs have a baseline to diff. No
   workflow has a schedule and no workflow stages UAT on push.
4. Before a promotion, on the developer machine with `gh auth login` done:
   run `pnpm review:source:codex` on the clean candidate checkout, and
   `pnpm review:uat:strix` while UAT serves that SHA. Each posts its commit
   status (`source/codex-security`, `uat/strix`) on the SHA as evidence for
   the releaser. Triage candidates rather than suppressing unexplained results.
   When the release warrants the full review, invoke `$review-repository` in
   `release` mode; it runs both scans as part of its procedure.
5. Perform the manual Stripe sandbox sequence in §12.4 plus the release checks
   for over-quota/suspension, ingest/index/search, cleanup, reconciliation,
   collaboration revocation, and recovery until dedicated synthetic fixtures
   automate them.
6. Dispatch **Promote revision to production** with the exact full SHA. The
   workflow re-stages UAT, re-runs the deterministic gate and editor perf on
   that SHA, waits for production approval, deploys both production resources, and verifies
   the public release SHA and health. Then perform the bounded login, upload,
   collaboration, webhook, and observability checks in §10. Production is not
   a penetration-test target.

Do not dispatch **Deploy UAT** while UAT is being rebuilt, its fixture is
invalid, or allowed-host ownership changes; quality dispatch remains available
for repair. Rotate Clerk and LLM secrets
after exposure or personnel changes. Delete stale artifacts under the
repository's retention policy; they should contain sanitized evidence, but
they are still security-sensitive. Local `review-results/` bundles are
unsanitized; keep them out of shared drives and chat.


## Repeatable UAT authorization seed

After the first UAT backend deployment has applied its numbered migrations,
run the explicit initializer from the repository. This does not run on each
deploy and does not apply migrations or reset data.

```sh
pnpm uat:seed --file deploy/.env.uat \
  --ssh-key ~/.ssh/id_ed25519_capy_uat \
  --db-container capy-db-1
```

The Postgres container is `capy-db-1` (Compose project `capy`); check with
`ssh -i ~/.ssh/id_ed25519_capy_uat root@159.195.250.206 docker ps`.
The script targets only this UAT host and checks the database schema before
creating accounts. The ignored environment file must select the UAT URLs and
contain the UAT Clerk backend key. The script also verifies the key's primary
Clerk domain before changing accounts.

The approved emails are `capy-uat-{owner,editor,viewer,other}+clerk_test@stablestudio.org`.
Missing users are created through Clerk's backend API with verified email
addresses and no password or invitation. Existing users must remain active with
the matching verified primary email. UAT browser tests use short-lived sign-in
tickets; the seed stores no reusable login tokens.

The SQL transaction inserts missing application users, private workspace
`ws_uat_authorization_v1`, and note `note_uat_authorization_v1`, assigning owner,
editor and viewer membership. The other account remains uninvited.
Repeated runs preserve content and revision history. Identity, lifecycle,
ownership or permission drift stops the transaction; it never resets accounts,
restores deleted data or overwrites existing note content. Storage is accounted
through the normal database triggers.

Every run, including `--accounts-only`, also keeps two plan test accounts for
manual testing outside the fixture: `capy-uat-free+clerk_test@stablestudio.org`
and `capy-uat-pro+clerk_test@stablestudio.org`. Clerk's `user.created` webhook
gives each its application user and default workspace. The pro account is kept
on one live Stripe sandbox Pro subscription (customer with `metadata.user_id`,
Stripe's 4242 test card, `STRIPE_PRICE_PRO`) that renews monthly on that card;
the app's subscription webhook makes the account Pro. A rerun reuses a live
subscription and subscribes again only after it lapsed. The run that first
creates the pro account does not subscribe it, since the app drops a
subscription webhook for a user it has not admitted yet: rerun a minute later.
The environment file needs a `sk_test_` `STRIPE_SECRET_KEY` for
`UAT_STRIPE_ACCOUNT_ID`. The free account never subscribes.

Sign in to any seeded account at `https://uat.capynotebook.com` with its
email and Clerk's fixed test code `424242` (no mail is sent). Automated journeys
do not use these long-lived accounts; they create their own per run.

To prepare or verify only the Clerk accounts while the backend is unavailable:

```sh
pnpm uat:seed --file deploy/.env.uat --accounts-only
```

GitHub UAT variables `UAT_OWNER_EMAIL`, `UAT_EDITOR_EMAIL`,
`UAT_VIEWER_EMAIL`, `UAT_OTHER_EMAIL`,
`UAT_FIXTURE_WORKSPACE_ID` and `UAT_FIXTURE_MATERIAL_ID` must match the values
above. Run `pnpm e2e:uat` after full initialization and a healthy deployment.


## Database migration baselines

`server/migrations/NNNN_name.sql` files are forward migrations.
`BNNNN_name.sql`, for example `B0100_snapshot.sql`, is an optional
snapshot equivalent to all numbered migrations through that version.
Keep four-digit consecutive numbered versions, starting at `0001`; the baseline
and a numbered migration may share a version, but two files of the same kind
may not. There is currently only `0001_init.sql`, so no duplicate snapshot is
checked in.

| Database state | Execution with `B0100_snapshot.sql` available |
| --- | --- |
| Empty application database and empty migration ledger | Apply `B0100_snapshot.sql`, then `0101` onward |
| Existing numbered history at `0070` | Apply `0071` onward; ignore the snapshot |
| Previously initialized from `B0050_snapshot.sql`, upgraded through `0100` | Keep that baseline record; apply `0101` onward |

The runner records only SQL files it actually executes. It does not invent
ledger entries for migrations covered by a snapshot. Applied baselines and
numbered migrations retain SHA-256 validation; editing an applied file fails
before any pending file runs. `migrate -status` reports `applied`, `pending`,
`covered-by-baseline` and `ignored-baseline` from the same validated plan.
Migration processes take the existing advisory lock before ledger creation and
execute each SQL file and its ledger entry in one transaction.

A baseline requires an empty application database, including other user schemas.
Preinstalled extensions and the empty migration ledger are allowed. The runner
refuses to adopt existing tables, routines or types just because their migration
ledger is missing. It never resets, deletes or automatically labels existing
data as baselined.

To publish a new baseline, build a disposable database through version N using
the retained numbered files. Produce a reviewed SQL snapshot containing its
schema plus required catalog rows, such as plan limits, model configuration,
credit rates and operator permissions. Exclude user data, development fixtures,
UAT actors and the migration ledger. Preserve sequence values for any seeded
serial/identity IDs. Baselines use executable SQL statements, including explicit
`INSERT`/`setval`; remove psql backslash directives and do not use `COPY ... FROM
stdin` streams or transaction-control statements. Schema snapshots may contain
ordinary dump session settings; the runner resets those settings before recording
the file so they cannot leak to later migrations or API connections.

Run `pnpm test:go`. `TestEmbeddedBaselinesMatchForwardHistory` automatically
checks each embedded baseline against the numbered path through its version.
It compares PostgreSQL schema dumps including grants, table rows, and sequence
`last_value`/`is_called`. Only `created_at` and `updated_at` metadata are excluded
from row comparison. Fixtures also exercise an upgrade with existing content,
checksum refusal, empty-database checks, rollback, and dump session settings.
New data-changing forward migrations still need tests with representative
existing rows; baseline equivalence alone does not prove a backfill is safe.

Once a database is kept, freeze its applied migration files. Publish a later
baseline as a new immutable file. Keep the old baselines and numbered history
for existing environments and restored backups. This implementation does not
retire historical upgrade paths; that would require a separate minimum-supported-
version decision. An older binary without the database's recorded baseline
refuses migration, even if later numbered files could otherwise be ignored for
an application rollback. Schema changes remain forward-only.

### Native Office citation deployment

There is no production deployment or production data, and UAT data was cleared.
Use the normal app-first deployment followed by **Deploy ingest** at the matching
revision. This release needs no maintenance window or legacy data conversion.
Migration 0016 only removes the obsolete preview columns and updates their
triggers, cache-kind constraint and account-deletion function. The retained
numbered migrations still create the earlier schema before applying this change.

Parser bundle v5 and processing plan v2 are the current contracts. Bundles
carry parsed blocks, refinement evidence and the receipt, with no image files
or Markdown; Office bundles also carry no PDF bytes. Google Docs, Sheets and
Slides import as DOCX, XLSX and PPTX; Drawings export PDF.

Retrieval holds no parser settings since Office files lost their page capture
(Q283; Q240 phase B): `PARSER_URL` is local development's alone and
`PARSER_TOKEN` the ingest hosts' (`deploy/env-manifest.json`), so an app
host's leftover `PARSER_URL` is unused: delete the `PARSER_URL` variable from
the `uat` and `production` GitHub environments once the app runs this change.
Deploy the app before a parser image without `/capture_page`. The shared non-production parser binds `PARSER_BIND_ADDRESS` on WireGuard
instead of loopback; configure its private address and port 8091, with production
on port 8090 when provisioned. Local development needs a private route or an SSH
forward. The environment manifest includes these app-host values.

## Office maintenance window

An Office engine upgrade that changes seed output (the seed check below and the
fork's golden seed tests decide, per format) ships in a maintenance window: editing pauses, every file
with unpublished edits publishes on the old engine at platform cost, and the
deploy resets the saved states so rooms reseed on the new engine (decision in
`human/frontend/office-files.md`). An upgrade that keeps seeds only bumps
epochs. Run the window on UAT first; it doubles as the rehearsal.

Migration `0031_office_maintenance.sql` adds what the window uses: the
`office_editing_pause` row and `source_documents.reprocess_at` with its partial
index.

The commands are one binary, `office-maintenance`
([`server/cmd/office-maintenance`](../server/cmd/office-maintenance/main.go)),
run against the environment's database:

- UAT and production: in the gateway (`server`) container, which already holds `DATABASE_URL`:
  `docker exec capy-server-1 /app/office-maintenance <command>`.
- Local: `cd server && go run ./cmd/office-maintenance <command>`
  (`DATABASE_URL` defaults to the compose database on `localhost:5432`).

| Command | Effect |
| --- | --- |
| `announce --at <RFC 3339> --hours <n> [--reminder]` | Tells every active account (not suspended, deleted or pending deletion) that Office editing pauses at that time for about that long: an in-app `system` notification (`office_maintenance`, shown in the reader's time zone) and, without `--reminder`, the `office-maintenance` email to owners and editors of a workspace with a docx/xlsx/pptx edited in the last 30 days, a service notice sent whatever the email preferences (time in UTC). Rerunning for the same start skips accounts already told. Prints the notifications and emails written. |
| `drain [--limit N]` | Runs while editing is live, before the window: requests a system-paid republish (`paid_by='system'`, whatever auto-process says) for each Office source with unpublished edits, oldest first. Its publication is deferred like any refresh, so open editors keep working and move onto the new version when the room empties; only a system publication while the pause is on hands editors off at once. Files that can only publish export-only, and trashed rebuilds, wait for `publish-all`. |
| `pause` | Inserts the `office_editing_pause` row. The gateway answers `423 office_editing_paused` to Office edit sessions (`source-session` for editing, `collaboration-token`, after authorization) and to seeding, and agent edits and their Undo refuse with the tool code `office_editing_paused`, also where they commit. Within about 15 seconds (5 to notice, up to 10 for the flush) every collaboration instance runs the handoff flush on each loaded Office room, persists it once and closes its writers with `source-editing-paused`; a saved editor keeps its view read-only under the maintenance banner, one with unsaved changes goes to recovery. A room that loads later is flushed on a later tick, a room mid-publication after its handoff. Authentication refuses new writers with the reason `office-editing-paused`, a paused room refuses updates from any writer that slipped through, and a client refused on reconnect goes to the same banner or recovery. Viewing and text sources keep working. |
| `publish-all [--limit N]` | Requests a publication for every Office source with unpublished edits (at most N, oldest first, with `--limit`) (checkpoint ahead of the indexed one, or a count of edited text above 0), clearing a stale `refresh_error`. Files of active and blocked owners republish with the system payer (`paid_by='system'`), skipping the credit, storage and owner-state checks. Files never parsed successfully (store-only uploads and failed first parses, so maintenance never runs a first parse), trashed files, files of suspended or deletion-pending owners, and files whose system republish of the same checkpoint already failed publish export-only. A file with a refresh in flight is left for the next run. A trashed file waiting for its rebuild onto a deferred publication, with nothing saved since, is rebuilt here (`rebuild`), since the collaboration service skips trashed files. Prints one line per file and the number refused. |
| `status` | Prints whether editing is paused, every Office source still unpublished (with its running job and `refresh_error`) and the Office publication and reprocess work in flight: `source_refresh` jobs, the `parse` or `ingest` jobs they became, and system-paid reprocess jobs. Other uploads and text refreshes are not counted. Exits 1 until editing is paused and both lists are empty. A refused rebuild shows as a pending rebuild on a file with unpublished edits; the file's automatic republication, or `publish-all`, clears it. |
| `resume` | Deletes the pause row. |
| `seed-manifest` | Prints one JSON line per base a stored Office change was taken over: format, base SHA, the seed's SHA-256, the number of files, and a signed base link (lifetime `B2_LINK_TTL` seconds, default 300; pass `-e B2_LINK_TTL=3600` to `docker exec` for a slow copy). Reads only. |

**Seed check, before every BetterOffice pin bump.** Stored Office changes are
kept as their change over seed(base), so a pin that seeds any stored base
differently cannot read them (the service refuses them, it never misapplies
them). Before deploying a pin to an environment, run
`docker exec capy-server-1 /app/office-maintenance seed-manifest > seeds.jsonl`
there, copy the file to a checkout of the new pin, then run
`pnpm office:seed-check seeds.jsonl` (the collaboration server's `seed-check`
subcommand, built with the new pin's native engines). It prints `same` or `changed` per
base and exits 1 when any seed changed: that pin then ships through the
window below, and its reset covers the formats listed as changed (plus any
golden seed changes). An empty manifest passes.

The same bump keeps the fork's Yjs equal to Capy's: the fork's root
`package.json` pins the `yjs` it bundles into `shared/office-checkpoint.mjs`
(the browser-side tests, dev seeding and the UAT journeys use it), and it must
be the version Capy's root `package.json` and `pnpm-lock.yaml` resolve.
Compare `grep '"yjs"' vendor/betteroffice/package.json package.json` before the
bump and bump both together. The collaboration server and its Office engines
share the fork's own `third_party/yrs`, so they need no Yjs pin.

A maintenance export-only publication makes the saved state the file's bytes
without a parser or provider call: the collaboration service exports and
uploads the candidate as for any refresh, and finalizing it replaces the file's
bytes, bumps the epoch, returns the state to NULL so it derives from the export, drops the
file's index and evicts the old room (editing is paused, so no writer needs a
flush). Outside the window a store-only file's automatic export-only
publication goes through the handoff like a refresh instead. Unless the file
never parsed successfully it is marked for reprocessing: the refresh scheduler parses and
indexes it at platform cost, whatever the workspace's auto-process setting,
once its owner is active and it is out of the trash, with one job at a time,
and retries a day later if that fails. A parse that timed out or ran out of
memory is not rerun until the file's bytes or the parser version change: the
pipeline refuses a quarantined fingerprint before calling the parser, and the
same saved state always exports the same bytes. A file never parsed
successfully stays unmarked and waits for its owner's Process, charged as its
first parse.

Steps:

1. Beforehand, deploy the maintenance tooling on the old pin, and on UAT run
   `pause`, `status` and `resume` once to check them. Pick the start and an
   expected length from the last rehearsal.
2. Seven days before: `announce --at <start> --hours <n>` (notification and
   email to every account).
3. One day before: `announce --at <start> --hours <n> --reminder` (notification
   only), then `drain --limit N` repeatedly while watching `status`, so the
   window only has the last day's edits left. N paces the shared ingest host
   and the collaboration Office worker, which also serves live editing; take
   it from the latest capacity measurement.
4. `pause`. Connected editors flush and go read-only.
5. `publish-all --limit N`, then `status`. Repeat both until `status` prints
   `0 unpublished, 0 in flight` with editing paused. A second `publish-all`
   sends each file whose system republish failed to export-only. An export
   that fails again (an engine error) stays listed with its `refresh_error`:
   the deploy waits for the operator, who fixes the file on the old engine
   with editing still paused. Nothing keeps a dropped state, so the deploy
   never runs while a file is unpublished; to abort the window instead, run
   `resume` on the old engine without deploying. The old engine's export
   losses in these publications (charts, opaque drawings) are known and
   accepted for UAT data.
6. Deploy the pin bump with that window's reset migration, still paused. The
   pin bump copies
   [`server/migrations/templates/office_window_reset.sql`](../server/migrations/templates/office_window_reset.sql)
   into the next numbered migration, fills the formats whose seeds changed,
   and ships it. Its guard is the only protection: the migration refuses to
   run, and the deploy stops, while editing is not paused or any Office source
   of those formats has unpublished edits or a refresh in flight, and it holds
   a lock on `source_documents` for its transaction. Then, in one statement,
   it releases AI edit Undo, deletes refresh candidates, bumps the epoch,
   drops the state and empties pending effects. No dropped state is kept.
7. `resume`. Tabs from before the deploy get 403 on reconnect and go to
   recovery or the banner. Editing needs the pause off, so the check comes
   after this step.
8. Check: open one file of each format in Edit, make an edit, publish it, and
   confirm quota and the `source_documents` rows (an Office edit stores a small
   `state` with `state_seed_sha256` set).

**Seed-changing pins without a window.** While Capy has no users, a pin that
changes seeds deploys without the window (decision of 2026-10-18): its
migration is the template's reset with no guard, for the formats whose seeds
changed (DOCX in
[`0103_docx_engine_round_reset.sql`](../server/migrations/0103_docx_engine_round_reset.sql);
all three formats in
[`0150_office_051_reset.sql`](../server/migrations/0150_office_051_reset.sql)),
and it drops their unpublished edits. The old collaboration server must be
stopped before that migration runs and must not outlive it. Otherwise an open
room's next save fails on the new epoch, the browser reopens the room at that
epoch, and the old engine seeds it. Its saves then name the old seed, which the
new engine refuses (`SeedChanged`), and the file stays closed to editing until
an operator acts. Nothing is corrupted. The app host's deploy command stops
collaboration before Compose recreates the stack and runs `migrate` (§1.1), so
this holds on UAT and production. A deploy that keeps the old
collaboration container up while the gateway migrates (a rolling update) must
stop it first.

**Migration 0043 (DOCX and PPTX rebases onto seed(export)).** It drops
`source_documents.indexed_baseline` and requires every Office state to name
its seed. A DOCX or PPTX state that a publication rebased on the earlier
release is stored whole with a baseline, and the migration refuses to run
while one exists. Before deploying, run on the environment's database:

```sql
SELECT file_id, format FROM source_documents
WHERE indexed_baseline IS NOT NULL
   OR (format <> 'text' AND state IS NOT NULL AND state_seed_sha256 IS NULL);
```

No rows: deploy normally. Otherwise, on the old release, `pause`, then
`publish-all` and `status` until `status` prints `0 unpublished, 0 in flight`
(each such file publishes with no later edits, which returns its state to
NULL), deploy with editing still paused, then `resume`. The BetterOffice pin
of this release keeps every seed, so it needs no reset migration.

## Rust collaboration cutover reset (migration 0080)

The release that moves an environment from the Node collaboration server to
the Rust one (shipped with live items, 0076/0077) drops every live
collaboration state with
[`0080_cutover_reset.sql`](../server/migrations/0080_cutover_reset.sql).
States stored before the cutover keep base64 user ids as deleted map keys in
their Yjs history, their saved rows hold user ids (source clones copy them),
and a note's Yjs state may hold a pending quiz reference, which the Rust
server neither cleans on load nor stores. A database with no collaboration
rows (production today) passes and needs none of the steps.

In one transaction it:

- resets every source (DOCX, XLSX, PPTX and text) as the Office window does:
  AI edit Undo released, refresh candidates and saved rows
  (`source_document_updates`) deleted, epoch bumped, state NULL, pending
  effects emptied. Rooms re-seed from their base, the published bytes;
- deletes every note's, mindmap's and diagram's `material_yjs_documents` row
  with its `material_yjs_updates` and releases its AI edit Undo. The next open
  bootstraps it from `materials.content`. `materials.trash_restores` rises to
  the dropped `room_schema`, so the new room (`1 + trash_restores`,
  `store.MaterialRoom`) is past every old name: browser drafts of the old
  lineage open copy-only recovery, and the collaboration server refuses to
  bootstrap a room below `1 + trash_restores`, so an old token cannot revive
  the old name. Comment anchors fall back to their block and quote;
- turns each pending quiz reference left in a note's `materials.content` into
  an empty paragraph with its id and bumps the note's revision (no document
  holds one since: every validator refuses `pending`, `openwiki/embeds.md`);
- leaves live flashcard and quiz rooms: 0076/0077 drop every older one in the
  same release, and only the Rust server writes them after.

Its guard refuses, and the deploy stops at `migrate`, while any source has
unpublished edits, a refresh in flight or a pending rebuild, while Office
editing is not paused, or while a note's projection is behind its stored Yjs
state. Text sources need their own step: `publish-all` and `status` cover
Office files only, and the pause leaves text editing on. 0076 and 0077, which
run just before 0080 in the same deploy, delete every flashcard and quiz Yjs
row with no such guard: step 4 below is what keeps their unprojected edits.
Migrations commit one file at a time, so a refusal leaves 0073 to 0079
applied; see "If 0080 refuses" below. The checks make a refusal unlikely.

Dropping unpublished work is never a default: every explicit-loss `UPDATE`
below runs only after the operator has saved the listed ids, kinds and owners
with the cutover notes and Epo has approved those rows.

Steps on UAT (`docker exec` on the UAT host; the containers are
`capy-<service>-1`):

1. `docker exec capy-server-1 /app/office-maintenance pause`. Notes and text
   sources stay editable until step 5; ask whoever uses UAT to stop editing.
2. `publish-all --limit N` and `status` until `status` prints
   `0 unpublished, 0 in flight`, as in the
   [Office maintenance window](#office-maintenance-window) step 5.
3. Text sources with unpublished edits:

   ```sql
   SELECT d.file_id, f.name, f.workspace_id, w.user_id AS owner, d.checkpoint,
          d.indexed_checkpoint, d.running_job_id, d.refresh_error
   FROM source_documents d JOIN files f ON f.id = d.file_id JOIN workspaces w ON w.id = f.workspace_id
   WHERE d.format = 'text'
     AND (d.checkpoint > d.indexed_checkpoint OR d.pending_effects <> '[]' OR d.running_job_id IS NOT NULL);
   ```

   The owner of each listed file runs **Process all** in the workspace's file
   changes (owner-paid, as any Process). Repeat until no row is left. A file
   that cannot process (a failed file, a suspended or deletion-pending owner,
   a trashed file) keeps the deploy waiting: fix it, or accept losing its
   unpublished text with
   `UPDATE source_documents SET indexed_checkpoint = checkpoint, pending_effects = '[]' WHERE file_id = '<id>'`.
4. Materials of every kind (notes, mindmaps, diagrams, quizzes, flashcard
   sets) whose projection is behind their stored Yjs state (a room projects
   once it is idle or unloads):

   ```sql
   SELECT d.material_id, m.kind, m.owner_user_id, m.trashed_at, d.stored_version,
          d.projected_version, d.projection_error
   FROM material_yjs_documents d JOIN materials m ON m.id = d.material_id
   WHERE d.projected_version < d.stored_version;
   ```

   Wait until it is empty. A row that keeps a `projection_error` (or belongs
   to a trashed material, which never projects) needs the material fixed or
   restored on the old release, or an explicit loss of its unprojected edits:
   `UPDATE material_yjs_documents SET projected_version = stored_version WHERE material_id = '<id>'`.
5. `docker stop -t 60 capy-collaboration-1` (its 60 s grace period flushes every
   room). From here nothing writes collaboration state. Run `status` and the
   queries of steps 3 and 4 again; if anything shows, `docker start
   capy-collaboration-1`, repeat steps 2 to 4 and stop it again. This restart
   is allowed only before step 8.
6. Note any storage drift that already exists, to compare after the deploy
   (reconciliation's recount, `storageRecountSQL`, against what the triggers
   booked):

   ```sql
   SELECT u.id FROM users u
   WHERE COALESCE((SELECT used_bytes FROM user_storage WHERE user_id = u.id), 0)
       + COALESCE((SELECT sum(delta_bytes) FROM user_storage_deltas WHERE user_id = u.id), 0)
    <> COALESCE((SELECT sum(size_bytes) FROM files WHERE user_id = u.id), 0)
       + COALESCE((SELECT sum(storage_bytes) FROM source_documents WHERE user_id = u.id), 0)
       + COALESCE((SELECT sum(size_bytes) FROM editor_assets WHERE user_id = u.id AND status = 'ready'), 0)
       + COALESCE((SELECT sum(size_bytes) FROM materials WHERE owner_user_id = u.id), 0);
   ```

7. Back up the database (nothing writes it now):

   ```bash
   mkdir -p /root/backups
   docker exec capy-db-1 pg_dump -U capy -d capy -Fc > /root/backups/capy-uat-pre-cutover-$(date -u +%Y%m%dT%H%MZ).dump
   docker exec -i capy-db-1 pg_restore --list < /root/backups/capy-uat-pre-cutover-<UTC>.dump | head
   ```

   Keep the dump on the UAT host and copy it to the developer machine
   (`scp -i <your UAT SSH key> root@159.195.250.206:/root/backups/<file> .`,
   outside any repository). It holds UAT accounts' content: delete both copies
   once the step 10 checks pass and UAT has been used normally for a week.
8. Deploy the release (`deploy-uat`), still paused. `migrate` runs 0073 to
   0080; the Rust collaboration server starts after it. **Once `deploy-uat`
   has begun, never start the old collaboration container again**: on a
   schema where 0076/0077 ran it would bootstrap quiz and flashcard rows in
   the old Plate shape, holding user ids, which the Rust server cannot load
   and no later migration drops.
9. `resume`. Old tabs speak the Node protocol and cannot join; a reload loads
   the new app, whose drafts of old rooms open in recovery.
10. Check:
    - the storage query from step 6 lists no new user;
    - no note room from before the reset was recreated, and no pending
      reference is left:

      ```sql
      SELECT count(*) FROM material_yjs_documents d JOIN materials m ON m.id = d.material_id
      WHERE m.kind IN ('note', 'mindmap', 'diagram') AND d.room_schema <= m.trash_restores;
      SELECT count(*) FROM materials m, jsonb_array_elements(m.content->'value') b
      WHERE m.kind = 'note' AND b->>'type' = 'material_ref'
        AND (b ? 'pending' OR jsonb_typeof(b->'materialId') IS DISTINCT FROM 'string'
             OR b->>'materialId' !~ '\S');
      ```

      Both print 0;
    - open a note in Edit (its saved content shows), type, reload; open a
      text source and one Office file of each format in Edit, make an edit,
      save and publish it.

**If 0080 refuses.** The deploy stops at `migrate` with 0073 to 0079 applied.
The new gateway, collaboration and retrieval services wait on `migrate` and
never start, so no collaboration server runs: unpublished text cannot be
processed and lagging projections cannot catch up. Read the refusal message:

- "Office editing is not paused": pause (`INSERT INTO office_editing_pause
  DEFAULT VALUES ON CONFLICT DO NOTHING` in `psql`) and rerun `deploy-uat` at
  the same SHA. Nothing is lost.
- "unpublished edits" or "projection is behind": the only way forward is the
  explicit loss. List the rows with the queries of steps 3 and 4 and, for
  Office files, `SELECT file_id, format FROM source_documents WHERE
  checkpoint > indexed_checkpoint OR pending_effects <> '[]' OR running_job_id
  IS NOT NULL OR rebuild_pending`. An Office file listed there takes
  `UPDATE source_documents SET indexed_checkpoint = checkpoint,
  pending_effects = '[]', running_job_id = NULL WHERE file_id = '<id>'`; a
  pending rebuild cannot be accepted this way and needs the restore below.
  Save the ids, kinds and owners, get Epo's approval, run the `UPDATE`s for
  exactly those rows, and rerun `deploy-uat` at the same SHA; `migrate` then
  runs 0080 alone.

Never start the old collaboration container to publish or project (see step
8). To abandon the cutover instead, restore the step 7 dump into a fresh
database and redeploy the old release:

```bash
# Stop every service that connects to the database first: the stack's app
# services, Ops and the nonprod ingest lane's consumers on the ingest host.
docker exec capy-db-1 psql -U capy -d postgres -c 'DROP DATABASE capy WITH (FORCE)' -c 'CREATE DATABASE capy OWNER capy'
docker exec -i capy-db-1 pg_restore -U capy -d capy --exit-on-error < /root/backups/capy-uat-pre-cutover-<UTC>.dump
```

Restore into a fresh database, never over the refused one: `--clean` leaves
the tables 0073 to 0079 created, and the next deploy's migrations fail on
them. The dump holds the pause row, so run `resume` once the old release is
back.

**Local development.** The compose gateway runs migrations at start
(`MIGRATE=true`), so 0080 refuses on a local database with Office rows and no
pause, unprocessed text edits or a lagging projection, and the gateway does
not boot. Run `cd server && go run ./cmd/office-maintenance pause`, then
process or accept the listed rows with the `UPDATE`s above, or recreate the
local database (`docker compose down -v`; there is no backward compatibility).

## Quiz figure maps reset (migration 0178)

The release that holds live quiz figures as maps (client protocol 30, Epo
2026-11-16: a chart, plot or graph in a quiz room is a map of its fields, a
graph's elements keyed by id;
[plate-editor](frontend/plate-editor.md)) drops every quiz's Yjs rows with
[`0178_quiz_figure_maps.sql`](../server/migrations/0178_quiz_figure_maps.sql).
A room stored before holds each figure as one plain value, which the new room
reads as no figure, and no reader for that layout is kept (no legacy data).
AI edit Undo lives in the loaded room (0106) and goes with it. It raises `materials.trash_restores` to
each dropped `room_schema` (as 0080 does for notes, so old tokens and browser
drafts of the old lineage open copy-only recovery), and deletes each quiz's
`material_yjs_documents` row; its keys row and both update logs go with it.
Each quiz seeds both documents again from `materials.content` on its next
open, agent edit or command, losing its undo history. Flashcard sets and
notes are untouched. A database with no quiz rooms (production today) passes.

Neither 0178 nor 0179 rewrites `materials.content`. A quiz or note graph saved
before this release still holds the `image` field every validator now refuses,
so that question may drop out of its quiz at the next projection and that note
may fail to save (Epo 2026-11-17: old UAT data is not worth migrating). Remake
such a figure by hand if one matters.

It refuses, and the deploy stops at `migrate`, while a quiz's projection is
behind its stored Yjs state (`materials.content` would miss those edits). The
deploy stops collaboration before `migrate`, and its 60 s grace flushes and
projects every loaded room, so a refusal means a stuck projection.

Steps on UAT:

1. Before the deploy, list quizzes whose projection is behind:

   ```sql
   SELECT d.material_id, m.owner_user_id, m.trashed_at, d.stored_version,
          d.projected_version, d.projection_error
   FROM material_yjs_documents d JOIN materials m ON m.id = d.material_id
   WHERE m.kind = 'quiz' AND d.projected_version < d.stored_version;
   ```

   Wait until it is empty. A row that keeps a `projection_error` (or a trashed
   quiz, which never projects) needs the quiz fixed or restored on the old
   release, or, once Epo has approved losing that quiz's unprojected edits,
   `UPDATE material_yjs_documents SET projected_version = stored_version
   WHERE material_id = '<id>'`.
2. Deploy (`deploy-uat`); the deploy request names "client protocol 29 -> 30,
   material 29 -> 30". Open quiz, note and set tabs read the outdated prompt
   and reload; a quiz tab's unsent edits open in recovery.
3. Check that no quiz room from before the reset was recreated:

   ```sql
   SELECT count(*) FROM material_yjs_documents d JOIN materials m ON m.id = d.material_id
   WHERE m.kind = 'quiz' AND d.room_schema <= m.trash_restores;
   ```

   It prints 0. Open a quiz holding a chart and a graph in Edit (its figures
   show), change a graph point in its dialog, Save, reload: the graph shows
   the change once, with no copy beside it.

If 0178 refuses, read the rows with the query of step 1 and handle each as
step 1 says, then rerun `deploy-uat` at the same SHA. Locally, the compose
gateway runs the migration at start and refuses the same way; project or
accept the listed rows, or recreate the local database (`docker compose down
-v`).

## Note figure maps reset (migration 0179)

The same release holds a note's chart, plot or graph `block` as the figure
map a quiz room holds (Epo 2026-11-16, D15: its fields, a graph's elements
keyed by id, a chart's series, labels, names and values as maps;
[embeds](embeds.md#live-figures)), and drops the Yjs rows of every note,
mindmap and diagram whose saved content holds a chart, plot or graph with
[`0179_note_figure_maps.sql`](../server/migrations/0179_note_figure_maps.sql).
A room stored before holds a graph's elements and a chart's series as lists,
which the new room reads as no elements or series, and no reader for that
layout is kept (no legacy data). As 0178 does, it raises
`materials.trash_restores` to each dropped `room_schema`
(old tokens and browser drafts of the old lineage open copy-only recovery)
and deletes the `material_yjs_documents` row; its update log, client ids and
collection windows go with it. Each document seeds again from
`materials.content` (the plain block, unchanged) on its next open, agent edit
or command. Documents without a figure keep their rooms. A database with no
note room holding a figure (production today) passes.

What a reset costs a note that it did not cost a quiz:

- Undo: the room's history goes, so no tab can undo past the reset (tabs
  reload anyway on the protocol change), and the chat's Undo of an AI edit
  to a reset note, live only in the loaded room, goes with it.
- Comment anchors: a thread's Yjs relative positions name items of the old
  lineage, which the reseeded room does not hold. Threads keep their block
  (block ids come from the saved content) and show their quoted text, with no
  highlight of the exact range.
- Drafts: an old tab's unsent edits and a device copy of the old lineage
  open copy-only recovery instead of merging.
- Notes keep no browsable version history beyond the room, so none is lost.

It refuses, and the deploy stops at `migrate`, while such a document's
projection is behind its stored Yjs state (`materials.content` would miss
those edits).

Steps on UAT:

1. Before the deploy, list the documents holding a figure whose projection is
   behind:

   ```sql
   SELECT d.material_id, m.kind, m.owner_user_id, m.trashed_at, d.stored_version,
          d.projected_version, d.projection_error
   FROM material_yjs_documents d JOIN materials m ON m.id = d.material_id
   WHERE m.kind IN ('note', 'mindmap', 'diagram')
     AND jsonb_path_exists(m.content, 'strict $.value.** ? (@.type == "chart" || @.type == "plot" || @.type == "graph")')
     AND d.projected_version < d.stored_version;
   ```

   Wait until it is empty, handling a row that stays as 0178's step 1 says.
2. Deploy (`deploy-uat`) with 0178 in the same release.
3. Check that no such room from before the reset was recreated:

   ```sql
   SELECT count(*) FROM material_yjs_documents d JOIN materials m ON m.id = d.material_id
   WHERE m.kind IN ('note', 'mindmap', 'diagram') AND d.room_schema <= m.trash_restores
     AND jsonb_path_exists(m.content, 'strict $.value.** ? (@.type == "chart" || @.type == "plot" || @.type == "graph")');
   ```

   It prints 0. Open a note holding a chart and a graph in Edit (both show),
   change one graph point and one chart value in their dialogs, Save, reload:
   each shows its change once.

If 0179 refuses, handle the rows of step 1 and rerun `deploy-uat` at the same
SHA; locally, project or accept them, or recreate the local database.

## Canvas rooms (migrations 0181 to 0183)

The release that draws a canvas in a collaboration room (client protocol 31,
Epo 2026-11-18; [plate-editor](frontend/plate-editor.md#the-boards-tools),
The canvas's room) carries three migrations, and all three must be applied
before the new collaboration server starts: its access query reads
`materials.canvas_shared` for every material room it joins, a note's as well
as a canvas's (`access::live_role`), so against a database without the
column every join fails. The deploy's own order (collaboration stopped, then
`migrate`, then the services) does this; do not start the new collaboration
image by hand against an unmigrated database.

- [`0181_canvas_rooms_clear.sql`](../server/migrations/0181_canvas_rooms_clear.sql)
  deletes every existing canvas, by decision (Epo 2026-11-18, no backward
  compatibility: a canvas saved as a `board` asset is not converted). Their
  assets go with them (cascade), each row's triggers release its charge and
  queue its blob, and nothing can be restored afterwards. It also puts
  `editor_assets_size_check` back to 256,000 bytes for a `board` asset, a
  quiz's drawn sample answer alone from here.
- [`0182_canvas_shared.sql`](../server/migrations/0182_canvas_shared.sql)
  adds `materials.canvas_shared` (false, and only a canvas with a
  `canvas_workspace_id` may set it), an index on `canvas_workspace_id`, the
  trigger that queues a `revoke` for a canvas's room when it is taken back,
  and a workspace's canvases in `enqueue_workspace_collaboration_evictions`.
- [`0183_canvas_board_bytes.sql`](../server/migrations/0183_canvas_board_bytes.sql)
  replaces `prepare_material_storage_fields` so a canvas is charged its
  content plus its stored Yjs bytes
  ([storage](backend-storage-quota.md#canvases)).

None of the three refuses. A database with no canvas (production today) loses
nothing to 0181.

Steps on UAT:

1. Before the deploy, count what 0181 will delete and tell whoever drew them:

   ```sql
   SELECT m.owner_user_id, count(*) FROM materials m
   WHERE m.kind = 'canvas' GROUP BY m.owner_user_id;
   ```

2. Deploy (`deploy-uat`); the deploy request names "client protocol 30 -> 31,
   material 30 -> 31" and that existing canvases are deleted. Open note, quiz
   and set tabs read the outdated prompt and reload.
3. Check the column is there and no canvas from before is left:

   ```sql
   SELECT count(*) FROM materials WHERE kind = 'canvas' AND created_at < now() - interval '1 hour';
   SELECT count(*) FROM materials WHERE canvas_shared;
   ```

   The first prints 0 when run within the hour; the second runs without an
   error and prints 0 until someone shares one. Open the account's Canvas
   page: a first canvas is made and opens. Draw a stroke, reload: it is
   there. In a workspace's Canvas tab, switch "Shared with members" on
   (confirm "Share with members") and open the canvas as a second member: an editor draws, a viewer gets no
   toolbar; switch it off: the other member's board turns read-only under
   "You no longer have access". After the room's next projection (30 s idle)
   the charge holds the board's stored bytes:

   ```sql
   SELECT m.id, m.size_bytes, octet_length(m.content::text) AS content_bytes,
          octet_length(d.state) + d.log_bytes AS yjs_bytes
   FROM materials m JOIN material_yjs_documents d ON d.material_id = m.id
   WHERE m.kind = 'canvas';
   ```

   `size_bytes` is the two added as of that projection; a store since then
   shows in `yjs_bytes` first. Since
   [`0184_canvas_seeded_board_bytes.sql`](../server/migrations/0184_canvas_seeded_board_bytes.sql)
   (Epo 2026-11-20) this holds for an empty board too: the room's seed
   charges the seeded state at once, so a canvas opened and never drawn on
   shows the two added with no projection. It refuses nothing, backfills
   nothing (a canvas seeded before it and never drawn on since keeps its
   content-only charge until its first projection) and needs no order with
   the collaboration server.

Locally the compose gateway runs the three at start and deletes local
canvases the same way. As of 2026-11-18 the board room's integration tests
(`collaboration-rs/crates/server/tests/rooms.rs`) have compiled but not run:
they need Docker, which did not answer on the build machine. Their first run
is CI, so wait for it before this deploy.

## Board base indexes (migration 0193)

[`0193_board_base_indexes.sql`](../server/migrations/0193_board_base_indexes.sql)
(the bytes-room plan, step 1b, Epo 2026-11-24) adds `base_state_vector` and
`base_delete_set` to `material_yjs_documents`, as 0181 to 0183 must be applied
before the new collaboration server starts: it writes both columns at every
canvas's first seed and every board fold, so against a database without them
a canvas's first open and each board fold fail. The deploy's own order
(collaboration stopped, then `migrate`, then the services) does this. The
columns are nullable, null for every other kind and for a board seeded
before 0193 and not folded since; the migration backfills nothing and refuses
nothing.

## Board base indexes, the rest (migration 0195)

[`0195_board_base_indexes_rest.sql`](../server/migrations/0195_board_base_indexes_rest.sql)
(the bytes-room plan, step 2, Epo 2026-11-24) adds `base_indexes` to
`material_yjs_documents`: the rest of a board base's indexes (the origins
the board room's flag rule reads, the place hashes, each type's depth and the
clients that wrote contributor markers), one versioned binary value that
`board::Indexes::stored` in
[`board.rs`](../collaboration-rs/crates/server/src/board.rs) documents. As
with 0193, it must be applied before the new collaboration server starts,
which writes it with 0193's two columns at every canvas's first seed and
every board fold (a canvas's first open and each board fold fail without
it); the deploy's own order does this. It is nullable, null for every other
kind and for a board seeded before 0195 and not folded since; the migration
backfills nothing and refuses nothing.

The board room on bytes (step 2's room tasks) loads a board from these three
columns and never decodes its base, so a canvas whose row lacks any of them
fails its load with "a board's base has no stored indexes" (Epo 2026-11-24:
canvases saved before the stored indexes are deleted, not migrated). A damaged
value fails it too, with "a board's stored indexes cannot be read": sets whose
runs or clients are out of order, overlap or are empty, heads or firsts out of
order, or a sequence's first that is not one of its heads. Flipped bytes inside
a value that keep its order (a place hash, a depth) still read; there is no
checksum. Before that server reaches UAT, the UAT canvases stored before it
(each with a `material_yjs_documents` row and no `base_indexes`; one never
opened has no row and seeds afresh) are deleted by hand, and only once Epo
has said yes to it (the bytes-room plan's follow-ups). As for 0181, count
them before the deploy and tell whoever drew them, then delete them right
after it. Not before: the old server, running until the deploy, writes rows
without `base_indexes`, so a canvas opened or created between the delete and
the deploy would fail its load afterwards. The new server writes
`base_indexes` at every first seed and every fold, so after the deploy the
query matches exactly the canvases stored before it, and nothing adds more.
The cascade releases each charge and queues each blob:

```sql
SELECT m.owner_user_id, count(*) FROM materials m
JOIN material_yjs_documents d ON d.material_id = m.id
WHERE m.kind = 'canvas' AND d.base_indexes IS NULL GROUP BY m.owner_user_id;

DELETE FROM materials m USING material_yjs_documents d
WHERE d.material_id = m.id AND m.kind = 'canvas' AND d.base_indexes IS NULL;
```

Until the deploy the live-document room still opens them; from the deploy to
the delete they fail their load.

## Board base projection (migration 0200)

[`0200_board_base_projection.sql`](../server/migrations/0200_board_base_projection.sql)
(the board projection rides on the fold, Epo 2026-11-26) adds
`base_projection jsonb` to `material_yjs_documents`: the `canvas_board`
block a projection of the board's base sends Go, naming the base's images.
As with 0193 and 0195, it must be applied before the new collaboration
server starts, which writes it at every canvas's first seed and every board
fold (a canvas's first open and each board fold fail without it); the
deploy's own order does this. It is nullable, null for every other kind and
for a board stored before 0200 and not folded since. Such a board projects
by a full replay under the board work permit, as before, until its next fold
(at the latest its next unload) writes the column, so the migration
backfills nothing, refuses nothing and needs no hand step.

## Boards in Postgres (migration 0215)

[`0215_boards_in_postgres.sql`](../server/migrations/0215_boards_in_postgres.sql)
(Epo 2026-12-12, todo-canvas-picture-renderer.md §13) keeps every question
board as board JSON in Postgres `json` columns (the text as sent): a student's drawing answer in
`drawings.board` (for `board_key`), a question's canvas, a drawn sample
answer and a bank question's canvas in `editor_assets.board`, with no object
(`object_path` `''`, `editor_assets_board_check`). Both tables' blob-ref
triggers now read their blob columns by name (`account_drawing_blob_refs`,
`account_editor_asset_blob_refs`), so no insert or delete copies a board.
There is no backward
compatibility: it deletes every drawing answer and every `board` editor asset
first. Their images, pictures and old board files queue for the reaper
through the rows' triggers, and their charges go with them. On UAT, drawn
answers then read as deleted (their marks stay), and a drawn canvas keeps its
picture but opens as "This block cannot be shown" until it is drawn again.
Apply it before the new gateway and collaboration server start, which read
and write only the new columns; the deploy's own order does this. Nothing
else is needed: no environment variable, bucket rule or cache changes (the
board asset cache never held boards).

## Queued canvas publishes (migration 0216)

[`0216_canvas_redraws.sql`](../server/migrations/0216_canvas_redraws.sql)
(Epo 2026-12-12, todo-canvas-picture-renderer.md §13.6) adds
`canvas_redraws` and the assignment columns `publishing_id`, `publishing_by`,
`publishing_questions` and `publish_error`: a draft published with 5 or more
lost canvas pictures waits there while the API's worker draws them, two at a
time, through the collaboration server's renderer. The worker starts with the
API and picks up what waited, or was mid-draw over a minute, after a restart
or deploy. Nothing else is needed: no environment variable or service.

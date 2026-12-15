---
type: Guide
title: 'Frontend error handling'
description: 'Error surfaces, TanStack Query policy, boundaries, offline and streaming behavior, and test tooling.'
tags: [frontend, errors, react-query, msw, playwright]
---

# Frontend error handling

## Choose one of four surfaces

1. **Boundary** — an unexpected render failure or a primary query without usable
   data. Boundaries replace the region they protect and offer retry or reload.
2. **Toast** — a failed user-initiated mutation when the existing screen remains
   useful. Toasts are global because failures can originate in dialogs or public
   routes.
3. **Inline** — an expected, local failure that needs context-specific recovery,
   such as a workspace, file preview, or secondary panel.
4. **Status** — a persistent connectivity or account condition. Status banners
   do not present a transient request as a fatal page failure.

Do not report the same failure through multiple surfaces.

Every boundary and inline page or pane error is `ErrorState`
(`src/components/app/ErrorState.tsx`; `FileError` wraps it for file and
canvas panes), and a small area's is `InlineErrorState` (one line and Retry).
Their retry is always the shared Retry (`ErrorAction`: borderless, "Retry"
with the refresh icon), passed as `ErrorState`'s `onRetry` (Epo 2026-11-12:
no bordered or "Try again" buttons); `action` is only for another way out,
such as `ErrorAction back`. An `ErrorState` under a page's header takes
`h-auto py-20` rather than the pane's full height, so the page never scrolls
for it. `describeError`'s `action` is a toast's and is never spread into it.

### Upload codes

Direct uploads (Epo 2026-12-02, `src/api/directUpload.ts`) answer three codes
the browser treats apart, so the transfer row (its title) and the note
placeholder (`errorCopy`) show them inline:

- `upload_incomplete` (409): the complete found no bytes in the bucket. A
  bucket's refusal of the PUT (a link past its 15 minutes, or bytes of another
  type or size) is named the same way by `putToBucket`, since the bucket
  answers in its own shape. "The upload didn't finish. Try again.", as title
  and description, with the retry action.
- `too_many_open_uploads` (429): past the 8 uploads one person may hold open
  at once. "Too many uploads at once" / "Wait for your other uploads to
  finish, then add this file again."
- `upload_wait` (429, `{waitMs}` and `Retry-After`): never shown. The
  browser waits that long from its own clock, plus up to a second of jitter,
  and sends the create again; the transfer row reads "Waiting to upload".
- `upload_completing` (409): another complete of the same upload is finishing
  it (a file added again while its first complete ran). No failure: the
  browser cancels nothing, the transfer row reads "Still finishing" with "It
  will appear in the workspace when it's ready.", and elsewhere "This file is
  still being added. It will appear when it's ready."

### Error ids where the error stays

An unexpected failure (`unexpectedErrorId` in `src/lib/errors.ts`: an API 5xx
without one of the typed codes `provider_busy`, `ai_unavailable`,
`generate_empty`, `bank_unavailable`, `rate_limit_unavailable`, or an unknown status
without a code)
shows its request's trace id as a small (`text-xs`) "Error ID: …" line under
the Retry action, spaced well apart from it (`ErrorId`). It has no copy button:
one click selects the whole line (`select-all`) so a user can copy and quote it,
and an operator can find the logs and Sentry event. Only the surfaces where the error stays on screen show
it, through `ErrorState`'s `errorId`:

- boundary screens (`AppErrorBoundary`, `RouteErrorComponent`);
- a page or pane whose read failed, with Retry: the dashboard's recent
  workspaces, the billing usage and invoice tabs, the workspace statistics tab,
  the question bank, a review session, a quiz result, a file's download links
  (an Office file's view included, `FileError`'s `errorId`) and a note's
  collaboration token;
- form errors (`FormAlert`'s `errorId`);
- a failed row in the workspace settings Indexing tab (file or note
  changes and Failed files, Epo 2026-10-21), under the row and aligned with
  its name: the failure's id from the payload's `errorId` (below), never its
  text.

Typed refusals, exceptions without a request, toasts and status banners show
none. The id comes from `ApiError.traceId` (see the trace id in
`observability-metering.md`).

### Form dialogs keep their errors

A dialog that submits a form (the clone dialogs, `CloneItemDialog` and
`CloneWorkspaceDialog` through `WorkspaceFormDialog`) reports a refused submit
inline, not as a toast, so the draft and its context stay on screen:

- The confirm button shows a spinner and the dialog stays open while the
  request runs; Escape, an outside click and the close button do nothing then.
- A refusal shows in `FormAlert` (src/components/ui/FormAlert.tsx) at the
  bottom of the form; `cloneErrorMessage` maps storage, plan-cap, credit and
  access refusals to their copy. An unexpected failure adds its error id.
- Such a mutation opts out of the global toast (`errorToast: false`), so the
  failure is reported once.

Make a quiz follows the same rule in its dialog: a refused start shows in the step
picker's `FormAlert`, selection kept. A run that fails shows copy for its
`errorCode` (`extractionFailure`) as a page `ErrorState` with Back to the pages,
and the same copy in the toast when its page isn't open; there is no automatic
retry beyond the server's one. A file that couldn't be added or read says so on
its dialog row.

A file's trash confirmation (`TrashConfirmDialog` from `ContentActions`)
follows the same rule: it stays open with a spinner while the delete runs
and shows a refusal in its `FormAlert` (`trashErrorMessage`), such as an
audio file still being transcribed (`audio_transcribing`).

Submitting an assignment, Before you start, Make my own practice and deleting or
leaving a workspace do the same. Start and Submit have no dialog when a timer or a
closing assignment triggers them, or when there's no time limit to confirm, and then
a refusal is a toast.

## Input length limits

Limits come from the backend (`server/internal/fieldlimits`, generated into
`src/api/gen/validators.ts` as `*Max`, copied to
`src/api/gen/validatorLimits.ts`, and `src/api/limits.generated.ts`). Code that
needs only a limit imports `validatorLimits`: the validators module lands whole
in one chunk, so importing it from the app's entry put every zod schema there
(Q908; `scripts/gen-validator-limits.mjs` runs in `pnpm gen:api`).
Counts are Unicode code points (`textLength`), matching the backend's runes.

- A titled field passes `count={{ max, value }}` to `InputTitle` (or
  `InputField`, or the question editor's `Field`). `CharCount` shows `72/80` at
  the right end of the title row from 90% of the limit (`from` overrides it, the
  workspace tags show from 4 of 5) and turns the error colour at or over it. The
  limit is soft: no `maxLength`, so pasting is not cut; the form's zod
  validation marks the field and disables Save.
- An untitled field with a limit gets a silent `maxLength` (searches, the new
  topic name, the AI prompt at 4,000, link URL/text, short and gap answers at
  1,000).
- Long free text without a title shows `CharCount` under the box: chat (5,000,
  send disabled when over), note comments (3,000, enforced by the API on the
  paragraphs' text plus breaks) and quiz open answers (5,000, also capped with
  `maxLength` so a 422 from grading never happens).

## TanStack Query defaults

Queries stay fresh for five minutes by default. Notifications and workspace
topic, file, and material lists use five seconds and refetch on window focus
when stale. The workspace list options also apply to route prefetches.
Route loaders only prime the cache and never return the prefetch: a returned
promise makes TanStack Router hold the whole matched branch, app shell
included, until that one request settles, which serialized `/me` and the shell's
other reads a round trip behind each page's first query. `page()` in
`src/router.ts` discards any return value; hand-written routes use block
bodies. The auth-shell route itself prefetches `/me`, so every page starts it in
the first wave. `/me` alone refetches on every window focus, stale or not, so
plan and account banners follow a plan change made in Checkout, the billing
portal or another tab when the user returns.
File and material detail queries also use five seconds, but retain the global
disabled focus refetching. Reopening stale details refreshes them; live material
editing continues to receive content through Yjs.

The query client throws a query error to the nearest boundary only when the
query has no cached data. A failed background refresh therefore keeps rendering
the last usable result. An open material does too, its editor included
(`MaterialContentBody`, which opts out): only a refusal (any 4xx) replaces it
with the file error. Secondary and optional queries must opt out with:

```ts
meta: { errorBoundary: false }
```

A page whose resource can be private or missing (workspace, flashcard study and
edit, quiz attempt) uses `meta: { errorBoundary: 'unlessMissing' }` instead: 401 and 404
stay in the page as the non-disclosing private-or-unavailable state, and every
other failure without data goes to the boundary with its normal copy and Retry.
A deleted item's 410 `item_deleted` (Q41, `deletedItemOf` in `api/client.ts`)
counts as missing (`isMissing`) and is never retried; an item's page tells it
apart only to keep unsent edits on screen (plate-editor, the draft sweep),
with Discard (ghost-hover) then Download (dark) on its strip (Epo 2026-11-21)
and Properties and downloads of what it shows in its ⋮ (Epo 2026-11-20). A
stored (persisted) read that fails with it keeps its data, unlike a 401 or
404's: its reader could still open the item, and the page showing it keeps its
header and its unsent edits on that read.

The owning component must then destructure and render the relevant query error
state. Destructuring is required so TanStack Query's tracked-property proxy
subscribes to those fields. A list that fails without data must never fall
through to its empty state ("No workspaces yet" reads as data loss after a
redeploy): a region that fills a page or a page tab renders `ErrorState`
`variant="panel"` with Retry (Trash); anything smaller, and anything inside
a dialog, renders `InlineErrorState`, one bold line and Retry (To do's list,
search results, Billing's invoices under
the plan and its Details table, a question bank page that failed between loaded
questions, workspace settings' Statistics tab and member list, and a quiz's or
set's Settings from the workspace tree, which stays open on a failed read and
closes only when the read says the caller cannot edit: `MaterialSettings.tsx`,
Epo 2026-12-14). Billing's Details table drops its loaded rows when any page fails,
next pages included, and shows only the inline error. The /notifications page
leaves its list to the route boundary.
Filter and picker options may stay silently empty.

Query metadata is shared by observers of the same key. A secondary consumer
must preserve the primary consumer's error policy. The ingest hook takes the
workspace page's loaded files rather than adding an observer with a different
policy. The Files preview dialog handles its detail-query failure inline with
`FileError` and a manual Retry action.

Paged page lists (Files, Blocks, Trash, Learning's History) end with `ListEnd` (`src/components/app/ListEnd.tsx`): the next page
loads once the end is within 800px of the page panel's bottom. A list that
scrolls by itself passes its own scroller as `root`: the chat list in a side
panel, and the archived chats dialog's and the Canvas page's menu's lists, each
a box of its own above actions that stay in reach (Epo 2026-11-10). An ask made
while the list is being read again joins that read and gets no page, so
`ListEnd` asks again when it ends. A page that
still fails after the default query retries stops loading there, with Load more
as the manual retry; the rows already loaded stay.

Mutation failures produce an error toast by default. A mutation that renders its
own inline error, needs domain-specific messaging, or treats cancellation as
normal must use:

```ts
meta: { errorToast: false }
```

Copy comes from paraglide only, chosen by error code: the browser keeps any
snake_case code Huma sends in `errors[].message` (`parseErrorBody`), and
`describeError` maps known codes before falling back to the status class.
Huma's own request errors (schema validation, an unparsable body) name a
`location`, carry no `value` and number at most 10; a typed code keeps its
`value`, which `parseErrorBody` spreads into the error.
`errorCopy(error, fallback)` never returns an error's own text; `CopyError`
carries already-localized copy. A 409 always names its conflict:
`revision_conflict` (a stale revision: someone else changed it first, with
Reload) is distinct from `account_deletion_busy`, `subscription_exists`,
`subscription_active`, `account_state_changed`, `clone_source_changed`,
`transfer_self` and `nothing_to_process`. A 429 `rate_limited` (the
per-user request limit, 180 a minute) reads "Too many requests. Wait a
minute, then try again.", in the error toast and on an error screen, with
no Retry. The Go store's
specific conflicts wrap `ErrConflict`, so internal callers still see a
conflict. Zod's own messages follow the UI locale: `src/main.tsx` loads zod's
Chinese messages for a Chinese UI once the browser is idle after boot (at
most 2 s, `src/lib/whenIdle.ts`) and puts them on zod's global settings
(`zodConfig`, `src/lib/zodJitless.ts`), which zod reads whenever it loads and
whenever it words an issue, English being its default; a form checked before
they land shows zod's English message. Zod itself stays out of the app's
entry (Q908).
Question validation throws or reports paraglide copy.

`too_many_ingest_leases` is kind `ingest`, distinct from `llm_credits_exhausted`
and `too_many_streams`. An upload is never retried by the browser: one past
the upload rate class is told when it may be sent and waits until then, its
row reading "Waiting to upload" (Q282, amended by Epo 2026-12-02: "wait until
T"; backend-storage-quota § reservations and clones), and any refusal fails
its row. An import request gets 3 attempts in all after a
network error, 408, 429 or 5xx, waiting out `retryAfterSeconds` (at most
30 s) (`src/features/workspace/sourceImport.ts`). The add-source dialog
toasts it and keeps the unsent tail. Do not map it onto credits or the file-cap copy.

Browser analysis of a fast-parse row reports inline on that row, never as a
toast: one message each for a user-password PDF, a damaged file, more pages
than the policy's `maxPages`, and more text-less PDF pages than 105% of
`maxOcrPages` (all hold Add), a non-blocking warning from 95% of `maxOcrPages`,
and the generic "could not be analyzed" only for transport errors and browser
safety limits. `sourceAnalysisIssue` in `sourceDetails.ts` owns the rules; see
[office-files.md](office-files.md).

Abort errors and account-blocking errors are also excluded from the global
mutation toast. Toast IDs are derived from the normalized error kind, so repeated
failures of the same kind count up on one toast instead of stacking.

The toaster (`AppToaster`, `userToast` and `dismissToast` in
`src/components/ui/userToast.ts`) shows toasts centred at the bottom, over
dialogs, drawers and the phone chat button (S1, E2 and P3, Epo 2026-11-03):

- An open error stays at the bottom until closed; other toasts show just
  above it (8px apart), so an error never holds them up. Each of the two
  places shows one toast at a time: a different toast waits until the shown
  one has closed, a second error behind the first.
- A toast whose update changes it to or from an error (a working toast that
  failed) moves to the other place.
- The same toast again (the same id, or the same copy without one) counts up
  on the shown or waiting toast (×2, ×3) and restarts its timer. A new copy
  under the same id replaces it in place, so a working toast
  (`variant: 'loading'`) turns into its done toast.
- Errors stay until closed with their × or swiped away. Warnings last twelve seconds, other
  toasts with a button seven, the rest four, and a working toast until it is
  updated or closed. Timers pause while the toast is hovered or the tab is hidden.
- A drag moves a toast (up into the screen only a fifth as far). Released
  past 40px down or 80px sideways, or flicked, it flies on the way it was
  thrown and closes; otherwise it springs back (ding's swipe, Epo
  2026-11-09). A drag never starts on a button.
- A toast may carry a second, plain action (`secondary`) before its filled
  one: unfilled, ringed in the text colour at 28%, the same size (a deleted
  item's Discard beside Download, Epo 2026-11-20, Q40). Too narrow for the
  copy and its buttons, the pill puts every button together on a row of its
  own at the right (its wrap is measured on the last, the ×).
- Its look (board K2) is in `appearance.md` § Shared pieces.

## Persisted query cache

A page paints from the signed-in account's last visit while it refetches
(`src/api/queryPersistence.ts`, 2026-10-11). It is for speed on a page visit,
not offline use: without a service worker the app itself does not load offline.

- Read at boot, before Clerk answers (2026-10-18): on a signed-in page whose
  Clerk cookies show a session, `restoreLastAccount` (`src/api/bootCache.ts`)
  restores the store when it is this release's and fresh and names the account
  that wrote it; the page draws for that account while its requests wait for
  Clerk's token. Clerk confirming the account keeps the data and starts the
  writes; another account or none clears the client (authorization §
  sign-in). A browser with no store waits for Clerk as before.

- Opt-in per query: a definition spreads `persisted`, whose 7-day `gcTime` keeps
  a restored query until it is used and marks it for storage. Query `meta` cannot
  carry the mark, because hooks replace it with `queryMeta(options)`.
- Stored: `/me`, workspace lists (not searches), a workspace and its topics,
  files, materials, conversations, study states, file metadata,
  the dashboard recents, notifications and the unread count,
  the review overview, quiz attempts (the quiz page resumes its open one from
  it), calendar events, labels, tasks, tags, notification preferences,
  integrations, models, Explore without a search, and the question bank's
  syllabus and progress.
  Infinite lists keep their first page.
- Chat messages (account and workspace chat) are stored for the 10
  conversations fetched most recently, each with its latest 40 messages (10
  chats of 60 long turns measured 7 MB and 15 ms a write in full on a desktop,
  2026-10-29). Older histories that nothing shows also leave memory. Their
  `staleTime` is 0, so every open refetches. The chat panel paints the stored
  history at once and seeds the conversation again once this open's fetch
  lands; only that fetched history decides whether a running answer is followed
  (T19), so a stale "running" row never reconnects and a turn started elsewhere
  is not missed. A fetch paused offline or failed leaves the stored history
  painted and unfollowed. A turn sent before the fetch lands keeps its thread,
  and the fetch after that turn seeds it; a send refused before it lands
  (credits, a rate limit) was never saved, so the seed keeps its message and
  error after the fetched history (Q576 F2). Clicking the shown conversation again
  does nothing. Undo and Redo answered in the tab outlive a seed. A failed
  refetch's kept data is stored like any other (every persisted query).
- Never stored in this cache: file, note, quiz and card bodies (a device keeps
  those apart, as [device copies](plate-editor.md#device-copies), and keeps
  editor assets in their own store, `assetStore.ts`), collaboration tokens,
  presigned links, review sessions,
  answer keys (quiz and bank edit views), ingest slots, workspace stats, upload
  policy, billing, usage, account deletion preflight, searches, members and
  discussions.
- One IndexedDB entry (`keyval-store`, key `capy-query-cache`), written at most
  once a second and at `pagehide`. Its buster is the release (`RELEASE_SHA`) plus the
  user ID: a new release, another account, or an entry older than 7 days is
  discarded. Signing out deletes it. Edit drafts live in their own database and
  are not touched.
- Chat Undo payloads (`src/lib/undoPayloads.ts`, store `undoPayloads` in
  `capy-local`) are kept for 24 hours and dropped once their document shows a
  newer lineage. Every read and write is guarded: blocked or failing storage
  keeps them in memory for the page's life, which only means no Undo after a
  reload.
- Restored queries are marked stale, so each refetches on first use regardless
  of `staleTime`. A stored query whose refetch answers 401, 404 or 410 drops its data,
  so a workspace the account lost shows the private state, not last visit's copy.
- Deleting a workspace drops its cached queries once its page is left (the
  settings dialog leaves for `/workspaces` first, or the open page would refetch
  them), so Back to it fetches and shows the private state.
- MSW development stores nothing: the mock database resets on reload.

## Boundary tiers

- The root `AppErrorBoundary` protects the router and development probes. It
  renders a full-page fallback and recognizes chunk-load errors as requiring a
  reload, except while offline, when any failure reads as offline.
- Router error components protect route-level lazy loading and loader/render
  failures.
- Feature and pane boundaries protect independently recoverable regions such as
  workspace center content and editors.
- Expected primary-resource failures may use an explicit inline page/pane
  surface when the component has a tailored recovery path.

Resetting a boundary also resets TanStack Query's error state before retrying.

A page has one main landmark. `AppShell` owns it and marks its children with
`InShellMain`, so a page fallback rendered inside the shell (a route error or
not-found) frames itself in a plain `div`; outside the shell (the root
boundary, a public route) the fallback is the `main`. A pane boundary draws no
panel of its own: its error state fills the card it sits in, which keeps that
card's frost over a page frame.

A route chunk the deploy removed (a missing `/assets/*` name is a 404
`no-store` from the assets Worker, deployment-runbook §1) fails as a
chunk-load error: the router reloads once, then shows "An update is ready"
with Reload. A chunk with a stylesheet (the drawing board's, KaTeX's) fails
in Vite's preload helper first, "Unable to preload CSS for …", which counts
as a chunk-load error too (`CHUNK_LOAD_PATTERN`).

A page whose entry script, a chunk it needs or a stylesheet fails to load
while the boot spinner shows (a fresh load in the deploy window, whose old
`index.html` names files the new release removed, or any later failed entry
load) shows the same message from `index.html` itself (Epo 2026-10-17). A
classic inline script there, which runs before the entry and stays out of
the bundle, waits for a load error from a same-origin module script,
`modulepreload` link or stylesheet link and replaces the spinner with the
title, body and Reload in the app's locale (the stored Paraglide choice,
then the browser's languages). A file in `<head>` that fails before the
body is parsed shows it once the document turns interactive. The entry
waits for the head's stylesheets, so after a failed one it still runs; it
then finds the message in `#root` and does not mount the app
(`src/main.tsx`), which would otherwise boot unstyled over it. The
script's English and Chinese strings are copies of `error_chunk_title`,
`error_chunk_body` and `error_action_reload`
(`e2e/editor/boot-failure.spec.ts` fails if they drift). Cross-origin
files, other scripts, and any failure after React's first render leave the
page alone. The SPA's report-only script policy allows the script by its
hash (`vite-image-policy.ts`), so it sends no reports. The theme script
before it is classic and inline too, so the spinner and the message use
the chosen style and theme from the first paint (Epo 2026-10-17); Vite
would bundle a module script into the entry.

An open tab stays usable when the connection drops (Epo 2026-10-17). A page
change whose code is not loaded yet fails offline as an `OfflineError`
(`lazyPage` in `src/router.ts`) instead of TanStack's reload, which would
land on the browser's offline page: the route's error component shows the
offline state inside the shell. Retry and reconnect reset the boundary and
reload the route (`router.invalidate()`). The browser keeps a failed import
for the document, so back online that retry fails again as a chunk-load
error and TanStack's one reload loads the page, now online. The release
nudge's page load waits for the connection the same way (plate-editor
"Client protocol and the release nudge"). The check is `navigator.onLine`:
a connection that is down while the browser reports online still takes
TanStack's reload.

**Asked offline, failed once back.** A request sent offline can fail only once
the connection is back, its `online` event gone before anything listened
(canvas-room-states CI, 2026-11-23). `errorKind` reads the browser as the
failure is handled, so each of these notes `navigator.onLine` when it asks,
counts such a failure as offline, and asks again at once if the browser is
already back when it starts listening: a canvas's read (`useCanvasBoard`: a
network failure of a read sent offline waits, and the canvas never shows its
error screen, "We couldn't reach Capy Notebook"), an image's or audio clip's
link (`useResolvedAsset`), and a late note's merge code (`NoteEditorCore`; its
load failure goes to Sentry only when asked and failed online, `lateMerge.ts`).
None asks in a loop: a canvas read that failed online shows the error screen
with Retry and does nothing on a reconnect; an image's link or the merge code
that failed online waits for Retry or the next reconnect.

Three sets of a workspace page's code load after the page (Q619, 2026-12-03), so a
failed load leaves the page. Each loads ahead of the press, except offline, where it asks for
nothing, since the browser would keep the failure until a reload. A preload that
fails says nothing: only an open the user asked for shows a toast.

- **Add file's drive pickers** (`AddSourceDialog`: the Google Drive picker and
  OneDrive's with MSAL). The dialog itself loads once the page is idle (below)
  and from then opens at once, offline too (Epo 2026-11-20); Import opening loads the pickers' code, and a
  picker pressed waits for it, both pickers disabled; closing the dialog
  meanwhile ends the press, so nothing opens when the code arrives. If it won't
  load the dialog stays, and "An update is ready" with Reload says so; offline
  the page's offline toast shows again (`toastOffline`, under its id, so it
  replaces the workspace's instead of stacking; the Files page has none of its
  own, and a workspace's closes after 12 s). A press
  checks OneDrive's settings (`msalConfig.ts`, no MSAL) before it opens the
  picker's window, and opens none while its last load had failed; if the code
  arrives after all, that press ends quietly and the next opens the window.
- **The chat's Markdown** (`Prose`) loads once a workspace page is first idle
  (Q681, `preloadProseWhenIdle`: at most 5 s after it opened, 2 s without
  `requestIdleCallback`), so saved chats read formatted offline later; offline at
  that moment it waits for the connection. Before then, it loads with the first
  answer to draw, or on focusing the composer or hovering a saved chat. An answer's words hold their
  place unseen for 2 s, so no raw Markdown flashes, then show as they are, marked
  `aria-busy`, and format when the code lands (`data-prose`: `loading`, `slow`,
  `failed`). A thread stays at its end as that happens if the reader was there,
  also as its maths (KaTeX) and code colours draw later still, until the reader
  scrolls up (a `ResizeObserver` over the thread and its rows; only a move up over
  a thread of unchanged height leaves the end, since the browser's scroll anchoring
  moves a thread at its end, up or down, as its rows change height). If
  it won't load the words stay as they are, which is still the answer: offline with
  no toast of its own, trying once more when the connection is back, otherwise with
  the update toast. A browser that keeps the failed import stays on those words until
  a reload.
- **The workspace's later parts** (2026-12-03, `WorkspaceOpen.tsx`): the chat
  panel, the Files tree, Add file, the settings and Clone load once the page is
  first idle after the workspace's read, with the chat's Markdown
  (`preloadWhenIdle`), so the page's reads go first and these open at once
  afterwards, offline too. Opened before then, one waits for its code (the
  Files tree behind `PaneLoading`); a link that shows the Files tree or a chat
  starts that panel's code with the page's, from the route's loader
  (`preloadShownPanels` in `workspacePreload.ts`). A dialog whose code won't load closes with
  the offline toast or the update toast and tries again as it next opens
  (`DialogCodeBoundary`); the Files tree and the chat show the error in their
  own pane (`AppErrorBoundary`), never in place of the workspace. The open
  file's pane (viewers, Office, rooms, quizzes) loads as a file opens, ahead of
  the page's draw when its link names one (`src/router.ts`).

A note's Preview loads the code its blocks need before it draws, for at most 30 s (Epo
2026-11-20, plate-editor "Its code"), offline too, so no chunk it needs fails later to its
pane's boundary. A block or part whose code could not load for a load someone asked for
(Preview, a drawn graph, a pressed button; an idle preload's failure says nothing) shows
"This block cannot be shown" in its place (`CannotShow`), decided from how the load
settled (`useCodeFailed` in `blockCode.ts`), not from a thrown error: a graph whose engine
failed, wherever a graph shows (KaTeX failing leaves the graph without its formulas); a
canvas part's Answer in Canvas or Open canvas, a quiz editor's Edit canvas and a drawn
sample's button, wherever the board's code failed (a canvas only looked at drops its Open
canvas), and the same places, a looked-at canvas's corner included, when the board itself
could not be fetched to open (`useBoardAsset`; a canvas's stored picture that could not be
fetched reads "This drawing can't be shown." in its frame); an HTML embed's View source, in Preview and in the
editor; a canvas plane card's editor, over the board. The
mutation error toast (`showErrorToast`) shows too, once a chunk, a stale or missing
chunk's with Reload: the browser keeps the failed import, so only a reload brings it. A
load that failed offline waits for the window's `online` event, then shows "Some blocks
couldn't load" with Reload once (`error_chunk_offline_*`; the update copy would be wrong
there). Code still loading at 30 s shows the same notice in that Preview until it opens
again.

## Shared-resource security

Public workspace summaries at `/w/:id.:signature` render on the server. Unsigned or
forged paths, and upstream HTTP 401, 403, and 404, all produce the same “Page not found” HTML with HTTP 404, `no-store`,
and `noindex, nofollow`. The server renders the shared page `ErrorState` and the client hydrates it. Do not
include resource names, server details, or different actions that disclose
which case occurred. Worker tests inject upstream failures; browser tests
compare actual private and missing workspace summaries because browser route
interception cannot intercept the server's summary fetch.

Workspace invitation acceptance uses the same non-disclosing surface for an
invalid link or unavailable workspace. Network and server failures keep the
invitation panel visible with inline error copy and a retry action. The mutation
does not also emit a global toast, except at the workspace cap
(`workspace_limit_exceeded`), which toasts the limit and keeps the panel and
its stashed invite for another try. A live link opened in another account
(`invite_other_account`, Epo 2026-12-06) shows "Account mismatch" with Cancel
and Log in; Log in holds the stashed token past the page and signs out to
`/sign-in?redirect_url=/workspace-invites/-`, so the invite opens again after
sign-in (authorization §). On the owner's side, sending an invite and
cancelling a pending one render their failures inline under the form and the
pending list (`FormAlert`) instead of the global toast, and a pending list
that fails to load shows an inline error with Retry in its section rather than
reading as "nothing pending".

A few routes answer 404 rather than a false success (Epo 2026-10-21): deleting
a label, event or task that is missing or someone else's, and marking a
notification read that is not the caller's (re-reading one's own read
notification stays a 204). `useDeleteLabel` treats the 404 as already deleted:
no toast, and the label list refreshes. Creating a quiz whose questions fail
validation answers 400 with the reason; generated content failing validation
stays a 500.

## Offline and paused work

Nothing app-wide sits above the page, so connection and account state never
shift the layout. `AccountStatusBanner` shows only the viewer's own account, one
tinted card with a faint icon at a time, and is empty otherwise: frozen,
over-quota grace, storage full (red), storage near the limit (amber), offline
(`navigator.onLine`). A dropped events stream shows nothing (Epo 2026-12-03):
it reconnects by itself and reads its lists again, a failed read or save shows
its own error, and Safari cuts the stream the moment a tab starts leaving for
another site, which painted a Reconnecting card while the next site loaded.
The full and near cards read
`account.storageUsage` from `/me` and show "You've used X of Y" (whole
megabytes, "96 MB of 100 MB") with a Subscription link. The offline card carries `[data-connection-status="offline"]`. Suspended, deleted and deletion-pending accounts keep the
full-screen `AccountBlockedScreen`.

It sits inside the page below the title of Workspaces and of a workspace's
Dashboard (Epo 2026-11-05, Q631;
`[data-testid="account-status-banner"]`, `data-kind` naming the state), with its
link a solid dark button at the right, on its own right-aligned row on phones.
Only those two pages have it; Study and the other centre pages stay as they are,
and the entry toast below still shows.

Inside a workspace, `WorkspaceHealth` raises one `userToast` per visit for the
workspace storage status, and one while offline (also whenever the browser
goes offline there). Coming back online after that replaces it with a success
toast ("You're back online"); arriving online shows nothing. The status is the viewer's own account from `/me`, since
what the viewer adds is charged to the viewer (uploader pays, Sam 2026-10-18):
frozen ("Account frozen"), full, grace counting as full ("Your storage is
full"), then near the limit ("Your storage is almost full"). Near uses the
warning toast, full and frozen the error toast. Another account's full storage
shows on the items it pays for instead: they open view-only under a strip
below the item's header ("Owner of the file has insufficient storage.", or
"Your storage is full." when the viewer pays), from the material's, the source
session's or the file links' `storageFull` (`StorageFullBanner`). The file header status
slot shows the save state, or `wifiOff` while offline
(`[data-connection-status="offline"]`) for every file type. The workspace
status triangle (`[data-storage-status]`) sits to its right, amber near the
limit and red when full or frozen; its tooltip is the status title and it
opens the same details dialog as the toast's Details action. With no file
open, the header shows both icons after the workspace picker and no strip.
Frozen read-only and view-only at the storage limit need no client logic
inside workspaces: the server's capabilities drop `canEdit` for a frozen
account, so edit mode, comments and create controls disappear, and
drop only a material's `canEditContent` while its payer is at or over its
limit (full or grace), so edit mode, comments, PDF marks and quiz or card
edits disappear while rename, move and delete stay, and a note or item opens for reading.
A write that still meets `account_over_quota` or `storage_quota_exceeded`
inside a workspace (a stale capability, or creation at the limit) shows only
the workspace status toast: `deferStorageRefusal` (in `src/lib/errors.ts`,
called first by the mutation cache and by surfaces with their own error toast
or strip: the source transfer runner, sharing, clone, note media uploads, the PDF
annotation strip and Make my own practice) hands each refusal once to
`WorkspaceHealth`. A quota refusal carries its numbers only for the charged
account, so one without numbers is another payer's item and keeps its own
toast, worded like the strip. The
`quota_blocked` analytics event is recorded before the deferral (by the
mutation cache, or by the source transfer and clone surfaces for their own).
`WorkspaceHealth`'s `refusalHandler` refetches the workspace and
`/me` and shows the status as a new toast (fresh id including the status
kind, full timer). Refusals arriving while that refetch runs share its toast. If the
refetch fails, react-query keeps the stale data and the plain toast for the
error code shows (the offline toast when offline); a refetch that shows no
status refusing writes (none, or near the limit) also shows the plain toast.
Outside a workspace the toast keeps the
own-account copy ("Account frozen"). Outside workspaces the pages read `/me`
(`useAccountFrozen`): Workspaces, Create, Thinking and Schedule disable their
create controls, Schedule hides event and label Edit, the Canvas page is
read-only, the dashboard calendar stops creating slots, and their page headers,
and Explore's (which creates nothing), show the same red triangle
(`AccountStatusButton`) that opens the storage details dialog. Flashcard study and quiz attempts only disable
cloning. A room that turns read-only while open for a storage, frozen or
lapsed-plan refusal or a demotion (`room-read-only` on the writer's next update,
or a read token or `collaboration-read-only` refusal on rejoining) drops the
note or source editor to view mode under a grey strip
reading "This file is read-only now" and discards its unsaved edits (a source
also clears its local drafts without ever reporting Saved, and shows the
file's own bytes from its link); what was saved before stays. A demotion's notice usually comes first: it reads the workspace and its
open items again (view-only) before the rooms close, and an open note, quiz,
set or diagram editor drops to view on that read under the same strip, once a
live answer on the page had said this person may edit (a trashed read, every
right off, is none: restored, the item edits again); someone demoted while
away opens with no strip (D1). Without the notice, a quiz's keys refused as
read-only at a token, as the demotion lands, read the same way, never as lost
access or offline, and a first token that reads while the item's read said
they may edit asks for that read again, which lowers the page. A quiz or set edits again, its strip gone, once a read says
this person may (raised again, or its payer's storage freed; Q642 C), while a
note or diagram stays read-only until a reload. A canvas does the
same: its board shows what was saved before (a
fresh room, since its document still holds the discarded edits) under the
same strip, or under the storage strip naming whose storage is full, picked
from the canvas's read as a note's are (plate-editor.md, the canvas room).
Network and other failures keep the source recovery path. A note,
mindmap or diagram whose stored document the store would refuse (a block
the embed catalog does not list, ...), or a quiz holding a block kind its
rooms do not admit, joins its writers read-only with `code:
unsupported_block`, and the strip reads "This document has a block this
version of Capy can't edit, so it opens read-only" (a quiz editor shows its
questions to read under it; openwiki/embeds.md).
The frozen copy says the account is read-only, that viewing, downloading and
deleting still work, and to free up space or resubscribe to edit again. The
full copy, and the dashboard grace card's, says files are view-only and
nothing new can be added until space is freed or the plan upgraded (grace:
resubscribed), while renaming, moving and deleting still work.

TanStack Query's `onlineManager` pauses network work until connectivity
returns; loading UI should describe that it is waiting rather than escalating
the pause to an error. A paused query is not loading (`isLoading` is false), so
a page gated on it checks `waitsForConnection(fetchStatus, data)`
(`src/lib/online.ts`) before its missing state and shows `QueryPausedState`;
the workspace page does this, so opening a workspace offline reads "Waiting
for connection", not private or unavailable. An opened material with nothing to
paint reads the same (`isPending` in `MaterialContentBody`), not the file error.
The waiting state is only for a
query without data (Epo 2026-10-17): a page or list holding data, such as a
stale or restored list whose refetch is paused, keeps showing it. Quiz
attempts and flashcard study read fresh on purpose (`fresh: true`, drawn only
after a read in this visit) and keep their waiting state while paused.

A query that throws to `AppErrorBoundary` or `RouteErrorComponent` loses its
observer, so neither `refetchOnReconnect` nor the event stream's reconnect
refetch reaches it. Both boundaries therefore retry by themselves when
`onlineManager` comes back online. Retry, manual or on reconnect, resets every
query that failed without data, not only the thrown one: a route loader's failed
prefetch has no observer yet, and its component would otherwise rethrow the
cached error without fetching once it mounts. A query whose refresh failed keeps
its data and is left alone, so the stale view stays on screen.

## Streaming failures

Chat SSE failures stay on the assistant turn. A `response_flagged` error clears the current answer and citations and shows the localized "Response flagged due to safety concern" notice. Its code is saved in message metadata so history reloads keep that notice; completed tool activity remains visible. An explicit `error` frame
(including `ai_unavailable` when the retrieval handshake fails), and a
stream that closes before a terminal `done` frame, both mark that turn as errored;
they do not crash a page boundary or emit the default mutation toast. A
`model_unavailable` (422) response before the stream opens is the same surface,
with copy that asks the user to try again later (users choose no model,
migration `0222`). A refusal before the stream
opens on a new chat's first send (such as 403 `llm_credits_exhausted`) is too: Go creates a new conversation only after the
turn's checks pass (`chat_stream.go`), so the refusal leaves no empty
conversation in the list, and the panel keeps the message and its error with no
conversation id. New chat stays enabled while the panel shows any message
(`ChatPanel`'s `onActiveChange(id, shown)`), and the account page's New chat
asks the panel for a new chat directly, since the URL is already `/chat`
(Epo's report 2026-10-29).

Stop is a request, not a dropped connection (Epo 2026-10-21): the button calls
`POST /api/conversations/{id}/messages/{messageId}/stop` (`useStopChatTurn`)
and only then stops reading the stream (`turnStopper` in `useChatStream.ts`),
so the turn shows "Stopped" and history already lists it aborted. Pressed
before the `start` frame names the turn, the request goes once it does. A
stop request the server refuses shows the default mutation toast and the
stream keeps running, for another press; one that cannot reach the server
(a network error, no HTTP status) toasts too but stops reading anyway, since
the server finishes the turn regardless. Closing the tab or losing the network does not
stop a turn: the server finishes and saves it, and reopening the conversation
shows it once it ends. The one events stream
(`useEventStream`, mounted by `AppShell`) updates cached connection status,
reconnects with backoff, and raises the status banner while a connection
attempt fails; the server's bounded stream lifetime ends cleanly and
reconnects without the banner. An ingest `pending` or
`processing` event updates the file row in place; a `failed` event updates
the affected file state and triggers a refetch. A file that finished without
retrieval chunks (`indexed: false`, including ingest failure and
`parseMode=none` store-only uploads) still renders its viewer. Only a failed
file gets a strip (`[data-testid="file-not-indexed"]`, an alert) under the
header instead of a full-page error; a ready file without an index shows none
(Epo 2026-12-10). The transfer panel still says why a ready file is not
indexed.

A legacy Office file (`.doc`, `.xls`, `.ppt`) is converted before it is
parsed, and the conversion is read from the file's name
(`legacyOfficeTarget`,
[office-files.md](office-files.md#legacy-office-files)). While a file still
named that way is `pending` or `processing`, the open file's body is the
loader with "Converting to a new Office format…" (`files_converting`,
`FileViewerContent`), and the pending or processing banner over the viewer
stays off for it (`CenterContent`). When it is `failed`, its conversion
failed: the strip reads `files_convert_failed` ("This file could not be
converted to a new Office format. If it is password-protected or damaged,
save it as .docx, .xlsx or .pptx and upload it again.") in place of
`files_not_indexed_failed` (`failedNotIndexedMessage`). One that is `ready`
under a legacy name (stored and never converted) reads as any file without
an index. A failed or ready one has the download-only body, which offers the
conversion to whoever may reprocess the file and is the plain cannot-preview
screen for everyone else.

File and material banners share `FileBanner`: a flat full-width strip with no
leading icon and `text-fg` on a grey (info, ingest progress, a text source's
newer version, maintenance pause) or red-tint (error) background, `role="status"` or
`role="alert"` respectively. Its close button hides it until the message
changes or the page remounts it. Actions are small ghost underlined buttons on a
new line, aligned right. The save banner uses its one-row form (`inline`): the
message scrolls sideways without a visible scrollbar (`scroll-fade-x`, the
note toolbar's scroller and `useHorizontalWheelScroll`), and its action takes
the close button's place, so every save banner state has the same 40px
height. The maintenance pause strip (and a text source's newer-version strip;
Office swaps instead) uses the same one-row form, with Reload in the close
button's place. The center pane shows one strip
at a time: `CenterContent` wraps each open item in a `BannerStack`, and only
the newest strip mounted inside it shows (a strip whose message changes counts
as new); closing or unmounting it reveals the one before. An Office or text source opened in edit mode while the
maintenance pause refuses the session falls back to view mode in the same frame
and shows the pause as a grey strip. Office recovery and pause strips render
directly under the file header, above the page-count row. The PDF annotation
write error renders under the PDF toolbar, outside the scrolling pages, through
a portal target like the annotation toolbar's, the same toolbar-then-scroller
layout the note editor uses.

A signed-in tab holds `GET /api/stream` open for its whole life, with
`?workspace=` set on the workspace page. It carries three named SSE events:
`notification` (read and removed events patch the notification caches; a
created event refetches the list and the unread count, because the list joins
each row's workspace and member for its icon; a `chat_turn` event patches a
conversation's running mark in every cached conversation list,
[agentic-retrieval.md](../agentic-retrieval.md#following-a-running-turn)), `ingest` (patched into
the file caches) and `tree` (`{kind: files | materials}`, which invalidates
that workspace list plus the topics list after a 300 ms trailing debounce
per kind, so one ingest's several writes cost one refetch; a hidden tab only
marks them stale and reads them on focus). The server raises it for every
list-visible write, hiding an item from members or showing it again included,
and for a canvas's (made, renamed, shared or taken back, trashed, deleted) as
`materials` (migration 0189), so `materials` also invalidates the workspace's
canvas list (`[...qk.canvases, wsId]`). Neither Redis Pub/Sub nor Postgres
NOTIFY replays missed events, so every successful connection refetches the
active notification list, unread count, billing, To do and standalone files,
the workspace's file, material and topic lists, and the conversation lists
(`reconcile`), the page's own reads included, once the stream is open (the
server subscribes before it answers). A change made while the stream connected
shows only through this read: on UAT a card saved as the page came back from
Stripe published its event before the stream subscribed, after the page had
read billing (Epo 2026-11-28, Q918, undoing Q917's skip of lists that answered
while the stream connected). A read still in flight is sent again, as it may
predate the subscription, and one call covers every key, so the unread count
(also under the notifications' key) is read once. TanStack resends only a read
of data a query already holds; a first read still out is joined, and its answer
clears any invalidation, so `readAgainOnLanding` reads it once more when it
lands, for the connect and for a `billing` event alike (UAT 2026-12-04: with
Clerk starting with the page, billing's first read left 26 ms before Stripe's
webhook saved the card, and the card never showed). A connection that succeeds after a failed attempt (a redeploy, a
dropped network) also refetches every active query in error, so the error
states above recover without Retry. There is no polling while disconnected; the workspace lists keep only
`refetchOnWindowFocus`. A list read carries the client-only `ingestPct` over
for rows still ingesting, and one that finds a ready or failed file
invalidates its cached detail if that detail still says pending or
processing, which repairs an open viewer after a missed terminal event.

A member's access to the open workspace changing reads it again (Epo
2026-11-20, `recheckWorkspace` in `useEventStream`), on a
`workspace_member_removed` or `workspace_role_changed` notification naming it
and on a workspace stream refused at connect (404 or 403). Still readable
(another role, or removed from a public or redeemed link workspace): every
list under the workspace and its canvas list read again, so items hidden from
a viewer go. Refused (`isMissing`): `WorkspaceOpen` shows its unavailable
state (`WorkspaceError`), as it does for a missing read with the workspace
still cached, and a page the workspace worked on gets an error toast "You no
longer have access" (`editor_access_lost`, no body, id `access-lost` as the
item's, skipped while that one shows or waits its turn behind another error),
once per open. Worked means a read of the workspace answered a fetch (not a
cache write) since the page opened it, or in the 10 s before (a hover's
preload, `freshAnswer`, whatever the read's stale time), or the stream
connected with it; a row cached from the persisted store or an earlier visit
does not count, so opening a workspace the person was removed from while away says only
that it is unavailable, whichever read lands first. A refused
workspace stream is no fault: no backoff, and the stream
reconnects without `?workspace=`, so notifications keep arriving until the
person leaves the page.

## Chat tool results

A tool block ends with an `outcome` (`succeeded`, `refused`, `failed`) and,
for mutations, `effects` with the touched resource. Failures carry a stable
error code that `toolErrorMessage` localizes; an unknown code falls back to the
generic tool failure copy. `invalidateForEffects` refreshes the affected
queries (files, materials, trash) when a receipt lands. A refused Undo or
Redo (a 4xx: `undo_unavailable`, `invalid_input`, `quota_rejected`) shows an
error toast with its localized message and hides that button for the
session; no text is added under the receipt. Only `undo_unavailable` (a bad
signature, another lineage, past its day, nothing left to revert) also drops
the step's stored payload; other refusals keep it, so after a reload the
button can work once the account is back under quota (review r1 L7,
`undoGone`). Offline, Undo shows the offline toast and sends nothing (nothing
queues). A refusal for a moment (`office_editing_paused`,
`unavailable_target`) and an unknown outcome (no answer, a 5xx) show the
toast and keep the button: the server answers a retry with the step's
receipt when the first request landed (`undoRefused` in
`src/features/workspace/chat/trace.ts`). A second click while a request is
out sends nothing. The stored payloads are the signed-in account's alone: a
sign-out or another account deletes them (review r1 M1, see [agentic
retrieval](../agentic-retrieval.md)).

In account chat (`/chat`), a cited or created item is read fresh on click and
opened where it lives now: in its workspace, or on its own page when it has no
workspace or the read answers 404 (gone or out of reach). Any other failure,
offline included, shows the error toast and the chat stays (review r1 F1,
`openItem` in `src/routes/AccountChat.tsx`). A `/chat/<id>` link whose thread
answers missing shows the not-found title and body in the empty thread instead
of a new chat's prompt (review r1 F2).

## Development scenario panel

Run Vite with MSW enabled. Each **User scenarios** button prepares dedicated
fixtures, opens the real application page or product dialog, performs the edit
or submission, and injects its failure through MSW or the collaboration mock.
There is no Apply step. The panel reports a setup failure if a required control
or response cannot be reached. It does not render a replacement error component.

**Run again** starts the journey afresh. **Reset** closes its editor, clears its
fixture drafts and temporary faults, and returns to Workspaces. Temporary faults
are retired after the application renders their result, so the next explicit
Save or Retry can succeed. Permanent permission/account states survive reload
until Reset. Pending imports keep polling in the transfer panel until Reset stops them;
under MSW the import polling budget is 12 seconds, after which the row reads
"Still importing". "Upload parsing fails" and "Upload stored without index"
upload the dialog preview's file and let the mock worker finish it as failed or
unindexed, so the panel reaches those rows through the real flow; mock ingest
progress always ends by reading the outcome from the mock server.
Reload remembers the selected button but does not replay actions.
**New account: every list empty**, first in the panel under Empty states,
answers every list a new account sees (workspaces, files, materials, attempts,
Learning and question bank progress, reviews, notifications, tasks, calendar,
trash, tags, search) with an empty result, and stays on across pages
and reloads until Reset, so each page's empty state can be checked directly.
Explicit source fixtures retain their checkpoint identities and epochs in
session storage; their drafts use the real IndexedDB code in the separate
`capy-edit-drafts-msw-scenarios` database. Ordinary MSW source files continue
to skip durable drafts.

Actual onboarding, source import, workspace settings, task, and transfer dialogs
remain available. Artificial error-container and toast galleries have been
removed. File/material buttons open the normal workspace header and viewer;
Page not found navigates to an unmatched application URL. Auth uses the local
MSW shim and does not send entered credentials or photos to Clerk.

Storage status journeys set the account and workspace responses the server
would send (`/me`, material `storageFull`,
workspace, material, quiz and flashcard `canEdit` / `canEditContent`,
workspace `canClone`) and open the
dashboard, the own workspace, a shared workspace as a member, `/workspaces`
for the frozen create controls, or the invitation page. Frozen scenarios answer
every write the server refuses with `account_over_quota` (`frozenWrites` in
`src/mocks/scenarios.ts`: everything but reads, whole-item deletes, narrowing,
transfer, chat, quiz attempts, notifications, billing, account settings and the
question bank; a member of a frozen owner only on that owner's content).
Full and grace scenarios answer content writes (comments, PDF marks, quiz and
card content) and creation (materials, uploads, imports, editor assets,
generation, embedded and standalone items, and the viewer's own clones) with
`storage_quota_exceeded` only where the full account pays (the viewer's own
workspaces and standalone items in the own-account scenarios), with the
numbers only for the viewer's own account, and leave organizing and study
progress open (`viewOnlyContent` in the same file). The two
"frozen while editing" journeys and the "storage full while editing" journey
type into an open note or text source (the source journey saves one edit
first), switch the account to frozen or full and then send the collaboration
service's `room-read-only` message, whose refused edit never reaches the mock
room; the editor drops to view and discards the typed edit. Mock text saves do
not publish: the journeys read them from the mock room (`savedSourceState` in
`src/mocks/collaboration.ts`), while view mode shows the file's link.

The offline button only previews application status. Real network
loss requires Playwright browser offline emulation; the collaboration mock
follows it (its providers leave the room while the browser is offline), and
`setCollaborationReachable(false)` in `src/mocks/collaboration.ts` keeps the
service unreachable across a reload, so a reopened editor waits for it.
`moveMockMaterialRoom` moves a note's room to its next schema, as a discard
does, for the lineage journey; public summary failures
require the site worker tests. Feature-flagged pages keep their existing gates.
When the application suppresses an error or a parent guard handles it first,
the journey explains that behavior instead of inventing an inner error state.
See the [coverage audit](msw-scenarios-audit.md) for those limits.

## Stable test selectors

- Error surface: `[data-error-surface="page"]`,
  `[data-error-surface="panel"]` or `[data-error-surface="inline"]`, also
  carrying `role="alert"`.
- Offline status: `[data-connection-status="offline"]`.
- Non-disclosing shared-resource state:
  `[data-testid="private-or-unavailable"]`.
- Development panel: `[data-testid="mock-scenario-panel"]`.
- Failed source file banner: `[data-testid="file-not-indexed"]`.

Playwright tests should use `expectErrorSurface(page, variant, text?)` from
`e2e/helpers/errors.ts` instead of duplicating selector details.

## Collaborative source failures

Source editors expose connecting, reconnecting, saving, saved, offline,
unsaved, error and recovery states (a note's and an item's have no connecting
or reconnecting words, Epo 2026-11-04), shown in the header like the note editor's
(see [plate-editor.md](plate-editor.md#connection-lifetime-and-refusals)).
Saved requires an explicit durable checkpoint receipt. A failed save the
server retries keeps the mounted editor and its pending receipts, shows Not
saved and the save banner; the retry's receipt brings Saved back.

Leaving an Office or text file never asks in the app (Q465, Epo
2026-10-28): in-app navigation keeps every edit, since the drafts worker
finishes and the editor writes the document at unmount. The browser's own
leave prompt (`beforeunload`, in `useSourceSession`) shows on a tab close or
reload only while this device's draft storage is failing (the recorder's
`onStorage`) and the room has not acknowledged a local edit
(`leaveLoses`); the few milliseconds a draft write takes are not guarded.
Plate notes, flashcard sets and quizzes follow the same rule (Q561, Epo
2026-10-29): the note editor (`NoteEditorCore`) and an item room
(`ItemRoom`) arm the listener while the recorder reports storage failing
and ask, when the tab goes, only if one of this tab's own edits has no
receipt yet (the recorder's count; a collaborator's never counts); a room
that ended or unmounted asks nothing more. A note open as its saved copy
before the room joins (Q229) asks while the copy recorder's last write was
refused and no later one landed (Q568, `recordCopy`'s `onUnstored`); the
bind or any other stop of the copy ends that.

The save banner (`SaveBanner`, `src/components/banners/SaveBanner.tsx`) is one
strip under the file or note header with one state at a time:
`delayed` ("Saving is delayed. Your recent changes aren't saved yet."); the
offline states (grey `offline`: "Can't connect to Capy. Your edits are saved
on this device and will sync when you reconnect."; red `offline-unstored`: "Your edits can't be saved on this device.
Keep this tab open until you reconnect."; grey `offline-limit`: "You've
reached the offline edit limit for this file. Reconnect to keep editing.",
see [plate-editor.md](plate-editor.md#offline-editing-and-drafts)); and the
recovery states `refused`, `changed` and `expired` (below), and a note's
`review` strip. Offline takes over from
`delayed` while the room cannot be reached, and recovery from both. `delayed` shows on a server-reported failure with unsaved
work (`source-checkpoint-failed` recoverable, `checkpoint-failed`), and also
when the client's oldest checkpoint request stays unanswered past a threshold,
without waiting for the server's 60 to 120 s timeouts: `SOURCE_SAVE_DELAY_MS`
(45 s; a source room stores at most 30 s after a change) and
`NOTE_SAVE_DELAY_MS` (25 s; a note room at most 10 s), counted in connected
time only (`SaveDelayClock` in `src/features/notes/saveDelay.ts`); an item room
(`ItemRoom`) keeps the note's clock and says `delayed` in its snapshot, which a
canvas shows over its board. An edit is
counted from the request that carries it, sent 1 s after typing stops. Any
receipt clears the banner, since saving works again; it comes back only if
the oldest request still unanswered crosses the threshold. Closing it hides it for that
episode only; the next failure shows it again. A connection still lost after
30 s puts an editor that synced once into offline mode; before the first sync
it shows only the header's red status (a note shows the `unreachable` strip with
Retry over what it painted, and so does a canvas, over its board or its loader;
"Waiting for connection" is for a browser offline with nothing to show). A
join refused `collaboration-busy` (collab's memory share is full,
todo-collab-memory.md) is no failure: the header says "Server busy" at once,
neutral, its tooltip "Your edits are kept on this device and sync when the
server has room", with no strip and no Retry, while the join retries on its
backoff; a note edits on its saved copy meanwhile, a writer's quiz or set on
its device copy or stored state, and one synced before goes into offline mode
under the busy status, its offline strip showing (Epo 2026-12-11). A socket
that drops after a busy refusal is a lost connection: past the 30 s the
status reads offline, not "Server busy".

A source save that fails slowly (an Office engine timeout or a dead worker, a
checkpoint that moved again after the reload and merge, a network error or a
5xx, or a 401 from the gateway's internal source routes, which means the
collaboration service's own secret was rejected and is reported on every
failure with the `service_secret_rejected` stage) keeps the room editable: the server retries it with per-room backoff
(5 s, doubling to 60 s; the room's live saves wait out the same backoff), the
editor shows the `delayed` banner and its drafts stay. After
`SLOW_SAVE_LIMIT_MS` (5 minutes) of failed saves without one success, whatever
the cause (a slow failure, a save held back by the backoff, or pending content
waiting for a client's sync, which is never refused by itself), the room takes
the refused-save path below. A save refused for good
(an engine refusal or trap, a rebuild check, the byte limit or 413, invalid
input (422 `invalid_checkpoint`), an editing epoch that ended
(`epoch_changed`, whether the gateway refuses the checkpoint or the session a
retry reloads names a newer epoch; it is never retried and never counts as lost
access)) discards the room at once, and it reopens at the last good save. Each
editor with unsaved edits keeps its drafts, marked refused, and enters
recovery. Refused drafts are never merged back on open (they would replay the
refused state). An editor with nothing unsaved just reloads. A save
refused because access was lost or the file is gone (403/404 for the file,
not for the account itself; `lostAccess` on the failure message) clears the
drafts and reloads to the
file-missing or no-access panel, with no download: the user may no longer see
that content. A storage or frozen refusal at save drops every writer to view
under the read-only strip. A refused read (any 4xx but 408 and 429) replaces the
page with "This item is unavailable", which never says blocked rather than gone.
A room's refusal alone keeps the page (Epo 2026-11-05): a reader's as it was, an
editor's mounted and read-only under the grey "You no longer have access" strip
with no save status, and the page asks for its read, which may refuse, after a
4403 close too (Epo 2026-11-20, narrowing Q644; see
[authorization](../authorization-permissions-lifecycles.md)). A read refusing
access (403 or 404, `isAccessRefused`) after the item worked on the page, a
room of it synced or the page's read answered a fetch showing it live there or
in the 10 s before (kicked: removed, the item hidden from members, a canvas unshared;
the room's refusal, or a list dropping the item, may ask for that read first,
an open file's header reading it again once its workspace's files list drops
it), adds an error toast "You no longer have
access" with no body, once per item (toast id `access-lost`, shared with the
workspace's), and reads the lists showing the item again (Epo 2026-11-20,
`useAccessLostNotice` in `accessLostNotice.ts`); a hidden item's or a canvas's
tree event refetches only the open workspace's lists, and a member removed
from the workspace sees it unavailable instead (events stream above; see
[plate-editor.md](plate-editor.md)). Drafts are written as
each local edit happens, by a dedicated drafts worker, with the whole document
once per offline episode and at unmount (see
[plate-editor.md](plate-editor.md#offline-editing-and-drafts)). Draft storage
failures (private mode, a full disk, a missing draft base) never block
editing. Error
strips carry localized copy only. An epoch
change swaps a fully acknowledged editor to the new epoch with no strip
(notes and Office, the room swap of
[plate-editor.md](plate-editor.md#room-swap) and
[office-files.md](office-files.md#room-swap)); unacknowledged edits instead
enter recovery, as do drafts of another version found on open.

Every recovery path shows a recovery banner: a save refused for good the
`refused` one ("Couldn't save these changes. Download a copy or discard
them."), and edits from another
lineage (a newer version over unsaved edits, a draft from another version, a
note room that moved on) the `changed` one ("This file changed before your
edits synced. Download a copy or discard them."). Unsent
edits whose group was last edited over 7 days ago (Epo 2026-10-24) open an
Office or text file once under the `expired` one ("These edits are over 7
days old and can't sync. Download a copy or discard them.", Epo 2026-11-23,
as are the other two): their rows
are deleted as they open (reported as `draft_unrestorable` / `expired`) and no
draft sweep sends them. A quiz, a set or a diagram opens as usual instead, under
a toast with Download ("Some old edits can't sync. Download them now or they'll
be discarded.", Epo 2026-11-04, D14) that stays until dismissed: a diagram's source,
a set's cards as tab-separated lines or a quiz's questions as JSON
(`expiredDrafts.ts`). Its rows go when it closes, so a tab closed first shows it
again at the next open. Notes have no recovery renderer (Epo 2026-10-24, Q251): their refused, other-lineage
and expired edits, and blocks of a saved copy someone else changed
meanwhile (Q229), open the live note with the merge view under the `review`
strip ("Some of your edits couldn't sync into this note.", Review and
Discard, not closeable, after every other strip; see
[plate-editor.md](plate-editor.md#the-merge-view)). The
unsaved content stays on screen read-only and selectable; a page refresh
reopens the same view, except an expired one. A recovery banner has no close
button: its Discard (`ghost-hover`) and Download (`dark`) take the close
button's place (Epo 2026-11-23, in place of Reload). Download saves what shows
through the page's own download (an Office or text file's `downloadDraft`, an
item's file of its documents as drawn, `downloadRecovery`) and deletes
nothing; a page with none shows Discard alone. Discard is the only way out. It
clears the drafts on display (matching exact rows, so another tab's newer
write stays) and reopens the last saved version, after any other retained
draft group. A text source shows the content in a read-only
textarea. Office recovery sends `set-capabilities` with `selectable`, so the
runtime hands the engine `readOnly` instead of making the editor inert: DOCX
text, XLSX cells and PPTX slide text can be selected and copied. File ›
Download in the Office menus still exports what the editor shows.
Failed processing does not invalidate saved edits,
and credits are required for processing rather than persistence.

Chat `pending_sources` events show when edited source evidence is awaiting
processing. If exact pending evidence exceeds the request budget, the message
warns that source information may be outdated and offers Process file changes.
Generation reads indexed text only, so it has no pending-evidence failure; a
`context_too_large` is an ordinary failure. The action toasts that processing started,
or that it could not start with the reason (`useProcessFileChanges`).
Processing shows no progress anywhere else; the workspace settings Indexing
tab lists every file with unprocessed edits as waiting, queued, processing
(a spinner) or failed (an alert icon), polling the stats every 3 s while any
file or note is queued or processing. The owner processes a waiting or failed file, or all
of them, and cancels a queued one; a file whose processing started refuses
with `processing_started`. Editors see the same rows and status as the owner
(state, "Edited …", error id) without any action, and the Auto process edits
switch disabled, since only the owner may change it (Epo 2026-10-21). Workspace
notes whose index is behind their content are listed in the same rows with
the note icon and title (Epo 2026-10-21), since a note can wait up to 10
minutes to index; a note row reads like a file row, with no auto-processing
hint (Epo 2026-10-21). A failed note is one parked after its failed jobs,
shown like a failed file. A failed row shows its error id and never the
job's own error text: the stats payload's `errorId`, sent on failed rows only,
is `source_documents.refresh_trace_id` or `materials.index_trace_id`
(migration 0105). Triggers keep it with its failure: when `refresh_error` or
`index_error` is set they take the trace id of the failed job's last
`ingest_job_attempts` row (the ingest worker's per-claim trace, which tags its
logs and Sentry events), and clearing the error clears the id. An export
failure the gateway records for the collaboration service
(`FailSourceRefresh`, and `ClaimSourceRefresh` past two attempts) stores that
request's trace instead, since the export records no attempt, and the gateway
logs one `source refresh failed` warning under that trace with the file id,
job id and failure detail, so the id is found in the gateway logs. A refusal
before any job (the scheduler's 4xx when queuing) stores none and its row
shows no id. A file under Failed files carries its id as `errorId` on the
workspace file list (`GET /api/workspaces/{id}/files`), sent while the file is
failed and only to the owner and editors, who see the Indexing tab; other
file rows never carry it. It is `files.failure_trace_id`, which a trigger sets
when the status turns `failed`: the trace of the last unsuccessful ingest
attempt of a job for the file's revision (the one that failed it or left it
partial; never an earlier successful run's or another revision's), found
through the `jobs ((payload->>'fileId'))` index, and cleared when the status
moves on. An ingest failure's id tags the worker's logs and Sentry events; any
id also finds its row with `WHERE refresh_trace_id=…` / `index_trace_id=…` /
`failure_trace_id=…`, which keeps the error text where one is stored. The owner's Process (Retry when
failed, and Process all) indexes the note at once, also with auto process
off; a `processing_started` answer (queued meanwhile by the scheduler or
another tab) counts as started, and `nothing_to_process` toasts that there
are no saved changes to process. A queued or processing note shows no action,
and there is no Cancel for a note. Notes past the list's cap (the owner's
files per workspace) show as one "Notes not shown" count line under the
list. The source coverage bar counts files only. Topic-level quizzes and
flashcard sets are not indexed and not listed; an embedded one's edits show
under its note.

A source file whose processing failed (`files.status='failed'`) is processed
again only by its owner: automatic processing never picks it, even with Auto
process edits on (the collaboration scheduler and `RequestSourceRefresh` skip
it unless the owner asked), unless it is partial: still `indexed`, with a part
(the descriptor or a page's VLM read) missing, which the next automatic
refresh of an edited source may fill. The file row's menu offers Retry
processing in the warning tint (`MenuItem.warning`), and the Indexing tab lists
every failed file under Failed files with the same action. For a file that is
not indexed (a legacy Office file apart, below) both open the upload dialog in
a retry mode (`AddSourceDialog`
`retryFile`): one fixed row read from the stored bytes through the file's
presigned link, so the fast-parse check and estimate run as for an upload, then
`POST /api/files/{id}/retry-processing` with the chosen parse mode. A failed
file that is still indexed retries in one click, with no dialog, no parse-mode
choice and no estimate (parts design Q8, `retryFailedFile`): it sends `fast`,
the route every indexed file was processed on (direct routes ignore the mode),
and a success toast follows; a refusal shows the default mutation error toast.
The file's Retry stays disabled, in both places and per file, until the file
leaves `failed`: each list has one retry mutation (`useRetryFileProcessing`,
keyed per workspace), its settle awaits the files refetch, and
`useRetryingFileIds` lists the files whose mutation is still pending, so a
second click never meets the queued job's 409. The server queues the file's processing again on its stored bytes, charged to
the owner like automatic reprocessing; `none` just stores it, a file that is
not failed (an unconverted legacy Office file apart, below) or already has a
parse, ingest or source refresh job answers 409, a
mode the format does not offer 400 (`RetryFileProcessing`). A partial file
keeps its index and re-runs only its missing parts in its own parse mode (see
[agentic-retrieval.md](../agentic-retrieval.md), "Parts").
A failed legacy Office file retries in one click too, with no dialog
(`retryFailedFile`): the mode is no choice for it. The server reruns the
upload's own pipeline, the conversion and then the file's stored parse mode,
whatever mode the request names (the click sends `fast`). The open file's
Convert button sends the same request, and for a legacy file the server
also takes it while the file is `ready` and unconverted
([office-files.md](office-files.md#legacy-office-files)). A hand-in's file
answers 409 `revision_conflict` and keeps its bytes; the refusal shows the
default mutation error toast. The queue itself never asks for a failed
conversion again, and bytes that hit the parser's hard timeout or an OOM kill
fail again on a retry.
If a published source changes while an answer or generation request gathers
evidence, `source_changed` asks the user to retry. The Go relay preserves both
codes for HTTP responses and chat events; neither starts an automatic retry.

## Cloud source pickers

Google Picker temporarily replaces the source chooser so the Radix focus trap and pointer lock cannot intercept it. The chooser returns on cancel/error or while selected files are inspected. Google multi-select and folder selection are enabled; folders are expanded by the gateway before the source details step. Import clicks check file grants separately from login connections: Google needs `drive.readonly` or `drive`, Microsoft needs `Files.Read`. Missing grants request consent through Clerk's `additionalScopes`; login/signup uses only baseline scopes. Consent returns to the current page, where the user can reopen the importer. Both provider buttons stay disabled while a picker is opening or active.

Picker startup failures and Google `error` callbacks produce a toast and a frontend Sentry event tagged `component=source-picker`, `provider`, and `stage`. Telemetry uses a fixed message rather than the provider payload, which can contain OAuth tokens and file names. Internal HTTP failures in Google's cross-origin iframe are only observable when Google forwards an error callback; they never reach gateway Sentry.

## Source transfers

Pressing Upload or Import in the Add file dialog hands the open tab's rows to
`startSourceTransfer` (`src/features/workspace/sourceTransfers.ts`) and closes
the dialog unless the other tab still has rows. The runner lives outside React,
so closing the dialog, navigating away or switching workspace does not cancel
anything. It sends every row even after one fails, in ingest-slot waves as
before, and keeps a zustand store of one entry per file (a picked folder expands
into one entry per imported file).

`SourceTransferPanel`, mounted at the root next to the toaster and painted below
it (and below dialogs), lists those entries: waiting, uploading (bar), importing
(sweeping bar, since import jobs report no percentage), then the file's own
status read from the files cache (queued, parsing with `ingestPct`, ready,
parsing failed, or "not searchable" for a ready file without an index, shown as
neutral information because it is usually a file the user chose not to parse).
Parsing failed reads "AI won't know about its contents" only for a file without
an index; a failed file that is still indexed keeps answering search (a partial
file, or a failed retry over its previous index) and reads "Error processing
file" (parts design Q1, `transferStatus`).
A legacy Office file that is `processing` under its uploaded name reads
"Converting to a new Office format…" on the whole line with no bar (the label
is too long to sit beside one), then parses under its new name like any
upload. A failed one is labelled "Error processing file"
(`files_processing_error`, the file tree's label, since nothing was parsed)
with the conversion message as its detail (`files_convert_failed`), and a
`ready` one still named as legacy reads "not searchable".
Each status label takes its icon's colour. The event streams patch a file's
status as it goes (the open workspace's, and the owner's notifications for a
standalone file). For everything else (another workspace, a missed event) one
poll asks after every file still ingesting in a single
`GET /api/files?scope=all&id=…` every 10 s (`ingestPoll.ts`, Epo 2026-12-01:
the request carries the ids, not one request per file), for the panel's rows,
the runner's wave gate and a Make a quiz wait's files alike. It asks nothing
from a hidden tab, unless an upload's next wave waits on a file, and asks at
once when the tab shows again; a file it finds ready, failed or gone ends its
wait, and a list holding a file that ended is read once. A Make a quiz wait
whose list read failed reads it again at the same 10 s pace. Closing the panel
clears its rows only; the transfers continue, and the `beforeunload` guard
follows the store's separate unsent count.

A source the server refused (upload error, provider rejection, failed import
job) stays in the panel as "Not added" with its reason, and is also named in
one error toast per submission: each failure adds its file name under its
reason to the same toast id instead of stacking toasts. A storage or frozen
refusal inside a workspace still goes to the workspace status toast through
`deferStorageRefusal`. Failed sources are not kept for resubmission; the user
adds them again. An import still running after the polling budget shows "Still
importing" and appears in the workspace when it finishes.

Selections the provider refuses before anything is sent (the inspection step)
show one toast that counts files per reason, since the picker returns only ids.

### Sentry ownership

React 19 root error callbacks report caught and uncaught render crashes. Custom
error boundaries continue to render their existing recovery UI without another
capture call. Sentry filters `ApiError` events, since backend responses and
stream failures are reported by their owning service. Mutation toasts do not
report them again.

Biology 101 also exposes file states through ordinary source rows: empty bytes,
a legacy file whose conversion failed (`mock-preview-legacy`, "Failed
conversion.doc") and one stored unconverted (`mock-preview-legacy-ready`,
"Not converted.ppt"; the mock's Retry processing converts either, which then
opens as a converted upload and no longer as a broken fixture), link and
PDF/CSV/audio/image errors, Office/text-session
errors, annotation-load failure, and pending/processing/failed/store-only ingest.
PDF document/page failures use `FileError`; retry reopens the PDF and requests
fresh links. Annotation tools mount only after a PDF loads. Their separate error
means saved private highlights/shapes could not load, not that the PDF failed.
The mock annotation API persists reads/writes locally.

Workspace invitations render in the auth main/Panel layout outside `AppShell`.
`AuthGate` handles client authentication and preserves the invitation return URL.
The ownership-transfer developer preview renders the shared confirmation alone.
Workspace statistics are a settings tab, reachable from owner/editor card menus.

Card thumbnails (`ThumbnailPanel`) have no error surface: a page image that
fails to load shows the kind icon once and is not retried until the list
brings a different URL. A diagram whose Mermaid source the card's light
reader cannot draw keeps the icon too.

File previews use `FileError` for Office, CSV/TSV, text/Markdown/JSON, image,
audio and PDF failures. Manual retry refreshes signed links and restarts only
the preview, even when the URL is unchanged. CSV/text retries retain their
`SourceTextView` session. An Office view reads its link through its open
(`sourceOpen.ts`): the link or its bytes failing shows its `FileError` with the
error id. Office retry is view-only and reloads the link, bytes and iframe.
The Office iframe reports errors to the host,
which owns error presentation; recoverable errors keep editors mounted. A
refusal is a `notice` message instead, and the editor shows nothing of its
own. The host shows each notice's message as a default toast from one table
(`officeNotices`): typing into a PPTX equation (`equation-text`) once per
frame, since it repeats on every key; an inserted image over the payer's plan
cap (`image-too-large`, worded with the cap the edit session loaded) or of a
type the browser cannot decode (`image-type`), which leaves the document as it
was, on every pick.
PDF annotation-load failures use `userToast` with Retry to refetch private marks
without reloading the PDF. The file viewer reports the request failure even
while PDF bytes are loading or the PDF cannot render. Repeated failures reuse one toast per file; recovery
or closing the viewer dismisses it. Office/text recovery and PDF annotation
write errors use `FileBanner`, with recovery actions passed as `actions`; save
states use `SaveBanner`. Statistics and
indexing tabs share an `ErrorState` panel with normalized copy and manual retry.

Non-toast error actions use `ErrorAction` from `Button.tsx`: ghost-hover with the
left Hugeicons refresh icon by default. Back, download and discard actions select
their own semantic icon. File errors no longer override button
radius or weight. User scenarios reaches these controls through application failures; the panel
does not mount standalone error-container previews.

`userToast` uses a compact inline layout with a dark filled action button
centred vertically, a small round close button on the top-left corner and 8px
gaps (6px on narrow screens).
Descriptions render only when present. Default, success, warning and error
backgrounds use 70% opacity; text and status icons remain opaque. Error entrance
motion, toast IDs, action callbacks and dismiss behavior are unchanged.

User scenarios → Workspace files and materials opens real Biology 101 file or
material URLs. Fixtures appear in the normal file tree and survive reloads;
seeded material failures include load, decode and diagram-render errors.

General error displays and warning banners default to `error` (`Alert02Icon`).
The icon map no longer includes `warning` or imports `AlertCircleIcon`; warning
toast/callout variants retain their colors and use the `error` glyph.
`FileError` and `FileEmpty` use `fileError` (`FileExclamationPointIcon`); file
banners carry no icon. `FileError` accepts an icon override: note edit-permission
failures use `securityWarning`, while user-info and collaboration-service
failures use `error`. Normalized network/offline and permission icons remain
specific to their causes.

### Public summary errors

The site Worker preserves the summary HTTP status and no-store/noindex headers,
and uses the summary HTML entry for 404 and load-failure pages. The server renders
`SummaryFailure`, which uses the shared `ErrorState` with `variant="page"`, into
the first HTML response. The client hydrates the same component and locale;
it never replaces a temporary error layout. Missing and private
workspaces reuse the standard “Page not found” title, description and Go back action,
centered in the full-width panel without the summary header; loading failures offer a manual retry.
If the asset entry itself fails, the Worker retains the self-contained HTML error.
The SPA's existing `RouteNotFoundComponent` remains the generic page-not-found UI.

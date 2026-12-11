# Browser request rates per page, 2026-12-01

How many `/api/*` requests the web app sends per page, to decide whether the
gateway's general per-user limit (`Authenticated` in
`server/internal/ratelimit/ratelimit.go`, 300 a minute) can come down. The
count is the frontend's, so this run drives the app in a browser against MSW,
not the gateway. Code at origin/main 698c9e99d.

## Short version

- **Browsing one page at a time stays under 70 a minute.** Each page loads
  with 4–21 requests and sends nothing while left open. A minute of normal use
  adds 0–20. The highest scripted minutes were 3 reloads of a workspace in 45 s
  (68), typing in a note with note AI on (61) and a fast user making 13
  moves in a minute (54). None of the scripted pages hit any candidate limit,
  60 included.
- **Some actions send far more than browsing does**, and they decide the
  answer:
  - **Uploading several files.** Each file polls the workspace's file list
    every 5 s until its ingest ends. With 20 files that is about 255 a minute,
    for as long as ingest takes.
  - **Select all, then Delete or Restore.** It takes one request per item, and
    every success refetches the list's loaded pages: 2.8–4.4 requests per item
    (measured). Even 300 stops a Files delete after about 80–125 items.
  - **A note with many images.** It sends one request per image when it
    opens.
  - **Grading by hand.** Each saved mark is 10 requests.
- **Candidates:**
  - **60 is not safe.** It refuses a 10-file upload, an 80-image note,
    grading at one mark per 5 s, and a bulk action on 11–18 items.
  - **120 is not safe.** It refuses a 20-file upload (53–221 refusals), a
    150-image note, grading at one mark per 3 s, and a bulk action on about
    27–45 items.
  - **180 holds everything modelled here except bulk actions**, which it
    stops after about 45–76 items.
  - **300 stops only bulk actions** (above about 80 Files items).

  Lowering the limit below 180 needs frontend changes first (see the end).
- **After (same day):** the four fan-outs were cut to one request per user
  action and the limit lowered to 180. At 180 only a select-all over about
  324 items at production speed is still refused. See
  [After](#after-the-fan-outs-fixed-the-limit-at-180); the sections between
  describe the code before the fixes.

## Method

- **Build:** the production build with MSW in the page (`VITE_BENCH_MSW`,
  `bench/editor/scripts/vite.cap.config.ts`), served by `vite preview`. React's
  production mode, so StrictMode does not double any effect. The BetterOffice
  engines are not built in this worktree (the submodule is empty), so the
  Office view's engine is a stub. The late-merge WASM was copied from the
  `file-view-direct` worktree (gitignored build output, same pin).
- **Driver:** headless Chromium through Playwright, one browser and one fresh
  context per page, at 1440×900. Every request whose path starts with `/api/`
  is recorded with its time.
- **Phases per page:**
  1. Load until no `/api/` request has been in flight for 3.5 s.
  2. 60 s with no input.
  3. About 60 s of scripted use: scroll, open and close items, switch tabs,
     type for 30 s in a note, draw for 30 s on the canvas, send two chat
     messages.
- **The event stream is modelled.** Under MSW, `useEventStream` opens nothing
  (src/api/hooks.ts). The page script stands in for it. On every move into,
  out of or between workspaces it counts one `GET /api/stream` 250 ms later.
  It then runs the same `reconcile` the real stream runs on open, a refetch of
  the active lists it feeds, through the app's own QueryClient (found through
  a React DevTools hook). Those refetches are real requests in the counts.
- **What counts:** every request but share-page reads (their own bucket) and
  `/api/internal/` counts against the general bucket. Class buckets come on
  top, not instead (`middleware.go` `classBuckets`).
- **Refusals:** each timeline is scored with the gateway's GCRA
  (`ratelimit.go` `Allow`), with burst equal to the limit and a full bucket at
  the start. Over a minute, a limit L admits up to L at once plus L a minute
  after that.
- **Bursts the mock cannot show** (MSW finishes a mock ingest in about 2 s, and
  its lists are short) are timelines built from the code's intervals and the
  per-action counts measured here, scored the same way.

## Per page

Requests counted against the general bucket. Load includes the modelled
stream connect. Peak / 60 s is the largest count in any 60 s window of the
page's whole run, and Peak / 10 s the same over 10 s. The endpoints are the
ones the scripted use sent most.

| Page | Load | Next 60 s, no input | Use (length) | Peak / 60 s | Peak / 10 s | Main endpoints in use | Class buckets |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Workspace Files list `/workspaces/ws_bio?view=files` | 14 | 0 | 19 (54 s) | 19 | 14 | GET /files/{id} ×4, POST /files/{id}/open ×3, GET /files/{id}/links ×3 | - |
| Workspace chat `?view=chat`, two messages sent | 13 | 0 | 10 (60 s) | 13 | 13 | GET /workspaces/{id}/materials ×4, POST …/chat/stream ×2, GET …/conversations ×2 | ai 2 |
| Account chat `/chat` | 7 | 0 | 1 (18 s)¹ | 7 | 7 | GET /conversations/{id}/messages | - |
| Study `/workspaces/ws_bio/study/practice`, all tabs | 14 | 0 | 7 (54 s) | 14 | 14 | GET /item-banks/{id}/questions, …/tags, the Dashboard's reads | - |
| Learning, Overview `/learning`, all tabs | 8 | 0 | 5 (41 s) | 8 | 8 | GET /learning/history ×2, GET /item-banks/me/questions | - |
| To do `/todo` | 5 | 0 | 3 (45 s) | 5 | 5 | GET /todo/done, GET /todo, GET /me | - |
| Assignment as staff `?assignment=as_osmosis`, tabs and submissions | 18 | 0 | 19 (54 s) | 19 | 18 | GET /assignment-attempts/{id} ×6, POST …/collaboration-token ×4, GET /editor-assets/{id}/resolve ×3 | - |
| Assignment as staff, Grading, one mark saved | 21 | - | 11 (13 s) | 32 | 22 | POST /assignment-attempts/{id}/marks, then 9 refetches | - |
| Assignment as learner `ws_phys`, start the quiz | 13 | 0 | 19 (86 s) | 13 | 13 | POST /assignments/{id}/start, GET /assignment-attempts/{id} ×2, refetches | - |
| Question bank `/qb`, three topics | 6 | 0 | 10 (77 s) | 9 | 6 | GET /bank/questions ×4, each topic's summary, marks and questions | - |
| Question bank practice, 12 checks in a minute | 10 | 0 | 49 (61 s) | 49 | 13 | POST /bank/questions/{id}/check ×12, each followed by GET marks, progress, summary | ai 12 |
| Note in Plate, 30 s of typing | 17 | 0 | 12 (55 s) | 17 | 17 | typing sends nothing; opening a note: GET /materials/{id}, POST …/open, POST …/collaboration-token, GET …/discussions | - |
| Note with note AI on (from Settings), a word then 0.9 s, for 60 s | 6 | - | 68 (82 s) | 61 | 23 | POST /workspaces/{id}/ai/copilot ×35, POST …/collaboration-token ×7 | editor 35 |
| Canvas `/canvas`, 30 s of pen strokes | 12 | 0 | 0 (45 s) | 12 | 12 | drawing sends nothing (the board syncs over the collaboration socket) | - |
| PDF reader `?file=f_1`, scroll 15 pages, open another | 17 | 0 | 5 (48 s) | 17 | 17 | GET /files/{id}, POST …/open, GET …/links, GET …/annotations | - |
| Office view `?file=bio-office-docx`² | 16 | 0 | 4 (44 s) | 16 | 16 | GET /files/{id}, POST …/open, GET …/links | - |
| Files `/files`, scroll to the end, tab away and back | 7 | 0 | 15 (54 s) | 15 | 7 | GET /items ×13: 6 pages scrolled, then all 7 again on returning to the tab | - |
| Trash `/files?tab=trash`, restore one | 8 | 0 | 6 (37 s) | 8 | 8 | POST /trash/…/restore, then GET /trash for each of the 3 loaded pages | - |
| Settings `/settings`, every tab, Billing | 5 | 0 | 4 (46 s) | 5 | 5 | GET /notification-prefs, /models, /billing, /usage | - |
| Fast user: 13 moves in 60 s³ | 7 | - | 52 (60 s) | 54 | 19 | 5 stream connects; each workspace entry about 13 | - |
| Same workspace loaded 4 times in 45 s | 17 | - | 51 (45 s) | 68 | 32 | each load 16 plus its stream connect | - |
| Trash, Select all (99), Restore, at MSW's pace | 8 | - | 274 (122 s) | 176 | 36 | GET /trash ×175, POST …/restore ×99 | - |
| Files, Select all (243), Delete, at MSW's pace | 7 | - | 1,087 (288 s) | 361 | 66 | GET /items ×844, DELETE ×235 | - |

¹ The send box was not reached; chat sends are measured on the workspace chat.
² The Office engine is a stub in this build (see Method). The real view adds a
source session token and, after edits, thumbnail captures (thumbnail class,
60 an hour), neither frequent.
³ Workspaces → Biology → Study → Assignments → Workspaces → To do → Study →
Files → Agent → Workspaces → Calculus → Files → Workspaces → World History,
4.5 s apart. Five moves (two of them workspace entries) took 18 requests.

**A page left open costs nothing.** No page polls in a steady state. The
stream's keep-alive is server pings, and it reconnects every 30 minutes
(`eventStreamLifetime`).

**Coming back to the tab** refetches `/me` and To do (2 requests, measured).
After more than 5 minutes away a workspace page also refetches its file
list, materials and topics (5).

**What an action costs:**
- A cold workspace entry is 11–13 requests and a stream connect.
- Moving between account pages is 1–4.
- Leaving or re-entering a workspace reconnects the stream, which refetches
  To do and the unread count, plus the workspace's lists on re-entry (6
  measured).

## Peak per minute

| Kind of use | Peak in any 60 s |
| --- | --- |
| Browsing, one page | 5–19 |
| Chatting (two sends) | 13 |
| Fast navigation (13 moves) | 54 |
| Reloading a workspace 4 times in 45 s | 68 |
| Typing with note AI on (a pause after each word) | 61, of which 35 ghost text |
| Checking bank questions as fast as the AI guard allows (15 a minute) | about 60 (4 per check) |
| Bulk restore or delete at MSW's pace (1.1 s per request) | 176 and 361 |

The highest real peak from scripted, user-paced use is 68 a minute. Everything
above that comes from actions that fan out per item.

## Bursts the scripted pages do not reach

Built from the code at the pin and the per-action counts above. "Refuses" is
how many requests the GCRA would turn away. A bulk action stops at its first
429 instead (`useFileSelection.run`), so for those the second table gives how
far it gets.

| Burst | Peak / 60 s | Total | 60/min refuses | 120/min refuses | 180/min refuses | 300/min refuses |
| --- | --- | --- | --- | --- | --- | --- |
| Upload 10 files, ingest ends spread over 3 min | 139 | 291 | 55 | 0 | 0 | 0 |
| Upload 20 files, ingest over 3 min | 246 | 511 | 263 | 53 | 0 | 0 |
| Upload 20 files, ingest over 8 min | 255 | 1,147 | 630 | 221 | 0 | 0 |
| Open a note with 30 images | 46 | 46 | 0 | 0 | 0 | 0 |
| Open a note with 80 images | 96 | 96 | 34 | 0 | 0 | 0 |
| Open a note with 150 images (the gateway bench's heavy user) | 166 | 166 | 104 | 41 | 0 | 0 |
| AI marking for 5 min: report and attempt polls, staff browsing | 74 | 314 | 0 | 0 | 0 | 0 |
| Grading by hand, a mark every 10 s for 3 min | 76 | 196 | 0 | 0 | 0 | 0 |
| Grading by hand, a mark every 5 s | 131 | 376 | 136 | 0 | 0 | 0 |
| Grading by hand, a mark every 3 s | 206 | 616 | 374 | 132 | 0 | 0 |

| Select all, then | 60/min | 120/min | 180/min | 300/min |
| --- | --- | --- | --- | --- |
| Trash › Restore, 150 ms per item | stops after 18 items | 45 | 76 | 146 |
| Files › Delete, 150 ms per item | 11 | 27 | 45 | 82 |
| Files › Delete, 400 ms per item | 12 | 31 | 55 | 124 |

**Where these come from:**

- **Uploads** (`src/features/workspace/sourceTransfers.ts`
  `waitForFileTerminal`). After a file of a wave uploads, its own
  `setInterval` invalidates the workspace's file list every 5 s
  (`refetchType: 'all'`) until that file is ready or failed. Each
  invalidation cancels the refetch in flight and sends a new one, so every
  file's tick is a request: 12 a minute per file still ingesting.
  - A wave is up to 20 files (20 ingest leases, `MAX_FILES_PER_UPLOAD`).
  - The transfer panel polls each workspace with an ingesting file every 4 s
    (`SourceTransferPanel.tsx`).
  - Uploading itself is a ticket and a multipart request per file.
  - The poll is a plain `setInterval`, so it keeps going in a hidden tab
    (subject to the browser's timer throttling).
  - Standalone uploads poll each file's row the same way.
- **Image-heavy notes** (`MediaAssetView.tsx` `useResolvedAsset`,
  `resolvedAssetLinks.ts`). Each image node resolves its link with
  `GET /editor-assets/{id}/resolve` when it mounts. Slate's chunking still
  mounts every block. Links are shared only once resolved, so three views of
  one image sent three requests (measured on the staff paper).
- **Bulk actions** (`useFileSelection.run`). Items go one after another, and
  each success invalidates the trash or items list, which refetches every
  loaded page. Measured: 2.8 requests per item with 3 Trash pages loaded, 4.4
  per item with 7 Files pages loaded. It grows with how far the user has
  scrolled. At production latency the next item starts as soon as one
  answers, so the rate is the item latency's, not the 1.1 s mock's.
- **Grading** (`useMarkAssignmentAnswer`). Each saved mark refetches the
  attempt twice, the report twice, the assignment, its members, materials and
  To do (measured: 1 POST, 9 GETs).
- **AI marking** (`useAssignmentReport`, `useAssignmentAttempt`). Each polls
  every 3 s while marking runs. React Query pauses these polls in a hidden
  tab.

## Candidate limits

| Limit | Scripted pages | What it refuses |
| --- | --- | --- |
| 60 | none refused, but 3 runs reach 54–68 a minute | a 10-file upload, an 80-image note, grading at one mark per 5 s, bulk actions past 11–18 items; and a fast user with note AI on, or with a second tab, has no headroom |
| 120 | none | a 20-file upload once ingest runs past a minute or so (53–221), a 150-image note (41), grading at one mark per 3 s (132), bulk actions past 27–45 items |
| 180 | none | bulk actions past 45–76 items; nothing else modelled here |
| 300 (today) | none | bulk Files deletes past about 80–125 items, Trash restores past about 146 |

**The bucket is per user, across all tabs and devices** (`user:<id>`). A
second open tab costs little while idle. Anything active in it (an upload's
polls, a refocus, a reload) shares the same minute.

**A refusal is not retried.** Queries never retry a 429 (`shouldRetry`), the
base bucket never waits, and a bulk run stops at its first refusal with the
rest left selected. So a refused request is one the user sees fail, or a list
that stays stale until the next poll.

## What would let the limit come down

Each of these is a frontend change, not part of this run:

1. One ingest poll per workspace (or per wave) instead of one per file.
   This removes up to 240 a minute from a 20-file upload.
2. One list invalidation after a bulk run instead of one per item.
   This brings a bulk action to about one request per item.
3. Share an in-flight `editor-assets/{id}/resolve` between views, or batch
   the resolves for a note's images.
4. Trim the refetches after a saved mark: 9 now, with the report and the
   attempt each read twice.

With (1) and (2), 120 would still refuse the 150-image note and the fastest
hand grading. It would also stop a bulk action past about 170 items, since
one request per item at 150 ms is 400 a minute. With (3) and (4) as well,
only very large bulk actions would be refused.

## Caveats

- **Mock data is small.** Lists rarely page: a workspace has about 10 files,
  Learning's history fits one page, and Files has about 250 items (7 pages of 40). A
  heavy account pages more on scroll, on Select all and on every refetch of a
  loaded list, so the bulk and Files rows grow with it.
- **MSW answers every call after about 1.1 s.** Request counts per action do
  not depend on it, but sequential chains (bulk runs, dependent reads) run
  several times faster in production. That is why bulk actions are modelled
  at 150–400 ms per item. Scripted pauses (4–6 s between actions) are a fast
  user's, not a script's.
- **The event stream is modelled, not run.** Reconcile refetches only queries
  that are active and already hold data when it opens. Under MSW's latency
  fewer of them have data by then, so the stream's share may be slightly
  undercounted.
- **Hidden tabs:**
  - React Query's polls (assignment report and attempt, extraction, quiz
    waits) pause in a hidden tab.
  - The stream's tree events only mark lists stale there, so they cost
    nothing until the tab is shown.
  - The upload poll does not pause.
  - In this run the hide and show were simulated with `visibilitychange`
    (the scenario runs used a non-bubbling event that React Query did not
    hear; the refocus figures come from a separate run with the event
    fixed).
- **Not run:**
  - Shared pages (`/share/*`) are rendered by the site Worker, which this run
    has no way to serve. From the code:
    - Page and image reads take the share-page bucket (per visitor and
      token).
    - A quiz check (`POST /api/public/…/grade`) carries no session, so it
      takes the anonymous bucket by address. None touch `Authenticated`.
  - The learner's answering was not reached. Saves are debounced to one
    `PUT …/answers` per 2 s (`SAVE_AFTER_MS`), so at most 30 a minute.
- **No hosted environment was used.**

Scripts (Playwright harness, timeline model) were run from a scratch
directory for this first run. They are now kept in
`bench/gateway/scripts/browser-rates/`, and the per-page detail tables in
`2026-12-01-mac/` (see the After section).

## After: the fan-outs fixed, the limit at 180

Same method and harness (now in `bench/gateway/scripts/browser-rates/`), on
branch `claude/request-fanouts-86c1b7` over origin/main 3473e6a0d, with the
general limit lowered to 180 a minute (Epo 2026-12-01). The first run was at
698c9e99d. The per-page tables of both runs are in `2026-12-01-mac/`
(`pages-before.md`, `pages-after.md`). The pages, the mark and the bulk runs
used a build from before the branch's review round, whose fixes (hidden-tab
waves, study marked stale, the bulk run's end read, images looking ahead in
the note's scroll area, a failed quiz-wait read) send nothing more in those
scripts; the image note was measured on the final build. The Office engines
are still a stub (not built in this worktree).

### What changed

| Fan-out | Before | After |
| --- | --- | --- |
| Uploads | each ingesting file's own 5 s poll of its workspace's file list (`refetchType: 'all'`), the panel's 4 s poll per workspace, a Make a quiz wait's 4 s poll of its list, a standalone file's own 5 s poll; nothing paused in a hidden tab | one poll for every file still ingesting, `GET /api/files?scope=all&id=a,b,…` every 10 s (`ingestPoll.ts`, a new `id` filter of up to 100 ids on the existing route), which the panel, the runner's waves and a Make a quiz wait all watch through; the streams stay the source. It pauses in a hidden tab unless an upload's next wave waits on a file (see below). A Make a quiz wait whose list read failed reads it again every 10 s |
| Notes with many images | one `GET /editor-assets/{id}/resolve` per image node at mount; views of one image each asked until one answered | an image resolves as its block nears the note's scroll area (`useNearScreen` with that area as its root, as embeds join their rooms; a held link shows at once); views of one asset asking together share one request, dropped once all have left |
| Select all, then Delete or Restore | each item's success refetched every loaded page of the list (2.8–4.4 requests per item) | one request per item; each done item leaves the shown list at once, and what the items invalidated is read once after the run or at its first failure (`holdListRefetches`) |
| A saved mark | 1 POST, 9 GETs (the attempt twice, the report twice, the assignment, members, materials, To do) | 1 POST, 3 GETs (the report, the assignment, the members' progress); the attempt is the POST's answer, the rest of study is marked stale and read when next shown; To do and the class's assignment lists follow the server's `todo` stream event, which reached staff after every mark already (production adds those 2) |

One departure from the brief: the upload poll asks from a hidden tab while
more files of the same upload wait to go. Paused there, a large upload in a
background tab, in a workspace no stream covers, would stop between waves
until the tab was shown again. That costs one request per 10 s while it lasts.

### Per page

| Page | Before: use, peak / 60 s | After: use, peak / 60 s |
| --- | --- | --- |
| Workspace Files list | 19 (54 s), 19 | 21 (54 s), 21 |
| Workspace chat, two messages sent | 10 (60 s), 13 | 12 (60 s), 13 |
| Account chat | 1 (18 s), 7 | 3 (18 s), 7 |
| Study, all tabs | 7 (54 s), 14 | 8 (53 s), 14 |
| Learning, all tabs | 5 (41 s), 8 | 7 (41 s), 8 |
| To do | 3 (45 s), 5 | 3 (45 s), 5 |
| Assignment as staff, tabs and submissions | 19 (54 s), 19: `resolve` ×3 for one image | 19 (55 s), 19: `resolve` ×1 |
| Assignment as staff, Grading, one mark saved | 11 (13 s), 32 | 6 (13 s), 25: the mark is 1 POST and 3 reads; the other 2 are opening this answer and the next |
| Assignment as learner, start the quiz | 19 (86 s), 13 | 20 (90 s), 13 |
| Question bank, three topics | 10 (77 s), 9 | 12 (78 s), 9 |
| Question bank practice, 12 checks | 49 (61 s), 49 | 49 (61 s), 49 |
| Note in Plate, 30 s of typing | 12 (55 s), 17 | 14 (55 s), 17 |
| Note with note AI on | 68 (82 s), 61 | 66 (80 s), 60 |
| Canvas, 30 s of pen strokes | 0 (45 s), 12 | 2 (45 s), 12 |
| PDF reader | 5 (48 s), 17 | 7 (48 s), 17 |
| Office view | 4 (44 s), 16 | 6 (44 s), 16 |
| Files, scroll to the end, tab away and back | 15 (54 s), 15 | 17 (53 s), 17 |
| Trash, restore one | 6 (37 s), 8 | 8 (36 s), 8 |
| Settings, every tab | 4 (46 s), 5 | 6 (46 s), 6 |
| Fast user: 13 moves in 60 s | 52 (60 s), 54 | 52 (60 s), 57 |
| Same workspace loaded 4 times in 45 s | 51 (45 s), 68 | 49 (45 s), 65 |
| Trash, Select all (99), Restore, at MSW's pace | 274 (122 s), 176: GET /trash ×175 | 101 (122 s), 54: 99 restores, 1 page read while selecting, 1 read after |
| Files, Select all (243–244), Delete, at MSW's pace | 1,087 (288 s), 361: GET /items ×844 | 251 (290 s), 56: 244 deletes, 6 pages read while selecting, 1 read after |

Use grew by 1–2 requests on several pages: the scripts hide and show the tab
once, and this run's visibility event reached React Query (the first run's did
not, see Caveats), so the refocus's `GET /me` and `GET /todo` are now counted.
Nothing else in normal use moved, and no page polls in a steady state.

### The fan-outs measured

- **Select all, then act** (`bulk.mjs`, table above): one request per item,
  plus one read of the list after the run, which is short by then since each
  done item already left it.
- **A saved mark** (`approve.mjs`): `POST …/marks`, then
  `GET /assignments/{id}/report`, `GET /assignments/{id}` and
  `GET /workspaces/{id}/study/members` together, about 1 s later. The staff
  paper's one image is resolved once, not three times.
- **A note with 150 images** (`images.mjs`, a `VITE_LOAD_TEST_SEED` build
  that adds the note):

  | Wheeled to the end in | Resolves at open | While scrolling | Shown | Peak / 60 s with the page | 60/min refuses | 120/min | 180/min |
  | --- | --- | --- | --- | --- | --- | --- | --- |
  | 22 s (as fast as one screen per 250 ms goes) | 4 | 146 | 150 of 150 | 166 | 77 | 0 | 0 |
  | 39 s | 4 | 146 | 150 of 150 | 166 | 61 | 0 | 0 |

  Edit and view mode measured the same. Each image is resolved once. Before,
  all 150 went out at open (166 at once with the page, which 120 refused 41
  of). A drag of the scroll bar past part of the note resolves nothing it
  skipped, until the reader comes back to it.
- **Uploads** cannot be measured under MSW, which ends a mock ingest in about
  2 s, before the first 10 s poll; the bursts below model them from the code.
  `ingestPoll.test.ts` checks that every file still ingesting goes in one
  request.

### Bursts after the fixes

Built from the code on this branch the same way as above (`model.mjs`).

| Burst | Peak / 60 s | Total | 60/min refuses | 120/min refuses | 180/min refuses | 300/min refuses |
| --- | --- | --- | --- | --- | --- | --- |
| Upload 10 files, ingest 3 min | 43 | 65 | 0 | 0 | 0 | 0 |
| Upload 20 files, ingest 3 min | 65 | 95 | 0 | 0 | 0 | 0 |
| Upload 20 files, ingest 8 min | 63 | 123 | 0 | 0 | 0 | 0 |
| Note with 30 images, scrolled to the end in 30 s | 46 | 46 | 0 | 0 | 0 | 0 |
| Note with 80 images, scrolled to the end in 30 s | 96 | 96 | 4 | 0 | 0 | 0 |
| Note with 150 images, scrolled to the end in 30 s | 166 | 166 | 74 | 0 | 0 | 0 |
| Note with 150 images, scrolled to the end in 10 s | 166 | 166 | 94 | 21 | 0 | 0 |
| Trash restore, 100 items at 150 ms each | 123 | 123 | 43 | 0 | 0 | 0 |
| Files delete, 120 items at 150 ms each | 143 | 143 | 60 | 0 | 0 | 0 |
| Files delete, 240 items at 150 ms each | 263 | 263 | 162 | 60 | 0 | 0 |
| Files delete, 120 items at 400 ms each | 143 | 143 | 30 | 0 | 0 | 0 |
| Files delete, 240 items at 400 ms each | 154 | 263 | 102 | 0 | 0 | 0 |
| AI marking 5 min, report + attempt polls, browsing 20/min | 74 | 314 | 0 | 0 | 0 | 0 |
| Grading by hand, a mark every 10 s for 3 min | 52 | 124 | 0 | 0 | 0 | 0 |
| Grading by hand, a mark every 5 s for 3 min | 84 | 232 | 0 | 0 | 0 | 0 |
| Grading by hand, a mark every 3 s for 3 min | 128 | 376 | 133 | 0 | 0 | 0 |

### What 180 still refuses

- **A bulk action on a few hundred items at production speed.** One request
  per item at 150 ms each is 400 a minute; the bucket (180 at once, then 3 a
  second) runs dry after about 324 items. At 400 ms per item (150 a minute)
  it never does. A Trash restore of 99 or a Files delete of 243 items, the
  largest lists in the mock, pass.
- **When it is refused**, the run stops at that item: the items done are gone
  from the list, the list is read once, and the rest stay selected. The
  refusal (`429`, code `rate_limited`) has no copy of its own, so the toast
  is the generic "Something went wrong · Please retry or refresh the page…".
  Pressing the action again a minute later carries on with up to 180 more.
- **Nothing else measured or modelled here.** At 180 none of these is
  refused: uploads of 20 files, a 150-image note scrolled end to end as fast
  as a wheel goes, grading at one mark every 3 s, AI marking, fast navigation
  and repeated reloads.

### A batch route?

Not warranted now. With one request per item, only a select-all over a few
hundred items reaches 180, and the user can carry on by pressing again. A
batch route (trash, restore, purge for many ids) would add an endpoint with
partial-failure and per-item permission answers to save that. It becomes
worth it if MCP agents get bulk trash or restore tools, since an agent
working through a long list spends the same per-user bucket. Two small
things would help first: copy of its own for `rate_limited` ("Too many
requests, wait a minute"), and the run saying how many items are left.

### Left as they were

- **AI marking's 3 s polls** of the report and the open attempt. React Query
  already pauses them in a hidden tab, and 5 minutes of marking with staff
  browsing peaks at 74 a minute.
- **A single restore or delete** still refetches every loaded page of its
  list (Trash with 3 pages: 1 POST and 4 reads). That is one user action.

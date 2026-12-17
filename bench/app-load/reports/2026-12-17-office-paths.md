# Office startup on the Mac, 17 December 2026

**Recommendation.** Try delaying canvas prefetch until the first workbook
is visible. Keep the existing deck preload. Prototype an Office-first
read-only entry with a non-authoritative format hint for links Capy creates,
and wait for metadata on older links. Keep Clerk and the access checks.
The measured viewer is a browser experiment. No application change was
deployed.

## What the signed-link request waits for

Three cold opens of `large-gradebook.xlsx` in the normal app, each followed
by a second link request in that tab three seconds after viewer ready.
[Browser measurements](2026-12-17-mac-trace/office-paths.jsonl) and
[matched gateway durations](2026-12-17-mac-trace/gateway.jsonl) in ms.
The second request uses the same endpoint, file, Clerk session and a direct
authenticated fetch. Its timer excludes token acquisition.

| Run | Cold link | Settled link | Gateway cold / settled | Cold queue | Cold wait for first byte | Body | Response end to app mark | Overlapping requests cold / settled |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 1,148 | 362 | 6 / 3 | 1 | 1,147 | 0 | 8 | 260 / 0 |
| 2 | 1,258 | 384 | 2 / 4 | 1 | 1,257 | 1 | 1 | 205 / 0 |
| 3 | 1,191 | 449 | 4 / 4 | 0 | 1,188 | 3 | 0 | 73 / 0 |

The browser reused HTTP/3 connections for all six. On the Mac the median
startup penalty within pairs was **786 ms**. Almost all of the cold request
was waiting for the first byte. The server's access timer includes its
authentication, access checks and link handler. It cannot split those few
milliseconds further. Cold link requests began 159–812 ms after the
observed Clerk session, so advancing the authenticated read could also
help. The interval includes routing, token acquisition and scheduling.
The settled token call itself took at most 1 ms.

During the three cold requests, 50–58 ms of browser long tasks overlapped
the wait. Little time passed between receiving the response and the app
recording it on the Mac. The [previous UAT browser](2026-12-17-office-open.md)
showed a much longer delay there. The Mac measurements leave the proxy,
edge, tunnel and transport scheduling together. Overlap counts measure
requests active at any point in the interval, including cached resources.
They cannot assign a delay to an individual request.

## What a smaller entry point buys

Time to first content in milliseconds. Each cell is a median of three cold
opens. These are [controlled Mac comparisons](2026-12-17-mac-profile/office-paths.jsonl).
The [same requests in the gateway](2026-12-17-mac-profile/gateway.jsonl)
took 2–16 ms, median 4 ms. The gateway medians are small compared with
the end-to-end differences.

| Format | Full app | Full app with idle work delayed | Minimal viewer after metadata | Minimal viewer with format hint |
| --- | ---: | ---: | ---: | ---: |
| XLSX | 6,663 | 5,500 | 4,698 | **4,468** |
| DOCX | 6,395 | 6,066 | 5,704 | **4,468** |
| PPTX | 4,655 | 5,086 | 4,540 | **3,902** |

- **Full app** keeps the current signed-in SPA, workspace requests and
  normal Office prefetch behavior.
- **Delayed idle work** holds top-window `requestIdleCallback` work until
  the viewer reports its first content, then releases it. This includes
  work beyond asset prefetch. It won all three XLSX pairs, two of three
  DOCX pairs and zero PPTX pairs. A global idle delay would hurt decks
  in this sample.
- **After metadata** starts Clerk from the existing HTML, gets a session
  token, then starts the file row and signed link together. Once both
  requests complete and the file identity matches the fixture, it mounts
  the matching iframe and downloads the source concurrently. This is the
  closer model for the current opaque file ID. It won eight of nine pairs.
- **With a format hint** uses the known fixture type as soon as the body
  exists. Clerk and the frame boot concurrently. Both minimal versions
  keep the same gateway authorization and fetch file bytes only after
  confirming the file. The hint never authorizes access. This won all
  nine pairs against the full app.

The minimal viewers used the real sandboxed UAT Office frame in View mode.
They omitted the app shell, sidebar, collaboration, source cache, edit
capability negotiation, recovery UI and subsequent handoff to the SPA.
They demonstrate possible headroom. A shippable entry must handle errors,
account changes, permission changes and navigation, and preserve a live
viewer while bringing in the rest of Capy. A known format is a new input.
An untrusted or stale hint should at most preload public code. Use the
authorized file response to decide what actually opens.

### Where the changes helped

Medians in milliseconds from navigation. Frame start is its navigation
time origin. The last column is the median time per run between both
the engine and load message being ready and first content.

| Format | Entry | Link starts | Frame starts | Bytes ready | WASM ready | Load arrives | Remaining |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| XLSX | Full | 2,264 | 3,251 | 6,256 | 4,952 | 6,260 | 403 |
| XLSX | After metadata | 1,444 | 2,082 | 4,298 | 3,726 | 4,298 | 392 |
| XLSX | Hint | 1,379 | 471 | 4,066 | 1,450 | 4,067 | 392 |
| DOCX | Full | 2,112 | 3,120 | 4,096 | 4,935 | 4,161 | 1,425 |
| DOCX | After metadata | 1,488 | 1,902 | 2,910 | 4,200 | 2,911 | 1,379 |
| DOCX | Hint | 1,481 | 527 | 3,093 | 2,432 | 3,095 | 1,333 |
| PPTX | Full | 2,054 | 2,547 | 4,023 | 4,531 | 4,025 | 132 |
| PPTX | After metadata | 1,438 | 2,374 | 3,585 | 4,412 | 3,586 | 136 |
| PPTX | Hint | 1,473 | 425 | 3,501 | 2,056 | 3,502 | 400 |

Excel gained most of its time before the bytes were available. On Word
and PowerPoint the early frame worked on the engine before file delivery.
The hinted frame moved forward by more than two seconds in all formats.
The metadata-only path captured most of the Excel improvement.

### Competing downloads

Across nine cold opens per variant, the full app had a median of 21
top-level API resource entries before first content, the delayed app 19
and the minimal viewers two. Visible top-document resource transfer was
about 2.64 MB, 1.30 MB and 0.17 MB respectively. Median resources
overlapping the link dropped from 206 to 62 to one. These totals exclude
the frame's internal requests and can miss cross-origin or unfinished
downloads. Some shared JS is also named in the canvas manifest. An asset
name alone cannot tell us why it was requested. No separate PostHog
network transfer was identified by the probe before first content. The
data do not support changing analytics location to speed Office opens.

## Smaller changes inside the full app

In a [fresh Excel batch](2026-12-17-mac-focus/office-paths.jsonl) I held
only the 121 canvas prefetch links until workbook ready, then appended
them. The other arm changed only the link's fetch priority. The full app
and signed access checks ran in all three. [Gateway matches](2026-12-17-mac-focus/gateway.jsonl)
cover the same reads. This batch has its own full-app controls.

| Variant | First content, three runs in ms | Median first content | Median link duration | Visible top-document transfer |
| --- | --- | ---: | ---: | ---: |
| Full app | 7,244 / 6,205 / 7,900 | 7,244 | 494 | 2.63 MB |
| Canvas prefetch after ready | 5,362 / 5,326 / 6,340 | **5,362** | 386 | **1.57 MB** |
| Explicit high priority | 6,524 / 6,063 / 5,850 | 6,063 | 729 | 2.63 MB |

Delaying canvas won three of three pairs by 1,882, 879 and 1,560 ms.
The median paired saving was **1,560 ms**. Even measured from the link
request start, the median paired saving was 1,514 ms. The change moved
about 1.06 MB of visible transfer out of the opening window. It may
increase latency if the user switches directly to Canvas. Test that
transition before shipping.

The explicit priority arm also finished sooner in three pairs, but
Chromium already assigned High to the standard request and reported
High again with the option. The link itself was slower in two pairs.
I would not attribute the total change to priority. The variation in
that arm is a warning about interpreting three live pairs.

## Word layout and page reuse

The [viewer](../../../src/office-runtime/DocxViewer.tsx) first lays out
the visible pages, finishes the whole document, then [compresses pages in
idle slices](../../../src/office-runtime/docxPages.ts) of at most 8 ms.
Unmounting the frame can stop packing before it sends a record. The
[host](../../../src/features/files/useOfficeRuntime.ts) only stores pages
for verified bytes. The [cache](../../../src/lib/sourceCache.ts) checks
ownership and space. A successful reuse has both `kept-read` on the host
and `kept` in the frame.

- In the normal unthrottled trace, the first check 832 ms after ready had
  no saved pages. That reopen reused source bytes and ran layout again.
  The other two opens sent records 445 and 452 ms after ready. Both
  reopens hit the layout cache.
- In the controlled comparison, all three full-app DOCX checks still
  lacked a record around 0.8 s after ready. In the separate focused
  batch we explicitly waited for the stored record. Three records of
  about 5.38 MB arrived 519, 552 and 503 ms after ready. All three
  subsequent opens hit the cache and skipped the layout worker.
- The fixed delay is an unreliable test for this asynchronous work.
  Waiting for the record is a **benchmark technique**. A real user should
  be able to navigate away immediately. Some openings finished packing
  in less than 0.8 s, so the short delay alone cannot explain every miss.
- In the normal trace the source-only reopen painted at 1,683 ms and
  finished at 2,293 ms. The two confirmed hits painted and finished at
  roughly 1,717 and 1,875 ms. A hit removed the second layout and brought
  forward completion. This small sample shows no first-page advantage
  on this Mac. The two-CPU VM remains a separate rendering case.

## Local implementation and Word follow-up

The [file entry](../../../src/office-entry.ts) starts a sandboxed viewer
with the public format and mode while Capy boots. A link without a hint
waits for the file row. The authenticated route still reads the file and
decides which viewer and permissions apply. The [host](../../../src/features/files/OfficeFrame.tsx)
moves a matching frame into the file pane using `moveBefore`. A browser
without that operation mounts the viewer in the pane as before. Canvas
prefetch waits for the first paint or ready message. An explicit request
to open Canvas can proceed immediately. The deck preload stays in place.

The prototype timings above measure a different path. In this implementation
the app shell and viewer start together, and the app still has to mount
before it sends the document. Measure navigation to first content again
on the same files and network profile before attributing a speedup to it.

**Word recommendation.** Keep the existing completed-page cache. The
layout worker exits when it returns the last pages. At that point the
frame owns the only copy being packed. Closing it cancels the remaining
idle slices. The [cancellation test](../../../src/office-runtime/docxPages.test.ts)
isolates this case. The [reopen test](../../editor/scripts/startup.office.ts)
waits for a stored record and checks that the next viewer actually uses it.

If short visits become a measurable problem, first count how often people
leave between the last page and the cache write. Split that from exits
before layout finishes, failed hash checks and skipped writes under
storage pressure. Only the first group could benefit from finishing
compression after navigation. For same-tab navigation, prototype sending
completed page batches to the host and publishing one complete record
once the final pages and font data arrive. Discard partial batches on
account changes. Keep the existing hash, release, reading width and
storage checks. Compare peak memory, transfer cost and first-page time
before adopting it. This cannot finish work after the tab closes.

### Local verification

All eight [Chromium checks](../../editor/scripts/startup.office.ts) passed
against a production-mode build using MSW, the pinned BetterOffice engines
and two localhost origins. Each hinted format navigated its frame once and
received one document load. The standalone Word frame initialized while
the app script was held back. A stale hint, a 360 px browser without
`moveBefore`, and switching from a workbook to Canvas also passed.
The mocks have file editing disabled. A separate check of `mode=edit`
opened a view-only workbook as expected.

The long Word file hit both `kept-read` and `kept` on three consecutive
trials when the test waited for the cache index to list the pages. The
index is written after the payload and budget check. Checking only for a
cache key was unreliable. These checks cover behavior with mock sessions.
They provide no new UAT latency measurements.

## Reproducing the results

[Runner instructions](../README.md#office-startup-experiments). All scored
opens used Capy `0ed7a31ab`, BetterOffice `10e36a28f`, Chromium
151.0.7922.34, a 1400 × 900 viewport and the same private test fixtures.
Setup signed in before measurement. Each cold sample restored current
signed-in storage in a fresh context. An expired session and a new login
were outside the experiment. The times here measure the first DOCX
`painted` or XLSX/PPTX `ready` message. They do not measure Edit readiness
or the screen compositor.

- The [trace batch](2026-12-17-mac-trace/office-paths.jsonl) left the
  document unchanged. The [unthrottled pilot](2026-12-17-mac-entry/office-paths.jsonl)
  tested the minimal viewer with a slightly different frame size and is
  excluded from the comparison. Its [gateway timings](2026-12-17-mac-entry/gateway.jsonl)
  are included for reference.
- For the controlled and focused batches the Office frame measured
  970 × 805 in every sample. Chromium's network profile was set to
  80 ms latency, 12 Mbps download and 4 Mbps upload on the page target.
  It ran over the Mac's live connection to UAT. Neither the proxy nor
  every worker request is controlled by this setting. Traffic, server load
  and cache state beyond the browser can vary. Samples are small and order
  was rotated but incompletely counterbalanced.
- CDP paused the top document response for all comparison variants.
  The minimal prototypes removed the SPA module and modulepreload tags
  in memory inside the browser. No deployed files changed. Gateway
  matches use hashed request IDs. Each batch ran separately and moved
  its temporary workspace to Trash. A [setup-only run](2026-12-17-mac-profile/setup-only.jsonl)
  stopped on a logging error before measurement. Its workspace was
  trashed and the corrected batch ran from scratch.

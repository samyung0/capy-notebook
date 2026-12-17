# Opening Office files from the UAT host and the Mac

The UAT browser is useful for measuring the network path to Capy and storage.
Use the Mac for paired changes to the viewer. Keep both end-to-end numbers
separate because the UAT VM shares two CPUs with the app.

## Time to first content

Milliseconds from navigation or click. First clicks are single observations.
Switches are medians of three. Parentheses show the number of successful
cold and warm samples. The [Mac repeat](2026-12-17-mac-repeat/office-open.jsonl)
and [UAT repeat](2026-12-17-uat-repeat/office-open.jsonl) supply the clicks
and switches. The UAT deep links also include the completed opens on the
[first uncapped pass](2026-12-17-uat-direct/office-open.jsonl) and the
[standalone pass](2026-12-17-uat-links/office-open.jsonl).

| Browser | File | Cold deep link | Warm deep link | First click | Switch back |
| --- | --- | ---: | ---: | ---: | ---: |
| UAT | XLSX | 6,231 (3) | 2,926 (3) | 2,663 | 2,048 |
| Mac | XLSX | 5,167 (3) | 1,351 (2) | 2,477 | 770 |
| UAT | DOCX | 11,048 (4) | 7,753 (4) | 6,331 | 5,765 |
| Mac | DOCX | 6,599 (3) | 1,672 (3) | 3,155 | 1,004 |
| UAT | PPTX | 5,402 (4) | 2,483 (4) | 1,455 | 1,431 |
| Mac | PPTX | 4,694 (2) | 1,080 (2) | 1,676 | 522 |

## Where the workbook time went

On a settled signed-in page, the browser requested a new link and fetched
the 1,362,647-byte gradebook with the browser cache disabled for the file.
These are the three deliveries on each repeat pass. The clock starts after
obtaining the token. Medians in ms are calculated
per column, so the components may not sum to the total.

| Browser | Link API | File to headers | Read body | Total | Three totals |
| --- | ---: | ---: | ---: | ---: | --- |
| UAT | 45 | 99 | 74 | **224** | 239, 224, 141 |
| Mac | 551 | 422 | 293 | **1,277** | 2,437, 1,112, 1,277 |

The cold deep link also runs Clerk, the SPA and the viewer. Below are the
three cold XLSX opens from each browser. The first column of times starts at
navigation. Each following column measures the next interval in milliseconds.
Frame boot and WASM overlap these intervals.

| Browser and run | To link request | Link request | End to app mark | Mark to storage GET | To first byte | Body | End to bytes in app | Bytes to ready | Total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| UAT 1 | 1,808 | 248 | 331 | 496 | 158 | 131 | 223 | 2,282 | 5,677 |
| UAT 2 | 1,793 | 243 | 463 | 426 | 157 | 317 | 156 | 2,676 | 6,231 |
| UAT 3 | 1,878 | 266 | 297 | 743 | 131 | 270 | 112 | 2,587 | 6,284 |
| Mac 1 | 1,789 | 1,420 | 3 | 3 | 707 | 841 | 3 | 401 | 5,167 |
| Mac 2 | 1,738 | 1,118 | 3 | 6 | 604 | 1,085 | 5 | 591 | 5,150 |
| Mac 3 | 2,279 | 1,143 | 14 | 6 | 744 | 1,394 | 3 | 396 | 5,979 |

On the first Mac run, the workbook was in memory at 4,766 ms. The signed
link took 1,420 ms and storage took 1,548 ms. The frame began navigating
at 3,463 ms, and its engine was ready at 4,223 ms. An earlier iframe alone
could not have removed the wait for data in that run.

## Cold milestones

Median times in milliseconds since navigation. The last column measures
the remaining time after both WASM and the frame's load message were ready,
calculated separately for each run. It includes any further waiting, parsing,
layout and drawing.

| Browser | File | Clerk starts | Session seen | Frame starts | Bytes in app | Load received | WASM ready | Remaining |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| UAT | XLSX | 206 | 1,311 | 3,154 | 3,555 | 3,742 | 3,913 | 2,161 |
| Mac | XLSX | 381 | 1,605 | 3,463 | 4,766 | 4,768 | 4,575 | 394 |
| UAT | DOCX | 191 | 1,358 | 3,104 | 3,272 | 3,584 | 5,332 | 5,775 |
| Mac | DOCX | 506 | 2,121 | 2,936 | 3,684 | 3,819 | 5,199 | 1,525 |
| UAT | PPTX | 193 | 1,294 | 3,400 | 3,552 | 3,873 | 4,020 | 1,423 |
| Mac | PPTX | 440 | 1,860 | 3,070 | 4,171 | 4,174 | 4,313 | 304 |

[Clerk already starts from the HTML head](../../../vite-clerk-script.ts)
when a session cookie is present. The session mark is a 10 ms poll and can
lag on a busy main thread. The app also [preconnects to the frame and storage](../../../vite.config.ts)
and requests the link alongside the file row. Opening the iframe is only
one of several ways to overlap work.

All completed warm opens and switches reused source bytes. No DOCX reopen
reported a decoded page cache hit during this short dwell. That matters on
the VM, where even switching back to the handbook took 5.77 s. The first
thing to profile there is the worker's layout and page reuse.

## What the Mac experiments changed

I alternated treatment order each round in fresh browser contexts against the
same deployment. Deltas are medians of **treatment minus its paired control**
in milliseconds. Negative values mean earlier. A faster engine matters only
when the frame is waiting for that engine.

| Browser-only change | File | Pairs | Session seen Δ | WASM ready Δ | First content Δ | Faster opens |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Early boot + matching assets | XLSX | 4 | +389 | −1,237 | −762 | 3/4 |
| Early boot + matching assets | DOCX | 4 | +186 | −897 | −534 | 3/4 |
| Early boot + matching assets | PPTX | 4 | +910 | −453 | +39 | 2/4 |
| Skip speculative deck assets | XLSX | 3 | +141 | −282 | +370 | 1/3 |
| Skip speculative deck assets | DOCX | 3 | +74 | −182 | −664 | 2/3 |
| DOCX engine after metadata | DOCX | 4 | +271 | +115 | +586 | 1/4 |

The [early-fetch experiment](2026-12-17-mac/office-open.jsonl) used a known
fixture format and a release-specific asset list. It started the frame boot
files and matching WASM (the deck list for PPTX) as the manifest appeared in
HTML. The normal Capy startup continued. A real deep link supplies an opaque
file ID, so deploying this would require a reliable format hint. The test
never used the hint to authorize file access.

The cleanest signal was DOCX. In all four controls the engine finished after
the load message. XLSX already had its engine by the time the load message
arrived in three of four controls. Its paired link request duration also
fell by 693 ms, so crediting the 762 ms gain to earlier WASM would be risky.
The DOCX treatment still lost one pair by 2,176 ms. The PPTX treatment
delayed the observed Clerk session in every pair.

The [second experiment](2026-12-17-mac-selective/office-open.jsonl) left the
frame boot intact and emptied the PPTX prefetch list for deep links to the
other two formats in a mixed workspace. The page requested PPTX WASM in all
six controls and none of the six treatments. The fourth round timed out
before a complete pair. No test here measured the cost to the next deck open
after suppressing its prefetch.

The [DOCX-only experiment](2026-12-17-mac-row/office-open.jsonl) started
a single engine fetch on completion of the file metadata response. The
test knew the fixture was DOCX. It used Resource Timing as an approximation
of the app's callback. The engine's own WASM start-to-end interval fell
in every pair, by a paired median of 744 ms. The file metadata itself
arrived 691 ms later in the median pair, before the treatment ran. From
metadata to first pages the paired median improved by 206 ms, with one
1,316 ms regression. These timings cannot establish a full-open gain.

## What to change next

Keep the current loading policy for now. For Word, test this one fetch
again with a fixed network profile, record the worker's actual transferred
bytes and time the gap between metadata and first pages. Verify that the
extra request does not delay the frame's own scripts. For Excel, measure
why the authenticated link takes much longer during startup than in a
settled tab. Record gateway duration alongside browser request and
callback times before changing the link API or the auth flow. Keep the
existing access checks in both tests.

## How to read the timings

- [Runner and commands](../README.md#office-open). Both browsers used
  headless Chromium 151.0.7922.34 at 1400 × 900, Capy `0ed7a31ab` and
  BetterOffice `10e36a28f`. The UAT browser ran on the two-vCPU application
  VM with reduced CPU shares and a 1,250 MiB memory limit. Its traffic went
  to the normal public UAT URLs. SSH carried setup and results. The Mac
  used its usual connection with a reported ~140 ms proxy round trip. The
  two machines overlap in wall time and share the UAT services. Their CPU,
  network path and OS all differ.
- Each run signed in before timing, created a private workspace and uploaded
  `large-gradebook.xlsx`, `long-handbook.docx` and `lecture.pptx` with
  parsing disabled. All runs logged workspace cleanup. Cold means an empty
  browser context restored from signed-in storage. Warm navigates away to
  a blank document 800 ms after ready, then back to the same URL. These
  runs do not establish the cost of an expired session or a new login.
- Switches cycle through all three files from a settled Files page, using
  the links' click handlers. Each file's first click is separate. The
  clock stops at Capy's DOCX painted mark or XLSX/PPTX viewer ready mark.
  These are View milestones. They do not time editing or the screen compositor.
  DOCX can continue laying out later pages.
- The [initial CPU-capped UAT pass](2026-12-17-uat/office-open.jsonl)
  hit its quota in 1,309 of 2,241 scheduling periods and timed out on the
  last warm deck. It is excluded. The [first uncapped pass](2026-12-17-uat-direct/office-open.jsonl)
  stalled on a cold XLSX after `open` and before `links`, close in time to
  the Mac selective test's stall. Those runs did not log status codes.
  Both repeat passes then stalled with API HTTP 429s, UAT on a cold deck
  and Mac on a warm sheet. They used the same [account limit](../../../openwiki/observability-metering.md#6-rate-limiting).
  Timed-out opens have no usable duration and are excluded. The final UAT
  deep-link batch and Mac DOCX batch ran separately. Repeats copied current
  signed-in storage before each cold open and ran the switch sequence
  first. Earlier runs used one signed-in snapshot per batch.
- In the first Mac experiment and capped pass, `blob.headers` records a
  browser event that may arrive late. Later runs use the network clock for
  `firstByte`. File transfer spans use `end − start`. Resource timing
  includes browser scheduling and network work. A gap until the app marks
  `links` can include main-thread contention. The gap from that mark to
  file fetch can include [file type confirmation](../../../src/features/files/prefetchOfficeFile.ts)
  and [checking the local byte cache](../../../src/features/files/sourceOpen.ts).

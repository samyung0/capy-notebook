# Files, history and class query costs

The [workspace journey run](2026-12-18-journeys.md) attributed 34% of application SQL time to these three families. That includes other variants of the reads tested here. These local measurements isolate database work. The impact on the 3,000-tab arrival burst remains unmeasured.

## Why these queries

- **Files.** The list previously returned all sort fields for each candidate row. Asking for just the active sort value, type, ID, key and kind lets PostgreSQL discard unused expressions, including workspace name lookups on date-sorted pages. The original filters, visibility rules and full row fetches still run. Date-sorted Files already reused plans after warm-up here. Its main gain came from execution.
- **Study history and To do.** pgx already prepares repeated queries. PostgreSQL can still plan them again for each set of parameters. A single ID now uses scalar equality. Larger sets keep the same array query. This also gives the single-ID case its own plan history per connection. The assignment predicate applies independently to the staff and member groups.
- **Scope.** No database setting, index, transaction, permission or client response changed. The forced modes in the [raw measurements](2026-12-19-query-plans.csv) help distinguish planning cost from execution cost. They apply to individual benchmark sessions only.

## Measurement

Milliseconds per call for planning plus execution. Each value is the median of four 30-call block means across two independent runs, with the range of block means in parentheses. Both versions used PostgreSQL's automatic planning. Files selected up to 40 rows plus one lookahead, newest first.

| Warm read | Previous | Current |
| --- | ---: | ---: |
| Files, 23 owned items | 0.796 (0.765–0.897) | 0.042 (0.040–0.043) |
| Files, 1,100 owned items | 5.135 (5.029–5.278) | 0.992 (0.955–1.045) |
| All files, owner of 23 items | 0.528 (0.501–0.600) | 0.425 (0.399–0.512) |
| All files, owner of 1,100 items | 13.932 (13.182–17.577) | 8.251 (7.930–8.498) |
| All files, viewer with 19 visible items | 0.903 (0.478–1.321) | 0.446 (0.427–1.193) |
| History, one owned material | 0.455 (0.445–0.568) | 0.124 (0.116–0.129) |
| To do, member of one class, 7 matches | 0.273 (0.268–0.340) | 0.054 (0.050–0.065) |
| To do, staff of one class, 3 matches | 0.371 (0.329–0.409) | 0.045 (0.043–0.047) |
| To do, staff of one class, 66 matches | 0.956 (0.879–1.296) | 0.439 (0.393–0.499) |

The shared viewer timings overlap substantially. The largest consistent improvement in absolute time was for All files on the large owner account. That read still took over 8 ms.

For the ordinary history, member and staff cases, each former array statement generated 120 plans in 120 warm calls. Each new scalar statement generated zero. The first six calls still paid for planning. For example, the median of the initial six-call means for history fell from 0.781 to 0.697 ms. When earlier large batches had already led PostgreSQL to reuse an array plan, the benefit disappeared. A later one-item viewer history read measured 0.125 ms before and 0.132 ms after, with overlapping ranges.

## Correctness and coverage

The local Go overlay replayed the actual selection statements against a disposable PostgreSQL 16 container. It reconstructed the preceding projection or array predicate for each comparison, checked exact returned byte values of consumed fields and row counts, and checked Files ordering. The other queries have no SQL ordering requirement. Staff and member calls used populated and empty classes. Viewer cases included hidden and unrelated study materials. The probe also checked the unchanged batch SQL against the store calls for two materials, two staff workspaces and sixteen member workspaces.

A separate one-off comparison ran the previous `ListItems` from `de5d31e7f` and this version on the same fixture. All 216 full pages and cursor strings matched across default and named sorts in both directions, with and without search, on owned and shared lists. The regular store test now pages through ties one row at a time for every sort.

[Reproduction](../../README.md#files-and-study-query-plans) uses 3,000 users, 1,500 classes, 30,380 materials, 5,197 files and 15,180 assignments. The seed has small placeholder content and no grading backlog. Each timed variant has a fresh connection. The order is automatic, forced generic, forced custom, current, then the reverse. Each connection first makes six calls for the ordinary case, followed by 30 calls per fixture in a fixed order. Earlier inputs can influence the plan used for later fixtures. The timings exclude network, Go decoding, subsequent hydration, pool waits and concurrent users.

The next end-to-end comparison should repeat the same arrival and search workload with the eight-connection gateway. Track planning counts, pool waits and API p95 separately during the arrival burst and steady browsing. A reduction in these isolated reads alone cannot establish a new capacity figure.

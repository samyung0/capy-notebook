# Mixed capacity · review and landing handoff

**20 December 2026 · Local branch `codex/mixed-capacity`** in `/Users/sam/.codex/worktrees/mixed-capacity/capy-notebook`. Review the entire branch against main. The implementation ends at `df0f74e20`. Merge `67f909498` incorporates `origin/main` at `5f35c8e04`. The next commit adds this note. Nothing pushed, deployed or merged into main. Remote CI is pending a push.

## Pick up and review

Use the feature worktree. The primary checkout has separate work. This branch tracks `origin/main`, so name the feature branch explicitly when publishing it for review.

```sh
git status -sb
git fetch --no-recurse-submodules origin main
git merge-base --is-ancestor origin/main HEAD
git diff --check origin/main...HEAD
git diff --stat origin/main...HEAD
git diff origin/main...HEAD -- server pipeline scripts/env deploy
git ls-tree -r --name-only origin/main server/migrations | sort | tail
```

If main has advanced, reconcile it first. Recheck the migration number before any environment applies it. Main ended at 0225 when checked. Preserve any already-applied migration names and checksums. The three resolved conflicts were in the two human decision logs for permissions and study progress and the OpenWiki test catalog. Review the automatic merges in `study.go` and `queries.go` alongside main’s flashcard visual, review hash and film access changes.

Most of the diff is measurement code and reports. This branch changes no frontend or collaboration runtime code relative to main. Read the approved decisions for [study](../human/study-progress.md), [permissions](../human/authorization-permissions-lifecycles.md), [retrieval](../human/agentic-retrieval.md) and [deployment](../human/deployment-runbook.md).

1. **Learning Overview.** In [learning_overview.go](../server/internal/store/learning_overview.go), study, member progress and review sessions, verify access before grouping. Check private practice, teachers and learners, hidden quizzes, withheld grades, reused question IDs and topic identity across workspaces. Batches hold at most ten accessible workspaces and 32 MiB of stored study content, with an oversized workspace alone. Decoded RAM can exceed this. Release batch connections before cache misses and scoring. Keep the single-connection test.
2. **Workspace and Files reads.** Check material lists and quiz/flashcard presence flags together for owners, editors, viewers and shared access. [items.go](../server/internal/store/items.go) selects a narrow page before fetching full rows. Check tied sort keys, search, cursor order, lost access and standalone items. To do and history use equality for a single ID and keep the multi-ID path. The [Files comparison](../bench/gateway/reports/2026-12-19-query-plans.md) matched all 216 pages and cursors.
3. **Indexing and search.** [Migration 0226](../server/migrations/0226_drop_unused_vector_hnsw.sql) drops only the workspace vector HNSW index. Keep the primary key, content index, exact scoped distance and chunk-ID ordering, and separate library search. [Store](../pipeline/pipeline/retrieval/store.py) and [indexing](../pipeline/pipeline/retrieval/indexing.py) transfer halfvecs in binary. Check reuse of existing vectors and mixed old/new rows. Query encoding stays unchanged. New vector rounding can differ from the old decimal path. The [quality check](../bench/rag/reports/2026-12-18-halfvec-quality.md) found at least one changed component in 50.7% of vectors. All 624 query cases retained their ordered top 20. One pair swapped at ranks 24 and 25.
4. **Deployment.** Review [config.py](../scripts/env/config.py) with [Compose](../deploy/docker-compose.prod.yml). The renderer derives the required `GATEWAY_DATABASE_URL` from `DATABASE_URL`. Only production’s gateway gets `pool_max_conns=8`. UAT and other services keep their previous settings.

## Checks and evidence

The merged tree passed the following checks. Run the deployment suite on Linux. On this Mac the root command stopped at missing `flock`. All 20 app-host tests passed in a disposable Linux container and all other suite components passed locally. The 117 pipeline tests used disposable PostgreSQL and emitted psycopg pool deprecation warnings.

```sh
pnpm test:go -- ./internal/store ./internal/materialdoc
pnpm test:pipeline -q pipeline/tests/test_indexing.py pipeline/tests/test_store_sql.py
(cd bench/gateway/scripts/loadgen && go test -race ./...)
pnpm test:deployment
```

The merge hook passed the board typecheck with no new vendor issues. The focused Go store race run passed before merging main. Rerun affected checks after any fixes and require the normal CI gates before landing.

- [Overview comparison](../bench/gateway/reports/2026-12-20-overview-round-trips.md) and [baseline](../bench/gateway/reports/2026-12-20-query-replay.md). All 110 complete local responses matched. In four pre-merge runs with 3,000 browsing tabs and 20 searches/s, typical pool acquisitions fell from 13 to 7 for the same 13 statements. Overview p95 fell from 2,486 to 1,018 ms and from 1,208 to 672 ms in reverse order. Overall p95 went from 615 to 505 and 384 to 345 ms. **Each build met the client budget only once in two runs.** Steady API p95 worsened in one pair and tied in the other. Clients reported zero errors. Server 500/503 logs showed canceled contexts of uncertain origin. SSH used about one core. These runs excluded active edits, ingest writes and providers.
- [Separate collaboration run](../bench/gateway/reports/2026-12-18-mixed-capacity.md). With 1,000 tabs, 748 simultaneous rooms and short bursts, all 5,034 acknowledged edits were accounted for. One quiz check was rate-limited. Neither test establishes a maximum user count.
- [Vector write comparison](../bench/parsers/reports/2026-12-18-index-hnsw.md) and [binary transfer](../bench/parsers/reports/2026-12-18-batched-index.md). Four concurrent books took 6.36–6.81 s versus 58.31 s with HNSW. Table and index growth fell about 43%. Migration on a populated clone preserved the ordered digest of 1,540 vectors and left no work on a second run. No re-embedding is needed.

The isolated benchmark stacks were removed. Read [the benchmark guide](../bench/README.md) before replaying. Keep all fixture creation and reset commands confined to disposable databases.

## Release checklist

1. After review and CI, use the normal UAT rollout first. Render environment and Compose from the same revision. No new manually supplied pool secret is needed. Verify the existing `COLLABORATION_METRICS_SECRET` secret and `BOARD_ASSET_CACHE_BYTES` variable in each GitHub environment. Their values were not checked for this handoff.
2. Schedule the ordinary index drop during a quiet window because it takes a lock. Verify migration status and the remaining indexes against `TestWorkspaceVectorIndexes`. Smoke-test upload, indexing, scoped search and re-indexing. Check Overview and Files with an editor and a viewer, including hidden materials and a second page.
3. Before production, verify the [existing cache disk](../openwiki/deployment-runbook.md#production-cache-disk) on the app host. The two named volumes were provisioned on the attached ext4 disk. PostgreSQL remains on the original disk. If the mount is missing, restore it before starting services. Preserve the volumes.

```sh
disk=/mnt/HC_Volume_107931168
findmnt -M "$disk" -S /dev/disk/by-id/scsi-0HC_Volume_107931168 -t ext4
docker volume inspect capy-board-assets capy-collaboration-sources --format '{{.Name}} {{json .Options}}'
```

4. Confirm [gateway pool](../openwiki/deployment-runbook.md#gateway-database-pool) wait logs show `max=8` under production contention. Watch connection waits, API p95, worker memory and root-disk growth. The extra cache disk does not expand PostgreSQL. Set a database disk budget before launch.
5. For rollback, deploy the prior matched release and its rendered configuration together. Earlier code reads the same halfvec column type. The index remains absent after an app rollback. Leave the migration ledger intact. If the graph is needed again, restore it through a new forward migration with a planned build window.

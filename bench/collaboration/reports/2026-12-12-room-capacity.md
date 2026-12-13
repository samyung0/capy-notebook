# Canvas reconnects under load and long-note drawing

12 December 2026 · Local ARM64 runs on the integrated canvas branch with the publication, admission and renderer changes.

**64 boards caught up together while another note stayed writable.** Two peers per board saw all 68 blocks, every offline batch got a persisted checkpoint and all 64 logs folded. The two runs on Linux reached 148–152 MiB of server memory after persistence. Keep the current memory limits. The observations below cover a specific burst with no swap use and do not establish a maximum room count.

## Reconnect burst

[The harness](../scripts/room-capacity/measure.rs) starts a real server with disposable Postgres and Redis. Each board has two WebSocket sessions for the same account. The first checkpoints a change, leaves the room while keeping the connection, and packs 64 blocks with 4,000 characters each into a 260,908-byte Yrs update. The second edits meanwhile. All writers then rejoin together. The timed interval includes their catch-up, peer block-count checks and persisted receipts, 20 sequential live note edits with 10 ms between acknowledgements and the next edit, and two parallel picture requests for empty question boards. Finally both peers leave each board and the harness checks zero remaining log rows. The first folded board was about 261 KB. Folding can also run during the burst at the test threshold of two rows.

| Server | Boards | Share MiB | Rejoin to ACK median / p95 ms | Live note p95 ms | Both pictures done ms | Mix ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| macOS release | 16 | 512 | 122 / 141 | 36 | 76 | 859 |
| macOS release | 64 | 2,560 | 405 / 436 | 36 | 163 | 885 |
| Docker Linux debug | 16 | 512 | 269 / 299 | 23 | 811 | 811 |
| Docker Linux debug | 64 | 512 | 597 / 663 | 36 | 1,302 | 1,458 |
| Docker Linux debug repeat | 64 | 512 | 409 / 513 | 43 | 1,019 | 1,234 |
| Docker Linux debug | 16 | 320 | 253 / 282 | 22 | 803 | 803 |
| Docker Linux debug repeat | 16 | 320 | 332 / 379 | 44 | 902 | 1,091 |

Timing starts before the first rejoin. The mix excludes setup and the final unload. Linux repeat runs measured 1.61 CPU seconds for 64 boards and 1.09 for 16 at the tighter share, from server user and system time at 100 ticks/s. These exclude picture children, clients, Postgres and Redis. Local build activity and the debug profile affect these numbers. Compare like profiles on the target host before sizing CPUs.

| Linux boards / share MiB | Idle MiB | Open MiB | After persistence MiB | After folds MiB |
| --- | ---: | ---: | ---: | ---: |
| 16 / 512 | 36.1 | 44.4 | 75.7 | 83.1 |
| 64 / 512 | 38.4 | 49.2 | 147.8 | 87.5 |
| 64 / 512 repeat | 36.2 | 48.7 | 152.3 | 156.0 |
| 16 / 320 | 37.9 | 44.6 | 75.6 | 76.6 |
| 16 / 320 repeat | 38.5 | 45.4 | 74.7 | 73.1 |

These are point samples of the server process's resident plus swapped memory, excluding children. The note remains open. Linux reported zero swap throughout the samples. On macOS the Linux memory gauge is unavailable. The extra memory above idle after persistence was about 1.7–1.8 MiB per board in the 64-board runs, including other work in the process. The spread after folding shows that unloading does not guarantee immediate RSS recovery.

The small test reserve was 256 MiB in every run. With a 320 MiB share, the room allowance was 64 MiB. Both pressure runs refused the first extra load with `collaboration-busy` and acknowledged another edit in the live note. This exercises admission without forcing an actual host OOM. Production has a larger reserve. A full projection API, large embedded images, agent edits, reconnect handshakes on new sockets, real swap pressure and sustained traffic remain outside this test.

## Renderer comparison

[The draw script](../scripts/note-draw.mjs) sends 100 paragraphs of 4,000 characters through the child protocol in fresh release processes. Three alternating runs per binary and layout, median wall time including startup. SHA-256 of the full output matched within each layout across all six draws. The script allows 20 seconds to measure the old path. The service retains the five-second limit and 100 MiB child setting.

| Width px | Scale | c3aea8461 ms | Updated ms |
| ---: | ---: | ---: | ---: |
| 400 | 100% | 214 | 150 |
| 400 | 10% | 6,093 | 3,204 |
| 40 | 10% | 728 | 424 |
| 0 | 100% | 2,971 | 87 |

The slowest updated draw was 4,100 ms. A slower host can still time out. Wrapping now measures the current row, zero-width notes retain their height without placing invisible glyphs, and band rendering skips clipped content. The rotated large-note pixel difference and extreme-coordinate connectors were outside this change.

## Reproduce

Run from the repository root with the Rust integration dependencies and fonts. Set `CAPY_IT_DATABASE_URL` and `CAPY_IT_REDIS_URL` to an isolated migrated test database and Redis. The fixture creates rows. The wrapper temporarily compiles a copy of the rooms integration harness. Run one copy per checkout.

```sh
CAPY_BENCH_ROOMS=64 CAPY_BENCH_SHARE_BYTES=536870912 \
  bench/collaboration/scripts/room-capacity/run.sh
CAPY_BENCH_ROOMS=16 CAPY_BENCH_SHARE_BYTES=335544320 CAPY_BENCH_PRESSURE=1 \
  bench/collaboration/scripts/room-capacity/run.sh

cargo build --manifest-path collaboration-rs/Cargo.toml --locked --release -p server
CAPY_BENCH_SERVER="$PWD/collaboration-rs/target/release/capy-collaboration" \
  CAPY_BENCH_ROOMS=64 CAPY_BENCH_SHARE_BYTES=2684354560 \
  bench/collaboration/scripts/room-capacity/run.sh
node bench/collaboration/scripts/note-draw.mjs
```

The pressure assertion requires Linux and a share small enough to refuse a room after the initial editors join. To compare drawings, pass a second build's binary path as the script's first argument. Use identical fonts and the same fixture for both.

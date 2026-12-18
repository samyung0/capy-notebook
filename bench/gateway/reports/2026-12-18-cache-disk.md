# Storage placement on the production host

Keep PostgreSQL on the original disk. Its 8 KiB synchronous append took about 0.9 ms at the median. The attached disk needed 5.8 ms. Use the new disk for board images and temporary collaboration source files. Those two volumes were empty at setup and require no migration.

| Trial in order | 64 MiB write MiB/s | Append + fdatasync p50 / p95 / p99 ms | Direct read p50 / p95 / p99 ms |
|---|---:|---:|---:|
| Original | 1,819 | 0.905 / 1.471 / 1.782 | 0.246 / 0.316 / 0.357 |
| Attached | 178 | 5.818 / 13.237 / 18.460 | 0.859 / 1.301 / 3.030 |
| Attached | 231 | 5.855 / 11.979 / 18.157 | 0.805 / 1.142 / 2.646 |
| Original | 1,621 | 0.933 / 1.684 / 2.073 | 0.267 / 0.619 / 0.817 |

Run [cache-disk.py](../scripts/cache-disk.py) with Python 3 on Linux. Pass directories on the two mounted filesystems, using an idle host. The script uses fresh temporary files, 64 one-MiB sequential writes followed by one sync, 500 individual random-data 8 KiB appends with fdatasync and 500 seeded 8 KiB reads with O_DIRECT at queue depth one. Each file is removed at the end of its trial. The run used the Docker data filesystem and the attached ext4 mount. These short bursts can benefit from caching and say little about sustained bandwidth or actual database commit times.

A second run of the checked-in script after teardown measured median synchronous appends of 0.82 and 0.99 ms on the original disk and 5.89 and 6.05 ms on the attached disk.

After formatting, 46.4 GiB was available on the new volume. A 16 GiB board cache and 10 GiB collaboration limit would leave about 20.4 GiB there if both filled. The production board cache size still needs configuration. The original filesystem had 28.6 GiB available at the pre-test check. The two filesystems have separate budgets.

A disposable Compose test reused a named volume with a local bind driver and wrote through to the expected directory. We then created the two production volumes and verified independent writes as UID 10001 and 65534 using temporary containers. Host checks confirmed both landed on the attached device and the directories have mode 0700. We removed the probes. No deployed application was running. Check the mounts after the first real deployment as described in the [runbook](../../../openwiki/deployment-runbook.md#production-cache-disk).

## Free space after benchmark cleanup

The original filesystem holds 80.31 GB (74.79 GiB). On December 18, clearing unused Docker build cache and three obsolete benchmark images and limiting the persistent journal to 1 GiB raised its available space from 28.55 to 52.53 GiB. The journal went from about 3.9 GiB to 991 MiB. The 12 GiB swap file and both named cache volumes were retained. The attached filesystem still had 46.40 GiB available. Rebuild the required benchmark images before the next mixed run, including the collaboration image.

# Performance records

Each file here is one recorded run of the performance comparison between `ergogen-autorouter` and Freerouting. The files are data, kept as they were recorded: never edit a number. [`docs/PERF_COMPARISON.md`](../../docs/PERF_COMPARISON.md) is the readable report of the latest one.

## Naming

`YYYY-MM-DD-<short-sha>.json`: the day of the run and the first seven characters of the `ergogen-autorouter` commit that was measured, for example `2026-12-21-af2d6d4.json`. A new run is a new file; an old file is not replaced, so the history of the speed stays in the repository.

## Format: `ergogen-perf-bench/v1`

One JSON object. A change of the keys or of their meaning is a new schema name, such as `ergogen-perf-bench/v2`.

| Key | Content |
|:--|:--|
| `schema` | `ergogen-perf-bench/v1`. |
| `metadata` | `recorded_at`; `hardware` (CPU model and signature, sockets, physical cores, visible threads, memory, OS, kernel, load average at the start); `toolchain` (Node, Java, the `ergogen-autorouter` and `ergogen-bench` commits and whether the tree was dirty, the Freerouting version and the sha256 of its jar); `run_config` (routers, `repeat`, workers, pinned cores, `deterministic`, heap size and the Freerouting arguments). |
| `summary` | One entry per group (`pcbench:A` to `pcbench:D`, `pcbench:all`, `ergogen-bench:required`, `corpus`, `harvest`, `split`, `diy` and `all`): `boards`, `ergogen_clean`, the percentiles `p50`, `p75`, `p90`, `p95`, `p99` with `n`, `mean`, `min` and `max` of `ergogen_s`, `freerouting_s` and `ratio_e_over_f`, the `ratio_geomean` and the two totals in seconds. |
| `slowest_ergogen` | The 15 slowest boards of `ergogen-autorouter`, with the record of `boards`. |
| `worst_slowdown_outliers` | The 15 boards with the highest ratio of Ergogen over Freerouting time. |
| `worker_overhead` | The same boards routed directly and through the Web Worker adapter: `worker_init_ms` and per board the medians and the runs in ms, `overhead_ms`, `overhead_pct` and `ses_identical`. |
| `boards` | One record per board: suite, priority or tier, layers, nets, routable nets, size in µm, `ergogen_s`, `freerouting_s`, `ratio_e_over_f`, the statuses, `ergogen_clean`, `ergogen_unrouted`, `freerouting_verify`, the `phases` of `result.timings` in milliseconds (`parse`, `lattice`, `padAccess`, `negotiate`, `cleanup`, `verify`, `total`), the `bottleneck_phase`, `passes`, `expansions`, `internal_legality_count` and the sha256 of both SES files. |

A time or a flag that does not exist is `null`: a router that did not finish a board has no time for it.

`freerouting_verify` is `clean` if `ergogen-autorouter verify` reports no unrouted connection and no violation in the Freerouting SES, `not-clean` if it reports one, and `verify-error` if it cannot evaluate the SES. Freerouting writes fractional coordinates in many SES files, and `verify` accepts only integer 100 nm units, so `verify-error` is not a routing failure.

## Comparing apples to apples

Two records can be compared only if the conditions are the same. To add one:

1. **Pinned hardware.** Use a machine with the same CPU model, and the same Node and Java versions, as the record you compare with, or record the new machine in `metadata.hardware`. Pin the workers to physical cores, one board per worker, and note the load average at the start.
2. **Stable Freerouting `v2.6.0`**, as a black box through its command line: single-threaded (`--router.max_threads=1`), the optimizer off (`--router.optimizer.enabled=false`), without a GUI or API server, and with an isolated `-Duser.home` for each run so that no setting is shared. Record the sha256 of the jar.
3. **`ergogen-autorouter` in deterministic mode**: the Node CLI without `--time-limit-ms`, on a clean tree at the commit that the file name carries.
4. **Both routers on one board, back to back**, then the next board, with the PCBench catalog timeouts (A 600 s, B 1500 s, C 2700 s, D 5400 s) and 600 s for the `ergogen-bench` boards.
5. **Check every SES** with `ergogen-autorouter verify` and write the result to `ergogen_clean` and `freerouting_verify`.
6. Write `YYYY-MM-DD-<short-sha>.json` here, and update `docs/PERF_COMPARISON.md` from it.

The per-phase times come from `result.timings` of `autoroute` (see the `README.md` of the repository). They are wall-clock measurements, not a deterministic part of the result: compare them over many boards, as the report does, not on one run.

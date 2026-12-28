# Performance benchmark records

Each JSON file in this directory stores one recorded comparison between `ergogen-autorouter` and Freerouting. Treat existing files as immutable history and never edit recorded numbers. [`docs/PERF_COMPARISON.md`](../../docs/PERF_COMPARISON.md) summarizes the latest record.

## File naming

Name each record `YYYY-MM-DD-<short-sha>.json`, using the run date and the first seven characters of the measured `ergogen-autorouter` commit (for example `2026-12-21-af2d6d4.json`). Add a new file for each new run instead of overwriting an older file.

## Schema: `ergogen-perf-bench/v1`

Each file is one JSON object. Breaking changes to keys or meanings require a new schema name such as `ergogen-perf-bench/v2`.

| Key | Contents |
| --- | --- |
| `schema` | `ergogen-perf-bench/v1`. |
| `metadata` | `recorded_at`, `hardware` (CPU model and signature, sockets, physical cores, logical CPUs, memory, OS, kernel, starting load average), `toolchain` (Node and Java versions, `ergogen-autorouter` and `ergogen-bench` commits, dirty flag, Freerouting version, jar sha256), and `run_config` (routers, `repeat`, workers, pinned cores, `deterministic`, heap size, Freerouting arguments). |
| `summary` | One entry per group (`pcbench:A` through `pcbench:D`, `pcbench:all`, `ergogen-bench:required`, `corpus`, `harvest`, `split`, `diy`, and `all`). Stores `boards`, `ergogen_clean`, `p50`, `p75`, `p90`, `p95`, `p99`, `n`, `mean`, `min`, and `max` for `ergogen_s`, `freerouting_s`, and `ratio_e_over_f`, plus `ratio_geomean` and total seconds for both routers. |
| `slowest_ergogen` | The 15 slowest `ergogen-autorouter` runs, using the `boards` entry format. |
| `worst_slowdown_outliers` | The 15 boards with the highest ratio of `ergogen-autorouter` time divided by Freerouting time. |
| `worker_overhead` | Direct Node versus `@ceoloide/ergogen-autorouter/worker` timing runs, storing `worker_init_ms`, per-board medians, individual samples, `overhead_ms`, `overhead_pct`, and `ses_identical`. |
| `boards` | Per-board records: suite, priority or tier, layer count, net counts, dimensions in µm, `ergogen_s`, `freerouting_s`, `ratio_e_over_f`, run statuses, `ergogen_clean`, `ergogen_unrouted`, `freerouting_verify`, `phases` from `result.timings` in milliseconds (`parse`, `lattice`, `padAccess`, `negotiate`, `cleanup`, `verify`, `total`), `bottleneck_phase`, `passes`, `expansions`, `internal_legality_count`, and both SES sha256 hashes. |

Missing measurements use `null`. For example, a router that times out before finishing has `null` for its duration.

`freerouting_verify` records the output of `ergogen-autorouter verify` on Freerouting's SES. `clean` means zero unrouted connections and zero violations, `not-clean` means the checker found an issue, and `verify-error` means the checker could not evaluate the SES (commonly due to fractional coordinates where the checker expects integer 100 nm units).

## Recording a comparable run

Follow these six steps so new records remain comparable to existing records:

1. **Pin hardware and versions.** Match the CPU model, Node version, and Java version of the record you compare against, or document the differences in `metadata.hardware`. Pin one worker per physical core and record the starting load average.
2. **Run stable Freerouting `v2.6.0` as a black box.** Use `--gui.enabled=false`, `--api_server.enabled=false`, `--router.max_threads=1`, `--router.optimizer.enabled=false`, and an isolated `-Duser.home` per run. Record the jar sha256.
3. **Run `ergogen-autorouter` in deterministic mode.** Run the Node CLI on a clean git tree matching the commit SHA in the filename, without `--time-limit-ms`.
4. **Pair routers per board.** Run both routers on one board back to back before advancing. Apply PCBench catalog timeouts (A 600 s, B 1500 s, C 2700 s, D 5400 s) and 600 s for every `ergogen-bench` board.
5. **Verify every SES.** Check each emitted SES with `ergogen-autorouter verify` and store the outcome in `ergogen_clean` and `freerouting_verify`.
6. **Save and summarize.** Commit the new `YYYY-MM-DD-<short-sha>.json` file here and update [`docs/PERF_COMPARISON.md`](../../docs/PERF_COMPARISON.md) to point to it.

Per-phase durations come from `result.timings` on `autoroute`. Because they measure wall-clock time, compare them across sets of boards rather than relying on a single run.

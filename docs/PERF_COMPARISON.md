# Performance comparison: `ergogen-autorouter` and Freerouting 2.6.0

This report records wall-clock timing, clean-completion checks, phase breakdowns, and Web Worker overhead for `ergogen-autorouter` commit `af2d6d461312` against Freerouting 2.6.0, recorded on `2026-12-21T11:49:00.770Z`. Every number matches [`bench/perf/2026-12-21-af2d6d4.json`](../bench/perf/2026-12-21-af2d6d4.json) (schema `ergogen-perf-bench/v1`). See [`bench/perf/README.md`](../bench/perf/README.md) for the JSON schema and how to record a new run.

All times are wall-clock seconds for one board and one router at a time, unless a column states milliseconds.

## Summary

- **PCBench (996 boards).** `ergogen-autorouter` has a median time of 1.39 s against 13.01 s for Freerouting, and 6810.34 s total against 60263.28 s. The geometric mean of the per-board time ratio (`ergogen-autorouter` divided by Freerouting) is 0.086. All 996 runs are clean.
- **`ergogen-bench` (107 keyboard boards).** `ergogen-autorouter` has a median time of 5.11 s against 41.17 s for Freerouting, with a geometric mean ratio of 0.124. Of 107 boards, 105 route cleanly, and 2 large footprint-demo boards hit the 600 s budget on both routers (see [Caveats](#caveats)).
- **Slowdown outliers.** `ergogen-autorouter` is slower than Freerouting on 8 of the 1,101 boards that both routers finished (see [Worst 15 slowdown outliers](#worst-15-slowdown-outliers)). Time on those boards goes into conflict negotiation rather than setup.
- **Bottleneck phase.** Across all 1,101 clean runs, 92.78 % of in-process time is spent in the `negotiate` phase. Parsing, lattice setup, pad access, cleanup, and verification together account for about 7 %.

## Benchmark corpora

- **PCBench (`pcbench:A` to `pcbench:D`).** The 996 in-scope boards (1 to 4 copper layers) from PCBench that Freerouting 2.6.0 routes with zero unrouted connections and zero router-introduced violations. Tiers range from smaller 2-layer boards (`A`) to larger or denser 2-layer and 4-layer designs (`D`).
- **`ergogen-bench`.** A corpus of 107 mechanical, ergonomic, and split keyboard boards split into five groups. `required` holds Corney Island Wired and Corney Island Wireless. `corpus` holds 7 Ergogen example and footprint-demo boards. `harvest`, `split`, and `diy` group 21 harvested boards, 23 split keyboards, and 54 DIY keyboard designs.

## Hardware and toolchain

| Item | Value |
| --- | --- |
| CPU | Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz (family 6 model 79 stepping 1, x86_64) |
| Topology | 2 sockets, 28 physical cores, 48 visible threads |
| Memory | 64 GiB |
| OS | Debian GNU/Linux 13 (trixie), kernel `7.0.2-2-pve` |
| Load average at start | `7.40 7.14 8.14` |
| Node | `v24.24.0` |
| Java | `25.0.5.1` |
| `ergogen-autorouter` | `af2d6d461312` (clean tree: `true`) |
| `ergogen-bench` | `eb127f0e635d` |
| Freerouting | stable `freerouting 2.6.0`, jar sha256 `a2929fe37767` |

The host had background load at the start (see the load average row), so individual times include noise. Running both routers back to back on the same pinned cores keeps the paired comparison fair, though a repeat run will not reproduce digits identically.

## Methodology

- **Paired execution.** Each board runs through `ergogen-autorouter` and then Freerouting back to back, with `repeat=1`, across 16 workers pinned to physical cores `0..15`.
- **`ergogen-autorouter` settings.** The Node CLI runs in deterministic mode with no `--time-limit-ms`, so each run stops on convergence or deterministic pass and effort limits. Recorded wall-clock time covers the full Node process, while the phase breakdown reports in-process `result.timings`.
- **Freerouting settings.** Freerouting 2.6.0 runs as a black-box CLI process, single-threaded, with the optimizer disabled (`--gui.enabled=false --api_server.enabled=false --router.max_threads=1 --router.optimizer.enabled=false --logging.console.level=WARN`), a 2560 MiB heap, and an isolated `-Duser.home` per run.
- **Time budgets.** PCBench uses catalog timeouts by tier (A 600 s, B 1500 s, C 2700 s, and D 5400 s). Every `ergogen-bench` board uses 600 s.
- **Cleanliness checks.** `ergogen-autorouter verify` checks each emitted SES against the board's DSN rules for both routers.
- **Time ratio.** Ratio is `ergogen-autorouter` seconds divided by Freerouting seconds for the same board. Values below `1` mean `ergogen-autorouter` is faster. Aggregates include only boards finished by both routers.

## Caveats

1. **`verify-error` is not a routing failure.** Freerouting writes fractional coordinates into many SES files, while `ergogen-autorouter verify` accepts only integer 100 nm units. Those boards record `verify-error` instead of a clean or violation result. Their routing times still count, and the Freerouting `clean` count in [Clean-check transparency](#clean-check-transparency) is a lower bound.
2. **Two `ergogen-bench:corpus` footprint demos hit the 600 s budget on both routers.** `ergogen-footprints-choc-demo` and `ergogen-footprints-mx-demo` time out on both engines. Freerouting exits `0` with a partial SES at 608.35 s and 611.54 s, while the deterministic `ergogen-autorouter` run (which has no internal time limit) was stopped at 630 s. Those two boards have no `ergogen-autorouter` time, phase data, or clean flag, leaving 5 timed runs in `ergogen-bench:corpus` and 105 in `ergogen-bench:all`.
3. **Six other `ergogen-bench` boards hit the 600 s budget in Freerouting.** `diy-artsey-ergo`, `diy-bad-wings-go`, `diy-treble`, `diy-vespa`, `ergogen-example-adux`, and `ergogen-example-tiny20` run for 606.12 s to 609.46 s in Freerouting, while `ergogen-autorouter` finishes them cleanly in 2.25 s to 5.15 s. Those capped Freerouting times raise the tail of the `diy` and `corpus` groups and lower their ratios.
4. **One run per board.** Percentiles in the wall-clock tables summarize spread across boards with `repeat=1`. Only the Web Worker overhead table uses `repeat=3`.

## Wall-clock summary

Seconds per board, grouped by suite and tier.

### `ergogen-autorouter`

| Group | Boards | clean | p50 | p75 | p90 | p95 | p99 | mean | min | max | total (s) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `pcbench:A` | 598 | 598 | 0.95 | 1.52 | 2.44 | 3.50 | 8.70 | 1.49 | 0.24 | 55.90 | 888.91 |
| `pcbench:B` | 281 | 281 | 2.19 | 4.39 | 12.25 | 22.30 | 70.76 | 5.95 | 0.30 | 183.35 | 1673.30 |
| `pcbench:C` | 87 | 87 | 5.39 | 14.01 | 51.19 | 73.98 | 466.05 | 30.52 | 1.25 | 504.96 | 2655.12 |
| `pcbench:D` | 30 | 30 | 12.37 | 40.38 | 125.63 | 222.60 | 427.02 | 53.10 | 1.07 | 497.32 | 1593.00 |
| `pcbench:all` | 996 | 996 | 1.39 | 2.76 | 7.58 | 20.16 | 114.39 | 6.84 | 0.24 | 504.96 | 6810.34 |
| `ergogen-bench:required` | 2 | 2 | 10.69 | 14.58 | 16.91 | 17.69 | 18.31 | 10.69 | 2.92 | 18.46 | 21.39 |
| `ergogen-bench:corpus` | 7 | 5 | 3.17 | 4.92 | 6.02 | 6.38 | 6.68 | 4.18 | 3.01 | 6.75 | 20.89 |
| `ergogen-bench:harvest` | 21 | 21 | 3.88 | 5.65 | 8.36 | 9.90 | 27.96 | 5.64 | 1.82 | 32.47 | 118.50 |
| `ergogen-bench:split` | 23 | 23 | 5.14 | 8.62 | 9.89 | 10.33 | 19.02 | 6.30 | 2.03 | 21.46 | 144.94 |
| `ergogen-bench:diy` | 54 | 54 | 6.01 | 11.13 | 17.72 | 41.94 | 120.40 | 12.70 | 2.03 | 174.66 | 685.91 |
| `ergogen-bench:all` | 107 | 105 | 5.11 | 8.98 | 13.30 | 21.43 | 71.57 | 9.44 | 1.82 | 174.66 | 991.62 |

### Freerouting 2.6.0

| Group | Boards | p50 | p75 | p90 | p95 | p99 | mean | min | max | total (s) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `pcbench:A` | 598 | 9.28 | 12.78 | 23.48 | 30.76 | 51.80 | 12.58 | 4.98 | 99.46 | 7522.56 |
| `pcbench:B` | 281 | 32.14 | 72.69 | 135.58 | 177.55 | 310.83 | 55.69 | 5.41 | 385.23 | 15650.03 |
| `pcbench:C` | 87 | 140.26 | 297.26 | 559.11 | 676.98 | 1116.16 | 227.32 | 30.76 | 1203.98 | 19777.10 |
| `pcbench:D` | 30 | 309.81 | 992.92 | 1372.70 | 1648.74 | 1938.95 | 577.12 | 83.70 | 2034.38 | 17313.58 |
| `pcbench:all` | 996 | 13.01 | 39.99 | 125.72 | 220.49 | 962.85 | 60.51 | 4.98 | 2034.38 | 60263.28 |
| `ergogen-bench:required` | 2 | 66.26 | 83.53 | 93.89 | 97.34 | 100.11 | 66.26 | 31.73 | 100.80 | 132.53 |
| `ergogen-bench:corpus` | 7 | 606.12 | 608.67 | 610.01 | 610.77 | 611.38 | 360.85 | 19.48 | 611.53 | 2525.97 |
| `ergogen-bench:harvest` | 21 | 29.19 | 42.32 | 48.39 | 61.67 | 96.67 | 34.00 | 11.01 | 105.42 | 713.97 |
| `ergogen-bench:split` | 23 | 41.17 | 56.63 | 64.90 | 88.67 | 101.06 | 43.60 | 13.57 | 103.84 | 1002.89 |
| `ergogen-bench:diy` | 54 | 45.88 | 89.14 | 189.17 | 606.82 | 608.56 | 98.90 | 14.07 | 609.46 | 5340.42 |
| `ergogen-bench:all` | 107 | 41.17 | 63.04 | 161.63 | 607.16 | 609.44 | 90.80 | 11.01 | 611.53 | 9715.77 |

### Ratio (`ergogen-autorouter` divided by Freerouting)

| Group | n | p50 | p75 | p90 | p95 | p99 | mean | min | max | geomean |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `pcbench:A` | 598 | 0.10 | 0.13 | 0.17 | 0.21 | 0.44 | 0.11 | 0.01 | 1.01 | 0.101 |
| `pcbench:B` | 281 | 0.08 | 0.11 | 0.20 | 0.29 | 1.04 | 0.12 | 0.01 | 2.20 | 0.076 |
| `pcbench:C` | 87 | 0.06 | 0.09 | 0.25 | 0.44 | 2.14 | 0.14 | 0.01 | 2.19 | 0.053 |
| `pcbench:D` | 30 | 0.08 | 0.13 | 0.29 | 0.31 | 0.80 | 0.12 | 0.00 | 0.99 | 0.045 |
| `pcbench:all` | 996 | 0.09 | 0.12 | 0.18 | 0.24 | 0.92 | 0.12 | 0.00 | 2.20 | 0.086 |
| `ergogen-bench:required` | 2 | 0.14 | 0.16 | 0.17 | 0.18 | 0.18 | 0.14 | 0.09 | 0.18 | 0.130 |
| `ergogen-bench:corpus` | 5 | 0.15 | 0.15 | 0.17 | 0.17 | 0.18 | 0.10 | 0.01 | 0.18 | 0.040 |
| `ergogen-bench:harvest` | 21 | 0.14 | 0.18 | 0.21 | 0.31 | 0.37 | 0.16 | 0.07 | 0.39 | 0.143 |
| `ergogen-bench:split` | 23 | 0.14 | 0.15 | 0.22 | 0.28 | 0.32 | 0.15 | 0.08 | 0.34 | 0.137 |
| `ergogen-bench:diy` | 54 | 0.14 | 0.22 | 0.31 | 0.53 | 2.28 | 0.24 | 0.00 | 3.56 | 0.125 |
| `ergogen-bench:all` | 105 | 0.14 | 0.19 | 0.27 | 0.33 | 1.12 | 0.20 | 0.00 | 3.56 | 0.124 |

`ergogen-autorouter` is slower than Freerouting on 8 of the 1,101 boards that both routers finished.

## Clean-check transparency

`ergogen_clean` counts `ergogen-autorouter` runs with zero unrouted connections and zero violations under `ergogen-autorouter verify`. `freerouting_verify` records the same checker's output on Freerouting's SES. `clean` means zero unrouted connections and zero violations, `not-clean` means the strict check found an issue (not a claim about Freerouting's internal DRC), and `verify-error` means the checker could not parse the SES (typically because of fractional coordinates as noted in [Caveats](#caveats)).

| Group | Boards | `ergogen_clean` | `freerouting_verify` clean | not-clean | verify-error |
| --- | ---: | ---: | ---: | ---: | ---: |
| `pcbench:A` | 598 | 598 of 598 | 471 | 49 | 78 |
| `pcbench:B` | 281 | 281 of 281 | 114 | 57 | 110 |
| `pcbench:C` | 87 | 87 of 87 | 8 | 28 | 51 |
| `pcbench:D` | 30 | 30 of 30 | 2 | 6 | 22 |
| `pcbench:all` | 996 | 996 of 996 | 595 | 140 | 261 |
| `ergogen-bench:required` | 2 | 2 of 2 | 0 | 0 | 2 |
| `ergogen-bench:corpus` | 7 | 5 of 7 | 1 | 0 | 6 |
| `ergogen-bench:harvest` | 21 | 21 of 21 | 6 | 0 | 15 |
| `ergogen-bench:split` | 23 | 23 of 23 | 1 | 5 | 17 |
| `ergogen-bench:diy` | 54 | 54 of 54 | 1 | 7 | 46 |
| `ergogen-bench:all` | 107 | 105 of 107 | 9 | 12 | 86 |

Time comparisons cover every finished board regardless of `freerouting_verify`. Do not read the Freerouting column as a quality comparison because of the `verify-error` entries.

## Phase breakdown

In-process `result.timings` summed over all 1,101 clean `ergogen-autorouter` runs equals 7570.41 s. Total Node process wall-clock time is higher (7801.96 s) because it includes process startup and file reads and writes.

| Phase | Total (s) | % of total | Mean per board (s) |
| --- | ---: | ---: | ---: |
| `parse` | 95.71 | 1.26 % | 0.087 |
| `lattice` | 136.24 | 1.80 % | 0.124 |
| `padAccess` | 189.23 | 2.50 % | 0.172 |
| `negotiate` | 7024.20 | 92.78 % | 6.380 |
| `cleanup` | 35.26 | 0.47 % | 0.032 |
| `verify` | 86.07 | 1.14 % | 0.078 |
| `total` | 7570.41 | 100.00 % | 6.876 |

`negotiate` dominates 1,093 of the 1,101 runs. On the remaining 8 short runs (0.24 s to 6.21 s), `parse` (5 boards) or `padAccess` (3 boards) takes the largest share.

## Slowest 15 boards

Sorted by `ergogen-autorouter` wall-clock time.

| # | Board | Suite | Layers | Routable nets | Size (mm) | Ergogen (s) | Freerouting (s) | Ratio | Bottleneck phase |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | `P8000_WDC_Emulator_P8000_WDC_Emulator` | `pcbench:C` | 2 | 72 | 144.0 × 160.4 | 504.96 | 528.03 | 0.96 | negotiate (502830 ms) |
| 2 | `MonApollo_digital-board` | `pcbench:D` | 2 | 244 | 200.0 × 150.0 | 497.32 | 1705.31 | 0.29 | negotiate (495370 ms) |
| 3 | `kitspace_120-channel-pogo-pin-board` | `pcbench:C` | 4 | 130 | 108.2 × 73.2 | 459.72 | 631.33 | 0.73 | negotiate (458197 ms) |
| 4 | `boatcontrol_NonLatchingNO30A` | `pcbench:C` | 4 | 48 | 153.0 × 114.0 | 340.14 | 159.86 | 2.13 | negotiate (329900 ms) |
| 5 | `Own-Mailbox-Hardware_mailbox-before` | `pcbench:C` | 4 | 74 | 50.0 × 50.0 | 320.53 | 146.70 | 2.19 | negotiate (318308 ms) |
| 6 | `freeDSPx-AMP-x4_freeDSPx-AMPx4` | `pcbench:D` | 2 | 77 | 60.0 × 100.0 | 254.90 | 863.46 | 0.29 | negotiate (252013 ms) |
| 7 | `PDB_OSD_HARDWARE_Quadcopter Power Board` | `pcbench:B` | 4 | 34 | 38.0 × 44.6 | 183.35 | 200.27 | 0.92 | negotiate (180051 ms) |
| 8 | `DronPi_dronPi` | `pcbench:D` | 2 | 125 | 85.2 × 56.1 | 183.11 | 1579.60 | 0.12 | negotiate (178154 ms) |
| 9 | `diy-byrantk-alpha` | `ergogen-bench:diy` | 2 | 104 | 313.1 × 121.4 | 174.66 | 48.99 | 3.56 | negotiate (173328 ms) |
| 10 | `kitspace_minisumo_v3` | `pcbench:B` | 2 | 48 | 98.9 × 78.0 | 127.01 | 57.85 | 2.20 | negotiate (126296 ms) |
| 11 | `headstage-adapter_headstage adapter` | `pcbench:D` | 4 | 66 | 21.4 × 52.9 | 119.24 | 119.94 | 0.99 | negotiate (118401 ms) |
| 12 | `slushengine-modelx_slushengine_modelx` | `pcbench:D` | 2 | 117 | 261.0 × 100.0 | 114.13 | 1036.07 | 0.11 | negotiate (112291 ms) |
| 13 | `DSKY-alarm-panel-replica_DSKY_alarm` | `pcbench:B` | 2 | 58 | 57.8 × 101.6 | 81.66 | 105.59 | 0.77 | negotiate (80876 ms) |
| 14 | `FreeSmartEEG__autosave-AD7779 for Intel Edison umdk` | `pcbench:C` | 2 | 50 | 70.9 × 127.0 | 75.45 | 1203.98 | 0.06 | negotiate (74169 ms) |
| 15 | `diy-blossom-arisu` | `ergogen-bench:diy` | 2 | 119 | 339.1 × 118.7 | 72.28 | 91.27 | 0.79 | negotiate (70815 ms) |

## Worst 15 slowdown outliers

Sorted by ratio (`ergogen-autorouter` time divided by Freerouting time), highest first. A ratio above `1` means Freerouting was faster.

| # | Board | Suite | Layers | Routable nets | Size (mm) | Ergogen (s) | Freerouting (s) | Ratio | Bottleneck phase |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | `diy-byrantk-alpha` | `ergogen-bench:diy` | 2 | 104 | 313.1 × 121.4 | 174.66 | 48.99 | 3.56 | negotiate (173328 ms) |
| 2 | `kitspace_minisumo_v3` | `pcbench:B` | 2 | 48 | 98.9 × 78.0 | 127.01 | 57.85 | 2.20 | negotiate (126296 ms) |
| 3 | `Own-Mailbox-Hardware_mailbox-before` | `pcbench:C` | 4 | 74 | 50.0 × 50.0 | 320.53 | 146.70 | 2.19 | negotiate (318308 ms) |
| 4 | `boatcontrol_NonLatchingNO30A` | `pcbench:C` | 4 | 48 | 153.0 × 114.0 | 340.14 | 159.86 | 2.13 | negotiate (329900 ms) |
| 5 | `USB-TypeC-breakout-board_USB-TypeC-breakout-board` | `pcbench:B` | 2 | 18 | 50.0 × 50.0 | 43.41 | 32.14 | 1.35 | negotiate (42826 ms) |
| 6 | `Amiga-A1012-PCB_Amiga-A1012` | `pcbench:B` | 2 | 28 | 73.8 × 78.2 | 21.47 | 17.42 | 1.23 | negotiate (20873 ms) |
| 7 | `diy-flan42-left` | `ergogen-bench:diy` | 2 | 39 | 131.4 × 91.3 | 54.70 | 48.32 | 1.13 | negotiate (52623 ms) |
| 8 | `Shift-in-32-HC165_shift-in` | `pcbench:A` | 2 | 42 | 109.2 × 38.1 | 17.26 | 17.04 | 1.01 | negotiate (13356 ms) |
| 9 | `headstage-adapter_headstage adapter` | `pcbench:D` | 4 | 66 | 21.4 × 52.9 | 119.24 | 119.94 | 0.99 | negotiate (118401 ms) |
| 10 | `kitspace_Control%20Board` | `pcbench:A` | 2 | 82 | 154.0 × 175.0 | 55.90 | 56.36 | 0.99 | negotiate (54981 ms) |
| 11 | `fifogfx_c64cart` | `pcbench:B` | 2 | 42 | 58.4 × 80.0 | 42.25 | 42.71 | 0.99 | negotiate (35126 ms) |
| 12 | `P8000_WDC_Emulator_P8000_WDC_Emulator` | `pcbench:C` | 2 | 72 | 144.0 × 160.4 | 504.96 | 528.03 | 0.96 | negotiate (502830 ms) |
| 13 | `PDB_OSD_HARDWARE_Quadcopter Power Board` | `pcbench:B` | 4 | 34 | 38.0 × 44.6 | 183.35 | 200.27 | 0.92 | negotiate (180051 ms) |
| 14 | `diy-blossom-arisu` | `ergogen-bench:diy` | 2 | 119 | 339.1 × 118.7 | 72.28 | 91.27 | 0.79 | negotiate (70815 ms) |
| 15 | `kitspace_piezo_amplifier` | `pcbench:A` | 2 | 27 | 200.7 × 103.8 | 19.22 | 24.38 | 0.79 | negotiate (18573 ms) |

## Web Worker overhead

Five keyboard boards ran directly in Node and through `@ceoloide/ergogen-autorouter/worker` with `repeat=3` on Node `v24.24.0`, recorded `2026-12-21T09:39:40.750Z`. One-off worker startup (`worker_init_ms`) is `113.8 ms`. `ses_identical` checks whether direct and worker SES outputs match byte for byte.

| Board | Direct median (ms) | Worker median (ms) | Overhead (ms) | Overhead | `ses_identical` |
| --- | ---: | ---: | ---: | ---: | ---: |
| `corney-island-wired` | 17567.5 | 17838.4 | +270.9 | +1.54 % | `true` |
| `corney-island-wireless` | 1998.9 | 1805.0 | -193.9 | -9.70 % | `true` |
| `diy-flan42-left` | 45822.6 | 44906.2 | -916.4 | -2.00 % | `true` |
| `diy-artsey-ergo` | 1516.6 | 1447.4 | -69.2 | -4.56 % | `true` |
| `ergogen-example-reviung41` | 5173.9 | 5069.8 | -104.0 | -2.01 % | `true` |

Worker overhead stays inside normal run-to-run variation, and output bytes match on every board.

## Implications for browser integrations

- A typical keyboard board finishes in about 5 seconds (median 5.11 s, p90 13.30 s across `ergogen-bench`).
- Corney Island Wireless finishes in 2.92 s and Corney Island Wired finishes in 18.46 s in the paired sweep.
- The slowest clean DIY keyboard (`diy-byrantk-alpha`) takes 174.66 s.
- Worker message overhead is negligible, so always run `autoroute` inside `@ceoloide/ergogen-autorouter/worker`, display `onProgress` updates, and wire `AbortSignal` to a cancel button. Omit `timeLimitMs` unless your application accepts machine-dependent output.

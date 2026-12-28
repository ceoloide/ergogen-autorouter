# Contributing to ergogen-autorouter

Follow this guide to set up the repository, obey the clean-room policy, add tested changes, and run optional corpus benchmarks.

## Local setup

Install Node 22 or newer and pnpm 11, then install dependencies and run the three verification gates.

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

All three commands must exit with status `0` before you open or update a pull request.

## Strict clean-room policy

`ergogen-autorouter` is a clean-room MIT-licensed library bundled into MIT-licensed Ergogen UI. Follow these rules on every change:

- **Never** read, inspect, quote, translate, port, or derive code from Freerouting's source code, any other GPL-licensed router, or KiCad's source code.
- Allowed inputs are public Specctra DSN and SES specifications, public KiCad file format specifications, published routing and computational geometry algorithms (maze routing, A*, PathFinder negotiated congestion, R-tree or bucket-grid indexing), hand-written synthetic fixtures, black-box corpus boards (`.dsn`, `.json`, `.kicad_pcb`, `.kicad_dru`, `.kicad_pro`), and KiCad executed as a black-box application.
- Add zero runtime dependencies to the core library. Every development dependency must use a permissive license (MIT, Apache-2.0, BSD, or ISC).
- Never commit external corpus files, outer-loop scripts, local hostnames, quota readings, or credentials into this repository.

## Codebase rules

- **Strict TypeScript.** Keep `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, and `isolatedModules` enabled. Do not use `any` or suppressed type errors.
- **No skipped or weakened tests.** Do not add `.skip`, `.todo`, or loosened assertions to pass CI.
- **Browser purity and determinism.** Code in `src/` outside `src/cli/` must not import Node built-ins or external packages, and must not use `Date`, `Math.random`, or engine-dependent `Math` trigonometry, exponent, or logarithm methods. Use `src/geom/trig.ts` for rotations and keep `performance`, `setTimeout`, and `setInterval` inside `src/router/clock.ts`.
- **One-way module layering.** Respect the import matrix enforced by `test/purity.test.ts` (documented in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#repository-layout-and-module-layering)).
- **Browser-safe build.** `pnpm build` runs `scripts/check-dist.mjs` to reject non-relative imports outside `dist/cli/`, imports into `dist/cli/`, and missing `exports` or `bin` files.

## Adding features, fixes, and tests

1. Add a minimal hand-written synthetic fixture under `test/fixtures/` rather than copying an external corpus board.
2. Write deterministic unit tests for each new behavior.
3. For every routing change, include an end-to-end DSN to SES test that checks the result with `verifySes` (zero router-introduced violations and expected connectivity).
4. If you change any public export or TypeScript type, update `test/api-surface.test.ts` and [docs/API.md](docs/API.md) in the same pull request.
5. Keep Node-only commands and benchmark logic under `src/cli/`.

Run `pnpm test:watch` during development, or target a single suite with `pnpm exec vitest run test/router`.

## Running external corpus benchmarks

CI runs unit tests against synthetic fixtures only because the PCBench and `ergogen-bench` corpora are not checked into this repository. Run corpus benchmarks locally when changing routing behavior, KiCad export, or performance.

Set these environment variables (or pass the matching flags):

- `PCBENCH_DIR` pointing at the PCBench fixtures directory.
- `PCBENCH_BASELINE_JSON` pointing at the baseline results JSON metadata file.
- `ERGOGEN_BENCH_DIR` pointing at your `ergogen-bench` checkout.

Every corpus read goes through `openCorpusFile` in `src/cli/bench/corpus.ts`, which resolves symbolic links, rejects paths outside the configured roots, and permits only `.dsn`, `.json`, `.kicad_pcb`, `.kicad_dru`, and `.kicad_pro` files.

Build first, then run the target suites:

```sh
pnpm build
pnpm bench route --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --ergogen-set smoke
pnpm bench route --set parity --pcbench-dir "$PCBENCH_DIR"
pnpm bench route --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --board ceoloide_corney_island_wired --repeat 2 --via-worker
pnpm bench kicad-export --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --ergogen-set goal --variant both
pnpm bench kicad-roundtrip --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --ergogen-set goal --variant both --dru --repeat 2
```

Quote the summary lines in your pull request description when a change touches routing or KiCad conversion.

To record a new performance comparison against Freerouting 2.6.0, follow the methodology in [bench/perf/README.md](bench/perf/README.md) and write a new JSON file instead of editing an existing record.

## Pull request checklist

- `pnpm typecheck`, `pnpm test`, and `pnpm build` pass.
- No GPL source code was read, and no corpus files or secrets were added.
- Routing changes include deterministic unit tests plus DSN to SES verifier tests.
- Public API or CLI changes update `test/api-surface.test.ts` and the matching files under `docs/`.
- Documentation-only pull requests automatically skip the Node verification job in `.github/workflows/ci.yml`.

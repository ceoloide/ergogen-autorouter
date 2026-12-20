# Plan: ergogen-autorouter milestone-to-task breakdown (M0–M8)

Base: `origin/main` at `a564b019247f434c02ca5a22ec099aeb598d73f7`. Every `file:line` below was read at that commit. "ARCH" means `docs/ARCHITECTURE.md`.

## 1. Problem, goals, non-goals

**Problem.** ARCH defines milestones M0–M8 (ARCH:541-551) and 18 coarse slices S01–S18 (ARCH:567-687). Six of the slices are too large for one reviewable pull request, one lists commands that cannot exist when it is scheduled, and none states the signatures that the next slice compiles against. The repository has no milestones and no issues (`gh api repos/ceoloide/ergogen-autorouter/milestones` returns `[]`; the issue list is empty).

**Goals.**
- A dependency-ordered backlog of PR-sized issues for `ceoloide/ergogen-autorouter`, one companion issue for `ceoloide/ergogen-bench`, and placeholder issues for M7 and M8.
- For every issue: owned files, the exact exported signatures later issues depend on, testable acceptance criteria, and exact verification commands.
- Explicit, checked parallel pairs, so two `dispatch` Coordinators can run at once without touching the same file.
- One JSON block from which a script creates every milestone, issue and Project #4 item without transcription.

**Non-goals.**
- Changing the architecture, the milestone exit criteria, or any decision in ARCH §6 (ARCH:689-691). Where this plan pins something ARCH leaves open, or moves work between slices, §3.2 lists it.
- Writing code, creating issues, or editing either repository. This is a read-only plan.
- Breaking down M7 and M8: ARCH says "re-plan at entry" for both (ARCH:550-551, 685-687).

## 2. Codebase findings

**ergogen-autorouter at the base commit**
- No product code: `src/index.ts:1` exports only `VERSION`, and `test/smoke.test.ts:1-8` checks it. Of the paths named under "Files owned" in §5, only `package.json`, `src/index.ts`, `.gitignore` and `README.md` exist today.
- `package.json:19-24` has four scripts; `typecheck` is `tsc --noEmit` (`:21`) and `build` is `tsc -p tsconfig.build.json` (`:20`). There is one export, `"."` (`:10-15`), no `bin`, `private: true` (`:6`), and dev dependencies only (`:25-29`).
- `tsconfig.json:17` includes `src`, `test` and `vitest.config.ts` in one project with Node types available, so a `node:` import in core type-checks today (ARCH:49). `tsconfig.json:6` enables the `WebWorker` lib; `:8`, `:9` and `:14` set `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` and `isolatedModules`.
- `tsconfig.build.json:9,11` emits all of `src/`, so `src/cli/` lands in `dist/cli/`.
- `vitest.config.ts:5` runs `test/**/*.test.ts`. `.github/workflows/ci.yml:20-23` runs install, typecheck, test, build. CI has no corpus, so corpus gates cannot run there.
- `.gitignore:1-5` has no entry for bench output.
- `AGENTS.md:7` forbids reading GPL router source; `AGENTS.md:18` keeps Node code under `src/cli/`; `AGENTS.md:30-36` sets the three gates, bans `any` and skipped tests, requires DSN → SES plus DRC tests per routing feature, and bans outer-loop tooling in this repo.

**ARCH facts this breakdown relies on**
- Module dependencies run one way (ARCH:62), and `verify/` shares only `geom/` and `model/` with the router (ARCH:85).
- S08 depends only on S07 (ARCH:616) but lists `route` and `bench … route` (ARCH:617), which need `autoroute`, first delivered by S10 (ARCH:637).
- S06 lists a dependency on S05 (ARCH:602), yet connectivity needs no SES code; `verifySes` belongs to S07 (ARCH:610).
- S11 owns `net-order.ts` and "entry-segment counters" (ARCH:644-645), but the sequential router of S10 needs a net order, and M1 forbids `internal-legality` diagnostics (ARCH:544), which requires entry segments to be blocked by foreign routed copper already in S10.
- The public API names `RouteProgress`, `AutorouterClient` and `SerializableOptions` without defining them (ARCH:412, 426, 446).
- Verification commands are fixed in ARCH:528-533; set names used there are `parity`, `a-2l-noplane` (ARCH:634), `tier-a` (ARCH:669), `tier-b` (ARCH:676).

**Outside the repository (read-only checks made for this plan)**
- Project #4 (`gh project field-list 4 --owner ceoloide`) has single-select fields `Priority` (P0, P1, P2, P3), `Size` (S, M, L), `Phase` (Foundation, Core Router, PCBench Parity, Corney Island, KiCad 10 IO, Deferred Advanced, Infra), `PCBench Tier` (N/A, Tier T, Tier A, Tier B, Tier C, Tier D, Tier S, Ergogen Bench) and `Status` (Todo, In Progress, Done). The JSON uses exactly these option names.
- `ceoloide/ergogen-bench`: each board is `boards/<board-id>/` with `board.json`, `unrouted.dsn`, `unrouted.kicad_pcb`; the two Corney boards also have `board.kicad_dru` and `reference.ses`. `board.json` already carries `routable_nets` (98, 74) and `rule_profile` (`edge_clearance_um: 500`, `hole_clearance_um: 280`). `boards/catalog.json` marks boards `required-goal` or `ergogen-corpus`. The repository has no `tools/` directory, no milestones and no issues. Its `README.md:7-8` still gives 323 and 306 nets.
- Both Corney `unrouted.dsn` files hold 204 and 211 `(wire` entries and no plane, as ARCH states. Their header says `host_version "9.0.7+1"` while `board.json` says `kicad_export_version: 10.0.9` (open decision OB3).
- The PCBench fixture directory holds `catalog.json` plus one directory per board with `unrouted.dsn` and `reference-routed.dsn`. A catalog entry carries `tier`, `timeout_budget`, `tags`, and `reference.kicad_drc_breakdown.unconnected_count`. A baseline record carries `fixture.sha256`, `quality.unrouted_connections`, `quality.router_introduced_violations`, `quality.pre_existing_violations` and `exit.timed_out`. Only these metadata files were opened; no source file of that checkout was read.
- The local `kicad-cli` is 9.0.9, so the external KiCad 10 gate needs a KiCad 10 runtime (open decision OB4).

## 3. Breakdown design

### 3.1 Slice to task map

| ARCH slice | Tasks | Why split, or not |
|---|---|---|
| S01 core-boundary | T01 | One small PR. It also gains the layering test (B1). |
| S02 dsn-parser | T02 | One dialect and one consumer; a lexer/document split buys no parallelism. |
| S03 geometry-kernel | T03, T04 | Point-level code (units, exact primitives, trig, transform) and the shape kernel plus index are separately testable; T04 runs beside T02. |
| S04 board-model | T05, T06 | T05 defines every shared type and builds the Board; T06 is a pure Board → Board normalisation pass plus the rule lookup. T06 runs beside T07. |
| S05 ses-io | T07 | One PR. |
| S06 verify-connectivity | T08 | One PR. |
| S07 verify-clearance | T09 | One PR; the checks share fixtures and the `origin` split. |
| S08 cli-bench | T10, T11, (T16) | T10 is CLI, runner, manifest and the parse gate; T11 is calibration and the M0 exit gate; the `route` commands move to T16 (B4). |
| S09 routing-lattice | T12, T13 | Static maps and pad access are each a large, separately testable unit. T12 needs no CLI, so it runs beside T10 and T11. |
| S10 sequential-router | T14, T15, T16 | Search with occupancy; pipeline with public API; the bench gate and the M1 exit. |
| S11 negotiation | T17, T18 | Cleanup is a pure function that runs beside the whole router core; T18 is negotiation and the M2 routing gate. |
| S12 worker-adapter | T19 | One PR, beside T18. |
| S13 corney-island | T21 | One PR: the feature is small once components come from the shared connectivity rule; the gate is the work. |
| decision O3 | T20 | The external KiCad 10 gate, in `ceoloide/ergogen-bench`. |
| S14 planes-multilayer | T22, T23 | Access with the full-parity access gate, then routing with the Tier A gate: two gates, two PRs. |
| S15 tier-b-parity | T24 | Gate-defined tuning; serial by nature. |
| S16 tier-cd-parity | T25 | Gate-defined tuning plus the API freeze. |
| S17, S18 | T26, T27 | Placeholders; re-plan at entry. |

That is 24 coding issues for M0–M6, one ergogen-bench issue, and two placeholders: 27 issues.

### 3.2 Decisions this breakdown makes

Each item either pins something ARCH leaves open or moves work between slices. None changes an algorithm, an exit criterion or an operator decision.

| # | Decision | Reason |
|---|---|---|
| B1 | Functions that combine modules live at the index layer: `verifyDsn` and `verifySes` in `src/api.ts`, `autoroute` in `src/autoroute.ts`. `verify/` and `router/` import only `geom/`, `dsn/` and `model/`. T01 tests this. ARCH's file lists put the wrappers in `src/verify/verify.ts` and the pipeline in `src/router/route.ts` (ARCH:611, 638). | It makes ARCH:62 and ARCH:85 a test instead of a convention. Behaviour is unchanged. |
| B2 | Types shared by `ses/`, `verify/` and `router/` live in `model/`: `Wire`, `Via`, `Wiring`, `ItemOrigin`, `NetConnectivity` (T05) and `RuleOptions`, `Rules` (T06). | Sibling modules may not import each other under B1. |
| B3 | T08 does not depend on the SES task. | Connectivity imports no SES code (ARCH:602 lists the dependency; ARCH:604 lists no SES file). |
| B4 | `route` and `bench route` move from S08 to T16, after `autoroute` exists. | S08 is scheduled before S10 (ARCH:616, 637). A stub `autoroute` would be silent incompleteness. |
| B5 | `net-order.ts` moves from S11 to T15, and entry-segment occupancy counters from S11 to T14. | The sequential router needs an order, and M1 forbids `internal-legality` diagnostics (ARCH:544). |
| B6 | Cleanup is `cleanupWiring(board, routed): Wiring`, a pure function over geometry (T17). | It then depends only on T09 and can run beside T10–T16. Plane-drop preservation is still added in T23, as ARCH:665 requires. |
| B7 | The router receives its initial net components from `netConnectivity`, computed by the pipeline and passed in. | Router and verifier then cannot disagree about which pads are already connected, the same reasoning as invariant 9 (ARCH:492). |
| B8 | `bench route` on an ergogen-bench board takes the rule profile from flags, else from `board.json` `rule_profile`. | Decision O7 says the profile belongs in `board.json` "until then the bench takes flags" (ARCH:504); it is there now. The ARCH command with flags (ARCH:533) still works. |
| B9 | `RouteProgress` (T15), `AutorouterClient` and `SerializableOptions` (T19) get concrete shapes. | ARCH names them without defining them. |
| B10 | The M1 access gate covers the 117 `a-2l-noplane` boards; the 996-board census is reported in T13 and gated in T22. | The M1 table row still names 996 boards (ARCH:544), but the round-3 resolution moved the full-parity gate to S14 (ARCH:634, 669, 690). |
| B11 | `DsnDocument` carries what its typed tree does not model: `unknownKeywords` (path and position of every unknown keyword) and each padstack's `attach` value (T02). | `buildBoard(document)` owns the one table of unsupported constructs (ARCH:118) and receives only the document, so the table can diagnose only what the document holds. The constructs ARCH:114 records as absent have no typed field. |
| B12 | `RouteSession.drop` resolves an offending `wiring()` item to its connections by copper overlap, and an item with no owner rips every connection of its net (T15). The rule is the same when `wiring()` returns cleaned copper (T18). | Cleanup merges wires across connections, so an index into the cleaned wiring names no single connection. Every non-empty `drop` then removes copper, which is what ends the final exact check (ARCH:314). |
| B13 | M2 closes on one command over the combined code, `bench route --set a-2l-noplane --repeat 2 --via-worker`, run by whichever of T18 and T19 merges second. T21 runs it again as its regression line. | T18 and T19 are parallel and share no file, so neither PR alone runs negotiated routing through the worker protocol, which the M2 exit requires (ARCH:545). |
| A1 | "Connected pad" in the normalisation rules means a pad of a net with two or more pads. | ARCH does not define it. T10 prints each rule's corpus trigger count next to the ARCH figure (ARCH:181-184), so a wrong reading shows. |

### 3.3 Dependency order and parallel pairs

```
T01 → T02 ─────────┐
T01 → T03 → T04 ───┴→ T05 → T06 → T08 ─┐
                      T05 → T07 ───────┴→ T09
T09 → T10 → T11 ─┐
T09 → T12 ───────┴→ T13 → T14 → T15 → T16
T09 → T17 ──────────────────────────────┐
T16 ────────────────────────────────────┴→ T18 ─┐
T16 → T19 ──────────────────────────────────────┤
T16 → T20 ──────────────────────────────────────┴→ T21 → T22 → T23 → T24 → T25 → T26 → T27
```

A schedule for two Coordinators. Lane B is empty where the work is serial. T17 may start any time after T09, and T20 any time after T16; both are shown at their latest useful step.

| Step | Lane A | Lane B | Closes |
|---|---|---|---|
| 1 | T01 | | |
| 2 | T02 | T03, then T04 | |
| 3 | T05 | | |
| 4 | T06, then T08 | T07 | |
| 5 | T09 | | |
| 6 | T10, then T11 | T12, then T17 | M0 |
| 7 | T13, T14, T15, T16 | T17 if still open | M1 |
| 8 | T18 | T19, then T20 | M2 |
| 9 | T21 | | M3 |
| 10 | T22, T23 | | M4 |
| 11 | T24 | | M5 |
| 12 | T25 | | M6 |

T18 and T19 share no file, so the second of them to merge is not forced to rebase. Decision B13 makes it rebase and run the M2 close command on the combined code; T21, which depends on both, runs the same command again.

Files that more than one task edits, and the order the dependencies force. No two tasks in a parallel pair appear in the same row.

| File | Edited by, in order |
|---|---|
| `src/index.ts` | T02 → T08 → T09 → T15 → T19 → T25 |
| `package.json` | T01 → T10 → T19 |
| `src/api.ts` | T08 → T09 |
| `src/model/build-board.ts` | T05 → T06 |
| `src/verify/verify.ts` | T08 → T09 |
| `src/cli/bench/index.ts` | T10 → T11 → T13 → T16 |
| `src/cli/bench/route.ts`, `jobs/route.ts` | T16 → T19 → T21 |
| `src/autoroute.ts` | T15 → T16 → T18 → T21 → T23 → T24 → T25 |
| `src/router/*` core files | T12, T13, T14, T15 create them; T16, T18, T21, T22, T23, T24, T25 edit them, all serial |
| `bench/access-ledger.json` | T13 → T22 |
| `bench/parity-ledger.json` | T16 → T24 → T25 |

The gate tasks T10 and T11 may fix defects in `src/dsn`, `src/geom`, `src/model`, `src/ses` and `src/verify`. They are declared parallel only with T12 and T17, which own router files and nothing else.

### 3.4 What every issue carries

- The fields the request lists, as one metadata line, then Depends on, Parallel-safe with, Goal, Files owned, Exported contracts, Acceptance criteria and invariants, Out of scope, Verify.
- The three standing gates as the first Verify line. Corpus commands follow where the task owns a gate.
- A standing-rules footer, appended by the automation from `issue_footer` in the JSON, so each issue stands alone on GitHub: gates, clean room, core purity, fixture policy, units, the contract-amendment rule, corpus environment variables.
- Fixed diagnostic codes, because tests, ledgers and the bench match on them: `unknown-keyword`, `pn-unterminated`, `pin-ref-unresolved`, `duplicate-net-merged`, `netless-pad-adopted`, `hole-exempt`, `cutout-exempt`, `rule-area-not-enforced`, `outline-not-enforced`, `internal-legality`.

### 3.5 Alternatives rejected

| Option | Why not |
|---|---|
| One issue per ARCH slice (16) | S03, S04, S08, S09, S10 and S14 each hold two or three separately testable units, and S08 cannot deliver `route` when scheduled. |
| Split the DSN parser into lexer and document | One consumer, one dialect; it is already parallel with the geometry tasks. |
| Separate issues for Tier C, Tier D and the API freeze | Pure serial tuning on the same files; it would pass the requested ceiling of 24 for no parallelism. |
| Start plane work beside Corney | Both edit `access.ts` and `static-maps.ts`, and ARCH orders Corney first (decision O6). |
| A stub `autoroute` in M0 so `bench route` can be built early | A stub that returns nothing useful is silent incompleteness; T16 is small once `autoroute` is real. |
| Issue bodies inside the JSON | 27 bodies stored twice will drift. The JSON carries metadata and one extraction rule; the markdown section is the body. |

### 3.6 Open decisions for the operator (none blocks)

| # | Decision | Recommendation |
|---|---|---|
| OB1 | Issue count is 24, the top of the requested range. | Keep. To go lower, fold T17 into T18 and T11 into T10 (22), at the cost of the T17 parallel lane and a larger M0 gate PR. |
| OB2 | `PCBench Tier` is single-select; T25 covers Tiers C and D and the Tier T canary. | Set `Tier D`. |
| OB3 | Corney `board.json` says `kicad_export_version: 10.0.9`; both Corney DSN headers say `9.0.7+1`. | Correct the metadata. Do not re-export the DSNs before M3: the 204 / 211 wire counts and the ARCH quirk census describe the current files. No issue here touches it. |
| OB4 | T20, and the external-gate lines of T21 and T25, need KiCad 10; the local `kicad-cli` is 9.0.9. | A pinned KiCad 10.0.9 container, passed with `--kicad-cli`. How it is provisioned is the operator's choice. |
| OB5 | Labels. | Create none. Every issue gets `enhancement`; Project #4 fields carry the classification. `Phase: Infra` and `Priority: P3` stay unused. |
| OB6 | Priority scale. | P0 for everything up to the Corney product goal (M0–M3), P1 for PCBench parity (M4–M6), P2 for the placeholders. |

## 4. Risks, blast radius, verification

| # | Risk | Mitigation |
|---|---|---|
| BR1 | A later PR drifts from an earlier PR's signatures. | Signatures are in the owning issue. The contract-amendment rule in the footer makes any change explicit and atomic. The layering test (T01) blocks sideways imports. |
| BR2 | Gate issues are open-ended: T10, T11, T16, T18, T21, T22, T23, T24, T25. | Each exit bar is a command with an exit code. T24 and T25 say what a partial PR must not regress. T10, T24 and T20 name their `BLOCKED:` conditions. |
| BR3 | Corpus gates cannot run in CI. | Coder and Reviewer run them locally; the PR quotes the summary line. `bench route` records each board's SES sha256, so a reviewer can re-run a subset and compare bytes. |
| BR4 | Full gates are slow (598 Tier A boards at up to 10 minutes each). | `--jobs`; budgets are ceilings, not expected times. Report-only sets never gate. |
| BR5 | Two Coordinators collide on a file. | §3.3 lists every multi-task file and its forced order. The generator of this plan checked every declared parallel pair for disjoint `files_owned` and no dependency path. |
| BR6 | T10 and T11 change `geom`, `model` or `verify` behaviour under T12. | They share no file. A signature change follows the amendment rule and T12 rebases. |
| BR7 | Prototype figures in ARCH are wrong (ARCH risk R10). | Gates use ARCH's thresholds. Exact figures are asserted only for manifest set sizes, which come from metadata; T10 has a `BLOCKED:` condition if they do not reproduce. |
| BR8 | Clean-room contamination through tooling: the PCBench fixtures sit inside a Freerouting checkout. | T10's `openCorpusFile` accepts only `.dsn` and `.json` under the given roots and is unit-tested. No issue names a path in that checkout. |
| BR9 | KiCad 10 may have no scriptable SES import. | T20 stops with `BLOCKED:`. ARCH already makes the M3 external gate conditional on O3 (ARCH:546). |
| BR10 | Automation runs twice and duplicates issues. | Create by looking up the title prefix `T<nn> ·` and the milestone title first; update in place when found. |

**Blast radius.** Applying this plan creates 9 milestones in `ceoloide/ergogen-autorouter`, 1 (M3) in `ceoloide/ergogen-bench`, 27 issues and 27 Project #4 items. No code, branch or file changes.

**Verification of this plan.** The task sections and the JSON block are generated from one table. The generator checked: ids are sequential; every dependency points to an earlier id in the same or an earlier milestone; field values are Project #4 option names; each parallel pair is symmetric, has no dependency path between its members, and has disjoint `files_owned`; every issue heading named by the JSON occurs exactly once in this document, and the JSON block parses.

**Verification commands for the work.** Standing: `pnpm typecheck && pnpm test && pnpm build`. Milestone gates, with the task that owns each:

| Milestone | Command | Owner |
|---|---|---|
| M0 | `pnpm bench parse --pcbench-dir "$PCBENCH_DIR" --ergogen-bench-dir "$ERGOGEN_BENCH_DIR"` | T10 |
| M0 | `pnpm bench calibrate --pcbench-dir "$PCBENCH_DIR" --baseline "$PCBENCH_BASELINE_JSON"` | T11 |
| M1 | `pnpm bench access --set a-2l-noplane --pcbench-dir "$PCBENCH_DIR"` | T13 |
| M1 | `pnpm bench route --set a-2l-noplane --min-clean 0.6 --repeat 2 --pcbench-dir "$PCBENCH_DIR"` | T16 |
| M2 | `pnpm bench route --set a-2l-noplane --repeat 2 --pcbench-dir "$PCBENCH_DIR"` | T18 |
| M2 | `pnpm bench route --set a-2l-noplane --via-worker --report-only --pcbench-dir "$PCBENCH_DIR"` | T19 |
| M2 close | `pnpm bench route --set a-2l-noplane --repeat 2 --via-worker --pcbench-dir "$PCBENCH_DIR"` | T18 or T19, whichever merges second; again by T21 |
| M3 | `pnpm bench route --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --board corney-island-wired --edge-clearance 500 --hole-clearance 280 --repeat 2 --via-worker` (and `-wireless`) | T21 |
| M3 | `python3 tools/kicad10-drc-gate/drc_gate.py --board boards/corney-island-wired --ses <routed.ses>` (and `-wireless`), strict mode: no `--allow-unconnected` | T20, run by T21 |
| M4 | `pnpm bench access --set parity --pcbench-dir "$PCBENCH_DIR"` | T22 |
| M4 | `pnpm bench route --set tier-a --pcbench-dir "$PCBENCH_DIR"` | T23 |
| M5 | `pnpm bench route --set tier-b --pcbench-dir "$PCBENCH_DIR"` | T24 |
| M6 | `pnpm bench route --set parity --pcbench-dir "$PCBENCH_DIR"` | T25 |

## 5. Execution plan: issues T01–T27

Each section below is a ready-to-dispatch contract and is, verbatim, the body of its GitHub issue.

| ID | Issue | Repo | M | P | Size | Phase | Tier | Depends on | Parallel-safe with |
|---|---|---|---|---|---|---|---|---|---|
| T01 | core-boundary | autorouter | M0 | P0 | S | Foundation | N/A | none | none |
| T02 | dsn-parser | autorouter | M0 | P0 | L | Foundation | N/A | T01 | T03, T04 |
| T03 | geom-core | autorouter | M0 | P0 | M | Foundation | N/A | T01 | T02 |
| T04 | geom-shapes | autorouter | M0 | P0 | L | Foundation | N/A | T03 | T02 |
| T05 | board-model | autorouter | M0 | P0 | L | Foundation | N/A | T02, T04 | none |
| T06 | model-rules | autorouter | M0 | P0 | M | Foundation | N/A | T05 | T07 |
| T07 | ses-io | autorouter | M0 | P0 | M | Foundation | N/A | T05 | T06, T08 |
| T08 | verify-connectivity | autorouter | M0 | P0 | M | Foundation | N/A | T06 | T07 |
| T09 | verify-clearance | autorouter | M0 | P0 | L | Foundation | N/A | T07, T08 | none |
| T10 | cli-bench | autorouter | M0 | P0 | L | Foundation | N/A | T09 | T12, T17 |
| T11 | bench-calibrate | autorouter | M0 | P0 | M | Foundation | N/A | T10 | T12, T17 |
| T12 | routing-lattice | autorouter | M1 | P0 | L | Core Router | N/A | T09 | T10, T11, T17 |
| T13 | pad-access | autorouter | M1 | P0 | L | Core Router | Tier A | T11, T12 | T17 |
| T14 | search-occupancy | autorouter | M1 | P0 | L | Core Router | N/A | T13 | T17 |
| T15 | sequential-router | autorouter | M1 | P0 | L | Core Router | N/A | T14 | T17 |
| T16 | bench-route | autorouter | M1 | P0 | M | Core Router | Tier A | T15 | T17 |
| T17 | cleanup | autorouter | M2 | P0 | S | Core Router | N/A | T09 | T10, T11, T12, T13, T14, T15, T16, T20 |
| T18 | negotiation | autorouter | M2 | P0 | L | Core Router | Tier A | T16, T17 | T19, T20 |
| T19 | worker-adapter | autorouter | M2 | P0 | M | Core Router | N/A | T16 | T18, T20 |
| T20 | kicad10-drc-gate | bench | M3 | P0 | M | Corney Island | Ergogen Bench | T16 | T17, T18, T19 |
| T21 | corney-island | autorouter | M3 | P0 | L | Corney Island | Ergogen Bench | T18, T19, T20 | none |
| T22 | plane-access | autorouter | M4 | P1 | L | PCBench Parity | Tier A | T21 | none |
| T23 | plane-routing | autorouter | M4 | P1 | L | PCBench Parity | Tier A | T22 | none |
| T24 | tier-b-parity | autorouter | M5 | P1 | L | PCBench Parity | Tier B | T23 | none |
| T25 | tier-cd-parity | autorouter | M6 | P1 | L | PCBench Parity | Tier D | T24 | none |
| T26 | kicad10-io | autorouter | M7 | P2 | L | KiCad 10 IO | N/A | T25 | none |
| T27 | deferred-features | autorouter | M8 | P2 | L | Deferred Advanced | Tier S | T26 | none |

### T01 · core-boundary: make core purity, layering and browser-safe build mechanical

`Repo` ceoloide/ergogen-autorouter · `Milestone` M0 · `Priority` P0 · `Size` S · `Phase` Foundation · `PCBench Tier` N/A · `Slice` S01

- **Depends on:** none
- **Parallel-safe with:** none (serial path)

**Goal.** Turn "no Node in core", "deterministic core", "one-way module layering" and "browser-safe build" into compile-time, test-time and build-time facts before any product code exists.

**Files owned:** `tsconfig.core.json`, `scripts/check-dist.mjs`, `package.json`, `test/purity.test.ts`, `test/check-dist.test.ts`, `.gitignore`

**Exported contracts**

```text
package.json scripts
  "typecheck": "tsc -p tsconfig.core.json && tsc --noEmit"
  "build":     "tsc -p tsconfig.build.json && node scripts/check-dist.mjs"
tsconfig.core.json   extends ./tsconfig.json; compilerOptions.types = [];
                     include ["src/**/*.ts"]; exclude ["src/cli/**"]
node scripts/check-dist.mjs [distDir=dist]     exit 0 | 1; one line per violation on stderr
.gitignore           + bench-out/              (default output directory of every bench command)

test/purity.test.ts rule table, applied to src/** outside src/cli/**
  banned everywhere   node: and bare Node built-in imports; Math.random; Date;
                      Math.{sin,cos,tan,asin,acos,atan,atan2,sinh,cosh,tanh,exp,expm1,log,log2,log10,log1p,pow,cbrt,hypot}
  only in src/router/clock.ts   performance, setTimeout, setInterval
  layering (import specifiers)  geom -> nothing | dsn -> nothing | model -> geom, dsn
                                ses, verify, router -> geom, dsn, model (never each other)
                                src/*.ts (index layer) -> any module except cli | worker -> index layer only
                                (imports inside one module are always allowed; cli may import anything)
```

**Acceptance criteria and invariants**

- The purity scanner is a function with its own unit tests: one violating snippet per banned token and per layering rule fails, and a clean snippet passes. The rules are path-prefix based, so they are in force before the directories exist.
- `test/check-dist.test.ts` runs the script on temporary directories and gets exit 1 for each of: a non-relative import specifier outside `cli/`; a relative import that reaches into `cli/`; a `package.json` `exports` or `bin` target without its `.js` or `.d.ts`.
- The core project compiles no file under `test/` and not `vitest.config.ts`.
- A `node:fs` import and a `process` reference in a file under `src/` outside `src/cli/` each fail `pnpm typecheck`; the PR description shows both failing outputs from a temporary violation.
- No product code, no `bin`, no `./worker` export, no bundler, no new dependency. `src/index.ts` is untouched.

**Out of scope.** Product code; CLI; any change to CI (`.github/workflows/ci.yml` already runs the three gates).

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
! pnpm exec tsc -p tsconfig.core.json --listFilesOnly | grep -E '/test/|vitest\.config'
```

### T02 · dsn-parser: Specctra lexer with KiCad quirks and typed DsnDocument

`Repo` ceoloide/ergogen-autorouter · `Milestone` M0 · `Priority` P0 · `Size` L · `Phase` Foundation · `PCBench Tier` N/A · `Slice` S02

- **Depends on:** T01
- **Parallel-safe with:** T03, T04 (disjoint files, no dependency either way)

**Goal.** Lexer, S-expression reader and typed `DsnDocument` for exactly the dialect of ARCHITECTURE §3.2, with diagnostics. Numbers stay decimal source strings.

**Files owned:** `src/dsn/**`, `src/index.ts`, `test/dsn/**`, `test/fixtures/dsn/**`, `test/helpers/fixtures.ts`

**Exported contracts**

```ts
// src/dsn/diagnostics.ts
export interface SourcePos { readonly line: number; readonly column: number }          // 1-based
export interface Diagnostic { readonly severity: 'error' | 'warning'; readonly code: string;
  readonly message: string; readonly path?: string; readonly pos?: SourcePos }
export class DsnParseError extends Error { readonly diagnostics: readonly Diagnostic[] }
// src/dsn/sexpr.ts  (reused by the SES parser in T07)
export interface Segment { readonly text: string; readonly quoted: boolean }
export type SExpr = SAtom | SList;
export interface SAtom { readonly kind: 'atom'; readonly text: string; readonly segments: readonly Segment[]; readonly pos: SourcePos }
export interface SList { readonly kind: 'list'; readonly head: string; readonly items: readonly SExpr[]; readonly pos: SourcePos;
  readonly raw?: string }                                      // raw: the free-text value of (PN ...) only
export function readSExpr(text: string): { root?: SList; diagnostics: Diagnostic[] };
// src/dsn/document.ts   Dec = the decimal number exactly as written in the file
export type Dec = string;
export interface DsnXY { readonly x: Dec; readonly y: Dec }
export type DsnShape =
  | { readonly kind: 'circle';  readonly layer: string; readonly diameter: Dec; readonly center?: DsnXY }
  | { readonly kind: 'rect';    readonly layer: string; readonly a: DsnXY; readonly b: DsnXY }
  | { readonly kind: 'path';    readonly layer: string; readonly width: Dec; readonly points: readonly DsnXY[] }
  | { readonly kind: 'polygon'; readonly layer: string; readonly width: Dec; readonly points: readonly DsnXY[] };
export interface DsnRule { readonly width?: Dec; readonly clearances: readonly { readonly value: Dec; readonly type?: string }[] }
export interface DsnLayer { readonly name: string; readonly type: string; readonly index?: Dec }
export interface DsnArea { readonly id: string; readonly shape: DsnShape; readonly windows: readonly DsnShape[] }
export interface DsnPlace { readonly ref: string; readonly x: Dec; readonly y: Dec; readonly side: 'front' | 'back';
  readonly rotation: Dec; readonly pn?: string }
export interface DsnPin { readonly padstack: string; readonly rotation?: Dec; readonly name: string; readonly x: Dec; readonly y: Dec }
export interface DsnPinRef { readonly text: string; readonly segments: readonly Segment[] }
export interface DsnDocument {
  readonly id: string;
  readonly parser: { readonly hostCad?: string; readonly hostVersion?: string };
  readonly resolution: { readonly unit: string; readonly value: Dec }; readonly unit: string;
  readonly structure: { readonly layers: readonly DsnLayer[]; readonly boundary: readonly DsnShape[];
    readonly planes: readonly (DsnArea & { readonly net: string })[];
    readonly keepouts: readonly DsnArea[]; readonly viaKeepouts: readonly DsnArea[];
    readonly vias: readonly string[]; readonly rule: DsnRule };
  readonly placement: readonly { readonly image: string; readonly places: readonly DsnPlace[] }[];
  readonly library: {
    readonly images: readonly { readonly id: string; readonly outlines: readonly DsnShape[];
      readonly pins: readonly DsnPin[]; readonly keepouts: readonly DsnArea[] }[];
    readonly padstacks: readonly { readonly id: string; readonly shapes: readonly DsnShape[];
      readonly attach?: string }[] };                          // attach: the (attach ...) value as written; absent when not given
  readonly network: { readonly nets: readonly { readonly name: string; readonly pins: readonly DsnPinRef[] }[];
    readonly classes: readonly { readonly name: string; readonly nets: readonly string[];
      readonly useVia: readonly string[]; readonly rule: DsnRule }[] };
  readonly wiring: { readonly wires: readonly { readonly shape: DsnShape; readonly net?: string; readonly type?: string }[];
    readonly vias: readonly { readonly padstack: string; readonly at: DsnXY; readonly net?: string; readonly type?: string }[] };
  readonly unknownKeywords: readonly { readonly path: string; readonly pos: SourcePos }[];   // one per unknown-keyword warning, in source order
}
// src/dsn/parse.ts — never throws; `document` is absent iff an error diagnostic is present
export function parseDsn(text: string): { document?: DsnDocument; diagnostics: Diagnostic[] };
// test/helpers/fixtures.ts
export function readFixture(relativePath: string): string;     // relative to test/fixtures/
```

**Acceptance criteria and invariants**

- Every row of the §3.2 quirk table that concerns the lexer or document has a named unit test, including: quoted `(pcb "<path>"` before `(string_quote ")`; the unbalanced `(string_quote ")`; a quoted ref (`"Gnd-Via_84"-1`); a quoted pin name (`U7-"T_-"`); `@n` pad names; arbitrary layer names; two boundary paths; an image keepout circle with and without a centre.
- `PN` has four tests: a value with a nested `)`; a value with an unescaped `"`; a `place` with no `PN`; a `(PN` line that does not end in `))`, which is error `pn-unterminated`.
- A token is the concatenation of adjacent quoted and bare segments, and `DsnPinRef.segments` keeps which characters were quoted. Splitting a pin reference on `-` is not done here (T05).
- Every numeric field holds the source substring unchanged; a test parses `0.10000000000000001` and reads it back verbatim.
- An unknown keyword gives warning `unknown-keyword` with its keyword path, and the document is still returned. The same path and position are recorded in `document.unknownKeywords`, so that T05 can raise the ones that change routing meaning. The path is the list heads from the root, as written, joined by `/` (`pcb/structure/control`); the parser records the outermost unknown list and does not descend into it. LF and CRLF both parse.
- `padstack.attach` holds the `(attach …)` value as written and is absent when the padstack has none; a test reads `off` and `on`.
- `parseDsn` returns diagnostics for every malformed input and never throws: a test feeds every prefix-truncation of one fixture.
- `src/index.ts` exports `parseDsn`, `DsnParseError` and the `Diagnostic` and `DsnDocument` types; `VERSION` stays.

**Out of scope.** World-space geometry, unit conversion, pin-reference resolution, net merging (all T05); SES (T07). The corpus check arrives with T10.

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm exec vitest run test/dsn
```

### T03 · geom-core: units, exact primitives, deterministic trig, placement transform

`Repo` ceoloide/ergogen-autorouter · `Milestone` M0 · `Priority` P0 · `Size` M · `Phase` Foundation · `PCBench Tier` N/A · `Slice` S03a

- **Depends on:** T01
- **Parallel-safe with:** T02 (disjoint files, no dependency either way)

**Goal.** The point-level half of ARCHITECTURE §3.3: the 100 nm unit grid, exact integer primitives, engine-independent rotation, and the §3.2 image-to-world transform with one snap per point.

**Files owned:** `src/geom/units.ts`, `src/geom/point.ts`, `src/geom/trig.ts`, `src/geom/transform.ts`, `test/geom/units.test.ts`, `test/geom/point.test.ts`, `test/geom/trig.test.ts`, `test/geom/transform.test.ts`

**Exported contracts**

```ts
// src/geom/units.ts   1 unit = 100 nm
export const UNIT_NM = 100;
export const MAX_COORD = 2 ** 25;                 // every stored coordinate satisfies |c| < MAX_COORD
export const EPS = 1e-3;                          // distance comparison tolerance, units
export const GUARD = 2;                           // router guard band g, units
export function roundHalfEven(x: number): number;
export function decimalToUnits(text: string, unitsPerOne: number): number;  // string arithmetic, half-even; RangeError if malformed or out of bounds
export function decimalToFine(text: string, unitsPerOne: number): number;   // unsnapped float64 in units (one exact integer division); input to transforms only
export function umToUnits(um: number): number;    // public µm options -> units
export function atLeast(value: number, bound: number): boolean;             // value >= bound - EPS; the only comparison used for distances
// src/geom/point.ts   integer-unit points; results exact below MAX_COORD
export interface Point { readonly x: number; readonly y: number }
export function cross(a: Point, b: Point, c: Point): number;                // (b-a) x (c-a)
export function dot(a: Point, b: Point, c: Point): number;                  // (b-a) . (c-a)
export function orient(a: Point, b: Point, c: Point): -1 | 0 | 1;
export function sqDist(a: Point, b: Point): number;
// src/geom/trig.ts
export interface Rotation { readonly cos: number; readonly sin: number }
export function rotationFromDecimalDegrees(text: string): Rotation;         // exact for multiples of 90 degrees; polynomial otherwise
// src/geom/transform.ts
export type Side = 'front' | 'back';
export interface FinePoint { readonly x: number; readonly y: number }       // units, may be fractional
export interface Placement { readonly at: FinePoint; readonly rotation: Rotation; readonly side: Side }
export function placeImagePoint(shapePoint: FinePoint, pinRotation: Rotation, pinAt: FinePoint, placement: Placement): Point;
export function mirrorLayerIndex(layerIndex: number, layerCount: number, side: Side): number;   // back: n - 1 - i
```

**Acceptance criteria and invariants**

- `decimalToUnits` uses string arithmetic only and rounds half-even: at 10 units per one, `0.05` gives 0, `0.15` gives 2, `-0.25` gives -2. Malformed text and |value| >= 2^25 throw `RangeError`.
- `cross`, `dot`, `orient` and `sqDist` equal a BigInt reference on random points up to ±(2^25 − 1).
- Rotations at multiples of 90° have `cos` and `sin` in {−1, 0, 1} exactly. Other angles match golden constants committed in the test to 1e−12, and `src/geom/trig.ts` calls no engine trig (purity test).
- `placeImagePoint` implements world = t + R(θ)·M(p + R(φ)·s) with M = (x, y) → (−x, y) on the back, applied to the whole image-space point. Golden tests cover front and back at 0°, 90° and 15°, each with a pin rotation and an offset shape point.
- Each world point is snapped half-even once: the result is within 0.5 unit per axis of an exact rational reference.
- `mirrorLayerIndex` maps i to n − 1 − i on the back and is the identity on the front.

**Out of scope.** Shapes, distances, spatial index (T04); rasterisation; routing.

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm exec vitest run test/geom/units.test.ts test/geom/point.test.ts test/geom/trig.test.ts test/geom/transform.test.ts
```

### T04 · geom-shapes: skeleton-and-radius shapes, the gap kernel, bucket-grid index

`Repo` ceoloide/ergogen-autorouter · `Milestone` M0 · `Priority` P0 · `Size` L · `Phase` Foundation · `PCBench Tier` N/A · `Slice` S03b

- **Depends on:** T03
- **Parallel-safe with:** T02 (disjoint files, no dependency either way)

**Goal.** The one distance kernel that router and verifier share (invariant 9): every shape is a skeleton inflated by a radius, and the gap between two shapes is dist(S₁, S₂) − r₁ − r₂.

**Files owned:** `src/geom/shapes.ts`, `src/geom/distance.ts`, `src/geom/grid-index.ts`, `test/geom/shapes.test.ts`, `test/geom/distance.test.ts`, `test/geom/grid-index.test.ts`

**Exported contracts**

```ts
// src/geom/shapes.ts
export interface Ring { readonly points: readonly Point[] }      // closed; implicit last -> first edge; >= 3 points
export type Skeleton =
  | { readonly kind: 'point';   readonly at: Point }
  | { readonly kind: 'segment'; readonly a: Point; readonly b: Point }
  | { readonly kind: 'region';  readonly rings: readonly Ring[]; readonly inverted: boolean };
      // even-odd fill over all rings (windows, two outline paths); inverted = everything outside (the board outline)
export interface Shape { readonly skeleton: Skeleton; readonly radius: number }   // radius >= 0, units, may end in .5
export interface BBox { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number }
export function circle(at: Point, radius: number): Shape;
export function capsule(a: Point, b: Point, radius: number): Shape;               // a = b gives a circle
export function region(rings: readonly Ring[], inverted?: boolean): Shape;        // radius 0
export function bbox(shape: Shape): BBox;                                         // includes the radius; infinite for an inverted region
// src/geom/distance.ts
export function pointSkeletonDistance(p: Point, s: Skeleton): number;             // >= 0; 0 inside a region
export function skeletonDistance(a: Skeleton, b: Skeleton): number;               // >= 0; 0 when they touch, cross or one contains the other
export function gap(a: Shape, b: Shape): number;                                  // skeletonDistance - a.radius - b.radius; may be negative
export function contains(shape: Shape, p: Point): boolean;                        // p lies in the copper, within EPS
export function intersects(a: Shape, b: Shape): boolean;                          // gap(a, b) <= EPS
// src/geom/grid-index.ts
export interface GridIndex { query(box: BBox, visit: (item: number) => void): void }
export function buildGridIndex(boxes: readonly BBox[], cellSize: number): GridIndex;   // static, typed arrays
```

**Acceptance criteria and invariants**

- `gap` equals dist(S₁, S₂) − r₁ − r₂ for every pair of skeleton kinds, including inverted regions. A property test compares it with a brute-force sampled reference to 1e−6 unit.
- A region uses even-odd fill: a point inside a window ring is outside the region; two disjoint outline rings are both inside. For an inverted region the distance is 0 outside the outline and the boundary distance inside it.
- Nothing is polygonised: circle and capsule distances are closed-form.
- `contains` and `intersects` go through `atLeast` and `EPS`; a test at exactly the tolerance pins the behaviour on both sides.
- `GridIndex.query` visits every item whose box intersects the query box, each once, in an order that depends only on the build input and the query. A property test compares it with a linear scan. Items with infinite boxes are always visited.
- Typed-array reads use one accessor idiom, with no non-null assertions and no suppressions (risk R7).

**Out of scope.** Board items, layers and nets (T05); lattice rasterisation (T12).

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm exec vitest run test/geom/shapes.test.ts test/geom/distance.test.ts test/geom/grid-index.test.ts
```

### T05 · board-model: DsnDocument to immutable world-space Board

`Repo` ceoloide/ergogen-autorouter · `Milestone` M0 · `Priority` P0 · `Size` L · `Phase` Foundation · `PCBench Tier` N/A · `Slice` S04a

- **Depends on:** T02, T04
- **Parallel-safe with:** none (serial path)

**Goal.** Define the complete `Board` data model once and build it from a `DsnDocument`: pads, nets, classes, layer roles, outline, cutouts, rule areas, holes, planes with windows, input wires and vias. This task also owns the types that `ses/`, `verify/` and `router/` share.

**Files owned:** `src/model/board.ts`, `src/model/build-board.ts`, `src/model/pin-refs.ts`, `src/model/unsupported.ts`, `src/model/load.ts`, `test/model/build/**`, `test/fixtures/model/build/**`

**Exported contracts**

```ts
// src/model/board.ts   all coordinates are integer units in world space
export type NetId = number;                        // index into Board.nets
export type LayerId = number;                      // index into Board.layers, DSN order, 0 = front
export type ItemOrigin = 'input' | 'router';
export interface Layer { readonly id: LayerId; readonly name: string; readonly type: 'signal' | 'power' | 'jumper'; readonly routable: boolean }
export interface NetClass { readonly name: string; readonly width: number; readonly clearance: number; readonly via: number }  // via: index into Board.vias
export interface ViaPadstack { readonly name: string; readonly diameter: number }
export interface Net { readonly id: NetId; readonly name: string; readonly classId: number; readonly pads: readonly number[] }
export interface Component { readonly ref: string; readonly image: string; readonly at: Point; readonly side: Side; readonly rotation: Dec }
export interface Pad { readonly id: number; readonly ref: string; readonly pin: string; readonly net: NetId | null;
  readonly center: Point; readonly smd: boolean;   // smd: copper on exactly one layer
  readonly copper: readonly { readonly layer: LayerId; readonly shape: Shape }[] }
export interface Wire { readonly net: NetId | null; readonly layer: LayerId; readonly width: number;
  readonly points: readonly Point[]; readonly origin: ItemOrigin }
export interface Via { readonly net: NetId | null; readonly at: Point; readonly via: number; readonly origin: ItemOrigin }
export interface Wiring { readonly wires: readonly Wire[]; readonly vias: readonly Via[] }
export const EMPTY_WIRING: Wiring;
export interface Outline  { readonly shape: Shape; readonly enforced: boolean }            // shape: inverted region
export interface Cutout   { readonly shape: Shape; readonly exemptNet: NetId | null }
export interface Hole     { readonly shape: Shape; readonly exemptNet: NetId | null }      // shape: circle
export interface RuleArea { readonly layer: LayerId; readonly shape: Shape; readonly blocks: 'wires-and-vias' | 'vias'; readonly enforced: boolean }
export interface Plane    { readonly net: NetId; readonly layer: LayerId; readonly shape: Shape }   // polygon minus windows
export interface Board {
  readonly id: string; readonly host: { readonly cad?: string; readonly version?: string };
  readonly layers: readonly Layer[]; readonly nets: readonly Net[]; readonly classes: readonly NetClass[];
  readonly vias: readonly ViaPadstack[];
  readonly defaults: { readonly width: number; readonly clearance: number; readonly smdSmdClearance: number | null };
  readonly components: readonly Component[]; readonly pads: readonly Pad[];
  readonly outline: Outline | null; readonly cutouts: readonly Cutout[]; readonly holes: readonly Hole[];
  readonly ruleAreas: readonly RuleArea[]; readonly planes: readonly Plane[];
  readonly wiring: Wiring;                         // every item has origin 'input'
}
// connectivity result types, produced by verify/ (T08) and consumed by router/ (T15)
export interface NetComponent { readonly pads: readonly number[]; readonly planes: readonly number[];
  readonly inputWires: readonly number[]; readonly inputVias: readonly number[];
  readonly routedWires: readonly number[]; readonly routedVias: readonly number[] }
export interface NetConnectivity { readonly net: NetId; readonly components: readonly NetComponent[]; readonly unrouted: number }
// src/model/build-board.ts — `board` is absent iff an error diagnostic is present
export class UnsupportedBoardError extends Error { readonly diagnostics: readonly Diagnostic[] }
export function buildBoard(document: DsnDocument): { board?: Board; diagnostics: Diagnostic[] };
// src/model/load.ts — throws DsnParseError | UnsupportedBoardError
export function loadBoard(dsnText: string): { board: Board; diagnostics: Diagnostic[] };
```

**Acceptance criteria and invariants**

- Pin references: try every `-`; accept the split whose ref is placed and whose pin exists in that image; on a tie prefer a `-` outside quotes; no valid split is error `pin-ref-unresolved`.
- Pad copper is world-space per layer through `placeImagePoint`; a back placement mirrors the layer index. Padstack shapes become a circle, a capsule (two-point `path`; a degenerate one becomes a circle) or a region (rect, polygon). Fixtures cover each shape, front and back, at 0°, 90° and 15°.
- Nets: a net declared twice is merged with warning `duplicate-net-merged`; a class naming an undeclared net is ignored; a net in no class gets a synthetic class from the structure defaults; a plane naming an undeclared net creates a pin-less net.
- Layer roles: `routable` is false only for a `power` layer that carries at least one plane. One fixture per role: `signal`, `jumper`, plane-less `power`, `power` with a plane.
- Keepout kinds follow the §3.2 table: structure keepout on `signal` → `Cutout`; on a named layer → `RuleArea` `wires-and-vias`; `via_keepout` → `RuleArea` `vias`; image keepout circle → `Hole`, and the two per-layer circles at one position become one hole.
- The outline is an inverted region over all boundary paths with even-odd fill. A zero default clearance and a 6 µm width are accepted.
- Every input wire and via is kept with origin `input` whatever its `type`, at its own width (a 250 µm wire in a 200 µm class stays 250 µm).
- Coordinates are converted with `decimalToUnits` / `decimalToFine`; any |coordinate| ≥ 2^25 is an error. A unit or resolution other than `um` / `um 10` is an error from the table.
- `src/model/unsupported.ts` is the single table of constructs that change routing meaning, each mapped to an error or a warning; one test iterates the table. `buildBoard` evaluates it on the document alone: a keyword row matches the last element of a `document.unknownKeywords` path, and every other row is a predicate on document fields.
- The table has a row at least for each construct ARCHITECTURE §3.2 records as absent from the corpus: the keywords `control`, `grid`, `fromto`, `order`, `via_rule`, `qarc` and `wire_keepout`; a padstack whose `attach` is present and not `off`; a via padstack that is not one circle of one diameter on every layer; a class without exactly one `use_via`. A construct that would add or remove copper, an obstacle or a required connection is an error; a directive the router may ignore is a warning. An unknown keyword that matches no row stays a T02 warning.
- Normalisation fields carry their neutral values here (`enforced: true`, `exemptNet: null`, net-less pads stay net-less). T06 owns that pass.

**Out of scope.** The four input normalisations and clearance lookup (T06); connectivity; DRC.

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm exec vitest run test/model/build
```

### T06 · model-rules: clearance lookup, RuleOptions, and the four input normalisations

`Repo` ceoloide/ergogen-autorouter · `Milestone` M0 · `Priority` P0 · `Size` M · `Phase` Foundation · `PCBench Tier` N/A · `Slice` S04b

- **Depends on:** T05
- **Parallel-safe with:** T07 (disjoint files, no dependency either way)

**Goal.** One clearance lookup and one rule-option resolution for router and verifier, plus the four §3.2 input normalisations applied once in `buildBoard` so the two can never disagree (invariants 7 and 8).

**Files owned:** `src/model/rules.ts`, `src/model/normalise.ts`, `src/model/build-board.ts`, `test/model/rules.test.ts`, `test/model/normalise.test.ts`, `test/fixtures/model/normalise/**`

**Exported contracts**

```ts
// src/model/rules.ts
export interface RuleOptions { edgeClearance?: number; holeClearance?: number; minNeckWidth?: number }   // µm, as in §3.6
export type ClearanceItem =
  | { readonly kind: 'pad'; readonly net: NetId | null; readonly smd: boolean }
  | { readonly kind: 'wire' | 'via'; readonly net: NetId | null };
export interface Rules {                                    // every result in units
  required(a: ClearanceItem, b: ClearanceItem): number;
  edgeClearance(net: NetId | null): number;                 // option, else the net's class clearance; null: the structure default
  holeClearance(net: NetId | null): number;                 // option, else the net's class clearance; null: the structure default
  minNeckWidth(net: NetId): number;                         // option, else min(100 µm, class width)
  wireWidth(net: NetId): number;
  viaDiameter(net: NetId): number;
}
export function resolveRules(board: Board, options?: RuleOptions): Rules;
// src/model/normalise.ts
export function normaliseBoard(raw: Board): { board: Board; diagnostics: Diagnostic[] };
// src/model/build-board.ts — buildBoard now returns the normalised board; signature unchanged
```

**Acceptance criteria and invariants**

- `required(a, b)` is the larger of the two items' class clearances; when both are SMD pads and the board declares `smd_smd`, that value replaces it; a net-less item uses the structure default. A hand-computed table test covers each branch.
- Edge and hole clearance default to the net's class clearance and take a µm override. For `null`, the net of a net-less wire or via, which T09 checks like any other, the default is the structure default clearance, as in `required`. The table test covers a net, `null`, and each with an override. `minNeckWidth` defaults to the smaller of 100 µm and the class width.
- Normalisations run in this order and each emits one warning per firing: (1) a net-less pad whose copper intersects copper of exactly one net joins that net (`netless-pad-adopted`); (2) a hole or cutout that intersects pad copper of exactly one net gets that `exemptNet` (`hole-exempt`, `cutout-exempt`); (3) a rule area containing the centre of a connected pad on its layer gets `enforced: false` (`rule-area-not-enforced`); (4) the outline gets `enforced: false` unless every connected pad centre lies inside it (`outline-not-enforced`).
- "Connected pad" means a pad of a net with two or more pads (assumption A1 of the plan; T10 reports the corpus trigger counts against §3.2).
- Each rule has a fixture where it fires, asserting the changed field and the diagnostic, and a fixture where it must not fire (copper of two nets intersected; a rule area with no pad centre; and so on).
- `normaliseBoard` is idempotent: a second application changes nothing and emits no diagnostic.

**Out of scope.** Connectivity and DRC (T08, T09); any per-board special case.

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm exec vitest run test/model
```

### T07 · ses-io: SES writer and parser in the reference dialect

`Repo` ceoloide/ergogen-autorouter · `Milestone` M0 · `Priority` P0 · `Size` M · `Phase` Foundation · `PCBench Tier` N/A · `Slice` S05

- **Depends on:** T05
- **Parallel-safe with:** T06, T08 (disjoint files, no dependency either way)

**Goal.** `writeSes` and `parseSes` in the SES dialect of ARCHITECTURE §3.2, echoing all pre-existing wiring as `(type protect)`.

**Files owned:** `src/ses/**`, `test/ses/**`, `test/fixtures/ses/**`

**Exported contracts**

```ts
// src/ses/write.ts — `routed` holds router items only; the input wiring is echoed from board.wiring
export function writeSes(board: Board, routed: Wiring): string;
// src/ses/parse.ts — never throws
export interface SesContent { readonly echoed: Wiring;      // items written with (type protect); origin 'input'
                              readonly routed: Wiring }     // every other item; origin 'router'
export function parseSes(text: string, board: Board): { content?: SesContent; diagnostics: Diagnostic[] };
```

**Acceptance criteria and invariants**

- Output has exactly the structure of the §3.2 SES block: `session`, `base_design`, `placement` with `resolution um 10`, `was_is`, `routes` with `resolution`, `parser`, `library_out`, `network_out`.
- Coordinates are integers in 0.1 µm. Output uses LF and is a pure function of its arguments: nets in board order and, within a net, items in the order given.
- Every input wire and via is echoed at its own width with `(type protect)`; the echoed count equals the `board.wiring` count, asserted on a fixture with wiring and input vias.
- `library_out` lists only via padstacks used by an echoed or routed via.
- Round trip is lossless up to the writer's grouping by net: for random wirings, `parseSes(writeSes(board, w), board).content` deep-equals `{ echoed: board.wiring, routed: w }` once the wires and the vias of both sides are stably sorted by net in board order (property test; the generator does not pre-sort its wirings).
- `parseSes` reads through `readSExpr` (T02). An unknown net, layer or padstack is an error diagnostic.

**Out of scope.** Routing; verification; the public `verifySes` wrapper (T09).

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm exec vitest run test/ses
```

### T08 · verify-connectivity: net components, unrouted count, public verifyDsn

`Repo` ceoloide/ergogen-autorouter · `Milestone` M0 · `Priority` P0 · `Size` M · `Phase` Foundation · `PCBench Tier` N/A · `Slice` S06

- **Depends on:** T06
- **Parallel-safe with:** T07 (disjoint files, no dependency either way)

**Goal.** The `verifyBoard` core with copper-intersection connectivity (§3.5 check 1) and the public `verifyDsn`.

**Files owned:** `src/verify/connectivity.ts`, `src/verify/report.ts`, `src/verify/verify.ts`, `src/api.ts`, `src/index.ts`, `test/verify/connectivity.test.ts`, `test/verify/verify-dsn.test.ts`, `test/fixtures/verify/connectivity/**`

**Exported contracts**

```ts
// src/verify/report.ts
export type ViolationKind = 'clearance' | 'short' | 'edge' | 'hole' | 'rule-area'
  | 'width' | 'via-padstack' | 'layer' | 'off-grid' | 'dangling' | 'input-changed';
export interface ItemRef { readonly kind: 'pad' | 'wire' | 'via' | 'outline' | 'cutout' | 'hole' | 'rule-area';
  readonly index: number;                          // into board arrays, or into the routed Wiring when origin is 'router'
  readonly origin: ItemOrigin | 'board'; readonly net: NetId | null }
export interface Violation { readonly kind: ViolationKind; readonly layer: LayerId | null; readonly at: Point;
  readonly a: ItemRef; readonly b?: ItemRef; readonly gap?: number; readonly required?: number }
export interface VerifyReport { readonly unrouted: number; readonly nets: readonly NetConnectivity[];
  readonly routerIntroduced: readonly Violation[]; readonly preExisting: readonly Violation[] }
// src/verify/connectivity.ts
export function netConnectivity(board: Board, routed: Wiring): readonly NetConnectivity[];   // one entry per net, in net order
// src/verify/verify.ts — imports geom/ and model/ only
export function verifyBoard(board: Board, routed: Wiring, options?: RuleOptions): VerifyReport;
// src/api.ts (index layer) — throws DsnParseError | UnsupportedBoardError
export function verifyDsn(dsn: string, options?: RuleOptions): VerifyReport;   // the DSN's own (wiring) as input items
```

**Acceptance criteria and invariants**

- Two same-net items are connected when their copper intersects (`intersects`) on a shared layer; a via is on every copper layer; an item joins its net's plane the same way, on routable and non-routable layers.
- `unrouted` per net is max(0, components holding at least one pad − 1); the report's `unrouted` is the sum.
- Unit tests: pad on pad; a wire through a pad with no vertex inside it; a via into a plane; a pad inside a plane window is not joined to the plane; touching copper of different nets does not connect.
- `verifyBoard` returns empty violation arrays in this task (T09 fills them). `verifyDsn` passes `EMPTY_WIRING` and reports the DSN's own wiring through `board.wiring`.
- `src/index.ts` exports `verifyDsn`, `UnsupportedBoardError` and the `VerifyReport`, `Violation`, `NetConnectivity` and `RuleOptions` types.

**Out of scope.** Clearance and structure checks, `verifySes` (T09). Calibration numbers come from T11.

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm exec vitest run test/verify
```

### T09 · verify-clearance: clearance, edge, hole, rule-area and router-structure checks; public verifySes

`Repo` ceoloide/ergogen-autorouter · `Milestone` M0 · `Priority` P0 · `Size` L · `Phase` Foundation · `PCBench Tier` N/A · `Slice` S07

- **Depends on:** T07, T08
- **Parallel-safe with:** none (serial path)

**Goal.** Complete the independent verifier (§3.5 checks 2 to 4) with the `origin` split between pre-existing and router-introduced violations, and expose `verifySes`.

**Files owned:** `src/verify/clearance.ts`, `src/verify/structure.ts`, `src/verify/verify.ts`, `src/api.ts`, `src/index.ts`, `test/verify/clearance.test.ts`, `test/verify/structure.test.ts`, `test/verify/verify-ses.test.ts`, `test/fixtures/verify/clearance/**`

**Exported contracts**

```ts
// src/verify/verify.ts — signature unchanged; the report now carries violations
export function verifyBoard(board: Board, routed: Wiring, options?: RuleOptions): VerifyReport;
// src/api.ts (index layer) — throws DsnParseError | UnsupportedBoardError; an unreadable SES throws DsnParseError
export function verifySes(dsn: string, ses: string, options?: RuleOptions): VerifyReport;
```

**Acceptance criteria and invariants**

- Clearance: every different-net copper pair on a shared layer with gap below `required(a, b)` is `clearance`; a gap of zero or less is `short`. Tests use hand-computed gaps at, above and below each threshold; a gap exactly at the rule passes.
- Edge, hole and rule-area checks apply to wires and vias of either origin, with or without a net. They use `Rules.edgeClearance` / `holeClearance`, which give a net-less item the structure default, and honour `enforced` and `exemptNet` from the Board. A rule area adds zero clearance. One fixture has a net-less input wire near the outline and near a hole.
- Structure checks apply to origin `router` only: wire width equals the class width, except a segment with one end inside a same-net pad may be narrower down to `minNeckWidth` (`width`); the via padstack is the class's (`via-padstack`); wires are on routable layers (`layer`); coordinates are integer units (`off-grid`); every wire end and via centre lies inside another same-net item's copper (`dangling`). A `router` item always has a net, because `parseSes` and `toWiring` produce no other; one passed in with `net: null` has no same-net copper, so it is `dangling`, and its width and padstack checks are skipped.
- A necked segment passes whether it starts at the pad centre or just inside the pad's edge; a narrow segment elsewhere fails. A fixture with 250 µm input wires in a 200 µm class reports no structure violation.
- A violation is router-introduced when at least one item has origin `router`. A property test asserts the `preExisting` list is identical for `(board, EMPTY_WIRING)` and `(board, routed)`.
- `verifySes` reports one router-introduced `input-changed` violation when the SES's protected items differ from `board.wiring`. The two are compared as multisets (a wire by net, layer, width and points; a via by net, position and padstack), so the writer's grouping by net never triggers it.
- The verifier checks coordinates as integer units and knows nothing of any routing pitch. `src/verify/**` imports only `geom/`, `dsn/` and `model/` (layering test).
- `src/index.ts` adds `verifySes`.

**Out of scope.** Zone fill; anything not expressible from a DSN (§3.5).

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm exec vitest run test/verify
```

### T10 · cli-bench: Node CLI, corpus runner, pinned manifest, `bench parse` gate

`Repo` ceoloide/ergogen-autorouter · `Milestone` M0 · `Priority` P0 · `Size` L · `Phase` Foundation · `PCBench Tier` N/A · `Slice` S08a

- **Depends on:** T09
- **Parallel-safe with:** T12, T17 (disjoint files, no dependency either way)

**Goal.** The Node-only CLI with `verify`, a one-process-per-board corpus runner, the committed PCBench manifest (decision O4), and the first corpus gate: every DSN in both corpora builds a Board.

**Files owned:** `src/cli/**`, `bench/pcbench-manifest.json`, `package.json`, `test/cli/**`, `src/dsn/**`, `src/model/**`, `src/ses/**`, `test/fixtures/corpus-regressions/**`

**Exported contracts**

```text
package.json   "bin": { "ergogen-autorouter": "./dist/cli/main.js" }
               "scripts": { "bench": "node dist/cli/main.js bench" }      (run after pnpm build)
ergogen-autorouter verify <board.dsn> [<board.ses>] [--edge-clearance <µm>] [--hole-clearance <µm>] [--min-neck-width <µm>] [--json]
               exit 0: zero unrouted and zero router-introduced | 1: otherwise | 2: usage or parse error
pnpm bench manifest [--check] --pcbench-dir <dir> --baseline <json>
pnpm bench parse --pcbench-dir <dir> --ergogen-bench-dir <dir>
common flags   --pcbench-dir (env PCBENCH_DIR)  --ergogen-bench-dir (env ERGOGEN_BENCH_DIR)  --baseline (env PCBENCH_BASELINE_JSON)
               --set <name>  --board <id> (repeatable)  --jobs <n>  --out <dir = bench-out>
               every bench command writes <out>/<command>[-<set>].json and exits 0 (gate met) | 1 (gate missed) | 2 (usage)
```
```ts
// src/cli/bench/manifest.ts
export interface ManifestBoard { id: string; tier: 'A' | 'B' | 'C' | 'D' | 'S'; canary: boolean; sha256: string;
  dsnLayers: number; planeCount: number; baselineClean: boolean; timeoutSeconds: number; deferred: boolean }
export interface Manifest { schemaVersion: 1; baselineVersion: string; boards: ManifestBoard[] }
export type SetName = 'all' | 'in-scope' | 'parity' | 'beat' | 'deferred' | 'canary'
  | 'tier-a' | 'tier-b' | 'tier-c' | 'tier-d' | 'a-2l-noplane' | 'bc-2l-noplane';
export function selectSet(manifest: Manifest, set: SetName): ManifestBoard[];   // tier-x, canary and *-noplane are subsets of parity
// src/cli/bench/runner.ts — one child process per board
export interface BoardJob { board: string; dsnPath: string; timeoutSeconds: number; job: string; args: Record<string, string | number | boolean> }
export interface BoardOutcome<R> { board: string; status: 'ok' | 'timeout' | 'crash'; seconds: number; result?: R; error?: string }
export function runJobs<R>(jobs: readonly BoardJob[], options: { jobs: number }): Promise<BoardOutcome<R>[]>;   // outcomes in input order
// src/cli/bench/corpus.ts
export function openCorpusFile(roots: readonly string[], path: string): string;   // throws unless .dsn or .json inside a root
```
A later bench command adds `src/cli/bench/<name>.ts`, a job in `src/cli/bench/jobs/<name>.ts`, and one line in `src/cli/bench/index.ts`.

**Acceptance criteria and invariants**

- `bench/pcbench-manifest.json` is generated by `bench manifest` from `catalog.json` (tier, `timeout_budget`, Tier T tag), each DSN's header (layer and plane counts), its sha256, and the baseline's result for that fixture hash. It holds ids, tiers, hashes, counts and flags only. `deferred` is true iff the tier is `S` or the DSN declares more than 4 layers.
- `baselineClean` is true iff the Freerouting 2.6.0 record for that hash ended with zero unrouted connections and zero router-introduced violations. If that rule does not reproduce the set sizes below, stop with `BLOCKED:` and do not hand-edit the manifest.
- A unit test on the committed manifest asserts: all 1,142; deferred 76; in-scope 1,066; parity 996; tier-a 598; tier-b 281; tier-c 87; tier-d 30; beat 70; canary 86; a-2l-noplane 117; bc-2l-noplane 47.
- `bench manifest --check` exits 1 when a fixture hash or a classification differs from the committed manifest.
- The runner starts one child process per board with that board's timeout; a crash or timeout is an outcome for that board and never ends the run. `--jobs` only changes wall time, never the summary content or order.
- All corpus reads go through `openCorpusFile`; a unit test shows it rejects a `.kicad_pcb` path and a path outside the given roots (risk R8).
- `bench parse` gate: all 1,151 unrouted DSNs and all 1,142 `reference-routed.dsn` build a `Board` with zero error diagnostics and every pin reference resolves; the SES echo of the two unrouted Corney boards carries exactly 204 and 211 `(type protect)` wires. It also prints each normalisation's trigger count next to the §3.2 figure (reported, not gated).
- A parser or model defect found by the corpus is fixed here, in `src/dsn`, `src/model` or `src/ses`, with a hand-written regression fixture under `test/fixtures/corpus-regressions/`. No corpus file is copied into the repo.
- No agent, quota or outer-loop code; no local path or hostname in any committed file.

**Out of scope.** `route` and `bench route` (T16, once `autoroute` exists); `bench calibrate` (T11); `bench access` (T13).

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm bench manifest --check --pcbench-dir "$PCBENCH_DIR" --baseline "$PCBENCH_BASELINE_JSON"
pnpm bench parse --pcbench-dir "$PCBENCH_DIR" --ergogen-bench-dir "$ERGOGEN_BENCH_DIR"
```

### T11 · bench-calibrate: verifier calibration against the baseline; M0 exit gate

`Repo` ceoloide/ergogen-autorouter · `Milestone` M0 · `Priority` P0 · `Size` M · `Phase` Foundation · `PCBench Tier` N/A · `Slice` S08b

- **Depends on:** T10
- **Parallel-safe with:** T12, T17 (disjoint files, no dependency either way)

**Goal.** `bench calibrate`: compare the verifier's initial unrouted count, routed-reference unrouted count and pre-existing violations with the baseline metadata, ledger every disagreement, and enforce the M0 exit thresholds.

**Files owned:** `src/cli/bench/calibrate.ts`, `src/cli/bench/jobs/calibrate.ts`, `src/cli/bench/index.ts`, `bench/calibration-ledger.json`, `test/cli/calibrate.test.ts`, `src/geom/**`, `src/model/**`, `src/verify/**`, `test/fixtures/calibration-regressions/**`

**Exported contracts**

```text
pnpm bench calibrate --pcbench-dir <dir> --baseline <json> [--write-ledger]
bench/calibration-ledger.json
  { "schemaVersion": 1, "entries": [ { "board": string,
      "kind": "initial-unrouted" | "reference-unrouted" | "pre-existing", "ours": number, "baseline": number } ] }
exit 1 when a threshold is missed, a disagreement is missing from the ledger, or a ledger entry no longer disagrees
```

**Acceptance criteria and invariants**

- Initial unrouted count (`verifyDsn` on `unrouted.dsn`) against the baseline: equal on at least 99% of the 172 no-plane boards and never below; equal on at least 80% of the 970 plane boards and within 5% on at least 97%; below the baseline on at most 7% of plane boards.
- `verifyDsn` on the routed references: the unrouted count equals the catalog's `reference.kicad_drc_breakdown.unconnected_count` on at least 89% of boards and exceeds it on at most 1%.
- Pre-existing zero or non-zero agreement with the baseline is reported per board.
- Every disagreement of the three kinds is an entry in `bench/calibration-ledger.json`; the command fails on an unledgered disagreement and on a stale entry. `--write-ledger` regenerates the file deterministically (sorted by board, then kind).
- The summary prints each measured figure next to the prototype's (171 of 172 and 0 below; 80.6% and 98.1%; 67 boards; 1,024 of 1,141 and 2 boards), so a shift is visible (risks R3, R10).
- A model or verifier defect found here is fixed here with a hand-written regression fixture. No board-specific special case is added to `src/`.
- This closes M0: the PR description carries the summaries of `bench parse` and `bench calibrate`.

**Out of scope.** Any routing; changing a threshold (that needs the operator).

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm bench parse --pcbench-dir "$PCBENCH_DIR" --ergogen-bench-dir "$ERGOGEN_BENCH_DIR"
pnpm bench calibrate --pcbench-dir "$PCBENCH_DIR" --baseline "$PCBENCH_BASELINE_JSON"
```

### T12 · routing-lattice: pitch rule, wire and via profiles, static owner maps

`Repo` ceoloide/ergogen-autorouter · `Milestone` M1 · `Priority` P0 · `Size` L · `Phase` Core Router · `PCBench Tier` N/A · `Slice` S09a

- **Depends on:** T09
- **Parallel-safe with:** T10, T11, T17 (disjoint files, no dependency either way)

**Goal.** The routing lattice and its static legality maps (§3.4 Lattice, One legality rule, Static maps): the skeleton ρ rule evaluated with the shared distance kernel.

**Files owned:** `src/router/profiles.ts`, `src/router/lattice.ts`, `src/router/static-maps.ts`, `test/router/profiles.test.ts`, `test/router/lattice.test.ts`, `test/router/static-maps.test.ts`, `test/fixtures/router/static/**`

**Exported contracts**

```ts
// src/router/profiles.ts
export interface WireProfile { readonly id: number; readonly width: number; readonly clearance: number }
export interface ViaProfile  { readonly id: number; readonly diameter: number; readonly clearance: number; readonly via: number }
export interface Profiles { readonly wire: readonly WireProfile[]; readonly via: readonly ViaProfile[];
  wireOf(net: NetId): number; viaOf(net: NetId): number;      // profile ids; -1 for a net with fewer than two pads
  readonly finest: number }                                    // s: smallest width + clearance over active classes
export function buildProfiles(board: Board, rules: Rules): Profiles;
// src/router/lattice.ts
export interface Lattice { readonly pitch: number; readonly k: 4 | 8;
  readonly ix0: number; readonly iy0: number; readonly nx: number; readonly ny: number;   // node (ix, iy) sits at (ix*pitch, iy*pitch)
  readonly layers: readonly LayerId[] }                        // routable layers; position in this array is the layer slot
export function pitchFor(finest: number, k: 4 | 8): number;   // ceil((s + GUARD) / sqrt(k*k - 0.5))
export function rho(R: number, pitch: number): number;        // sqrt(R*R + pitch*pitch/2)
export function buildLattice(board: Board, profiles: Profiles, options: { k: 4 | 8; maxLatticeNodes: number }): Lattice;
export function columnOf(lattice: Lattice, ix: number, iy: number): number;
export function pointOf(lattice: Lattice, column: number): Point;
// src/router/static-maps.ts — owner value per column: FREE, BLOCKED, or passable by exactly one net
export const FREE = 0; export const BLOCKED = -1;             // any other value is NetId + 1
export interface StaticMaps { readonly lattice: Lattice;
  wireOwner(wireProfile: number, layerSlot: number, column: number): number;
  viaOwner(viaProfile: number, column: number): number }
export function buildStaticMaps(board: Board, rules: Rules, profiles: Profiles, lattice: Lattice): StaticMaps;
export function wireLegal(maps: StaticMaps, net: NetId, wireProfile: number, layerSlot: number, column: number): boolean;
export function viaLegal(maps: StaticMaps, net: NetId, viaProfile: number, column: number): boolean;
```

**Acceptance criteria and invariants**

- `pitchFor(4000, 4)` is 1,017 units (101.7 µm for 200/200 rules). The lattice is anchored at the DSN origin and does not move when the board's bounding box changes.
- A probe of net a with radius h is legal against item X iff dist(node, S_X) ≥ ρ(h + r_X + required(a, X) + GUARD), measured to X's skeleton with `pointSkeletonDistance`. It is never measured to the copper edge.
- Items are pads, input wires and vias, enforced rule areas, cutouts, holes and the enforced outline, with `exemptNet` honoured and edge and hole clearance from `Rules`. A node inside the keep-away of one net's items only is passable by that net; of two nets' items, or of an unowned item, it is blocked. Planes are not obstacles.
- Via map: blocked when the via disc lies in a `wires-and-vias` or `vias` rule area, or overlaps pad copper of any net including its own; otherwise the legality rule with the via radius on every copper layer, combined (blocked on any layer, or passable by two different nets, is blocked). A via node inside only its own net's keep-away is passable by that net.
- Soundness (property test on random synthetic boards, including a pitch coarser than width + clearance): a wire along any path over legal nodes passes `verifyBoard` with zero router-introduced clearance, edge, hole and rule-area violations.
- Tightness: two finest-class wires on parallel rows k nodes apart are both legal; k − 1 apart they are not.
- Classes with one wire profile and different vias share wire maps and get separate via maps.
- Wire maps exist only for routable layers; unit tests cover 1, 2, 3 and 4 routable layers, including a board whose `power` layer carries a plane.
- Above `maxLatticeNodes` (columns × routable layers) the pitch grows deterministically; the same input always gives the same pitch.
- Owner values are stored in typed arrays, small enough that owner, occupancy and history together fit the §3.4 memory budget that T14 asserts.

**Out of scope.** On-net nodes and entry segments (T13); occupancy and search (T14).

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm exec vitest run test/router/profiles.test.ts test/router/lattice.test.ts test/router/static-maps.test.ts
```

### T13 · pad-access: on-net nodes, necked entry segments, `bench access` census

`Repo` ceoloide/ergogen-autorouter · `Milestone` M1 · `Priority` P0 · `Size` L · `Phase` Core Router · `PCBench Tier` Tier A · `Slice` S09b

- **Depends on:** T11, T12
- **Parallel-safe with:** T17 (disjoint files, no dependency either way)

**Goal.** Pad access (§3.4 Pad access): where a wire of a net may end, by on-net nodes or by straight necked entry segments from centre or edge anchors, and the in-repo access census that is the authority for risk R10.

**Files owned:** `src/router/access.ts`, `src/cli/bench/access.ts`, `src/cli/bench/jobs/access.ts`, `src/cli/bench/index.ts`, `bench/access-ledger.json`, `test/router/access.test.ts`, `test/cli/access.test.ts`, `test/fixtures/router/access/**`

**Exported contracts**

```ts
// src/router/access.ts
export interface OnNetNode { readonly net: NetId; readonly layerSlot: number; readonly column: number;
  readonly item: { readonly kind: 'pad' | 'input-wire' | 'input-via' | 'plane'; readonly index: number } }
export interface EntrySegment { readonly id: number; readonly pad: number; readonly net: NetId; readonly layer: LayerId;
  readonly anchor: Point; readonly anchorKind: 'center' | 'edge';
  readonly column: number; readonly end: Point;            // the lattice node it reaches
  readonly width: number;                                   // minNeckWidth <= width <= class width
  readonly endsIn: 'node' | 'own-copper' }
export type AccessKind = 'full-width-center' | 'on-net-node' | 'necked-center' | 'necked-edge'
  | 'in-plane' | 'necked-to-plane' | 'none';
export interface Access { readonly onNet: readonly OnNetNode[]; readonly entries: readonly EntrySegment[];
  readonly terminals: readonly { readonly pad: number; readonly kind: AccessKind }[] }   // one per pad of a net with >= 2 pads
export function buildAccess(board: Board, rules: Rules, profiles: Profiles, maps: StaticMaps): Access;
```
```text
pnpm bench access --set <name> --pcbench-dir <dir>      exit 1 if a terminal outside bench/access-ledger.json has kind 'none'
bench/access-ledger.json   { "schemaVersion": 1, "entries": [ { "board": string, "pad": string, "reason": string } ] }   (starts empty)
```

**Acceptance criteria and invariants**

- An on-net node is a node whose centre lies inside fixed copper of its net and which is wire-legal for the net's profile. This task populates `pad` items; `input-wire` and `input-via` arrive in T21, `plane`, `in-plane` and `necked-to-plane` in T22.
- An entry segment serves a pad with no on-net node on a layer. It runs straight from an anchor inside the pad's copper to a node within reach (pad circumradius + h + clearance + GUARD + 3 × pitch) and ends on a node legal for the full-width wire, or inside other fixed copper of its own net.
- Its width is the widest value, at most the class width, with a gap of at least required + GUARD to every foreign item along the segment, checked on the real copper with `gap` (no ρ term). A width below `minNeckWidth` is rejected.
- The anchor is the pad centre. Only a pad with no centre-anchored entry on a layer gets edge anchors: per node in reach, the last point of the centre-to-node segment inside the pad's copper, moved 10 µm back toward the centre, rounded to the unit grid, and itself inside the copper. A pad with a centre-anchored entry gets no edge anchor.
- Property test: a wire along any path over legal nodes plus valid entry segments passes `verifyBoard`, including the `width` and `dangling` checks.
- Fixtures: a pad whose centre is blocked by foreign copper (edge anchors appear); a pad reachable only by a necked centre entry; a pad with an on-net node away from its centre; an entry narrower than `minNeckWidth` (rejected, kind `none`).
- `bench access --set a-2l-noplane` exits 0 with an empty ledger and prints the census by `AccessKind`. A run on `--set parity` is reported in the PR next to the §3.4 census table; the full-parity gate is T22's.

**Out of scope.** Search and occupancy (T14); plane access (T22); a second lattice profile for necked routing.

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm exec vitest run test/router/access.test.ts test/cli/access.test.ts
pnpm bench access --set a-2l-noplane --pcbench-dir "$PCBENCH_DIR"
```

### T14 · search-occupancy: occupancy stamping and multi-source A* with through vias

`Repo` ceoloide/ergogen-autorouter · `Milestone` M1 · `Priority` P0 · `Size` L · `Phase` Core Router · `PCBench Tier` N/A · `Slice` S10a

- **Depends on:** T13
- **Parallel-safe with:** T17 (disjoint files, no dependency either way)

**Goal.** The routed-path representation, dynamic occupancy counters for nodes, vias and entry segments, and one A* connection search (§3.4 Dynamic occupancy, Search). Occupancy acts as a hard block here; T18 turns it into a price.

**Files owned:** `src/router/routed.ts`, `src/router/occupancy.ts`, `src/router/search.ts`, `src/router/context.ts`, `test/router/occupancy.test.ts`, `test/router/search.test.ts`, `test/fixtures/router/search/**`

**Exported contracts**

```ts
// src/router/routed.ts
export interface PathStep { readonly layerSlot: number; readonly column: number }
export interface RoutedConnection { readonly net: NetId;
  readonly steps: readonly PathStep[];                       // neighbours: an 8-direction move on one layer, or the same column on another layer (a through via)
  readonly startEntry: number | null; readonly endEntry: number | null;   // EntrySegment ids
  readonly planeDrop: boolean }                              // T23; false until then
export interface RoutedNet { readonly net: NetId; readonly connections: readonly RoutedConnection[] }
export function toWiring(context: RouterContext, nets: readonly RoutedNet[]): Wiring;     // origin 'router'; deterministic order
// src/router/context.ts
export interface RouterContext { readonly board: Board; readonly rules: Rules; readonly profiles: Profiles;
  readonly lattice: Lattice; readonly maps: StaticMaps; readonly access: Access; readonly occupancy: Occupancy }
// src/router/occupancy.ts — counts foreign routed nets; the active net is never in the maps
export interface Occupancy { stamp(net: RoutedNet): void; unstamp(net: RoutedNet): void;
  wire(wireProfile: number, layerSlot: number, column: number): number;
  via(viaProfile: number, column: number): number;
  entry(entrySegment: number): number }
export function createOccupancy(board: Board, rules: Rules, profiles: Profiles, maps: StaticMaps, access: Access): Occupancy;
// src/router/search.ts
export type Endpoint = { readonly kind: 'node'; readonly layerSlot: number; readonly column: number }
                     | { readonly kind: 'entry'; readonly entry: number };
export interface CostModel { readonly via: number;
  step(base: number, occupancy: number, history: number): number }      // integer cost; Infinity blocks
export const HARD_BLOCK: CostModel;                          // occupancy > 0 blocks; base 10 orthogonal, 14 diagonal
export interface SearchRequest { readonly net: NetId; readonly sources: readonly Endpoint[]; readonly targets: readonly Endpoint[];
  readonly window: { readonly ix0: number; readonly iy0: number; readonly ix1: number; readonly iy1: number };
  readonly maxExpansions: number }
export function findPath(context: RouterContext, request: SearchRequest, cost: CostModel):
  { connection: RoutedConnection | null; expansions: number };
```

**Acceptance criteria and invariants**

- A counter is the number of routed nets, other than the one being routed, with a wire or via X such that dist(node, S_X) < ρ(R): the T12 legality rule applied to true centre lines and via centres.
- Stamping a wire updates the wire maps of its layer and every via map; stamping a via updates the wire maps of every routable layer and every via map. Each entry segment has its own counter, updated by the same pass through a static index of entry segments, with the exact-copper rule of T13.
- Stamp then unstamp restores every counter (property test over random nets). A stamped wire blocks exactly the nodes the legality rule gives for its centre line.
- Moves are 8 in-plane directions plus a layer change: a through via at a via-legal column that is also wire-legal on the destination layer. Crossing diagonals of two nets can never both be legal (test).
- Costs are integers; the heuristic is octile distance plus a via term and is admissible. Ties in the open set break by a fixed total order, so a search is a pure function of its inputs.
- Search stays inside its window and stops at `maxExpansions`, returning `connection: null`.
- Storage meets §3.4 Memory: at most 6 bytes per (wire profile, routable layer, column) across owner, occupancy and history, 7 bytes of shared search state per (routable layer, column), and 6 bytes per (via profile, column).
- Soundness: with `HARD_BLOCK`, any sequence of found connections converted by `toWiring` passes `verifyBoard` with zero router-introduced violations (property test on random synthetic boards).

**Out of scope.** Tree growth, net order, the pipeline and public API (T15); negotiated costs and rip-up (T18); plane-drop vias (T23).

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm exec vitest run test/router/occupancy.test.ts test/router/search.test.ts
```

### T15 · sequential-router: tree growth, final exact check, public autoroute with progress, abort and budgets

`Repo` ceoloide/ergogen-autorouter · `Milestone` M1 · `Priority` P0 · `Size` L · `Phase` Core Router · `PCBench Tier` N/A · `Slice` S10b

- **Depends on:** T14
- **Parallel-safe with:** T17 (disjoint files, no dependency either way)

**Goal.** A sequential one-pass router and the public `autoroute` of §3.6: multi-pin nets grow as trees, occupancy is a hard block, and the pipeline runs the exact verifier on its own output before writing (invariants 2, 3, 4).

**Files owned:** `src/router/route.ts`, `src/router/tree.ts`, `src/router/net-order.ts`, `src/router/clock.ts`, `src/router/prng.ts`, `src/autoroute.ts`, `src/index.ts`, `test/router/route.test.ts`, `test/router/tree.test.ts`, `test/router/net-order.test.ts`, `test/api/autoroute.test.ts`, `test/fixtures/router/route/**`

**Exported contracts**

```ts
// src/router/route.ts — imports geom/, dsn/ and model/ only
export interface RouteProgress { readonly phase: 'prepare' | 'route' | 'finalize'; readonly pass: number;
  readonly netsTotal: number; readonly netsRouted: number; readonly conflicts: number; readonly expansions: number }
export interface RouteLimits { readonly seed: number; readonly maxPasses: number; readonly effortLimit: number;
  readonly timeLimitMs: number | null; readonly maxLatticeNodes: number }
export interface RouteHooks { readonly signal?: AbortSignal; readonly onProgress?: (progress: RouteProgress) => void }
export interface RouteSession {
  run(hooks: RouteHooks): Promise<{ stoppedBy: 'converged' | 'passes' | 'effort' | 'time'; passes: number; expansions: number }>;
  wiring(): Wiring;                                           // router items, deterministic order
  drop(items: readonly { readonly kind: 'wire' | 'via'; readonly index: number }[]): number;
    // indices into the Wiring last returned by wiring(); rips every connection owning one of the items; returns how many it ripped
  readonly pitch: number; readonly diagnostics: readonly Diagnostic[] }
export function createRouteSession(board: Board, rules: Rules, connectivity: readonly NetConnectivity[], limits: RouteLimits): RouteSession;
// src/autoroute.ts (index layer; the only module that composes dsn, model, verify, router and ses)
export interface AutorouteOptions extends RuleOptions { seed?: number; maxPasses?: number; effortLimit?: number;
  timeLimitMs?: number; maxLatticeNodes?: number; signal?: AbortSignal; onProgress?: (progress: RouteProgress) => void }
export interface AutorouteResult { ses: string; status: 'complete' | 'partial';
  stoppedBy: 'converged' | 'passes' | 'effort' | 'time'; report: VerifyReport; diagnostics: Diagnostic[];
  stats: { passes: number; expansions: number; pitchNm: number } }
export function autoroute(dsn: string, options?: AutorouteOptions): Promise<AutorouteResult>;
```

**Acceptance criteria and invariants**

- Net components come from `netConnectivity(board, EMPTY_WIRING)`, computed in `src/autoroute.ts` and passed in; `src/router/**` does not import `verify/` or `ses/` (layering test).
- A multi-pin net grows as a tree: search runs from the smaller unconnected component toward the nearest one, and the growing tree's own nodes are sources.
- Net order is ascending pin count, then bounding-box half-perimeter, then net id (`net-order.ts`). The seed only permutes ties; `seed` defaults to 1.
- A net is unstamped in full before any of its connections is routed and restamped afterwards. Search runs in a bounding window that widens on failure.
- Final exact check: `autoroute` runs `verifyBoard` on `session.wiring()`; each router-introduced violation makes it `drop` the offending items, emit an `internal-legality` diagnostic and repeat. The emitted SES never contains a router-introduced violation, and `report` is the verifier's report of exactly that SES.
- `drop` finds owners by copper, not by index bookkeeping. A routed connection owns a `wiring()` item of its net when a segment of the connection's own centre line overlaps a segment of that wire over a positive length on the same layer, or one of its vias is at that via's point. An item with no owner rips every connection of its net. A non-empty `drop` therefore rips at least one connection, so every round of the final exact check removes copper and the loop ends (ARCHITECTURE §3.4). `autoroute` calls `wiring()` again after every `drop`.
- Test: on a routed fixture, dropping one wire rips exactly the connection that laid it, and `verifyBoard` on the next `wiring()` counts that connection as unrouted.
- `status` is `complete` iff `report.unrouted` is 0. The result is a pure function of (DSN text, options, version) unless `stoppedBy` is `time`: two runs give a byte-identical SES, with and without `onProgress`, and at different yield slices.
- The loop yields on a time slice through `src/router/clock.ts` and checks `signal` at each yield; abort rejects with a `DOMException` named `AbortError`. `maxPasses` and `effortLimit` are deterministic stops; `timeLimitMs` sets `stoppedBy: 'time'`.
- `DsnParseError` and `UnsupportedBoardError` propagate with diagnostics. `maxLatticeNodes` defaults to 24e6.
- Every synthetic routing fixture routes clean end to end: DSN → `autoroute` → `verifySes` reports zero unrouted and zero router-introduced, with no `internal-legality` diagnostic.
- `src/index.ts` exports `autoroute` and the `AutorouteOptions`, `AutorouteResult` and `RouteProgress` types.

**Out of scope.** Rip-up and negotiation (T18); planes (T22, T23); input wiring as on-net copper (T21); the CLI `route` command (T16).

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm exec vitest run test/router test/api
```

### T16 · bench-route: CLI `route`, `bench route` gate runner; M1 exit gate

`Repo` ceoloide/ergogen-autorouter · `Milestone` M1 · `Priority` P0 · `Size` M · `Phase` Core Router · `PCBench Tier` Tier A · `Slice` S10c

- **Depends on:** T15
- **Parallel-safe with:** T17 (disjoint files, no dependency either way)

**Goal.** The `route` command and the `bench route` gate that every later milestone uses, then meet the M1 exit criteria on the 117 Tier A two-layer no-plane boards.

**Files owned:** `src/cli/commands/route.ts`, `src/cli/main.ts`, `src/cli/bench/route.ts`, `src/cli/bench/jobs/route.ts`, `src/cli/bench/index.ts`, `bench/parity-ledger.json`, `test/cli/route.test.ts`, `test/cli/bench-route.test.ts`, `src/router/profiles.ts`, `src/router/lattice.ts`, `src/router/static-maps.ts`, `src/router/access.ts`, `src/router/routed.ts`, `src/router/occupancy.ts`, `src/router/search.ts`, `src/router/context.ts`, `src/router/route.ts`, `src/router/tree.ts`, `src/router/net-order.ts`, `src/router/clock.ts`, `src/router/prng.ts`, `src/autoroute.ts`, `test/fixtures/router/m1/**`

**Exported contracts**

```text
ergogen-autorouter route <in.dsn> -o <out.ses> [--seed n] [--max-passes n] [--effort-limit n] [--time-limit-ms n]
                         [--edge-clearance <µm>] [--hole-clearance <µm>] [--min-neck-width <µm>] [--json]
               exit 0: complete | 1: partial | 2: usage, parse or unsupported-board error
pnpm bench route --set <name> --pcbench-dir <dir>
pnpm bench route --ergogen-bench-dir <dir> (--board <id> ... | --ergogen-set required | secondary | all)
   options     --edge-clearance <µm>  --hole-clearance <µm>   (when absent for an ergogen-bench board: board.json rule_profile)
               --repeat <n>        route n times and require byte-identical SES
               --min-clean <0..1>  required fraction of fully clean boards (default 1)
               --report-only       completeness is not gated (as --min-clean 0) and the ledger is ignored
   output      <out>/route/<board>.ses and <out>/route[-<set>].json
bench/parity-ledger.json   { "schemaVersion": 1, "entries": [ { "board": string, "reason": string, "approvedBy": string } ] }   (starts empty)
```
A board is **clean** when: the child finished inside its budget (the manifest's `timeoutSeconds`; 600 s for ergogen-bench boards); `status` is `complete`; the bench's own `verifySes` on the written SES reports zero unrouted and zero router-introduced; and no `internal-legality` diagnostic was emitted.

**Acceptance criteria and invariants**

- `bench route` runs one child process per board through the T10 runner and passes no `timeLimitMs`: the tier budget is enforced by ending the child, so results stay deterministic.
- The gate exits 1 if a selected board outside `bench/parity-ledger.json` is not clean, subject to `--min-clean`. `--min-clean` and `--report-only` relax only completeness: a router-introduced violation, an `internal-legality` diagnostic or a `--repeat` mismatch exits 1 at any setting.
- `--ergogen-set` reads `boards/catalog.json` (`priority`: `required-goal` or `ergogen-corpus`); the rule profile comes from flags, else from the board's `board.json` `rule_profile` (`edge_clearance_um`, `hole_clearance_um`).
- A ledger entry needs operator approval recorded in `approvedBy` (risk R2); this PR adds none.
- The summary records each board's status, seconds, unrouted count and SES sha256, so a reviewer can re-run any subset and compare bytes.
- M1 exit on `a-2l-noplane` (117 boards): zero router-introduced violations and no `internal-legality` diagnostic on any output; byte-identical SES across two runs; at least 60% of boards fully clean.
- Router defects found by the gate are fixed here, each with a synthetic fixture under `test/fixtures/router/m1/` that routes clean through `autoroute` and `verifySes`. No board id, name or hash appears in `src/`.

**Out of scope.** Rip-up and negotiation (T18): do not chase more than the 60% bar here. Planes; input wiring.

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm bench route --set a-2l-noplane --min-clean 0.6 --repeat 2 --pcbench-dir "$PCBENCH_DIR"
```

### T17 · cleanup: merge collinear segments and prune dead branches (pure Wiring to Wiring)

`Repo` ceoloide/ergogen-autorouter · `Milestone` M2 · `Priority` P0 · `Size` S · `Phase` Core Router · `PCBench Tier` N/A · `Slice` S11b

- **Depends on:** T09
- **Parallel-safe with:** T10, T11, T12, T13, T14, T15, T16, T20 (disjoint files, no dependency either way)

**Goal.** The minimal cleanup of §3.4 as a pure function over board geometry, with no lattice or occupancy knowledge, so it can be built and reviewed alongside the router core. T18 wires it into the pipeline.

**Files owned:** `src/router/cleanup.ts`, `test/router/cleanup.test.ts`

**Exported contracts**

```ts
// src/router/cleanup.ts — imports geom/ and model/ only
export function cleanupWiring(board: Board, routed: Wiring): Wiring;     // router items in, router items out; deterministic order
```

**Acceptance criteria and invariants**

- Merge: consecutive collinear segments of one wire, or of two wires of the same net, layer and width that share an end point of degree 2, become one segment. The union of copper is unchanged.
- Prune: per net, build the graph of router wire vertices, with a router via joining its point on every layer. A vertex is anchored when it lies inside fixed copper of its net on that layer (`contains` on a pad, an input wire or an input via). Repeatedly remove any segment ending in a non-anchored vertex of degree 1, and any via left with fewer than two attachments, until none remains.
- Widths are never changed and only equal widths merge, so a necked entry segment survives as it is.
- Property test on random routed trees with dead-end stubs added: `verifyBoard` gives the same `unrouted`, no new violation and no `dangling`; total wire length does not increase; a second application returns its input unchanged.
- No fanout, no pull-tight, no length or via optimisation.

**Out of scope.** Wiring it into `autoroute` (T18); treating a via inside its net's plane as anchored (T23).

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm exec vitest run test/router/cleanup.test.ts
```

### T18 · negotiation: PathFinder negotiated congestion, conflict-only rerouting, stagnation handling; M2 routing gate

`Repo` ceoloide/ergogen-autorouter · `Milestone` M2 · `Priority` P0 · `Size` L · `Phase` Core Router · `PCBench Tier` Tier A · `Slice` S11a

- **Depends on:** T16, T17
- **Parallel-safe with:** T19, T20 (disjoint files, no dependency either way)

**Goal.** Negotiated congestion (§3.4, PathFinder): foreign occupancy becomes a price that grows per pass, only conflicting nets are rerouted after pass 1, and the output never contains a conflict. Close the M2 routing gate: 117 of 117.

**Files owned:** `src/router/negotiate.ts`, `src/router/profiles.ts`, `src/router/lattice.ts`, `src/router/static-maps.ts`, `src/router/access.ts`, `src/router/routed.ts`, `src/router/occupancy.ts`, `src/router/search.ts`, `src/router/context.ts`, `src/router/route.ts`, `src/router/tree.ts`, `src/router/net-order.ts`, `src/router/clock.ts`, `src/router/prng.ts`, `src/autoroute.ts`, `test/router/negotiate.test.ts`, `test/api/negotiate.test.ts`, `test/fixtures/router/negotiate/**`

**Exported contracts**

```ts
// src/router/negotiate.ts
export function negotiatedCost(pressure: number): CostModel;   // (base + history) * (1 + pressure * occupancy), integer fixed point
// src/router/route.ts — RouteSession.run now negotiates; RouteSession.wiring() returns cleanupWiring(...) output;
//                       RouteSession.drop keeps its T15 contract, against that cleaned Wiring
// src/autoroute.ts — sets the default maxPasses and effortLimit (both deterministic stops)
```

**Acceptance criteria and invariants**

- A node or entry segment with foreign occupancy may be used at cost (base + history) × (1 + pressure × occupancy); pressure grows each pass and history accumulates where occupancy persists. All costs stay integers.
- After pass 1 only nets in conflict are ripped and rerouted. A restart permutes only ties in the pass-1 order, from the seed.
- Routing stops on zero conflicts, the pass cap, the effort budget or the optional wall-clock limit. Stagnation triggers one pitch refinement to k = 8 if `maxLatticeNodes` allows.
- If conflicts remain at the stop, conflicting connections are ripped greedily until every counter under routed copper is zero; the result is `partial`.
- `session.wiring()` applies `cleanupWiring` before the final exact check. No `internal-legality` diagnostic appears on any fixture.
- `session.drop` resolves items by the T15 copper-overlap rule, now against the cleaned `wiring()`. Cleanup only merges and prunes, so every cleaned item lies on centre lines of connections of its net, and a merged wire that spans two connections rips both. Indices are never mapped back through `cleanupWiring`.
- Tests in `test/router/negotiate.test.ts`: (1) two connections of one net that cleanup merges into one wire: `drop` of that wire returns 2, the next `wiring()` holds no copper of either, and `verifyBoard` reports both as unrouted with no `dangling` item; (2) on a routed fixture, `wiring()` followed by `drop` of its first item, repeated until the wiring is empty, returns at least 1 every time.
- Fixtures that need rip-up (two nets that block each other in sequential order; a channel that only fits after reordering) route clean through `autoroute` and `verifySes`, byte-identical across two runs.
- M2 routing gate: `a-2l-noplane` is 117 of 117 clean within budget with `--repeat 2`. The 47 Tier B and C no-plane boards are measured and reported, not gated.
- M2 close on the combined code: T19 runs in parallel and shares no file with this task. If `src/worker/` exists on `main` when this PR is rebased for merge, T19 merged first; this PR then also runs `pnpm bench route --set a-2l-noplane --repeat 2 --via-worker --pcbench-dir "$PCBENCH_DIR"`, it exits 0, and the PR quotes its summary line as the M2 close. Otherwise T19 runs it.
- No length or via optimisation; no board id, name or hash in `src/`.

**Out of scope.** The worker (T19); input wiring (T21); planes (T22, T23).

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm bench route --set a-2l-noplane --repeat 2 --pcbench-dir "$PCBENCH_DIR"
pnpm bench route --set bc-2l-noplane --report-only --pcbench-dir "$PCBENCH_DIR"
# M2 close, only when T19 merged first (src/worker/ exists after the rebase):
pnpm bench route --set a-2l-noplane --repeat 2 --via-worker --pcbench-dir "$PCBENCH_DIR"
```

### T19 · worker-adapter: protocol v1, worker entry, createWorkerClient, `./worker` export

`Repo` ceoloide/ergogen-autorouter · `Milestone` M2 · `Priority` P0 · `Size` M · `Phase` Core Router · `PCBench Tier` N/A · `Slice` S12

- **Depends on:** T16
- **Parallel-safe with:** T18, T20 (disjoint files, no dependency either way)

**Goal.** The Web Worker adapter of §3.6: structured-clone protocol version 1, a handler separate from the global binding, a main-thread client, and proof that the worker path gives the same bytes as the direct call.

**Files owned:** `src/worker/**`, `src/index.ts`, `package.json`, `src/cli/bench/route.ts`, `src/cli/bench/jobs/route.ts`, `test/worker/**`, `test/cli/via-worker.test.ts`

**Exported contracts**

```ts
// src/worker/protocol.ts
export type SerializableOptions = Omit<AutorouteOptions, 'signal' | 'onProgress'>;
export type Request  = { v: 1; type: 'route';  id: string; dsn: string; options?: SerializableOptions }
                     | { v: 1; type: 'cancel'; id: string };
export type Response = { v: 1; type: 'progress'; id: string; progress: RouteProgress }
                     | { v: 1; type: 'result';   id: string; result: AutorouteResult }
                     | { v: 1; type: 'error';    id: string; error: { name: string; message: string; diagnostics?: Diagnostic[] } };
export class BusyError extends Error {}
// src/worker/handler.ts — no access to globals
export function createHandler(post: (message: Response) => void): (message: Request) => void;
// src/worker/entry.ts — binds createHandler to the worker global; target of the './worker' export
// src/worker/client.ts
export interface AutorouterClient { route(dsn: string, options?: AutorouteOptions): Promise<AutorouteResult>; dispose(): void }
export function createWorkerClient(worker: Worker): AutorouterClient;
```
```text
package.json exports   "./worker": { "types": "./dist/worker/entry.d.ts", "import": "./dist/worker/entry.js" }
pnpm bench route ... --via-worker    route through createHandler over an in-process message pair as well; a byte difference exits 1, also with --report-only
```

**Acceptance criteria and invariants**

- Tests drive `createHandler` through a fake message port: a `route` request yields `progress` messages then one `result`; `cancel` maps to abort and yields an `error` named `AbortError`; a second `route` while busy yields an `error` named `BusyError`.
- Every message survives `structuredClone` unchanged (test).
- The client maps `options.signal` to a `cancel` message and `onProgress` to `progress` messages. It rejects with what the direct call would throw, rebuilt from the response's `name`: a `DsnParseError` or `UnsupportedBoardError` carrying the response's `diagnostics`, a `BusyError`, or a `DOMException` named `AbortError`. Any other name becomes an `Error` with that `name` and `message`. One test per case.
- For each routing fixture, the result through handler and client deep-equals the direct `autoroute` result, with a byte-identical `ses`.
- `check-dist` passes with the new export, and `src/worker/**` imports only the index layer (layering test). `src/index.ts` exports `createWorkerClient`, `BusyError` and the protocol types.
- `bench route --set a-2l-noplane --via-worker` reports no mismatch on any board, whatever that board's clean status.
- M2 close on the combined code: T18 runs in parallel and shares no file with this task. If `src/router/negotiate.ts` exists on `main` when this PR is rebased for merge, T18 merged first; this PR then also runs `pnpm bench route --set a-2l-noplane --repeat 2 --via-worker --pcbench-dir "$PCBENCH_DIR"` (no `--report-only`), it exits 0, and the PR quotes its summary line as the M2 close. Otherwise T18 runs it.

**Out of scope.** UI code; `SharedArrayBuffer`; more than one job at a time; a bundled worker file.

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm exec vitest run test/worker test/cli/via-worker.test.ts
pnpm bench route --set a-2l-noplane --via-worker --report-only --pcbench-dir "$PCBENCH_DIR"
# M2 close, only when T18 merged first (src/router/negotiate.ts exists after the rebase):
pnpm bench route --set a-2l-noplane --repeat 2 --via-worker --pcbench-dir "$PCBENCH_DIR"
```

### T20 · kicad10-drc-gate: external KiCad 10 SES import and DRC diff gate for Corney Island

`Repo` ceoloide/ergogen-bench · `Milestone` M3 · `Priority` P0 · `Size` M · `Phase` Corney Island · `PCBench Tier` Ergogen Bench · `Slice` O3

- **Depends on:** T16
- **Parallel-safe with:** T17, T18, T19 (disjoint files, no dependency either way)

**Goal.** The external check of ARCHITECTURE §3.5 (decision O3): KiCad 10, used as a black-box application, imports a routed SES into the unrouted board and its DRC report is compared with the unrouted board's.

**Files owned:** `tools/kicad10-drc-gate/drc_gate.py`, `tools/kicad10-drc-gate/test_drc_gate.py`, `tools/kicad10-drc-gate/README.md`, `README.md`

**Exported contracts**

```text
python3 tools/kicad10-drc-gate/drc_gate.py --board boards/<board-id> --ses <routed.ses> [--out <dir>] [--kicad-cli <path>]
                                           [--allow-unconnected]
   exit 0: gate passes | 1: gate fails | 2: environment error (KiCad major version is not 10, or a file is missing)
   --allow-unconnected   smoke mode for a partial SES: unconnected_items is recorded but does not fail the gate
   <out>/<board-id>.drc-gate.json
     { "board": string, "kicad_version": string,
       "rule_profile": { "edge_clearance_um": number, "hole_clearance_um": number },
       "unconnected_items": number, "unconnected_gated": boolean,
       "new_violations": [ { "type": string, "position": string, "description": string } ], "pass": boolean }
gated DRC types   clearance, shorting_items, tracks_crossing, items_not_allowed, hole_clearance, copper_edge_clearance,
                  track_width, via_diameter, annular_width, track_dangling, via_dangling
```

**Acceptance criteria and invariants**

- The script copies `unrouted.kicad_pcb` to a temporary project, imports the SES with KiCad 10's own Specctra session import, and runs KiCad 10 DRC on the unrouted and the routed copy. Nothing under `boards/` is modified.
- Both DRC runs have the board's `board.kicad_dru` and its `board.json` `rule_profile` in force (edge clearance 500 µm, hole clearance 280 µm for Corney). The output records the rule values used, as `rule_profile`.
- Gate: the routed report has zero `unconnected_items`, and no item of a gated type that is absent from the unrouted report, keyed by type, position and item description. This strict mode is the default and is what T21 and T25 run.
- `--allow-unconnected` drops only the `unconnected_items` condition: the count is still recorded, `unconnected_gated` is false, and a new violation still exits 1.
- The script exits 2 unless the KiCad major version is 10, and records the exact version.
- The comparison is a pure function with `unittest` tests on synthetic report data: an item in both reports is ignored; a new item fails; the same type at a new position fails; an unconnected item fails in strict mode and passes under `--allow-unconnected`; an ungated type is ignored.
- Positive smoke, run and shown in the PR: an SES written by `ergogen-autorouter route --edge-clearance 500 --hole-clearance 280` for each Corney board is partial at this stage (input wiring becomes on-net copper only in T21), so it is run with `--allow-unconnected`. It imports with no KiCad error and never exits 2; the expected exit is 0.
- If a smoke run exits 1, each `new_violations` entry is triaged in this PR. An item that also exists in the unrouted report under another key is a keying defect and is fixed here. Copper that the router added is an autorouter defect: it is listed in the PR for T21, and that exit 1 does not fail this issue.
- Negative control, run and shown in the PR: the smoke SES with one wire moved onto a foreign pad exits 1 under `--allow-unconnected`, with the moved wire in `new_violations`.
- `README.md` documents the tool and corrects the Corney net counts to the `board.json` values (98 and 74 routable; 119 and 95 declared).
- No Python package beyond the standard library and what the KiCad 10 installation itself provides. No autorouter engine code, no orchestrator script, no credential, hostname or local path (this repo's AGENTS.md).
- If KiCad 10 offers no scriptable SES import, stop with `BLOCKED:` and the options found.

**Out of scope.** Routing; any change to fixtures or `board.json`; DRC of PCBench boards. The M3 pass itself, in strict mode on a complete SES, is T21's criterion.

**Verify**

```sh
python3 -m unittest discover -s tools/kicad10-drc-gate -p 'test_*.py'
# SMOKE_SES_WIRED / SMOKE_SES_WIRELESS: SES files written for each board by
#   `ergogen-autorouter route --edge-clearance 500 --hole-clearance 280` (partial at this stage)
# NEGATIVE_SES_WIRED: SMOKE_SES_WIRED with one wire moved onto a foreign pad
# smoke runs: exit 0 expected; exit 1 only for copper the router added, triaged as the acceptance criteria say; never 2
python3 tools/kicad10-drc-gate/drc_gate.py --board boards/corney-island-wired --ses "$SMOKE_SES_WIRED" --allow-unconnected
python3 tools/kicad10-drc-gate/drc_gate.py --board boards/corney-island-wireless --ses "$SMOKE_SES_WIRELESS" --allow-unconnected
python3 tools/kicad10-drc-gate/drc_gate.py --board boards/corney-island-wired --ses "$NEGATIVE_SES_WIRED" --allow-unconnected; test $? -eq 1
```

### T21 · corney-island: pre-existing wiring as fixed on-net copper; M3 gate on both Corney Island boards

`Repo` ceoloide/ergogen-autorouter · `Milestone` M3 · `Priority` P0 · `Size` L · `Phase` Corney Island · `PCBench Tier` Ergogen Bench · `Slice` S13

- **Depends on:** T18, T19, T20
- **Parallel-safe with:** none (serial path)

**Goal.** Input wires and vias become fixed copper of their own net that router wires may start from and end in (invariant 1), then route Corney Island wired and wireless clean: the product goal.

**Files owned:** `src/router/**`, `src/autoroute.ts`, `src/cli/bench/route.ts`, `src/cli/bench/jobs/route.ts`, `test/router/input-wiring.test.ts`, `test/api/input-wiring.test.ts`, `test/fixtures/router/wiring/**`

**Exported contracts**

```text
No new exported signature. Access.onNet gains items of kind 'input-wire' and 'input-via';
EntrySegment.endsIn 'own-copper' may now name input copper.
```

**Acceptance criteria and invariants**

- All input wiring is fixed whatever its `type`: an obstacle to other nets, on-net copper for its own, never ripped, and echoed in the SES. `autoroute` asserts the echoed count equals the input count before it returns.
- A router wire may end inside an input wire's or input via's copper; the verifier's `dangling` check accepts it.
- Pads already joined by input wiring are one component and get no new copper. Fixture: two pads joined by an input wire plus a third pad gives exactly one new connection.
- Fixtures, each routed clean through `autoroute` and `verifySes`: input wire ends on a pad centre, inside a pad off-centre, and on another wire's vertex; an input via joining two layers; 250 µm input wires in a 200 µm class.
- M3 gate, both boards under the 500 / 280 µm profile: 0 unrouted (all 98 and 74 routable nets connected); 0 router-introduced; 204 and 211 input wires echoed unchanged; byte-identical across two runs; under 10 minutes each in Node; the same bytes through the worker protocol.
- External gate: the T20 script passes in strict mode (no `--allow-unconnected`) on both written SES files under KiCad 10.
- The 7 secondary ergogen-bench boards are routed and reported, not gated (decision O11).
- Tier A no-plane stays 117 of 117, byte-identical across two runs and through the worker protocol: the M2 close command, run here on the code of T18 and T19 together. No board id, name or hash in `src/`.

**Out of scope.** Planes; non-routable layers; more than two routable layers (T22, T23).

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm bench route --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --board corney-island-wired --edge-clearance 500 --hole-clearance 280 --repeat 2 --via-worker
pnpm bench route --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --board corney-island-wireless --edge-clearance 500 --hole-clearance 280 --repeat 2 --via-worker
python3 "$ERGOGEN_BENCH_DIR/tools/kicad10-drc-gate/drc_gate.py" --board "$ERGOGEN_BENCH_DIR/boards/corney-island-wired" --ses bench-out/route/corney-island-wired.ses
python3 "$ERGOGEN_BENCH_DIR/tools/kicad10-drc-gate/drc_gate.py" --board "$ERGOGEN_BENCH_DIR/boards/corney-island-wireless" --ses bench-out/route/corney-island-wireless.ses
pnpm bench route --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --ergogen-set secondary --report-only
pnpm bench route --set a-2l-noplane --repeat 2 --via-worker --pcbench-dir "$PCBENCH_DIR"
```

### T22 · plane-access: planes as on-net copper, pad-in-plane and necked-to-plane access; full parity access gate

`Repo` ceoloide/ergogen-autorouter · `Milestone` M4 · `Priority` P1 · `Size` L · `Phase` PCBench Parity · `PCBench Tier` Tier A · `Slice` S14a

- **Depends on:** T21
- **Parallel-safe with:** none (serial path)

**Goal.** Planes become ideal conductors for access (§3.4 Copper planes): a terminal inside its own plane is already connected, a necked entry may end in its own plane, and the access census gate covers all 996 parity boards.

**Files owned:** `src/router/planes.ts`, `src/router/access.ts`, `src/router/static-maps.ts`, `src/cli/bench/access.ts`, `src/cli/bench/jobs/access.ts`, `bench/access-ledger.json`, `test/router/planes.test.ts`, `test/router/plane-access.test.ts`, `test/fixtures/router/planes/**`

**Exported contracts**

```ts
// src/router/planes.ts
export function planeContains(board: Board, net: NetId, layer: LayerId, p: Point): boolean;
export function viaPlaneLayers(board: Board, net: NetId, at: Point, radius: number): readonly LayerId[];
  // copper layers, routable or not, where a via disc at `at` intersects a plane of `net`
```
`Access.onNet` gains items of kind `plane` on routable layers; `AccessKind` values `in-plane` and `necked-to-plane` are now produced.

**Acceptance criteria and invariants**

- A plane never blocks another net in any static map. No wire map exists for a `power` layer that carries a plane.
- A pad whose copper intersects its net's plane on a shared layer has kind `in-plane`. A node inside a plane of its net on a routable layer is an on-net node.
- A necked entry may end inside its own plane (`necked-to-plane`), under the same width rule as any entry segment.
- Unit tests cover three and four routable layers and a board with one routable layer plus a non-routable `power` plane.
- Access gate: `bench access --set parity` exits 0 on all 996 boards with an empty ledger. The PR shows the census by kind next to the §3.4 table (111,309 / 31,286 / 192 / 227 / 20 / 4 / 0) and explains any difference (risk R10).
- `a-2l-noplane` access and both Corney routing gates stay green.

**Out of scope.** Plane-drop vias and search orientation (T23); plane fill; more than 4 layers.

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm bench access --set parity --pcbench-dir "$PCBENCH_DIR"
pnpm bench route --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --board corney-island-wired --edge-clearance 500 --hole-clearance 280 --repeat 2 --via-worker
pnpm bench route --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --board corney-island-wireless --edge-clearance 500 --hole-clearance 280 --repeat 2 --via-worker
```

### T23 · plane-routing: terminal plane-drop vias, search toward plane components, 3 and 4 routable layers; M4 Tier A gate

`Repo` ceoloide/ergogen-autorouter · `Milestone` M4 · `Priority` P1 · `Size` L · `Phase` PCBench Parity · `PCBench Tier` Tier A · `Slice` S14b

- **Depends on:** T22
- **Parallel-safe with:** none (serial path)

**Goal.** Route to planes (§3.4 Search, terminal plane-drop via move) and on three and four routable layers, then close Tier A: 598 of 598.

**Files owned:** `src/router/**`, `src/autoroute.ts`, `test/router/plane-routing.test.ts`, `test/api/planes.test.ts`, `test/fixtures/router/plane-routing/**`

**Exported contracts**

```text
No new exported signature. RoutedConnection.planeDrop is now set; cleanupWiring treats a router via whose
disc intersects a plane of its net (viaPlaneLayers non-empty) as anchored.
```

**Acceptance criteria and invariants**

- Terminal plane-drop via: at a routable-layer node whose column is via-legal and whose via copper intersects a target component's plane on any copper layer, A* may end with a via into that plane, paying via cost plus via occupancy. It needs no destination routable layer and no wire legality on another layer.
- Fixtures: a board with one routable layer and a non-routable `power` plane; a class whose wire width exceeds its via diameter. Both route clean through `autoroute` and `verifySes`.
- Tree growth runs from the smaller unconnected component and never floods the open set from a whole-board plane component; a net with a plane component searches toward it.
- Cleanup keeps a plane-drop via as a valid end point; the verifier counts a router via inside its net's plane as a connection, on non-routable layers too.
- Planes never block other nets; no router wire lies on a `power` layer that carries a plane.
- M4 gate: `tier-a` is 598 of 598 clean within budget. Canary boards of Tiers B and C are measured and reported, not gated.
- Both Corney boards stay clean. No board id, name or hash in `src/`.

**Out of scope.** Plane fill and pour fragmentation (decision O2); more than 4 layers; Tier B tuning.

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm bench route --set tier-a --pcbench-dir "$PCBENCH_DIR"
pnpm bench route --set canary --report-only --pcbench-dir "$PCBENCH_DIR"
pnpm bench route --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --board corney-island-wired --edge-clearance 500 --hole-clearance 280 --repeat 2 --via-worker
pnpm bench route --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --board corney-island-wireless --edge-clearance 500 --hole-clearance 280 --repeat 2 --via-worker
```

### T24 · tier-b-parity: close Tier B (281 of 281) and evaluate the R1 gate

`Repo` ceoloide/ergogen-autorouter · `Milestone` M5 · `Priority` P1 · `Size` L · `Phase` PCBench Parity · `PCBench Tier` Tier B · `Slice` S15

- **Depends on:** T23
- **Parallel-safe with:** none (serial path)

**Goal.** Close Tier B parity. Expected work is cost tuning, pitch refinement and window policy inside the existing core.

**Files owned:** `src/router/**`, `src/autoroute.ts`, `bench/parity-ledger.json`, `test/router/tier-b/**`, `test/fixtures/router/tier-b/**`

**Exported contracts**

```text
No new exported signature and no public API change.
```

**Acceptance criteria and invariants**

- M5 gate: `tier-b` is 281 of 281 clean within the 25-minute budget, less any board in `bench/parity-ledger.json` with operator approval (none expected).
- R1 gate: the PR states the Tier B clean percentage. If it is under 95% after tuning, stop with `BLOCKED:` so the core is re-planned before Tiers C and D.
- R11: the outcome on `retroreflectors_CONGFLOCK` is reported on its own.
- No board-specific special case: no board id, name or hash in `src/`. Every behaviour change has a synthetic fixture that reproduces the pattern and routes clean through `autoroute` and `verifySes`.
- Tier A stays 598 of 598 and both Corney boards stay clean and deterministic.
- If the gate takes more than one PR, each PR raises the Tier B clean count without regressing Tier A or Corney, and the issue stays open until the gate is met.

**Out of scope.** A new router core (that is the R1 re-plan); Tiers C and D; any optimiser.

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm bench route --set tier-b --pcbench-dir "$PCBENCH_DIR"
pnpm bench route --set tier-a --pcbench-dir "$PCBENCH_DIR"
pnpm bench route --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --board corney-island-wired --edge-clearance 500 --hole-clearance 280 --repeat 2 --via-worker
pnpm bench route --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --board corney-island-wireless --edge-clearance 500 --hole-clearance 280 --repeat 2 --via-worker
```

### T25 · tier-cd-parity: close Tiers C and D, canary, API freeze; Phase 1 gate

`Repo` ceoloide/ergogen-autorouter · `Milestone` M6 · `Priority` P1 · `Size` L · `Phase` PCBench Parity · `PCBench Tier` Tier D · `Slice` S16

- **Depends on:** T24
- **Parallel-safe with:** none (serial path)

**Goal.** Close Tiers C and D so the whole parity set is clean, re-verify Corney, and freeze the public API. This is the Phase 1 gate that unlocks KiCad 10 I/O.

**Files owned:** `src/router/**`, `src/autoroute.ts`, `src/index.ts`, `README.md`, `bench/parity-ledger.json`, `test/api-surface.test.ts`, `test/router/tier-cd/**`, `test/fixtures/router/tier-cd/**`

**Exported contracts**

```text
Frozen public surface (asserted by test/api-surface.test.ts):
  "."         VERSION, parseDsn, verifyDsn, verifySes, autoroute, createWorkerClient, DsnParseError, UnsupportedBoardError, BusyError
              and the types of ARCHITECTURE §3.6
  "./worker"  the worker entry
```

**Acceptance criteria and invariants**

- M6 gate: `parity` is 996 of 996 clean within tier budgets, which includes `tier-c` 87 of 87, `tier-d` 30 of 30 and `canary` 86 of 86, less any operator-approved ledger entry (none expected).
- Both Corney boards are re-verified: the T21 commands and the T20 external gate pass.
- `test/api-surface.test.ts` asserts the exact sorted runtime export names of both entry points and, at type level, that the §3.6 option and result shapes are assignable to the exported types.
- `README.md` documents the API, every option with its default, the determinism statement, worker usage, the CLI and the clean-room statement.
- The 70 beat-list boards are measured and reported, not gated. Deferred boards are untouched.
- No board-specific special case; every behaviour change has a synthetic fixture, as in T24.

**Out of scope.** Tier S; more than 4 layers; KiCad I/O; publishing the package (`private` stays true).

**Verify**

```sh
pnpm typecheck && pnpm test && pnpm build
pnpm bench route --set parity --pcbench-dir "$PCBENCH_DIR"
pnpm bench route --set beat --report-only --pcbench-dir "$PCBENCH_DIR"
pnpm bench route --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --board corney-island-wired --edge-clearance 500 --hole-clearance 280 --repeat 2 --via-worker
pnpm bench route --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --board corney-island-wireless --edge-clearance 500 --hole-clearance 280 --repeat 2 --via-worker
python3 "$ERGOGEN_BENCH_DIR/tools/kicad10-drc-gate/drc_gate.py" --board "$ERGOGEN_BENCH_DIR/boards/corney-island-wired" --ses bench-out/route/corney-island-wired.ses
python3 "$ERGOGEN_BENCH_DIR/tools/kicad10-drc-gate/drc_gate.py" --board "$ERGOGEN_BENCH_DIR/boards/corney-island-wireless" --ses bench-out/route/corney-island-wireless.ses
```

### T26 · kicad10-io: KiCad 10 `.kicad_pcb` to DSN and SES to `.kicad_pcb` (milestone placeholder; re-plan at entry)

`Repo` ceoloide/ergogen-autorouter · `Milestone` M7 · `Priority` P2 · `Size` L · `Phase` KiCad 10 IO · `PCBench Tier` N/A · `Slice` S17

- **Depends on:** T25
- **Parallel-safe with:** none (serial path)

**Goal.** Placeholder for Phase 2. It must not start before the M6 Phase 1 gate is closed (AGENTS.md scope rule 2). At entry, run a `dispatch` plan pass against the public KiCad 10 file format specification and replace this issue with PR-sized issues.

**Status: done (M7 closed).** The re-plan replaced this issue with T26a–T26k, and all of them have landed:

| ID | Slug | Pull request |
|---|---|---|
| T26a | kicad-reader | #89 |
| T26b | dsn-writer | #90 |
| T26c | rule-overrides | #91 |
| T26d | kicad-export | #93 |
| T26e | kicad-dru | #92 |
| T26f | layer-directions | #95 |
| T26g | kicad-import | #94 |
| T26h | kicad-cli-api | #97 |
| T26i | kicad10-roundtrip-gate | ceoloide/ergogen-bench#7 |
| T26j | kicad-zones | #96 |
| T26k | m7-exit-gate | the pull request that closes #88 |

Exit evidence (T26k): both Corney Island boards, as committed and as saved by KiCad 10, go through our export, route and import and pass the KiCad 10.0.9 DRC gate in `--routed-pcb` mode with 0 unconnected items, 0 new violations and 0 of 224 / 228 pre-existing tracks changed; `bench kicad-export` passes 9 of 9 boards in both variants; Phase 1 is unchanged (`bench route --set parity` 996 of 996, both Corney boards through the `--ses` gate). The public surface is in ARCHITECTURE §3.6 and in the README. M8 (T27) may start.

**Files owned:** none

**Exported contracts**

```ts
// the seam reserved by ARCHITECTURE §3.1; src/kicad/ must not exist before this milestone starts
export function kicadPcbToDsn(pcbText: string): string;
export function applySesToKicadPcb(pcbText: string, sesText: string): string;
```

**Acceptance criteria and invariants**

- Entry condition: T25 is closed and the Phase 1 gate evidence is linked.
- The re-plan produces its own issue breakdown; this issue is closed by that plan, not by code.
- Exit target for the milestone: a round trip of both Corney Island boards through our own export and import passes KiCad 10 DRC. KiCad 10 only.
- Inputs are the public KiCad 10 format specification and black-box KiCad behaviour; no GPL source is read.

**Out of scope.** Any code before the re-plan; KiCad 8 or 9 formats.

**Verify**

```sh
# none: planning placeholder
```

### T27 · deferred-features: more than 4 layers, Tier S, differential pairs, length matching, creepage, blind/buried vias (milestone placeholder; re-plan at entry)

`Repo` ceoloide/ergogen-autorouter · `Milestone` M8 · `Priority` P2 · `Size` L · `Phase` Deferred Advanced · `PCBench Tier` Tier S · `Slice` S18

- **Depends on:** T26
- **Parallel-safe with:** none (serial path)

**Goal.** Placeholder for the final phase. At entry, run a `dispatch` plan pass and replace this issue with PR-sized issues, in this order: more than 4 layers, then Tier S, then differential pairs, length matching, creepage, blind/buried vias.

**Status: done (M8 closed).** The re-plan replaced this issue with T27a–T27k, and all of them have landed:

| ID | Slug | Pull request |
|---|---|---|
| T27a | multilayer-gt4 | #111 |
| T27b | bench-tier-s-sets-and-cli | #110 |
| T27c | gcp-bench-m8-extensions | outside this repository (#101) |
| T27d | tier-s-scaling | #114 |
| T27e | blind-buried-model-verify | #112 |
| T27f | blind-buried-router | #116 |
| T27g | advanced-rules-model-verify | #113 |
| T27h | creepage-router | #117 |
| T27i | diff-pair-router | #118 |
| T27j | meander-length-matching | #115 |
| T27k | m8-integration-gate | the pull request that closes #109 |

Exit evidence (T27k), all with `--router=ergogen --deterministic`: `parity` 996 of 996 clean with 0 `internal-legality`; `deferred-clean` 28 of 28 boards outside `bench/deferred-ledger.json` clean over two runs with identical SES (`kitspace_dropbot-front-panel` in the retry lane, effort limit 1.2e9 and 5400 s), which with its 4 approved entries meets the 32 of 32 gate; `tier-s-beat` (report only, 1200 s per board) 30 of 44 clean; both Corney Island boards clean (`--repeat 2 --via-worker`) and through the KiCad 10.0.9 DRC gate with 0 unconnected items and 0 new violations; `canary` 86 of 86. The advanced rules are public, additive options of `RuleOptions` since 0.1.0 (ARCHITECTURE §3.6, README).

**Files owned:** none

**Exported contracts**

```text
None yet. The deferred parity target is 32 boards: the 31 baseline-clean Tier S boards plus the 6-layer
front-end-modules_LimeSDR_Sony.
```

**Acceptance criteria and invariants**

- Entry condition: T26's milestone is closed.
- The re-plan produces its own issue breakdown; this issue is closed by that plan, not by code.
- The re-plan states the Tier S time budget explicitly: 4 of the 31 baseline-clean Tier S boards reached zero unrouted only at the baseline's 6-hour limit.
- No PCBench DSN contains differential pairs, length rules, creepage rules or blind/buried vias, so those features need their own fixtures.

**Out of scope.** Any code before the re-plan.

**Verify**

```sh
# none: planning placeholder
```

## 6. Machine-readable backlog

Create milestones first, per repository in `repos`. Create issues in `id` order with title `{id} · {title}`. Add each to Project #4 and set `Priority`, `Size`, `Phase`, `PCBench Tier` and `Status`. Look up by title prefix before creating, so a re-run updates instead of duplicating.

```json
{
  "schema_version": 1,
  "base_commit": "a564b019247f434c02ca5a22ec099aeb598d73f7",
  "project": {"owner": "ceoloide", "number": 4, "status": "Todo", "fields": {"Priority": "priority", "Size": "size", "Phase": "phase", "PCBench Tier": "pcbench_tier"}},
  "issue_title_format": "{id} · {title}",
  "default_labels": ["enhancement"],
  "body_extraction": {"heading_format": "### {id} · {title}", "rule": "The issue body is every line after the line equal to heading_format, up to but not including the next line that starts with '### T' or '## '. Append issue_footer[repo]. Resolve each id in depends_on to its created issue link."},
  "issue_footer": {
    "ceoloide/ergogen-autorouter": "---\nStanding rules for every pull request on this issue (AGENTS.md and docs/ARCHITECTURE.md):\n- `pnpm typecheck && pnpm test && pnpm build` pass. No `any`, no suppressed type error, no skipped or weakened test, no new runtime dependency.\n- Clean room: never read, quote or derive from Freerouting or any GPL router source. Corpus files are black-box inputs, opened only as `.dsn` and `.json`, and never copied into this repository.\n- Core code (`src/` outside `src/cli/`) uses no Node built-in, no I/O, no global state, no `Math.random`, no `Date`, no engine trigonometry.\n- Test fixtures are hand-written synthetic DSNs under `test/fixtures/`. Every routing feature has deterministic unit tests and a DSN to SES plus verifier test.\n- Numbers in contracts are integer units of 100 nm unless marked µm (public options) or `Dec` (decimal source text).\n- A signature listed under \"Exported contracts\" belongs to this issue. A later issue that must change one edits it in the owner's file, migrates every caller in the same pull request, and lists the change under \"Contract amendments\" in the pull request description.\n- Corpus commands need `PCBENCH_DIR`, `PCBENCH_BASELINE_JSON` and `ERGOGEN_BENCH_DIR`; they run outside CI, and the pull request quotes each summary line.\n- No outer-loop script, quota reading, hostname, local path or credential is committed.",
    "ceoloide/ergogen-bench": "---\nStanding rules (this repository's AGENTS.md): target KiCad 10; keep `boards/catalog.json` in step with `boards/*/board.json`; commit no autorouter engine code, no orchestrator script, no credential, quota reading, hostname or local path. KiCad is used as a black-box application."
  },
  "milestones": [
    {"id": "M0", "title": "M0 · Foundation: core boundary, DSN/SES I/O, geometry, board model, verifier, bench", "repos": ["ceoloide/ergogen-autorouter"], "description": "All 1,151 unrouted DSNs and all 1,142 reference-routed DSNs build a Board with zero error diagnostics and every pin reference resolves. The SES echo of unrouted Corney carries exactly 204 / 211 protected wires. Verifier calibration against the baseline meets the thresholds of docs/ARCHITECTURE.md section 5 (M0 exit criteria), with every disagreement ledgered."},
    {"id": "M1", "title": "M1 · Lattice, profiles, pad access, sequential A*", "repos": ["ceoloide/ergogen-autorouter"], "description": "Every synthetic fixture routes clean. On the 117 Tier A two-layer no-plane boards: every terminal has access (ledger expected empty), zero router-introduced violations, no internal-legality diagnostic, byte-identical SES across two runs, at least 60% fully clean. The access census on all 996 parity boards is reported here and gated in M4."},
    {"id": "M2", "title": "M2 · Negotiated congestion, cleanup, worker adapter", "repos": ["ceoloide/ergogen-autorouter"], "description": "117 of 117 Tier A two-layer no-plane boards clean within budget. The same result through the worker protocol. The 47 Tier B and C no-plane boards are measured, not gated."},
    {"id": "M3", "title": "M3 · Pre-existing wiring and Corney Island", "repos": ["ceoloide/ergogen-autorouter", "ceoloide/ergogen-bench"], "description": "Corney Island wired and wireless under the 500 / 280 µm profile: 0 unrouted (98 and 74 routable nets), 0 router-introduced violations, 204 / 211 input wires echoed unchanged, deterministic, under 10 minutes each in Node, same result via the worker. The external KiCad 10 DRC gate passes. The 7 secondary ergogen-bench boards are reported."},
    {"id": "M4", "title": "M4 · Planes and more than two routable layers: Tier A", "repos": ["ceoloide/ergogen-autorouter"], "description": "Access census on all 996 parity boards: every terminal has access. Tier A 598 of 598 clean. Canary boards of Tiers B and C reported, not gated."},
    {"id": "M5", "title": "M5 · Tier B parity", "repos": ["ceoloide/ergogen-autorouter"], "description": "281 of 281 Tier B parity boards clean, less any ledgered with operator approval (none expected). Risk R1 gate evaluated: under 95% after tuning means stop and re-plan the core."},
    {"id": "M6", "title": "M6 · Tiers C and D: Phase 1 gate", "repos": ["ceoloide/ergogen-autorouter"], "description": "87 of 87 Tier C and 30 of 30 Tier D, so the whole 996-board parity set; canary 86 of 86. Corney re-verified. Public API frozen."},
    {"id": "M7", "title": "M7 · KiCad 10 I/O", "repos": ["ceoloide/ergogen-autorouter"], "description": "Re-plan at entry. Round trip of both Corney Island boards through our own export and import passes KiCad 10 DRC."},
    {"id": "M8", "title": "M8 · Deferred advanced features", "repos": ["ceoloide/ergogen-autorouter"], "description": "Re-plan at entry. More than 4 layers, then Tier S, then differential pairs, length matching, creepage, blind/buried vias."}
  ],
  "issues": [
    {"id": "T01", "slug": "core-boundary", "title": "core-boundary: make core purity, layering and browser-safe build mechanical", "repo": "ceoloide/ergogen-autorouter", "milestone": "M0", "priority": "P0", "size": "S", "phase": "Foundation", "pcbench_tier": "N/A", "architecture_slice": "S01", "depends_on": [], "parallel_safe_with": [], "files_owned": ["tsconfig.core.json", "scripts/check-dist.mjs", "package.json", "test/purity.test.ts", "test/check-dist.test.ts", ".gitignore"]},
    {"id": "T02", "slug": "dsn-parser", "title": "dsn-parser: Specctra lexer with KiCad quirks and typed DsnDocument", "repo": "ceoloide/ergogen-autorouter", "milestone": "M0", "priority": "P0", "size": "L", "phase": "Foundation", "pcbench_tier": "N/A", "architecture_slice": "S02", "depends_on": ["T01"], "parallel_safe_with": ["T03", "T04"], "files_owned": ["src/dsn/**", "src/index.ts", "test/dsn/**", "test/fixtures/dsn/**", "test/helpers/fixtures.ts"]},
    {"id": "T03", "slug": "geom-core", "title": "geom-core: units, exact primitives, deterministic trig, placement transform", "repo": "ceoloide/ergogen-autorouter", "milestone": "M0", "priority": "P0", "size": "M", "phase": "Foundation", "pcbench_tier": "N/A", "architecture_slice": "S03a", "depends_on": ["T01"], "parallel_safe_with": ["T02"], "files_owned": ["src/geom/units.ts", "src/geom/point.ts", "src/geom/trig.ts", "src/geom/transform.ts", "test/geom/units.test.ts", "test/geom/point.test.ts", "test/geom/trig.test.ts", "test/geom/transform.test.ts"]},
    {"id": "T04", "slug": "geom-shapes", "title": "geom-shapes: skeleton-and-radius shapes, the gap kernel, bucket-grid index", "repo": "ceoloide/ergogen-autorouter", "milestone": "M0", "priority": "P0", "size": "L", "phase": "Foundation", "pcbench_tier": "N/A", "architecture_slice": "S03b", "depends_on": ["T03"], "parallel_safe_with": ["T02"], "files_owned": ["src/geom/shapes.ts", "src/geom/distance.ts", "src/geom/grid-index.ts", "test/geom/shapes.test.ts", "test/geom/distance.test.ts", "test/geom/grid-index.test.ts"]},
    {"id": "T05", "slug": "board-model", "title": "board-model: DsnDocument to immutable world-space Board", "repo": "ceoloide/ergogen-autorouter", "milestone": "M0", "priority": "P0", "size": "L", "phase": "Foundation", "pcbench_tier": "N/A", "architecture_slice": "S04a", "depends_on": ["T02", "T04"], "parallel_safe_with": [], "files_owned": ["src/model/board.ts", "src/model/build-board.ts", "src/model/pin-refs.ts", "src/model/unsupported.ts", "src/model/load.ts", "test/model/build/**", "test/fixtures/model/build/**"]},
    {"id": "T06", "slug": "model-rules", "title": "model-rules: clearance lookup, RuleOptions, and the four input normalisations", "repo": "ceoloide/ergogen-autorouter", "milestone": "M0", "priority": "P0", "size": "M", "phase": "Foundation", "pcbench_tier": "N/A", "architecture_slice": "S04b", "depends_on": ["T05"], "parallel_safe_with": ["T07"], "files_owned": ["src/model/rules.ts", "src/model/normalise.ts", "src/model/build-board.ts", "test/model/rules.test.ts", "test/model/normalise.test.ts", "test/fixtures/model/normalise/**"]},
    {"id": "T07", "slug": "ses-io", "title": "ses-io: SES writer and parser in the reference dialect", "repo": "ceoloide/ergogen-autorouter", "milestone": "M0", "priority": "P0", "size": "M", "phase": "Foundation", "pcbench_tier": "N/A", "architecture_slice": "S05", "depends_on": ["T05"], "parallel_safe_with": ["T06", "T08"], "files_owned": ["src/ses/**", "test/ses/**", "test/fixtures/ses/**"]},
    {"id": "T08", "slug": "verify-connectivity", "title": "verify-connectivity: net components, unrouted count, public verifyDsn", "repo": "ceoloide/ergogen-autorouter", "milestone": "M0", "priority": "P0", "size": "M", "phase": "Foundation", "pcbench_tier": "N/A", "architecture_slice": "S06", "depends_on": ["T06"], "parallel_safe_with": ["T07"], "files_owned": ["src/verify/connectivity.ts", "src/verify/report.ts", "src/verify/verify.ts", "src/api.ts", "src/index.ts", "test/verify/connectivity.test.ts", "test/verify/verify-dsn.test.ts", "test/fixtures/verify/connectivity/**"]},
    {"id": "T09", "slug": "verify-clearance", "title": "verify-clearance: clearance, edge, hole, rule-area and router-structure checks; public verifySes", "repo": "ceoloide/ergogen-autorouter", "milestone": "M0", "priority": "P0", "size": "L", "phase": "Foundation", "pcbench_tier": "N/A", "architecture_slice": "S07", "depends_on": ["T07", "T08"], "parallel_safe_with": [], "files_owned": ["src/verify/clearance.ts", "src/verify/structure.ts", "src/verify/verify.ts", "src/api.ts", "src/index.ts", "test/verify/clearance.test.ts", "test/verify/structure.test.ts", "test/verify/verify-ses.test.ts", "test/fixtures/verify/clearance/**"]},
    {"id": "T10", "slug": "cli-bench", "title": "cli-bench: Node CLI, corpus runner, pinned manifest, `bench parse` gate", "repo": "ceoloide/ergogen-autorouter", "milestone": "M0", "priority": "P0", "size": "L", "phase": "Foundation", "pcbench_tier": "N/A", "architecture_slice": "S08a", "depends_on": ["T09"], "parallel_safe_with": ["T12", "T17"], "files_owned": ["src/cli/**", "bench/pcbench-manifest.json", "package.json", "test/cli/**", "src/dsn/**", "src/model/**", "src/ses/**", "test/fixtures/corpus-regressions/**"]},
    {"id": "T11", "slug": "bench-calibrate", "title": "bench-calibrate: verifier calibration against the baseline; M0 exit gate", "repo": "ceoloide/ergogen-autorouter", "milestone": "M0", "priority": "P0", "size": "M", "phase": "Foundation", "pcbench_tier": "N/A", "architecture_slice": "S08b", "depends_on": ["T10"], "parallel_safe_with": ["T12", "T17"], "files_owned": ["src/cli/bench/calibrate.ts", "src/cli/bench/jobs/calibrate.ts", "src/cli/bench/index.ts", "bench/calibration-ledger.json", "test/cli/calibrate.test.ts", "src/geom/**", "src/model/**", "src/verify/**", "test/fixtures/calibration-regressions/**"]},
    {"id": "T12", "slug": "routing-lattice", "title": "routing-lattice: pitch rule, wire and via profiles, static owner maps", "repo": "ceoloide/ergogen-autorouter", "milestone": "M1", "priority": "P0", "size": "L", "phase": "Core Router", "pcbench_tier": "N/A", "architecture_slice": "S09a", "depends_on": ["T09"], "parallel_safe_with": ["T10", "T11", "T17"], "files_owned": ["src/router/profiles.ts", "src/router/lattice.ts", "src/router/static-maps.ts", "test/router/profiles.test.ts", "test/router/lattice.test.ts", "test/router/static-maps.test.ts", "test/fixtures/router/static/**"]},
    {"id": "T13", "slug": "pad-access", "title": "pad-access: on-net nodes, necked entry segments, `bench access` census", "repo": "ceoloide/ergogen-autorouter", "milestone": "M1", "priority": "P0", "size": "L", "phase": "Core Router", "pcbench_tier": "Tier A", "architecture_slice": "S09b", "depends_on": ["T11", "T12"], "parallel_safe_with": ["T17"], "files_owned": ["src/router/access.ts", "src/cli/bench/access.ts", "src/cli/bench/jobs/access.ts", "src/cli/bench/index.ts", "bench/access-ledger.json", "test/router/access.test.ts", "test/cli/access.test.ts", "test/fixtures/router/access/**"]},
    {"id": "T14", "slug": "search-occupancy", "title": "search-occupancy: occupancy stamping and multi-source A* with through vias", "repo": "ceoloide/ergogen-autorouter", "milestone": "M1", "priority": "P0", "size": "L", "phase": "Core Router", "pcbench_tier": "N/A", "architecture_slice": "S10a", "depends_on": ["T13"], "parallel_safe_with": ["T17"], "files_owned": ["src/router/routed.ts", "src/router/occupancy.ts", "src/router/search.ts", "src/router/context.ts", "test/router/occupancy.test.ts", "test/router/search.test.ts", "test/fixtures/router/search/**"]},
    {"id": "T15", "slug": "sequential-router", "title": "sequential-router: tree growth, final exact check, public autoroute with progress, abort and budgets", "repo": "ceoloide/ergogen-autorouter", "milestone": "M1", "priority": "P0", "size": "L", "phase": "Core Router", "pcbench_tier": "N/A", "architecture_slice": "S10b", "depends_on": ["T14"], "parallel_safe_with": ["T17"], "files_owned": ["src/router/route.ts", "src/router/tree.ts", "src/router/net-order.ts", "src/router/clock.ts", "src/router/prng.ts", "src/autoroute.ts", "src/index.ts", "test/router/route.test.ts", "test/router/tree.test.ts", "test/router/net-order.test.ts", "test/api/autoroute.test.ts", "test/fixtures/router/route/**"]},
    {"id": "T16", "slug": "bench-route", "title": "bench-route: CLI `route`, `bench route` gate runner; M1 exit gate", "repo": "ceoloide/ergogen-autorouter", "milestone": "M1", "priority": "P0", "size": "M", "phase": "Core Router", "pcbench_tier": "Tier A", "architecture_slice": "S10c", "depends_on": ["T15"], "parallel_safe_with": ["T17"], "files_owned": ["src/cli/commands/route.ts", "src/cli/main.ts", "src/cli/bench/route.ts", "src/cli/bench/jobs/route.ts", "src/cli/bench/index.ts", "bench/parity-ledger.json", "test/cli/route.test.ts", "test/cli/bench-route.test.ts", "src/router/profiles.ts", "src/router/lattice.ts", "src/router/static-maps.ts", "src/router/access.ts", "src/router/routed.ts", "src/router/occupancy.ts", "src/router/search.ts", "src/router/context.ts", "src/router/route.ts", "src/router/tree.ts", "src/router/net-order.ts", "src/router/clock.ts", "src/router/prng.ts", "src/autoroute.ts", "test/fixtures/router/m1/**"]},
    {"id": "T17", "slug": "cleanup", "title": "cleanup: merge collinear segments and prune dead branches (pure Wiring to Wiring)", "repo": "ceoloide/ergogen-autorouter", "milestone": "M2", "priority": "P0", "size": "S", "phase": "Core Router", "pcbench_tier": "N/A", "architecture_slice": "S11b", "depends_on": ["T09"], "parallel_safe_with": ["T10", "T11", "T12", "T13", "T14", "T15", "T16", "T20"], "files_owned": ["src/router/cleanup.ts", "test/router/cleanup.test.ts"]},
    {"id": "T18", "slug": "negotiation", "title": "negotiation: PathFinder negotiated congestion, conflict-only rerouting, stagnation handling; M2 routing gate", "repo": "ceoloide/ergogen-autorouter", "milestone": "M2", "priority": "P0", "size": "L", "phase": "Core Router", "pcbench_tier": "Tier A", "architecture_slice": "S11a", "depends_on": ["T16", "T17"], "parallel_safe_with": ["T19", "T20"], "files_owned": ["src/router/negotiate.ts", "src/router/profiles.ts", "src/router/lattice.ts", "src/router/static-maps.ts", "src/router/access.ts", "src/router/routed.ts", "src/router/occupancy.ts", "src/router/search.ts", "src/router/context.ts", "src/router/route.ts", "src/router/tree.ts", "src/router/net-order.ts", "src/router/clock.ts", "src/router/prng.ts", "src/autoroute.ts", "test/router/negotiate.test.ts", "test/api/negotiate.test.ts", "test/fixtures/router/negotiate/**"]},
    {"id": "T19", "slug": "worker-adapter", "title": "worker-adapter: protocol v1, worker entry, createWorkerClient, `./worker` export", "repo": "ceoloide/ergogen-autorouter", "milestone": "M2", "priority": "P0", "size": "M", "phase": "Core Router", "pcbench_tier": "N/A", "architecture_slice": "S12", "depends_on": ["T16"], "parallel_safe_with": ["T18", "T20"], "files_owned": ["src/worker/**", "src/index.ts", "package.json", "src/cli/bench/route.ts", "src/cli/bench/jobs/route.ts", "test/worker/**", "test/cli/via-worker.test.ts"]},
    {"id": "T20", "slug": "kicad10-drc-gate", "title": "kicad10-drc-gate: external KiCad 10 SES import and DRC diff gate for Corney Island", "repo": "ceoloide/ergogen-bench", "milestone": "M3", "priority": "P0", "size": "M", "phase": "Corney Island", "pcbench_tier": "Ergogen Bench", "architecture_slice": "O3", "depends_on": ["T16"], "parallel_safe_with": ["T17", "T18", "T19"], "files_owned": ["tools/kicad10-drc-gate/drc_gate.py", "tools/kicad10-drc-gate/test_drc_gate.py", "tools/kicad10-drc-gate/README.md", "README.md"]},
    {"id": "T21", "slug": "corney-island", "title": "corney-island: pre-existing wiring as fixed on-net copper; M3 gate on both Corney Island boards", "repo": "ceoloide/ergogen-autorouter", "milestone": "M3", "priority": "P0", "size": "L", "phase": "Corney Island", "pcbench_tier": "Ergogen Bench", "architecture_slice": "S13", "depends_on": ["T18", "T19", "T20"], "parallel_safe_with": [], "files_owned": ["src/router/**", "src/autoroute.ts", "src/cli/bench/route.ts", "src/cli/bench/jobs/route.ts", "test/router/input-wiring.test.ts", "test/api/input-wiring.test.ts", "test/fixtures/router/wiring/**"]},
    {"id": "T22", "slug": "plane-access", "title": "plane-access: planes as on-net copper, pad-in-plane and necked-to-plane access; full parity access gate", "repo": "ceoloide/ergogen-autorouter", "milestone": "M4", "priority": "P1", "size": "L", "phase": "PCBench Parity", "pcbench_tier": "Tier A", "architecture_slice": "S14a", "depends_on": ["T21"], "parallel_safe_with": [], "files_owned": ["src/router/planes.ts", "src/router/access.ts", "src/router/static-maps.ts", "src/cli/bench/access.ts", "src/cli/bench/jobs/access.ts", "bench/access-ledger.json", "test/router/planes.test.ts", "test/router/plane-access.test.ts", "test/fixtures/router/planes/**"]},
    {"id": "T23", "slug": "plane-routing", "title": "plane-routing: terminal plane-drop vias, search toward plane components, 3 and 4 routable layers; M4 Tier A gate", "repo": "ceoloide/ergogen-autorouter", "milestone": "M4", "priority": "P1", "size": "L", "phase": "PCBench Parity", "pcbench_tier": "Tier A", "architecture_slice": "S14b", "depends_on": ["T22"], "parallel_safe_with": [], "files_owned": ["src/router/**", "src/autoroute.ts", "test/router/plane-routing.test.ts", "test/api/planes.test.ts", "test/fixtures/router/plane-routing/**"]},
    {"id": "T24", "slug": "tier-b-parity", "title": "tier-b-parity: close Tier B (281 of 281) and evaluate the R1 gate", "repo": "ceoloide/ergogen-autorouter", "milestone": "M5", "priority": "P1", "size": "L", "phase": "PCBench Parity", "pcbench_tier": "Tier B", "architecture_slice": "S15", "depends_on": ["T23"], "parallel_safe_with": [], "files_owned": ["src/router/**", "src/autoroute.ts", "bench/parity-ledger.json", "test/router/tier-b/**", "test/fixtures/router/tier-b/**"]},
    {"id": "T25", "slug": "tier-cd-parity", "title": "tier-cd-parity: close Tiers C and D, canary, API freeze; Phase 1 gate", "repo": "ceoloide/ergogen-autorouter", "milestone": "M6", "priority": "P1", "size": "L", "phase": "PCBench Parity", "pcbench_tier": "Tier D", "architecture_slice": "S16", "depends_on": ["T24"], "parallel_safe_with": [], "files_owned": ["src/router/**", "src/autoroute.ts", "src/index.ts", "README.md", "bench/parity-ledger.json", "test/api-surface.test.ts", "test/router/tier-cd/**", "test/fixtures/router/tier-cd/**"]},
    {"id": "T26", "slug": "kicad10-io", "title": "kicad10-io: KiCad 10 `.kicad_pcb` to DSN and SES to `.kicad_pcb` (milestone placeholder; re-plan at entry)", "repo": "ceoloide/ergogen-autorouter", "milestone": "M7", "priority": "P2", "size": "L", "phase": "KiCad 10 IO", "pcbench_tier": "N/A", "architecture_slice": "S17", "depends_on": ["T25"], "parallel_safe_with": [], "files_owned": []},
    {"id": "T27", "slug": "deferred-features", "title": "deferred-features: more than 4 layers, Tier S, differential pairs, length matching, creepage, blind/buried vias (milestone placeholder; re-plan at entry)", "repo": "ceoloide/ergogen-autorouter", "milestone": "M8", "priority": "P2", "size": "L", "phase": "Deferred Advanced", "pcbench_tier": "Tier S", "architecture_slice": "S18", "depends_on": ["T26"], "parallel_safe_with": [], "files_owned": []}
  ]
}
```

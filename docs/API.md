# API and CLI reference

This reference lists the public exports, options, types, diagnostic codes, KiCad conversion rules, worker protocol messages, and CLI commands for `@ceoloide/ergogen-autorouter` version 0.1.0. `test/api-surface.test.ts` verifies the exported runtime names and TypeScript types.

## Package entry points

The package is ESM only, has zero runtime dependencies, and ships `dist/`, `README.md`, and `LICENSE`. `package.json` defines both `exports` and `typesVersions` so TypeScript resolves subpaths under `"moduleResolution": "node"` as well as modern resolvers.

| Entry point | Purpose | Built files |
| --- | --- | --- |
| `@ceoloide/ergogen-autorouter` | Core routing, DSN parsing, verification, and worker client | `dist/index.js`, `dist/index.d.ts` |
| `@ceoloide/ergogen-autorouter/worker` | Module script executed inside a browser Web Worker | `dist/worker/entry.js`, `dist/worker/entry.d.ts` |
| `@ceoloide/ergogen-autorouter/kicad` | Direct `.kicad_pcb`, `.kicad_pro`, and `.kicad_dru` conversion | `dist/kicad/index.js`, `dist/kicad/index.d.ts` |

The `ergogen-autorouter` binary points to `dist/cli/main.js` and requires Node 22 or newer.

## Core entry (`@ceoloide/ergogen-autorouter`)

### Runtime exports

| Export | Description |
| --- | --- |
| `autoroute(dsn, options?)` | Routes a Specctra DSN string and resolves to an `AutorouteResult`. Never emits a router-introduced violation. Any connection that would introduce one is dropped, yielding `status: 'partial'`. |
| `verifySes(dsn, ses, options?)` | Checks a Specctra SES string against the DSN it came from and returns a `VerifyReport`. Reports `input-changed` if DSN wiring was altered or dropped. |
| `verifyDsn(dsn, options?)` | Checks a Specctra DSN string with its own `(wiring ...)` section and returns a `VerifyReport`. |
| `parseDsn(text)` | Parses a Specctra DSN without throwing. Returns `{ document?, diagnostics }`. `document` is absent if and only if an error diagnostic exists. |
| `createWorkerClient(worker)` | Wraps a `Worker` running `@ceoloide/ergogen-autorouter/worker` and returns an `AutorouterClient`. |
| `DsnParseError` | Error class carrying `readonly diagnostics: readonly Diagnostic[]` for unreadable DSN or SES input. |
| `UnsupportedBoardError` | Error class carrying `readonly diagnostics: readonly Diagnostic[]` for boards the library cannot model. |
| `BusyError` | Error class thrown when a worker receives a second `route` request while already routing. |
| `VERSION` | Package version string (`'0.1.0'`). |

### Exported types

`AutorouteOptions`, `AutorouteResult`, `RoutePhaseTimings`, `BoardMetrics`, `RuleOptions`, `NetClassRule`, `CreepageRule`, `DiffPairRule`, `LengthRule`, `MatchGroupRule`, `RouteProgress`, `NetConnectivity`, `VerifyReport`, `Violation`, `ConstraintIssue`, `ConstraintKind`, `Diagnostic`, `DsnDocument`, `AutorouterClient`, `SerializableOptions`, `Request`, and `Response`.

### `RuleOptions`

`autoroute`, `verifySes`, and `verifyDsn` accept the same `RuleOptions` object. Every length is in micrometers (`µm`). A length that is not finite and positive, or a via drill that is not smaller than its diameter, throws `RangeError`.

| Option | Default | Description |
| --- | --- | --- |
| `edgeClearance` | Net class clearance | Minimum clearance from copper to the enforced board outline and cutouts. |
| `holeClearance` | Net class clearance | Minimum clearance from copper to unplated holes. |
| `minNeckWidth` | `min(100, classWidth)` | Narrowest wire width permitted when leaving a pad. |
| `allNetClasses` | None (uses DSN rules) | A `NetClassRule` applied to every net class and to copper without a net. |
| `netClasses` | None (uses DSN rules) | Map of DSN class name to `NetClassRule`. Overrides `allNetClasses` field by field. Unknown names emit `rule-class-unknown`. |
| `minimums` | None | Floors `{ width?, clearance?, viaDiameter?, viaDrill? }` applied under every class rule. `width` also floors `minNeckWidth`. Raised values emit `rule-raised-to-minimum`. |
| `creepageRules` | None | Surface distance constraints between net groups. See [Advanced rule options](#advanced-rule-options). |
| `diffPairs` | None | Coupled differential pair definitions. See [Advanced rule options](#advanced-rule-options). |
| `lengthRules` | None | Per-net length bounds met with 45° meanders where legal space exists. |
| `matchGroups` | None | Net length equalization groups met with 45° meanders where legal space exists. |
| `allowStackedVias` | `true` | Allows two blind or buried vias with disjoint layer spans to share a point. |

`NetClassRule` is `{ width?, clearance?, via? }`, where `via` is `{ diameter, drill }` for a through via. For each class, effective width and clearance equal `max(minimums, netClasses[name] ?? allNetClasses ?? dsnValue)`. Unowned copper defaults use `allNetClasses` and `minimums` the same way. Clearances between two SMD pads remain unchanged.

A via added by rule overrides uses padstack name `Via[0-<n-1>]_<diameter>:<drill>_um`, keeping DSN via padstack indices intact. The drill of an existing DSN via is only known if its padstack name matches `_<diameter>:<drill>_um`. Otherwise `minimums.viaDiameter` and `minimums.viaDrill` leave that class's via unchanged and emit `rule-via-drill-unknown`, unless `netClasses` or `allNetClasses` specifies a `via`.

### Advanced rule options

All advanced rules reference nets and pins from the DSN. Naming a missing net or pin, passing a negative length or non-positive pair width, or placing a net into two differential pairs throws `RangeError`. These options are API-only because Specctra DSN does not represent them.

| Type | Fields |
| --- | --- |
| `CreepageRule` | `{ netsA, netsB, clearanceUm, outerLayersOnly? }`. Default for `outerLayersOnly` is `true` (front and back layers only). |
| `DiffPairRule` | `{ name?, positive, negative, gapUm, widthUm?, maxUncoupledLengthUm?, maxSkewUm? }`. Both legs route coupled `gapUm` apart with paired vias. |
| `LengthRule` | `{ net, minUm?, maxUm?, fromPin?, toPin? }`. Pins use `{ ref, pin }`. If omitted, length is measured between the farthest pads. |
| `MatchGroupRule` | `{ name, nets, toleranceUm, targetUm? }`. Default target is the longest net in the group. |

Blind and buried vias require no option. Any DSN via padstack whose copper covers two or more adjacent layers (fewer than all layers) is treated as a blind or buried via.

Creepage and differential pair gaps are geometric rules. Breaches are reported as `creepage` and `diff-pair-gap` violations, which the router never introduces.

Length bounds, match groups, and `maxSkewUm` are target constraints. The router adds 45° chamfered lobes where legal space permits and never breaks clearance to meet them. Unmet targets appear in `report.constraints` and emit `length-unmet`, `skew-unmet`, or `length-branched-net-skipped` warnings. They do not drop connections or change `status`.

### `AutorouteOptions`

`AutorouteOptions` extends `RuleOptions` with execution controls.

| Option | Default | Description |
| --- | --- | --- |
| `seed` | `1` | Breaks ties among otherwise equivalent nets. |
| `maxPasses` | `200` | Maximum negotiation passes across all lattices combined. Stops with `stoppedBy: 'passes'`. |
| `effortLimit` | `400e6` | Maximum node expansions for whole-board searches. Boards coarsened past `maxLatticeNodes` may expand up to this limit again during regional refinement. Stops with `stoppedBy: 'effort'`. |
| `timeLimitMs` | No limit | Wall-clock limit in milliseconds. Stops with `stoppedBy: 'time'`. Results then depend on machine speed. |
| `maxLatticeNodes` | `24e6` | Node budget across routable layers. Larger boards use a coarser initial pitch. Values below the routable layer count reject with `RangeError`. |
| `layerDirections` | None | Preferred axis (`'horizontal'` or `'vertical'`) per routable layer name. Adds cost to cross-axis moves without changing legality. Unknown layer names emit `layer-unknown`. Invalid axes reject with `RangeError`. |
| `signal` | None | `AbortSignal` checked at yield points. Aborting rejects with a `DOMException` named `AbortError`. |
| `onProgress` | None | Callback receiving `RouteProgress` updates. |

### `AutorouteResult` and `VerifyReport`

| Field | Type | Description |
| --- | --- | --- |
| `ses` | `string` | Output SES text containing unchanged DSN wiring plus added router wires and vias. |
| `status` | `'complete' \| 'partial'` | `'complete'` when `report.unrouted === 0`, otherwise `'partial'`. |
| `stoppedBy` | `'converged' \| 'passes' \| 'effort' \| 'time'` | Reason the negotiation loop ended. `'converged'` means zero conflicts or conflict counts stopped decreasing. |
| `report` | `VerifyReport` | `{ unrouted, nets, routerIntroduced, preExisting, constraints }`. |
| `diagnostics` | `Diagnostic[]` | Warnings from parsing, rule overrides, unmet length or skew constraints, and any `internal-legality` drops. |
| `stats` | `{ passes, expansions, pitchNm }` | Final pass count, total expanded nodes, and initial lattice pitch in nanometers. |
| `timings` | `RoutePhaseTimings \| undefined` | Wall-clock milliseconds for `parse`, `lattice`, `padAccess`, `negotiate`, `cleanup`, `verify`, and `total`. Non-deterministic measurement. |
| `board` | `BoardMetrics \| undefined` | Deterministic board summary `{ nets, routableNets, layers, routableLayers, widthUm, heightUm }`. |

When `stoppedBy` is not `'time'`, `ses`, `status`, `stats`, `report`, `diagnostics`, and `board` depend only on the DSN text, options, and library version. Only `timings` varies between runs.

`Violation.kind` is one of `'clearance'`, `'short'`, `'edge'`, `'hole'`, `'rule-area'`, `'width'`, `'via-padstack'`, `'layer'`, `'off-grid'`, `'dangling'`, `'input-changed'`, `'creepage'`, or `'diff-pair-gap'`.

`ConstraintIssue` has `{ kind, nets, actualUm, targetUm, toleranceUm?, group? }`. `ConstraintKind` is one of `'length-min'`, `'length-max'`, `'length-match'`, `'diff-pair-skew'`, or `'diff-pair-uncoupled'`.

`RouteProgress` has `{ phase, pass, netsTotal, netsRouted, conflicts, expansions }`, where `phase` is `'prepare'`, `'route'`, or `'finalize'`.

## Web Worker entry (`@ceoloide/ergogen-autorouter/worker`)

The `@ceoloide/ergogen-autorouter/worker` module exports nothing. Load it inside a module `Worker` and control it with `createWorkerClient(worker)` from the root entry point.

### `AutorouterClient`

- `route(dsn, options?)` matches `autoroute(dsn, options?)`, rejects with `BusyError` if another job is active, and rejects with `AbortError` when `signal` aborts.
- `dispose()` terminates the worker and rejects any running or future `route` call with `AbortError`.

### Web Worker protocol v1

Direct callers can send and receive plain structured-clone objects matching these types:

```ts
type SerializableOptions = Omit<AutorouteOptions, 'signal' | 'onProgress'>;

type Request =
	| { v: 1; type: 'route'; id: string; dsn: string; options?: SerializableOptions }
	| { v: 1; type: 'cancel'; id: string };

type Response =
	| { v: 1; type: 'progress'; id: string; progress: RouteProgress }
	| { v: 1; type: 'result'; id: string; result: AutorouteResult }
	| { v: 1; type: 'error'; id: string; error: { name: string; message: string; diagnostics?: Diagnostic[] } };
```

## KiCad entry (`@ceoloide/ergogen-autorouter/kicad`)

### Runtime exports

| Export | Description |
| --- | --- |
| `kicadPcbToDsn(pcbText, options?)` | Converts `.kicad_pcb` text to Specctra DSN text. Throws `KicadPcbError` on error diagnostics. |
| `convertKicadPcb(pcbText, options?)` | Non-throwing variant returning `{ dsn?, diagnostics }`. `dsn` is absent if and only if an error exists. |
| `applySesToKicadPcb(pcbText, sesText, options?, kicadOptions?)` | Inserts router-added `(segment ...)` and `(via ...)` items before the root closing parenthesis of `pcbText`. Pass the same `options` and `kicadOptions` used during export and routing. |
| `parseKicadPro(proText)` | Parses a KiCad 8, 9, or 10 `.kicad_pro` file into `{ project?, diagnostics }` containing `boardRules`, `classes`, `assignments`, and `patterns`. |
| `kicadProToRuleOptions(proText)` | Converts `.kicad_pro` text into standalone `{ options?, diagnostics }` for an existing DSN. Maps `Default` to `allNetClasses` and named classes to `netClasses`. |
| `kicadDruToRuleOptions(druText)` | Lowers a `.kicad_dru` file into `{ options?, outcomes, diagnostics }`. `options` is absent only on `dru-syntax` errors. |
| `mergeRuleOptions(...layers)` | Merges `RuleOptions` layers in order. Later layers win leaf by leaf. Scalars and `via` pairs replace earlier values. `allNetClasses`, `minimums`, and entries of `netClasses` merge field by field. `undefined` layers are skipped. |
| `KICAD_DEFAULT_RULES` | `{ edgeClearance: 500, holeClearance: 250 }`. Matches KiCad 10 defaults when no project file exists. |
| `KicadPcbError` | Error class carrying `readonly diagnostics: readonly Diagnostic[]` for unreadable or unsupported `.kicad_pcb` files or mismatched SES files. |

Exported types are `KicadConvertOptions`, `KicadPro`, `KicadProNetClass`, `KicadProPattern`, and `DruOutcome`.

### Rule layering

Build one `RuleOptions` object with `mergeRuleOptions` in this order:

1. `KICAD_DEFAULT_RULES` (500 µm edge clearance and 250 µm hole clearance).
2. `project.boardRules` from `parseKicadPro(proText)`.
3. `dru.options` from `kicadDruToRuleOptions(druText)`.
4. Caller overrides such as fabrication limits.

Exact net assignments and wildcard patterns (`*` and `?`) resolve net classes during export. For each dimension, the highest-priority matching class defining it wins, falling back to `Default` and then KiCad built-in defaults (`kicad_default`, using 200 µm track width, 200 µm clearance, 50 µm `smd_smd` clearance, and a 600 µm via with 300 µm drill). A positive `min_via_annular_width` emits a `pro-not-enforced` warning.

### Supported `.kicad_pcb` versions

| `(version ...)` value | Behavior |
| --- | --- |
| Older than `20240108` (KiCad 8) | Rejected with error `kicad-version-unsupported`. |
| `20240108` up to `20260205` | Read with one `kicad-legacy-version` warning. |
| `20260206` (KiCad 10) | Read without version warnings. |
| Newer than `20260206` | Read with one `kicad-version-untested` warning. |

KiCad 10.0.9 is the verified consumer of imported boards. Both net dialects are supported (numeric net codes through legacy net tables, and net names). `applySesToKicadPcb` writes back using the input file's own dialect without migrating versions.

### Export behavior and errors

- **Pads.** Exports circles, ovals, rectangles, rounded and chamfered rectangles, and custom polygon pads (preserving concave geometry). Copper-free pads such as paste-only pads are omitted.
- **Board outline.** Uses `Edge.Cuts` items on the board and inside footprints. Outer loops form boundary rings, and inner loops form cutouts. Arcs and circles flatten to within 1 µm. Missing `Edge.Cuts` emits `kicad-outline-missing`.
- **Unplated holes.** Unplated pads whose copper lies inside the drill export as holes at drill size so `holeClearance` is not counted twice. Unplated pads with copper beyond the drill export as net-less pins with a full-layer unplated drill hole.
- **Tracks and vias.** Connected groups of tracks and vias touching pads of exactly one net inherit that net, matching KiCad load behavior, and emit `kicad-track-net-from-pad`.
- **Copper graphics and text.** Export as keepouts expanded by class clearance. Text uses a bounding box built from KiCad 10 stroke-font character advances plus stroke width. Text containing variables, tabs, or non-ASCII characters emits `kicad-copper-text-unmeasured`. Graphics assigned to a net emit `kicad-copper-graphic-net`.
- **Zones and rule areas.** Zones with nets export as planes on each copper layer. Rule areas forbidding tracks export as keepouts, and areas forbidding only vias export as via keepouts. Boards with 1 to 4 copper layers are supported, and `power` layers retain their type.
- **Unsupported constructs.** Export rejects unsupported items with error diagnostics rather than dropping them. These error codes cover `kicad-arc-track-unsupported`, `kicad-via-unsupported` (blind, buried, and micro vias), `kicad-pad-unsupported` (such as trapezoid pads), `kicad-layers-unsupported` (more than 4 copper layers or non-copper track layers), `kicad-zone-unsupported`, `kicad-copper-graphic-unsupported` (such as non-cubic Bézier curves), `kicad-outline-open`, `kicad-outline-unsupported`, `kicad-duplicate-reference`, and `kicad-name-unwritable`.

### Import behavior

`applySesToKicadPcb` inserts one indented block of `(segment ...)` and `(via ...)` items before the last closing parenthesis of `pcbText`, preserving the file's line endings and omitting `uuid` and `locked`. If the SES modifies or omits protected input copper, it throws `KicadPcbError` with `ses-not-for-board`. If the SES adds no copper, it returns `pcbText` unchanged. Zone fills are not updated.

### `.kicad_dru` lowering

`kicadDruToRuleOptions` parses `(version 1)` and `(rule ...)` entries with lengths in `mm`, `mil`, `in`, or `um` (unitless numbers default to `mm`). Lowered bounds apply globally to all net classes, keeping the largest `min` value per target.

Conditions are evaluated only to decide whether a constraint can affect tracks or vias. Supported condition terms are `A.Type`, `B.Type`, `A.Pad_Type`, and `B.Pad_Type` with `==`, `!=`, `&&`, `||`, `!`, and parentheses. Unrecognized terms and `(layer ...)` clauses are treated conservatively as applicable and set `approximated: true`.

| `.kicad_dru` constraint | Lowered `RuleOptions` field |
| --- | --- |
| `clearance` | `minimums.clearance` |
| `track_width` | `minimums.width` |
| `via_diameter` | `minimums.viaDiameter` |
| `hole_size` (vias) | `minimums.viaDrill` |
| `edge_clearance` | `edgeClearance` |
| `hole_clearance` (unplated holes) | `holeClearance` |

Each constraint produces one `DruOutcome` (`{ rule, constraint, outcome, approximated }`):

| `outcome` | Meaning |
| --- | --- |
| `applied` | Lowered. The router and verifier enforce at least the `min` bound for tracks and vias. |
| `partial` | Lowered, but the rule may also cover unchecked cases such as plated-hole clearances or a `max` bound. Emits `dru-not-enforced`. |
| `not-enforced` | Applies to tracks or vias, but cannot be lowered (for example `annular_width`, `hole_to_hole`, plated-only `hole_clearance`, or `max` without `min`). Emits `dru-not-enforced`. |
| `input-only` | Cannot affect tracks or vias (for example pad-only rules). |
| `ignored` | Has neither `min` nor `max`, or governs silkscreen, courtyard, text, solder mask, solder paste, or zone connections. |

### Known KiCad limits

- Plated-pad drill clearance is not checked from DSN because DSN omits plated-pad drill diameters.
- Direct export supports 1 to 4 copper layers, straight segments only (no arc tracks), and through vias only (no blind, buried, or micro vias).

## CLI reference (`ergogen-autorouter`)

Requires Node 22 or newer. Running `ergogen-autorouter` with no arguments prints full usage text.

### Commands

```sh
ergogen-autorouter route <in.dsn> -o <out.ses> [--seed <n>] [--max-passes <n>] [--effort-limit <n>]
	[--max-lattice-nodes <n>] [--time-limit-ms <n>] [--layer-direction <layer>=horizontal|vertical ...]
	[--rules <file.json>] [--edge-clearance <µm>] [--hole-clearance <µm>] [--min-neck-width <µm>] [--json]

ergogen-autorouter verify <board.dsn> [<board.ses>] [--rules <file.json>]
	[--edge-clearance <µm>] [--hole-clearance <µm>] [--min-neck-width <µm>] [--json]

ergogen-autorouter kicad export <board.kicad_pcb> -o <out.dsn> [--pro <file.kicad_pro>]

ergogen-autorouter kicad route <board.kicad_pcb> -o <routed.kicad_pcb> [--pro <file.kicad_pro>]
	[--dru <file.kicad_dru>] [<flags of route>]

ergogen-autorouter kicad apply <board.kicad_pcb> <routed.ses> -o <routed.kicad_pcb>
	[--pro <file.kicad_pro>] [--dru <file.kicad_dru>] [<rule flags>]

ergogen-autorouter kicad pro <project.kicad_pro> [--json]

ergogen-autorouter kicad dru <rules.kicad_dru> [--json]
```

### Flags and precedence

- `--rules <file.json>` loads a JSON object containing any subset of `edgeClearance`, `holeClearance`, `minNeckWidth`, `allNetClasses`, `netClasses`, and `minimums` in `µm`. Unknown fields cause a usage error (exit code `2`). Advanced rule arrays (`creepageRules`, `diffPairs`, `lengthRules`, `matchGroups`, `allowStackedVias`) are API-only.
- `--edge-clearance <µm>`, `--hole-clearance <µm>`, and `--min-neck-width <µm>` override values from `--rules`.
- `--layer-direction <layer>=horizontal` or `vertical` is repeatable. If a layer appears twice, the last value wins.
- `kicad export`, `kicad route`, and `kicad apply` read a sibling `<board>.kicad_pro` file when present unless `--pro` is passed.
- Rule precedence for `kicad route` and `kicad apply` is `KICAD_DEFAULT_RULES`, then `.kicad_pro` board rules, then `--dru`, then `--rules`, then individual rule flags.
- `--json` writes structured JSON output to stdout. Diagnostics always go to stderr.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Complete route, clean verification, or benchmark gate passed. |
| `1` | Partial route, unclean verification, or benchmark gate missed. |
| `2` | Usage error, invalid input, unreadable file, or unsupported board construct. |

### Benchmark commands (`ergogen-autorouter bench`)

The `bench` subcommands run against external PCBench and `ergogen-bench` checkouts (not included in this repository). Run `pnpm bench` without arguments for usage details.

| Subcommand | Purpose |
| --- | --- |
| `bench manifest [--check] --pcbench-dir <dir> --baseline <json>` | Generates or verifies `bench/pcbench-manifest.json`. |
| `bench parse --pcbench-dir <dir> --ergogen-bench-dir <dir>` | Parses every corpus DSN and prints normalisation counts. |
| `bench calibrate [--write-ledger] --pcbench-dir <dir> --baseline <json>` | Compares verifier counts against baseline metadata. |
| `bench access [--set <name>] --pcbench-dir <dir>` | Runs the pad-access census on a PCBench set. |
| `bench route --set <name> --pcbench-dir <dir> [flags]` | Routes a PCBench set and checks clean completion. |
| `bench route (--ergogen-set <name> \| --board <id> ...) --ergogen-bench-dir <dir> [flags]` | Routes `ergogen-bench` boards. `--ergogen-set` accepts a group from `boards/groups.json` or `required`, `harvest`, `split`, `diy`, `gated`, or `all`. |
| `bench kicad-export (--ergogen-set <name> \| --board <id> ...) --ergogen-bench-dir <dir> [--variant committed\|kicad10\|both]` | Compares our exported DSN board model against KiCad's exported `unrouted.dsn`. |
| `bench kicad-roundtrip (--ergogen-set <name> \| --board <id> ...) --ergogen-bench-dir <dir> [flags]` | Exports, routes, imports, re-exports, and writes `<out>/kicad-roundtrip/<board>.<variant>.routed.kicad_pcb` for external KiCad DRC. |

Environment variables `PCBENCH_DIR`, `PCBENCH_BASELINE_JSON`, and `ERGOGEN_BENCH_DIR` supply default paths. `bench route` supports `--edge-clearance`, `--hole-clearance`, `--repeat`, `--min-clean`, `--report-only`, `--effort-limit`, `--max-passes`, `--max-lattice-nodes`, `--timeout-seconds`, `--ledger`, `--jobs`, and `--out` (default `bench-out`). `bench kicad-roundtrip` supports `--variant` (`committed`, `kicad10`, or `both`), `--dru`, `--edge-clearance`, `--hole-clearance`, `--repeat`, and `--report-only`.

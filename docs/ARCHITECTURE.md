# Architecture

This document explains how `ergogen-autorouter` is structured internally, why its geometry and routing algorithms work the way they do, and how browser purity and determinism are enforced mechanically.

## Repository layout and module layering

The source tree under `src/` separates pure browser-safe library modules from Node command-line tooling. Run `ls -1 src/` to verify the top-level layout.

```text
src/
	api.ts          public verifyDsn and verifySes wrappers
	autoroute.ts    public autoroute pipeline and final legality drop loop
	index.ts        root package entry point
	geom/           100 nm integer unit grid, shapes, distance kernel, creepage, trig, spatial index
	dsn/            string-preserving Specctra DSN lexer, AST, writer, and diagnostics
	model/          immutable Board model, rule overrides, normalisations, via names, metrics
	ses/            Specctra SES parser and writer
	verify/         independent connectivity, clearance, creepage, diff-pair, length, and structure checks
	router/         profiles, lattice, static maps, pad access, A*, PathFinder negotiation, sublattice, cleanup, meanders
	worker/         structured-clone protocol v1, worker entry, and main-thread client
	kicad/          KiCad PCB, project, and DRU reader, DSN exporter, and append-only SES importer
	cli/            Node-only CLI commands and external corpus benchmark runner
```

Imports flow in one direction only. `test/purity.test.ts` checks every file under `src/` outside `src/cli/` against this exact `MAY_IMPORT` matrix:

| Module | Allowed imports outside itself |
| --- | --- |
| `geom`, `dsn` | None |
| `model` | `geom`, `dsn` |
| `ses`, `verify`, `router` | `geom`, `dsn`, `model` |
| `kicad` | `geom`, `dsn`, `model`, `ses` |
| `worker` | Top-level `src/*.ts` (`index`) |
| Top-level `src/*.ts` (`index`) | `geom`, `dsn`, `model`, `ses`, `verify`, `router`, `worker` |
| `cli` | Any module |

Keeping `verify/` and `router/` isolated from each other forces both to read only `Board`, `Wiring`, and `RuleOptions` through the shared `geom/` distance kernel. The verifier never reads router maps or internal routing state.

## Geometry and numerical model (`src/geom/`)

Every stored coordinate is an integer on a 100 nm unit grid (`UNIT_NM = 100` in `src/geom/units.ts`). Values satisfy `|c| < MAX_COORD`, where `MAX_COORD = 2^25` (about 3.3 m).

- **Exact integer arithmetic.** Orientation, dot product, and squared-distance functions in `src/geom/point.ts` stay below `2^53` on valid coordinates, so they are exact in IEEE 754 `float64`.
- **Distance tolerance and guard band.** Distance checks compare against `EPS = 1e-3` units (`0.1 nm`) through `atLeast(value, bound)`. The router adds a guard band of `GUARD = 2` units (`0.2 µm`) above required clearances to absorb input snapping on both shapes.
- **Deterministic trigonometry.** `Math.sin` and `Math.cos` vary across JavaScript engines. `src/geom/trig.ts` uses exact tables for multiples of 90° and polynomial approximations for arbitrary angles.
- **Placement transform.** `src/geom/transform.ts` maps an image point `s`, pin rotation `phi`, pin position `p`, placement offset `t`, and placement rotation `theta` via `t + R(theta) * M(p + R(phi) * s)`. On the back side, `M` mirrors `(x, y)` to `(-x, y)` and `mirrorLayerIndex` maps layer `i` to `n - 1 - i`. Each world coordinate snaps half-even once.
- **Skeleton-and-radius shapes.** Every shape in `src/geom/shapes.ts` is a skeleton (`point`, `segment`, or `region`) inflated by a non-negative `radius`. Circles use a point skeleton, oval pads and wire segments use a segment skeleton, and rectangles, polygons, cutouts, rule areas, and planes use a region skeleton with even-odd fill. Board outlines use inverted regions so everything outside the outline has distance zero.
- **Shared gap kernel.** `gap(a, b)` in `src/geom/distance.ts` computes `skeletonDistance(a.skeleton, b.skeleton) - a.radius - b.radius` in closed form without polygonizing circles or capsules. Both router legality checks and verifier DRC checks call this function.
- **Surface creepage.** `src/geom/creepage.ts` computes shortest path distance around interior slots and cutouts for `creepageRules`.
- **Static spatial index.** `src/geom/grid-index.ts` stores a bucket grid in typed arrays for fast deterministic bounding-box queries.

## DSN parsing, board model, and normalisations

### Specctra DSN lexer and writer (`src/dsn/`)

`parseDsn` keeps numeric tokens as decimal strings (`Dec`) so values never pass through floating point before `decimalToUnits` converts them with `BigInt` rational arithmetic. It handles KiCad export quirks directly:

- Quoted `(pcb "<path>"` headers before `(string_quote ")`, and the unbalanced `(string_quote ")` declaration itself.
- Free-text `(PN ...)` fields that contain nested parentheses or unescaped quotes, read as raw line text up to the closing `))`.
- Partially quoted pin references such as `"Gnd-Via_84"-1` or `U7-"T_-"`, kept as segment arrays until placement resolution chooses the valid `-` split.
- Arbitrary layer names, duplicate `@n` pad names, and unknown keywords recorded as warnings with their keyword paths.

`writeDsn` serializes a `DsnDocument` back into the same Specctra dialect so KiCad exports and DSN round-trips share one parser.

### Board model and rules (`src/model/`)

`buildBoard` transforms a `DsnDocument` into an immutable world-space `Board`. `applyRuleOverrides` in `src/model/overrides.ts` applies `allNetClasses`, `netClasses`, and `minimums` once before routing and verification so every consumer sees identical class rules. Via padstacks added by rule overrides use `Via[0-<n-1>]_<diameter>:<drill>_um`, while `viaDrill` in `src/model/via-name.ts` extracts drills only when a padstack name follows that pattern.

Layer roles determine routability. A layer is routable unless its type is `power` and it carries at least one plane. `jumper` layers and plane-less `power` layers are routable.

Keepouts map by scope and layer:

- Structure `keepout` on `signal` is a board cutout taking `edgeClearance`.
- Structure `keepout` on a named layer is a track and via rule area with zero extra clearance.
- Structure `via_keepout` blocks vias only.
- Image `keepout` circles are unplated drill holes taking `holeClearance`.
- Image `keepout` and `via_keepout` areas follow the component placement transform and mirror layers on the back side.

`normaliseBoard` in `src/model/normalise.ts` resolves four contradictions found in real KiCad exports, once, with a warning diagnostic for each:

1. A net-less pad whose copper intersects copper of exactly one net joins that net (`netless-pad-adopted`).
2. A hole or cutout contained inside one net's pad copper is exempt for that net (`hole-exempt`, `cutout-exempt`).
3. A rule area containing the center of a connected pad on its layer is disabled on that layer (`rule-area-not-enforced`).
4. A board outline that excludes any connected pad center is disabled (`outline-not-enforced`).

### Specctra SES (`src/ses/`)

`writeSes` writes integer 100 nm coordinates and echoes every input wire and via with `(type protect)` at its original width (rounded to 0.1 µm). `parseSes` reads both protected input copper and router-added copper back against a `Board` so `verifySes`, `applySesToKicadPcb`, and `autoroute`'s internal round-trip assertion share one implementation.

## Routing engine (`src/router/`)

The router uses a uniform fine routing lattice for search, exact skeleton-and-radius geometry for legality and pad access, and PathFinder negotiated congestion to resolve conflicts.

### Profiles and origin-anchored lattice (`profiles.ts`, `lattice.ts`)

Active net classes collapse into deduplicated wire profiles (width and clearance) and via profiles (padstack diameter, layer span, and clearance), split whenever creepage rules distinguish their nets. Differential pairs create coupled center-line profiles with paired via probes.

Lattice nodes sit at `(ix * pitch, iy * pitch)` on every routable layer, anchored at the DSN origin so node positions never depend on board bounding boxes. For fineness `k` in `{2, 4, 8, 16}` and finest spacing `finest` (smallest `width + clearance` over active classes), pitch is:

```text
pitch = ceil((finest + GUARD) / sqrt(k * k - 0.5))
```

If `nx * ny * routableLayers` exceeds `maxLatticeNodes` (default `24e6`), `buildLattice` increases `pitch` deterministically until the lattice fits.

### The single legality rule (`static-maps.ts`)

A probe of radius `h` (half wire width or via radius) at a lattice node is legal against fixed item `X` (with skeleton `S_X` and radius `r_X`) when:

```text
distance(node, S_X) >= sqrt(R * R + pitch * pitch / 2)
where R = h + r_X + requiredClearance + GUARD
```

Because every 8-direction lattice edge has length at most `pitch * sqrt(2)`, guaranteeing that radial margin at both endpoints guarantees clearance at every point along the edge. Measuring to `S_X` instead of the inflated copper edge avoids over-expanding circles and capsules on fine lattices.

`buildStaticMaps` stores one owner array per `(wireProfile, layerSlot)` and one per `viaProfile` using typed arrays (`Int16Array` or `Int32Array`). Each entry is `FREE` (`0`), `BLOCKED` (`-1`), or `netId + 1` when only one net's fixed copper keeps others away. Near interior slots, creepage checks relax straight-line blocking using `surfaceDistance` when the path around the slot meets the creepage requirement.

### Pad access and off-lattice entries (`access.ts`, `planes.ts`)

When a pad contains a legal lattice node, wires end directly on that on-net node. Pads without an on-net node receive straight off-lattice entry segments evaluated against exact foreign copper (no lattice `rho` term, only `requiredClearance + GUARD`):

- **Center anchors** connect the pad center to reachable legal nodes or own-net copper at the widest legal width down to `minNeckWidth`.
- **Pad-width secondary necks** add a narrower entry matching pad width when a center entry is wider than the pad, leaving room beside adjacent pins.
- **Edge anchors** handle pads whose center is blocked by foreign copper. Each ray ends at the last point inside the pad pulled back 10 µm (`EDGE_INSET`) toward the center.
- **Long necks** start from a 5-by-5 inner grid over crowded pads during retry attempts to escape past blocking rows.

Planes act as ideal conductors for their own net and never obstruct other nets. Input wires and vias behave identically to pads as on-net endpoints. Planes differ because they connect via copper intersection on any spanned layer, including non-routable `power` layers.

### Search, differential pairs, and negotiation (`search.ts`, `tree.ts`, `diff-pair.ts`, `negotiate.ts`, `occupancy.ts`)

Multi-pin nets grow as trees in `tree.ts`, searching from the smaller unconnected component toward the nearest unconnected component and every plane-containing component. `search.ts` runs multi-source A* over 8 in-plane directions plus layer changes inside a widening bounding window.

- **Terminal plane-drop vias.** When a node is via-legal and its via disc touches a target plane on any spanned layer (including non-routable `power` layers), A* can drop directly into that plane without needing wire legality on a destination routable layer.
- **Layer directions.** `layerDirections` adds an integer cross-axis surcharge (`CROSS_AXIS`) to step costs without altering legality.
- **Differential pairs.** `diff-pair.ts` routes two-pin pairs along a shared center line using 45° bends, arc-spaced outer bends, paired vias, and straight pad escapes.
- **Occupancy and PathFinder costs.** `occupancy.ts` tracks how many foreign nets affect each node and entry segment. Ripping a net removes all of its copper before rerouting so the active net never collides with itself. `negotiate.ts` uses integer fixed-point costs `floor(((base + history) * (256 + round(pressure * 256) * occupancy)) / 256)`. `pressure` starts at `16`, multiplies by `1.1` each pass up to `64`, and persistent conflicts add `10` to `history` (widening to neighbor nodes to stop oscillation).

### Refinement, cleanup, and meander tuning (`route.ts`, `sublattice.ts`, `cleanup.ts`, `meander.ts`)

`createRouteSession` runs negotiation passes until zero conflicts remain, stagnation stops progress, or `maxPasses`, `effortLimit`, or `timeLimitMs` is reached. On stagnation or blocked fixed copper, it refines fineness (`k = 4`, `k = 8`, `k = 16`) and retries with long necks on crowded pads.

When a board was coarsened past `maxLatticeNodes` and connections remain missing, `sublattice.ts` releases the whole-board lattice and clusters unrouted nets into local bounding boxes. Each cluster reroutes on a finer sub-lattice (`k = 16`, then `k = 8`) with external copper frozen as immutable input wiring. If a cluster still misses connections, nearby crossing nets are lifted and rerouted with it, keeping the result only if unrouted count drops.

After routing, `cleanupWiring` in `src/router/cleanup.ts` merges collinear segments and prunes dead branches while preserving terminal plane-drop vias. Then `tuneLengths` in `src/router/meander.ts` adds 45° chamfered lobes to meet differential-pair skew bounds, `lengthRules`, and `matchGroups` wherever legal space exists. Each accepted lobe becomes an obstacle for subsequent nets, and `sourceWireIndex` maps lengthened wires back to their originating connection for `session.drop`.

## Independent verifier and legality invariant (`src/verify/`, `src/autoroute.ts`)

`verifyBoard` in `src/verify/verify.ts` checks five independent categories against `Board`, `Wiring`, and `RuleOptions`:

- **Connectivity (`connectivity.ts`).** Per-net union-find over pads, wires, vias, and planes using copper intersection on shared layers.
- **Clearance, shorts, and obstacles (`clearance.ts`).** Different-net copper gaps, board outline and cutouts (`edgeClearance`), unplated holes (`holeClearance`), enforced rule areas, and surface creepage (`creepage`).
- **Differential-pair gap and skew (`diff-pair.ts`).** Coupled gap violations (`diff-pair-gap`) and non-blocking skew or uncoupled-length constraint issues.
- **Length bounds and matching (`length.ts`).** Non-blocking `length-min`, `length-max`, and `length-match` constraint issues.
- **Structure (`structure.ts`).** Router-only checks for wire width (allowing neck-down down to `minNeckWidth` inside a same-net pad), class via padstacks, routable layers, 100 nm integer coordinates, copper anchoring of wire ends and via centers, and input-wiring immutability (`input-changed`).

Violations touching at least one router item go into `routerIntroduced`. All other violations go into `preExisting`.

In `src/autoroute.ts`, a post-route loop runs `verifyBoard` on the session wiring. If any `routerIntroduced` violation appears, `autoroute` logs an `internal-legality` warning, calls `session.drop` to rip the offending connection (or both legs of a coupled pair), and re-verifies. Because each iteration removes copper, the loop always terminates. `writeSes` then serializes the wiring, and `assertInputEchoed` parses it back to verify every input wire and via stayed intact before returning.

## Direct KiCad input and output (`src/kicad/`)

The `@ceoloide/ergogen-autorouter/kicad` module keeps KiCad support pure TypeScript and text-to-text so it runs inside browsers.

```text
pcbText + proText -> parseKicadPcb + parseKicadPro -> exportKicadPcb -> writeDsn -> autoroute(rules) -> sesText
pcbText + sesText + rules + proText -> applySesToKicadPcb -> pcbText with appended tracks and vias
```

- `export.ts`, `pads.ts`, `outline.ts`, `copper.ts`, `zones.ts`, and `track-nets.ts` translate KiCad board geometry into a `DsnDocument`, rejecting unsupported constructs with explicit errors instead of skipping them.
- `pro.ts` parses KiCad 8, 9, and 10 `.kicad_pro` JSON files, resolves exact and wildcard (`*`, `?`) net-class assignments by priority, and extracts board clearances and minimums into `project.boardRules`.
- `dru.ts`, `dru-condition.ts`, and `dru-lower.ts` parse `.kicad_dru` custom rules and lower applicable bounds globally into `RuleOptions`.
- `import.ts` validates that protected SES items match the board's existing wiring as multisets, then splices one block of `(segment ...)` and `(via ...)` lists before the root closing parenthesis without rewriting existing text or refilling zones.

## Browser purity and determinism

Three automated checks keep the core library browser-safe and deterministic:

1. **TypeScript isolation (`tsconfig.core.json`).** Compiles `src/**/*.ts` excluding `src/cli/**` with `"types": []` and `"lib": ["ES2022", "WebWorker"]`. Any accidental Node global or `node:` import fails `pnpm typecheck`.
2. **AST purity scanner (`test/purity.test.ts`).** Parses every file in `src/` outside `src/cli/` with the TypeScript compiler API and rejects Node imports, `Date`, `Math.random`, engine-dependent `Math` methods (`sin`, `cos`, `tan`, `exp`, `log`, `pow`, `hypot`, and related functions), indirect `Math` aliasing, and any layering violation. It restricts `performance`, `setTimeout`, and `setInterval` strictly to `src/router/clock.ts`.
3. **Distribution check (`scripts/check-dist.mjs`).** Runs at the end of `pnpm build`. Fails if any emitted `.js` or `.d.ts` file outside `dist/cli/` contains a non-relative import or imports into `dist/cli/`, or if any `package.json` `exports` or `bin` file is missing.

`src/router/clock.ts` yields to the event loop every 50 ms (`SLICE_MS = 50`) and checks `AbortSignal`. When `timeLimitMs` is unset, clock reads feed only `result.timings` and never influence routing decisions.

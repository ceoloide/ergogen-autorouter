# Plan: ergogen-autorouter architecture and milestone roadmap

## 0. Corrections to the brief's corpus facts

Tier counts and the Freerouting 2.6.0 clean counts are confirmed (A 598/598, B 281/300, C 87/120, D 31/49, S 31/75, T 86/112). So are planes (970 boards), keepouts (536) and power layers (64). All 1,142 `unrouted.dsn` hashes equal the `fixture.sha256` in the baseline.

These items differ from the brief and change the design or the gates:

| Brief says | Measured | Consequence |
|---|---|---|
| Corney wired 323 nets, wireless 306 | 119 and 95 declared nets; 98 and 74 have two or more pins. 323 and 306 count the string `(net `. | The goal is "all 98 / 74 routable nets connected". |
| ergogen-bench is the two Corney boards | 9 boards: 2 `required-goal`, 7 `ergogen-corpus`. | The 7 are reported, not gated. |
| Pre-existing wiring is a corpus feature | 0 of 1,142 PCBench unrouted DSNs contain wiring. 7 of 9 ergogen-bench boards do; 4 of them also contain vias. Corney has wires only. | Wiring needs synthetic fixtures; input vias must parse. |
| Pre-existing wires match the class | All 204 / 211 Corney wires are 250 µm; the class width is 200 µm. | Width checks apply to router copper only. |
| 5.6% power layers (implied: non-routing) | The baseline's signal-layer count excludes a `power` layer only when it carries a plane (64 of 64 boards). 3 parity boards have a `jumper` layer, counted as signal. | Layer roles in §3.2. |
| 97.6% polygon pads | Polygon padstacks on 162 boards (14.2%); oval `path` pads on 888 (77.8%). | Ovals matter more than polygons. |
| 100% multi-class | 765 of 996 parity boards have one wire profile among classes that carry a routable net. | One wire map set suffices for most boards. |
| Typed clearances (general) | One type in the corpus: `smd_smd`. | It only affects fixed pad pairs. |
| Keepouts are one kind | Structure keepouts on `signal` (582, on 53 boards) are outline cutouts. Those on a named layer (264, on 85 boards) are rule areas. | Different clearance for each (§3.2). |
| Tiers (any metadata) | Only `catalog.json` has the brief's tiers; per-board metadata is stale. | The bench reads tiers from `catalog.json`. |
| 0.2% diff pairs | No diff-pair construct exists in any DSN. | Deferring diff pairs excludes zero boards. |
| 89.8% 2-layer, 10.0% 4-layer | DSN headers say 1,033 / 107 / 1 / 1. | The DSN header is the source of truth. |
| Routed references are SES files | PCBench has no SES. It has `reference-routed.dsn`: DSNs with wiring (1,138 with wires, 924 with vias). | The verifier must accept a DSN's own wiring. |
| `reference.ses` is the baseline solution | It was produced under different rules than the current DSN. | Use it as an SES dialect sample only. |
| 31 of 75 Tier S clean | 4 of the 31 timed out at 6 hours with zero unrouted. | Affects the deferred target only. |
| KiCad 10 for external DRC | This machine has `kicad-cli` 9.0.9. | KiCad 10 is a prerequisite for the external check. |

## 1. Problem, goals, non-goals

**Problem.** The repo is an empty scaffold. It must become a browser-runnable Specctra DSN to SES autorouter whose clean-completion set matches Freerouting 2.6.0 on in-scope PCBench boards, and which fully routes both Corney Island boards.

**Goals (Phase 1).**
- Route all 996 parity-set boards (§3.7) with 0 unrouted connections and 0 router-introduced violations.
- Route Corney Island wired (98 nets) and wireless (74 nets) clean, preserving all 204 / 211 pre-existing wires.
- Ship a browser-safe ESM core with seeded determinism, progress callbacks and `AbortSignal`, plus a Web Worker adapter and a separate Node CLI.
- Ship an independent verifier that separates pre-existing from router-introduced violations.

**Non-goals (Phase 1).**
- KiCad `.kicad_pcb` I/O of any kind, including reading it as a test oracle from repo code.
- A fanout phase, a length or via optimizer, pull-tight, bend aesthetics.
- Differential pairs, length matching, creepage, blind/buried vias, more than 4 layers, Tier S.
- Zone-refill-aware plane integrity (decision O2).
- Byte or length parity with Freerouting.

## 2. Codebase findings

- **No product code exists.** `src/index.ts:1` exports only `VERSION`; `test/smoke.test.ts:1-8` checks it.
- **Zero runtime dependencies.** `package.json:25-29` lists dev dependencies only, consistent with `AGENTS.md:13`.
- **Nothing enforces "no Node built-ins in core".** `tsconfig.json:17` includes `src`, `test` and the vitest config in one project with no `types` restriction, and `@types/node` is installed (`package.json:26`). An `import 'node:fs'` in `src/` type-checks today, contrary to `AGENTS.md:18`.
- **The build does not validate browser safety.** `AGENTS.md:33` says `pnpm build` validates a browser-safe bundle; `package.json:20` is plain `tsc -p tsconfig.build.json`.
- **The build emits all of `src/`.** `tsconfig.build.json:9,11` set `rootDir ./src` and include `src/**/*.ts`, so a CLI under `src/cli/` lands in `dist/cli/`.
- **The `WebWorker` lib is on.** `tsconfig.json:6` gives a core compiled with `types: []` typed access to `AbortSignal`, `DOMException`, `setTimeout`, `performance` and `postMessage`.
- **Strict flags constrain hot code.** `noUncheckedIndexedAccess` (`tsconfig.json:8`) makes typed-array reads `number | undefined`. `exactOptionalPropertyTypes` (`:9`) constrains option objects. `isolatedModules` (`:14`) rules out `const enum`.
- **One entry point.** `package.json:10-15` exports only `"."`. `package.json:6` is `private: true`; there is no `bin`.
- **Tests and CI.** `vitest.config.ts:5` runs `test/**/*.test.ts`. `.github/workflows/ci.yml:20-23` runs install, typecheck, test and build on pnpm 11 and Node 22 (`:13-19`). `.gitignore:1-5` has no bench-output entry.
- **The no-skip rule shapes corpus testing.** `AGENTS.md:34` forbids skipped tests and `AGENTS.md:35` requires DSN to SES plus DRC tests per routing feature. Corpus runs need external fixture directories, so they belong in a bench command, not in vitest.

## 3. Proposed architecture

### 3.1 Modules and directories

Dependencies run one way: {`geom`, `dsn`} ← `model` ← {`ses`, `verify`, `router`} ← `index` ← {`worker`, `cli`}. `kicad` may import `geom`, `dsn`, `model` and `ses`; only `cli` imports it, and nothing in the core does.

```
src/
  index.ts        public API barrel (browser-safe)
  geom/           units, shapes, distance, transform, deterministic trig, spatial index
  model/          immutable Board, clearance rules, DsnDocument → Board normalisation
  dsn/            Specctra lexer with KiCad quirks, typed DsnDocument, diagnostics
  ses/            SES writer and parser
  verify/         connectivity, clearance, report
  router/         lattice, profiles, access, A*, negotiation, planes, cleanup, PRNG, clock
  worker/         protocol types, worker entry, main-thread client
  kicad/          KiCad S-expression reader, .kicad_pcb → DSN export, SES → .kicad_pcb import, .kicad_dru lowering, the ./kicad entry
  cli/            Node only: route / verify / kicad / bench commands
scripts/
  check-dist.mjs  build-time check of the emitted files (Node, outside src/)
test/
  fixtures/       hand-written synthetic DSNs (MIT)
bench/
  pcbench-manifest.json   pinned ids, tiers, hashes, baseline-clean flags (decision O4)
```

- **Core vs CLI.** `tsconfig.core.json` extends the base with `"types": []`, `"include": ["src/**/*.ts"]` and `"exclude": ["src/cli/**"]`. The `include` must be restated: the base also includes `test/` and `vitest.config.ts` (`tsconfig.json:17`), which need Node types. `pnpm typecheck` runs the core project and the base project, so a Node import or Node global in core is a compile error.
- **Build check.** `pnpm build` runs `tsc -p tsconfig.build.json`, then `scripts/check-dist.mjs`. The script fails if any import specifier in `dist/` outside `dist/cli/` is not relative or reaches into `dist/cli/`, or if a declared export lacks its `.js` or `.d.ts`. With zero runtime dependencies and no Node types in core, that is browser safety. A bundler would add a dev dependency for no further guarantee.
- **Verifier independence.** `verify/` shares only `geom/` and `model/` with the router and never reads router maps.
- **KiCad seam.** `src/kicad/` (M7) holds pure text-to-text functions, chiefly `kicadPcbToDsn(text)` and `applySesToKicadPcb(pcbText, sesText, options)`. They compose with the text API and are published as the `./kicad` entry (§3.6).

### 3.2 DSN/SES dialect and data model

**Observed dialect.** A keyword census of 2,293 files (1,142 unrouted, 1,142 routed references, 9 ergogen-bench) found this tree and nothing else:

```
pcb <id>
  parser(string_quote, space_in_quoted_tokens, host_cad, host_version)
  resolution um 10 ; unit um
  structure
    layer <name>(type signal|power|jumper, property(index))
    boundary(path pcb 0 …)
    plane <net>(polygon <layer> 0 …, window(polygon))
    keepout ""(polygon signal|<layer> 0 …, window(polygon)) ; via_keepout ""(polygon <layer> 0 …)
    via <padstack…>
    rule(width, clearance, clearance(type smd_smd))
  placement  component <image>(place <ref> x y front|back <rot> (PN …))
  library
    image <id>(outline(path|polygon), pin <padstack> (rotate a)? <name> x y,
               keepout ""(circle <layer> <d> [<x> <y>] | polygon|rect signal|<layer> …, window(…)),
               via_keepout ""(circle|polygon|rect <layer> …, window(…)))
    padstack <id>(shape(circle|rect|path|polygon), attach off)
  network
    net <name>(pins …)
    class <name> <nets…>(circuit(use_via), rule(width, clearance))
  wiring     wire(path <layer> <width> …)(net)(type) ; via <padstack> x y (net)(type)
```

Every file is a KiCad Pcbnew export (10.0.8, 10.0.2, 10.0.9, and 9.0.7 for Corney). There is no `control`, `grid`, `fromto`, `order`, `via_rule`, `qarc`, `wire_keepout`, or any blind or buried padstack. Every via padstack is one circle of one diameter on every layer. Every class has exactly one `use_via`.

**Two-stage parse.**
1. `dsn/` produces a `DsnDocument`, a typed tree for the keywords above. Numbers stay decimal strings and become integers by string arithmetic, never through floats. Unknown keywords produce a warning with their path.
2. `model/build-board` produces the immutable `Board`: world-space integer geometry, nets, pads, classes, rules, outline, cutouts, rule areas, holes, planes and wiring. Constructs that would change routing meaning raise a typed error or warning from one table.

**KiCad quirks the lexer and normaliser must handle** (each found in the corpus):

| Quirk | Evidence | Handling |
|---|---|---|
| Quoted `(pcb "<path>"` precedes `(string_quote ")` | 2 boards | `"` is the default quote from byte 0 |
| `(string_quote ")` is itself unbalanced | every file | Lexer special case |
| `(PN …)` values are free text | 67,602 `(PN` lines in the unrouted set. 170 values on 52 boards contain a parenthesis, such as `(PN "NodeMCU1.0(ESP-12E)")`. 1 has an unescaped quote: `(PN "2.3" Display Conn")`. | `PN` is raw text, not tokens. Its value is everything between `(PN ` and the final `))` of the same line; those two parentheses close `PN` and `place`. A `(PN` line that does not end in `))` is a parse error. |
| Partially quoted pin refs | 1,045 tokens with a quoted ref (`"Gnd-Via_84"-1`), 36 with a quoted pin name (`U7-"T_-"`) | Quotes are lexical only. A token is the concatenation of adjacent quoted and bare segments. |
| Pin ref split is ambiguous on `-` | 212,482 PCBench tokens and 3,128 ergogen-bench tokens; each resolves to exactly one placed ref and image pin | Try every `-`; accept the split whose ref is placed and whose pin exists in its image. On a tie, prefer a `-` outside quotes. None found is an error. |
| Duplicate pad names carry `@n` | common | Plain identifiers |
| A net declared twice | 1 board | Merge its pin lists with a warning |
| Class lists nets with no `(net)`; nets in no class | 422; 56 | Ignore the former; the latter take structure defaults |
| Planes naming undeclared nets | 23 | Create a pin-less net |
| Coordinates finer than the declared 0.1 µm | 1,062 boards | Snap to the unit grid (§3.3) |
| Arbitrary layer names | common | Layers are identified by index |
| Two boundary paths | 2 boards | Even-odd fill |
| Zero default clearance; 6 µm width | 1 board each | Accept |

The `PN` rule rests on three corpus facts: all 135,249 `(PN` lines in the 2,293 files end in `))`, every `place` occupies one line, and no file uses CRLF line ends. The lexer accepts LF and CRLF anyway.

**Transform.** For a padstack shape point s, pin rotation φ, pin position p, and a placement at t with rotation θ:

- image-space point: q = p + R(φ)·s
- world point: t + R(θ)·M(q), where M is the identity on the front and (x, y) to (−x, y) on the back
- back placement also maps layer index i to n − 1 − i
- an image keepout or via_keepout uses the same map with s as its circle centre or corner offset and φ = 0

The back mirror applies to the whole image-space geometry at once, so pin rotation and shape offsets need no separate sign rule.

I validated this outside the repo against the KiCad board file that sits beside each fixture:

| Check | Result |
|---|---|
| Pad centres within 1 µm, PCBench | 230,820 of 230,820 matched pads (33,765 on the back, 2,194 of those at non-90° placements) |
| Pad centres within 1 µm, ergogen-bench | 3,313 of 3,313 |
| Copper-layer sets | 230,621 of 230,820 (99.91%); the 199 exceptions are on 11 boards, front and back alike |
| Back-side offset pads, bounding box | Whole-image mirror: 235 of 243. Mirroring only the position: 78 of 243. The 8 misses are on one board and fail every variant. |

Repo code must not read KiCad files before Phase 2. In-repo validation is golden tests on synthetic fixtures plus the routed-reference connectivity gate in M0.

Rotation is not a corner case: 659 boards have back-side parts, 158 have non-90° placements, and Corney uses 15° steps.

**Pad shapes.** Padstacks carry one shape per layer. They normalise to `Circle`, `Capsule` (two-point `path`; degenerate ones become circles), `ConvexPolygon` (rect) or `Polygon` (4 to 46 vertices).

**Layer roles.** A layer is routable unless it is typed `power` and carries at least one plane. `jumper` layers and plane-less `power` layers route like `signal`. Among the 996 parity boards, 2 have one routable layer, 949 have two, 6 have three and 39 have four.

**Keepout kinds.**

| DSN construct | Meaning | Rule |
|---|---|---|
| structure `keepout` on `signal` | Cutout in the board outline | Part of the edge; takes `edgeClearance` |
| structure `keepout` on a named layer | Rule area (no tracks) | No wire copper inside on that layer, zero added clearance; blocks vias |
| structure `via_keepout` | Rule area (no vias) | Blocks vias only |
| image `keepout` circle | Unplated drill hole | Takes `holeClearance`; the two per-layer circles at one position are one hole |
| image `keepout` area on `signal` | Cutout, placed with the component | As a structure cutout |
| image `keepout` area on a named layer | Rule area (no tracks), placed with the component | As a structure keepout, on the image layer mirrored for a back placement |
| image `via_keepout` circle or area | Rule area (no vias), placed with the component | As a structure `via_keepout`, on the image layer mirrored for a back placement |

An image area is a polygon or rectangle with optional windows, placed by the transform above. A circle with a window, a path, or a polygon of nonzero width is `unsupported-image-keepout`. Footprint rule areas reach the DSN this way in some DIY boards of ergogen-bench, such as the switch keepouts of diy-idawgz32.

Evidence for the first two rows: on 116 of 133 boards the count of named-layer keepouts equals the count of track-keepout zone layers in KiCad's file, and 43 of the 53 boards with `signal` keepouts have no such zone at all. Corney wired has 23 `signal` keepouts and no zones; they are its LED cutouts.

**Input normalisations.** Some inputs contradict themselves in ways the baseline evidently tolerates, because the boards are baseline-clean. `model/` resolves each once, with a warning diagnostic, so router and verifier cannot disagree:

| Rule | Why | Parity boards affected |
|---|---|---|
| A net-less pad whose copper intersects copper of exactly one net belongs to that net | Overlapping copper is one conductor | 169 pads on 19 boards |
| A hole or cutout that intersects the pad copper of exactly one net, and lies in it (a hole with its centre in that copper, a cutout with all its corners), does not obstruct that net | It is that pad's own drill or slot. KiCad writes an unplated hole wider than its drill by the clearance, so a hole beside a pad can meet the pad without being its drill | 63 holes on 10 boards; cutouts on 3 |
| A rule area that blocks wires and contains the centre of a connected pad (a pad of a net with at least two pads and input vias together) on its layer is not enforced on that layer. One that blocks only vias stays enforced | The pad cannot be reached otherwise. A wire can reach a pad in an area that blocks only vias | 5 rule areas on 4 boards |
| The outline is not enforced if the copper of a connected pad lies wholly outside it. A pad over the edge, such as a castellated one, keeps it enforced | The outline is then not the routing limit. A pad over the edge can be reached from inside | 1 board |

On Corney none of the four triggers.

A pad that joins a net by the first rule is *adopted*: its net explains copper that already overlaps in the input, but KiCad still has no net for the pad, so new copper that touches it is a short. `loadBoard` therefore marks the pad, and `withoutAdoption` gives the board on which it has no net again.

| What is judged | Board | An adopted pad |
|---|---|---|
| The input: `verifyDsn`, `bench calibrate`, and the pre-existing violations of `verifySes` | As loaded | Is copper of its net |
| New wires and vias: the router, and all else in the report of `verifySes` | `withoutAdoption` | Is a net-less pad: no access, no connection, and the clearance of a net-less item, which is at least that of the net |

**Clearance rules.** One lookup, `required(a, b)`: the maximum of the two items' class clearances, replaced by a typed override when both kinds match a declared type (only `smd_smd`), falling back to the structure default. Edge, hole and rule-area values come from the keepout table above.

**SES output** follows the reference file's dialect:

```
(session <id> (base_design <id>)
  (placement (resolution um 10) (component <image> (place <ref> x y side rot)) …)
  (was_is)
  (routes (resolution um 10) (parser (host_cad …)(host_version …))
    (library_out (padstack <via> (shape (circle <layer> <d> 0 0)) … (attach off)))
    (network_out (net <name> (wire (path <layer> <width> x y …) [(type protect)]) (via <padstack> x y)))))
```

Coordinates are integers in 0.1 µm. Pre-existing wires and vias are echoed at their own width, rounded to 0.1 µm, with `(type protect)`. The reference does this: 204 and 211 protected wires. On Corney wired, 176 input vertices are finer than 0.1 µm.

### 3.3 Geometry representation

- **Unit.** One unit is 100 nm, the resolution every DSN declares and the SES output resolution. Stored coordinates are integers on this unit grid. The routing lattice of §3.4 is a separate, coarser grid; "lattice" in this plan always means that one.
- **Bounds.** At load the board asserts |coordinate| < 2²⁵ units (3.3 m).
- **Exact primitives.** Orientation tests, dot products and squared lengths of unit-grid points stay below 2⁵³ and are exact in float64.
- **Tolerance comparisons.** Distances from a point or segment to a segment involve a division and a square root. They are computed in float64 and compared with a tolerance of 10⁻³ unit; the float error at this scale is below 10⁻⁸ unit.
- **Snapping.** Input coordinates and rotated shape vertices are rounded half-even to the unit grid once, at the boundary. The error is at most 71 nm per point.
- **Guard band.** The router keeps the required clearance plus g = 2 units (0.2 µm), which covers snap error on both items. The verifier checks the rule value itself.
- **Shapes.** Every shape is a skeleton S inflated by a radius r:

  | Shape | Skeleton S | Radius r |
  |---|---|---|
  | Circle pad, via, hole | its centre | its radius |
  | Oval pad (capsule) | its spine segment | half its width |
  | Wire, input or routed | its centre line | half its width |
  | Rect or polygon pad, plane, cutout, rule area, the outside of the outline | the region itself | 0 |

- **Distances.** The gap between two shapes is dist(S₁, S₂) − r₁ − r₂. Router and verifier share this one kernel. Nothing is polygonised for clearance.
- **Determinism.** Core arithmetic uses only `+ − × ÷ sqrt`. Rotation uses exact tables for multiples of 90° and a polynomial `geom/trig.ts` otherwise, because engine `sin` and `cos` differ across JavaScript engines.
- **Spatial index.** A static bucket grid over item bounding boxes per layer, in typed arrays.

### 3.4 Routing algorithm

**Choice: a uniform fine routing lattice for search, exact geometry for legality and pad access, driven by negotiated congestion.**

**Terms.**
- A **wire profile** is a (width, clearance) pair; a **via profile** is a (via diameter, clearance) pair. Each class maps to one of each.
- A class is **active** when it has a net with two or more pins.
- A **probe** is a wire centre or via centre placed at a lattice node.

Classes that share a wire profile share wire maps even when their vias differ (`DronPi_dronPi` has two such classes). Among parity boards, 765 have one wire profile, 174 have two and 57 have three to five; 877 have one via profile and 119 have two to four.

**Lattice.**
- Nodes are (routable layer, ix, iy) at pitch P. Node (ix, iy) sits at (ix·P, iy·P), so the lattice is anchored at the DSN origin and does not depend on the board's bounding box.
- P = ⌈(s + g) / √(k² − ½)⌉ units, where s is the smallest width + clearance over active classes and k = 4. Refinement (see Termination) uses k = 8 and k = 16.
- For 200/200 rules P is 101.7 µm. Orthogonal tracks sit 4 nodes apart: 406.8 µm against an ideal 400. Tracks at 45° sit 6 diagonals apart: 431.5 µm.
- Across the parity set P runs from 40.7 to 635 µm, median 114.

**One legality rule.** A probe of net a with radius h (half wire width, or via radius) at a node is legal against item X, with skeleton S_X and radius r_X, when

  dist(node, S_X) ≥ ρ(R), with R = h + r_X + required(a, X) + g and ρ(R) = √(R² + P²/2).

- **Why ρ.** A lattice edge is at most P√2 long. If both ends are at least ρ(R) from a point of S_X, every point of the edge is at least √(ρ² − P²/2) = R from it.
- **Consequence.** Along any path over legal nodes the wire's centre line stays at least R from S_X, so the copper gap is at least required + g. This holds for any P and any R ≥ 0.
- **Why skeletons.** The pitch formula is exactly kP ≥ ρ(s + g). Two parallel finest-class wires have R = h + h + clearance + g = s + g between centre lines, so they are legal k nodes apart and not at k − 1.
- **Do not measure to the copper edge.** Measuring from the node to X's copper edge with R = h + required + g is also sound, but it inflates the keep-away of every round shape. At 200/200 it adds 2.1 µm, which pushes parallel tracks from 4 to 5 nodes apart (508.5 µm).
- **Shared kernel.** The test uses true shapes and the same distance kernel as the verifier.
- **Crossing diagonals** cannot both be legal: each wire is an item for the other, and the far wire's nodes are P/√2 from the near wire's centre line, which is less than ρ(R) for any R > 0.

**Static maps.**
- Each (wire profile, routable layer) has an owner map with three values per node: free, blocked, or passable by one net.
- Items are pads, input wires and vias, enforced rule areas, cutouts, holes and the enforced outline.
- A node inside the keep-away of one net's items only is passable by that net; of two nets' items, or of an unowned item, blocked.
- Each via profile has one two-dimensional owner map with the same three values, so a via may sit near its own net's pads and input wires.
  - A node is blocked when the via disc lies in a rule area or `via_keepout`, or overlaps pad copper of any net, its own included.
  - Otherwise the legality rule is applied on every copper layer with the via radius as h, and the layers combine: blocked on any layer, or passable by two different nets, is blocked.

**Dynamic occupancy.**
- Each static map has an occupancy counter and a history value per node.
- The counter is the number of routed nets, other than the one being routed, that have a wire or via X with dist(node, S_X) < ρ(R). This is the legality rule above, applied to the true centre lines and via centres.
- Committing a net stamps its wires and vias into every map they can affect: a wire into the wire maps of its layer and into every via map; a via into the wire maps of every routable layer and into every via map. Ripping a net unstamps it.
- A net is unstamped in full before any of its connections is rerouted and restamped afterwards. The maps therefore never contain the active net, and tree growth sees only foreign occupancy.

**Pad access.**
- An **on-net node** is a node whose centre lies inside fixed copper of its net (a pad, an input wire or via, a plane) and which is legal for the net's wire profile. A wire may end there.
- An **entry segment** serves a pad with no on-net node on a layer. It is a straight segment from an **anchor** inside the pad's copper to a node within reach of the pad centre (pad circumradius + h + clearance + g + 3P).
  - It ends on a node legal for the full-width wire, or inside other fixed copper of its own net.
  - Its width is the widest value, at most the class width, that is exactly legal along the segment: a gap of at least required + g to every foreign item. There is no ρ term, because the segment is the real copper.
  - A width below `minNeckWidth` (default: the smaller of 100 µm and the class width) is rejected.
- **Anchors.** The anchor is the pad centre. A pad with no centre-anchored entry on a layer gets **edge anchors** instead.
  - For each node in reach, the edge anchor is the last point of the centre-to-node segment that lies inside the pad's copper, moved 10 µm back toward the centre and rounded to the unit grid. It must itself lie inside the copper.
  - That is the shortest segment on its line that still ends inside the pad. Any width that a deeper anchor on the same line allows, it allows too, so one candidate per node is enough.
  - The 10 µm inset exceeds the snap error and the default 5 µm error of KiCad's polygon approximation of curved pads, so the end also lies inside the pad as KiCad sees it.
- **Pad-width necks.** A centre-anchored entry that is wider than its pad is followed by one as wide as the pad. It leaves room for the necks of the pads beside it, so two wide nets on adjacent pins do not block each other.
- **Long necks.** A pad that is still cut off by fixed copper on the finest lattice gets longer entries from a grid of anchors inside the pad, for the last attempt only. They reach past the next row of pads, also if a wire fits in front of that row.
- Entry segments are off the routing lattice. Each has its own occupancy counter, updated by the same stamping pass through a static index of entry segments.

Prototype census of all 143,038 terminals on the 996 parity boards:

| Access | Terminals | Boards |
|---|---|---|
| Full-width wire can end at the pad centre | 111,309 | |
| Already inside its own plane | 31,286 | |
| Only at an on-net node away from the centre | 192 | 42 |
| Necked entry from the pad centre (narrowest 165.3 µm; 211 are 200 µm or wider) | 227 | 42 |
| Necked link from the pad to its own plane (244 µm or wider) | 20 | 1 |
| Necked entry from an edge anchor (widest per pad 330 to 341 µm) | 4 | 1 |
| None | 0 | 0 |

- The 20 plane links are on `freeDSPx-AMP-x4`: pins of a 3 mm class that reach their own plane through the entry rule.
- The 4 edge-anchored entries are on `retroreflectors_CONGFLOCK`. A net-less copper bar covers the inner 101.6 µm of four pads of two nets, so each pad centre is 152.4 µm from the bar against a 254 µm clearance. An exact check of the DSN geometry found 43, 46, 6 and 61 edge-anchored entries for the four pads.
- The census predates the skeleton form of the legality rule, and I could not confirm which form the prototype used. The skeleton form only adds legal nodes, so no terminal loses access; some may move up a row.
- With full-width wires to pad centres only, 925 terminals on 82 boards have no access.
- On Corney, all 869 terminals have full-width access.

**Search.**
- A* with many sources and many targets, on the net's wire profile. Moves are 8 in-plane directions plus layer changes.
- A layer change is a through via at a via-legal node that is also wire-legal on the destination layer.
- **Terminal plane-drop via move:** at any routable-layer node `(l, ix, iy)` where `(ix, iy)` is via-legal and the via copper intersects a target component's plane on any copper layer (including non-routable `power` layers), A* may take a terminal via move into that plane, paying via cost + via occupancy without requiring a destination routable layer or wire-legality on another layer. This supports 1-routable-layer power-plane boards and classes where `wire_width > via_diam`.
- A multi-pin net grows as a tree: orient search from the smaller unconnected component (never flooding the open set from a whole-board plane component) toward the nearest unconnected component and every plane-containing one. If that fails and the source itself has a plane, the other components search toward it.
- Costs are integers (10 orthogonal, 14 diagonal, a configurable via cost). The heuristic is octile distance plus a via term.
- Search runs inside a bounding window that widens on failure.

**Negotiated congestion (PathFinder, McMurchie and Ebeling 1995).**
- A node or entry segment with foreign occupancy may be used at a price: cost = (base + history) × (1 + pressure × occupancy), in integer fixed point.
- Pressure grows each pass, and history accumulates where occupancy persists.
- After pass 1 only nets in conflict are ripped and rerouted.
- Pass-1 order is ascending pin count, then bounding-box half-perimeter, then net id. The seed only permutes ties on restart.

**Termination and the legality invariant.**
- Routing stops on zero conflicts, a pass cap, a deterministic effort budget (node expansions) or an optional wall-clock limit.
- Stagnation triggers a pitch refinement, to k = 8 and then to k = 16, if the node cap allows. A channel that just fits a wire can be closed on one lattice and open on the next.
- A connection with no way past the fixed copper, which no further pass can change, moves on at once: to k = 8, to k = 16, and then to long necks on the coarsest lattice that leaves the fewest such connections. The best result stays.
- If conflicts remain at the stop, conflicting connections are ripped greedily until every counter under routed copper is zero.
- Final exact check: the pipeline runs `verifyBoard` on the result before writing. A router-introduced violation removes the offending connection, emits an `internal-legality` diagnostic, and the check repeats. Each round removes copper, so it terminates.
- The emitted SES therefore never contains a router-introduced violation. Incompleteness is reported as unrouted connections. The bench treats `internal-legality` as a failure.

**Memory.**
- Per lattice column: routable layers × (6 bytes × wire profiles + 7 bytes of shared search state) + 6 bytes × via profiles.
- Parity set: median 6 MB, 90th percentile 27 MB, 99th 90 MB.
- Largest: 303 MB (`Keyboard_PCB_Keyboard`, 9.47 M columns). Corney: 1.19 M columns, 38 MB.
- `maxLatticeNodes` counts columns × routable layers and defaults to 24 M. The largest parity board needs 18.9 M, so no parity board is coarsened by default. Above the cap P grows deterministically.

**Vias.** Through vias only, from the class's `use_via`.

**Copper planes.**
- A plane is an ideal conductor for its net on its layer (polygon minus windows) and is not an obstacle to other nets.
- An item is connected to its net's plane when its copper intersects the plane on that layer. A router via inside its plane is a connection, including on non-routable `power` layers.
- Against the baseline's initial unrouted count on 970 plane boards, this rule is exact on 782 (80.6%) and within 5% on 952.
- I tested four overlap-priority rules for planes of different nets on one layer; none improved the fit, so none is used.
- On 67 boards the rule claims more connections than the baseline does. That is the direction to watch (risk R3).

**Pre-existing wiring.**
- All input wires and vias are fixed regardless of `type`: obstacles to other nets, on-net copper for their own, never ripped, echoed in the SES.
- On Corney wired, 208 wire ends sit on a pad centre, 76 inside a pad off-centre, 124 on another wire's vertex, and none dangle.

**Edge, holes and rule areas.**
- `edgeClearance` applies to the enforced outline and to cutouts; `holeClearance` to holes.
- The DSN carries neither value. Both default to the net's class clearance.
- Of 994 parity boards with an enforced outline, 3 have a connected pad whose centre is nearer the edge than half-width + clearance, and none nearer than half-width. On-net nodes away from the centre or necked entries serve those.

**Minimal cleanup only.** Merge collinear segments; prune branches on no terminal-to-terminal path while preserving terminal plane-drop vias as valid endpoints. There is no fanout phase.

**Alternatives rejected.**

| Option | Why not for Phase 1 |
|---|---|
| Gridless shape-based search (free-space rooms) | Free space must be maintained dynamically under rip-up, a large robustness risk in a from-scratch build. It is also the publicly documented design family of the baseline; an independent design is the safer clean-room posture. Kept as the fallback for residual boards (risk R1). |
| Topological routing on a constrained Delaunay triangulation | Multi-layer vias and exact embedding against arbitrary pad shapes carry high delivery risk. |
| Coarse track or channel grid | Breaks on 15°-rotated footprints and off-grid pads, which Corney requires. |
| Non-uniform obstacle-induced grid | Does not extend cleanly to 45° moves and rotated pads. |
| A second lattice profile for necked routing | Straight necked entries cover every measured case; a neck profile doubles maps on affected boards. Reconsider only if the M1 census disagrees. |
| Pad-centre-only termination | Leaves 192 terminals unreachable. |
| Entry anchors from a per-shape list or a sampled grid inside the pad | The edge anchor already dominates every deeper anchor on its line. A list needs a rule per pad shape, and a grid can miss a narrow feasible band. |

### 3.5 Verifier

**Shape.** One internal function, `verifyBoard(board, wiring, rules)`. Two public wrappers feed it: `verifySes(dsn, ses)` takes router output, and `verifyDsn(dsn)` takes a DSN's own `(wiring …)`, including vias. The second is how PCBench's routed references and partially routed inputs are checked.

**Checks.**
1. **Connectivity.** Union-find per net over pads, wires, vias and planes. Two same-net items are connected when their copper intersects on a shared layer; an item joins its plane the same way. Unrouted connections is the sum over nets of (components that contain a pin or an input via − 1).
2. **Clearance and shorts.** Every different-net copper pair on a shared layer with gap below `required(a, b)`. A gap of zero or less is a short.
3. **Edge, hole and rule area.** Wires and vias against the enforced outline and cutouts, holes, and enforced rule areas, after the §3.2 normalisations.
4. **Router output structure.** Applied to router items only:
   - wire width equals the class width, except a segment with one end inside a same-net pad may be narrower, down to `minNeckWidth`;
   - the via padstack is the class's;
   - wires are on routable layers;
   - coordinates are integers in 100 nm units (the verifier knows nothing of the routing pitch);
   - every router wire end and via centre lies inside another same-net item's copper, except that a via may also just touch a plane of its net with its disc, as in check 1.

The last rule is stricter than check 1 on purpose: KiCad decides connectivity by end points.

**Evidence for the connectivity rule.**

| Comparison | Copper intersection | End-point rule (rejected) |
|---|---|---|
| Baseline initial unrouted count, 172 no-plane boards | 171 exact, 0 below | 158 exact, 3 below |
| KiCad's recorded unconnected count on 1,141 routed references | 1,024 equal; ours higher on 2 | 995 equal; ours higher on 32 |

**Pre-existing versus router-introduced.** Every item carries `origin: 'input' | 'router'`. A violation is router-introduced when at least one item has origin `router`. Input items never move, so the pre-existing set is identical before and after routing, and the verifier asserts this.

**Baseline calibration.** The baseline metadata records, per board, the initial unrouted count and the pre-existing violation count (non-zero on 108 boards, 81 in the parity set). M0 compares both against the verifier and ledgers every disagreement. The prototype's figures for plane boards included plane components without pads in the unrouted count. How the baseline counts a clearance violation is not observable, so agreement on violations is a target, not a gate.

**Alignment with KiCad 10 DRC.**

| Built-in check | KiCad 10 DRC item |
|---|---|
| Unrouted connections | `unconnected_items` |
| Clearance, short | `clearance`, `shorting_items`, `tracks_crossing` |
| Rule area | `items_not_allowed` |
| Hole | `hole_clearance` |
| Edge and cutouts | `copper_edge_clearance` |
| Width, via, anchoring | `track_width`, `via_diameter`, `annular_width`, `track_dangling`, `via_dangling` |

- Not expressible from a DSN: custom `.kicad_dru` rules, zone-fill checks, silk, mask, courtyard, and drill sizes of plated pads.
- Corney's 0.28 mm plated-hole rule is met through pad copper: its smallest annular ring is 0.2 mm, so a wire 0.2 mm from the pad is 0.4 mm from the hole.

**External check (M3).**
- KiCad 10 imports the SES into `unrouted.kicad_pcb` and runs DRC on the unrouted and the routed board.
- The gate: the routed board has zero `unconnected_items`, and no item of the table's types that is absent from the unrouted board's report, keyed by type, position and item description.
- Corney profile: `edgeClearance` 500 µm, `holeClearance` 280 µm.
- Corney wired has 216 pads whose copper edge is within 500 µm of a cutout. Those are pre-existing, appear in both reports, and need no special case: every routable pad centre is at least 904.7 µm from a cutout, 1,143 µm from the outline and 1,238 µm from a hole.
- This uses KiCad as a black-box application. It needs KiCad 10 and should live in ergogen-bench (decision O3).

### 3.6 Public API and Web Worker protocol

```ts
// "@ceoloide/ergogen-autorouter"
autoroute(dsn: string, options?: AutorouteOptions): Promise<AutorouteResult>
verifySes(dsn: string, ses: string, options?: RuleOptions): VerifyReport
verifyDsn(dsn: string, options?: RuleOptions): VerifyReport
parseDsn(dsn: string): { document?: DsnDocument; diagnostics: Diagnostic[] }
createWorkerClient(worker: Worker): AutorouterClient      // added with the worker in S12

interface NetClassRule {        // µm (M7)
  width?: number
  clearance?: number
  via?: { diameter: number; drill: number }   // a through via, padstack `Via[0-<n-1>]_<diameter>:<drill>_um`
}
interface RuleOptions {
  edgeClearance?: number        // µm; default: class clearance
  holeClearance?: number        // µm; default: class clearance
  minNeckWidth?: number         // µm; default: min(100, class width)
  allNetClasses?: NetClassRule  // M7: every class, and copper without a net
  netClasses?: Readonly<Record<string, NetClassRule>>   // M7: by DSN class name; wins field by field
  minimums?: { width?: number; clearance?: number; viaDiameter?: number; viaDrill?: number }   // M7: floors
  creepageRules?: readonly CreepageRule[]     // M8 (0.1.0): surface distances between groups of nets
  diffPairs?: readonly DiffPairRule[]         // M8: nets routed as coupled pairs
  lengthRules?: readonly LengthRule[]         // M8: length bounds, met by meanders where there is room
  matchGroups?: readonly MatchGroupRule[]     // M8: equal lengths, met by meanders where there is room
  allowStackedVias?: boolean                  // M8: vias with disjoint spans at one point; default true
}
interface CreepageRule   { netsA: readonly string[]; netsB: readonly string[]; clearanceUm: number; outerLayersOnly?: boolean }   // default: F and B only
interface DiffPairRule   { name?: string; positive: string; negative: string; gapUm: number; widthUm?: number; maxUncoupledLengthUm?: number; maxSkewUm?: number }
interface LengthRule     { net: string; minUm?: number; maxUm?: number; fromPin?: { ref: string; pin: string }; toPin?: { ref: string; pin: string } }
interface MatchGroupRule { name: string; nets: readonly string[]; toleranceUm: number; targetUm?: number }   // default target: the longest net
interface AutorouteOptions extends RuleOptions {
  seed?: number                 // default 1
  maxPasses?: number            // deterministic stop
  effortLimit?: number          // deterministic stop (node expansions)
  timeLimitMs?: number          // non-deterministic stop; flagged in the result
  maxLatticeNodes?: number      // default 24e6
  layerDirections?: Readonly<Record<string, 'horizontal' | 'vertical'>>   // M7: preferred axis per layer name; cost only
  signal?: AbortSignal
  onProgress?: (p: RouteProgress) => void
}
interface AutorouteResult {
  ses: string
  status: 'complete' | 'partial'
  stoppedBy: 'converged' | 'passes' | 'effort' | 'time'
  report: VerifyReport          // unrouted, nets[], routerIntroduced[], preExisting[], constraints[]
  diagnostics: Diagnostic[]
  stats: { passes: number; expansions: number; pitchNm: number }
  timings?: RoutePhaseTimings   // T31a: wall-clock ms per phase; measurements, not deterministic
  board?: BoardMetrics          // T31a: a summary of the board; deterministic
}
interface RoutePhaseTimings {   // T31a: milliseconds; observational, the routing never reads it
  readonly parse: number; readonly lattice: number; readonly padAccess: number; readonly negotiate: number
  readonly cleanup: number; readonly verify: number; readonly total: number
}
interface BoardMetrics {        // T31a: observational
  readonly nets: number; readonly routableNets: number; readonly layers: number; readonly routableLayers: number
  readonly widthUm: number; readonly heightUm: number   // of the outline, else of the pad copper
}
interface ConstraintIssue {     // M8: a length or skew that misses its target; never a violation
  kind: ConstraintKind          // 'length-min' | 'length-max' | 'length-match' | 'diff-pair-skew' | 'diff-pair-uncoupled'
  nets: readonly number[]
  actualUm: number
  targetUm: number
  toleranceUm?: number          // length-match
  group?: string                // the match group, or the named pair
}
```

- **One rule set.** The router and both verify functions take the same `RuleOptions`. The M7 fields rewrite the `Board` once, in `loadBoard(dsn, options)`, so every reader of class rules sees them; with none of them set the `Board` is the same object and every Phase 1 result is byte-identical. `minimums.width` also floors `minNeckWidth` in `resolveRules`.
- **Advanced rules (M8, 0.1.0).** All five fields are optional and additive: with none of them set every result is byte-identical to 0.0.1, and every 0.0.1 caller compiles unchanged. They name nets and pins of the DSN; one that the board does not have is a `RangeError`. The advanced rules are typed options only; no DSN grammar carries them (see `docs/ROADMAP.md`). Creepage and the diff-pair gap are geometric: a breach is a `'creepage'` or `'diff-pair-gap'` violation, which the router never introduces. Lengths and skews are targets: `RouteSession.wiring()` runs `tuneLengths` after `cleanupWiring`, which adds 45° lobes where there is legal room, and what it cannot meet is a `length-unmet` or `skew-unmet` warning plus an entry of `VerifyReport.constraints`. The drop loop of `autoroute` reacts to `routerIntroduced` only, never to `constraints`; `session.drop()` maps a lengthened wire back to its connection, and the next `wiring()` tunes the rest again. `status` depends on `unrouted` only. `mergeRuleOptions` replaces each list of advanced rules as a whole.
- **Layer directions.** `layerDirections` adds an integer surcharge to the base cost of a lattice move across the preferred axis. It never changes legality, the verifier ignores it, and without it the search is unchanged.
- **Determinism.** Whenever `stoppedBy` is not `time`, `ses`, `status`, `stats`, `report`, `diagnostics` and `board` are a pure function of (DSN text, options, library version). `timings` is the exception: it holds wall-clock measurements, which differ from run to run, so it is never part of a determinism comparison. Progress cadence and yielding never affect results.
- **Cancellation.** The loop yields on a time slice and checks `signal` at each yield. Abort rejects with a `DOMException` named `AbortError`.
- **Errors.** `DsnParseError` and `UnsupportedBoardError` carry diagnostics.

Worker protocol, version 1, plain structured-clone messages:

```ts
type Request  = { v: 1; type: 'route';  id: string; dsn: string; options?: SerializableOptions }
              | { v: 1; type: 'cancel'; id: string }
type Response = { v: 1; type: 'progress'; id: string; progress: RouteProgress }
              | { v: 1; type: 'result';   id: string; result: AutorouteResult }
              | { v: 1; type: 'error';    id: string; error: { name: string; message: string; diagnostics?: Diagnostic[] } }
```

One job runs at a time; a second `route` while busy returns a `BusyError`. S12 adds a `./worker` export for `new Worker(new URL(…), { type: 'module' })`.

KiCad entry (M7), `@ceoloide/ergogen-autorouter/kicad`; the runtime names of `"."` are unchanged:

```ts
interface KicadConvertOptions { readonly project?: string }
parseKicadPro(proText: string): { project?: KicadPro; diagnostics: Diagnostic[] }
kicadProToRuleOptions(proText: string): { options?: RuleOptions; diagnostics: Diagnostic[] }
kicadPcbToDsn(pcbText: string, options?: KicadConvertOptions): string // throws KicadPcbError
convertKicadPcb(pcbText: string, options?: KicadConvertOptions): { dsn?: string; diagnostics: Diagnostic[] }      // dsn absent iff an error
applySesToKicadPcb(pcbText: string, sesText: string, options?: RuleOptions, kicadOptions?: KicadConvertOptions): string
kicadDruToRuleOptions(druText: string): { options?: RuleOptions; outcomes: DruOutcome[]; diagnostics: Diagnostic[] }
mergeRuleOptions(...layers: readonly (RuleOptions | undefined)[]): RuleOptions     // later layer wins, leaf by leaf
const KICAD_DEFAULT_RULES: RuleOptions      // { edgeClearance: 500, holeClearance: 250 }: KiCad 10 without a project
class KicadPcbError extends Error { readonly diagnostics: readonly Diagnostic[] }
interface DruOutcome { rule: string; constraint: string; outcome: 'applied' | 'partial' | 'not-enforced' | 'input-only' | 'ignored'; approximated: boolean }
```

```
pcbText ─parseKicadPcb→ KicadPcb ─exportKicadPcb→ DsnDocument ─writeDsn→ dsnText ─autoroute(rules)→ sesText
pcbText + sesText + rules ─applySesToKicadPcb→ pcbText[0..k) + new tracks + pcbText[k..)
rules = mergeRuleOptions(KICAD_DEFAULT_RULES, project?.boardRules, kicadDruToRuleOptions(druText).options, caller's rules)
```

- **Versions.** `(version …)` from `20240108` (KiCad 8) to `20260206` (KiCad 10) is read; older is `kicad-version-unsupported`, below `20260206` adds one `kicad-legacy-version` warning, newer one `kicad-version-untested` warning. Both net dialects are read, by code through a net table and by name. KiCad 10.0.9 is the only verified consumer.
- **Projects.** The CLI reads `--pro` or a sibling `.kicad_pro`. The library accepts project text on export and import. Exact assignments and wildcard patterns select classes in priority order. Composite names join the classes with commas. Each field falls back to `Default`, then the built-in value. Board clearances and minimums travel separately as `project.boardRules`. Project lengths are rounded to 100 nm and zero means unset. Minimum via annular width produces a `pro-not-enforced` warning.
- **Export.** Without a project, the DSN has one class `kicad_default` with KiCad's defaults (200 / 200 µm, `smd_smd` 50 µm, via 0.6 / 0.3 mm). Edge.Cuts loops nest into boundary rings and `signal` keepout cutouts; no Edge.Cuts gives no boundary and a `kicad-outline-missing` warning. Unplated holes keep their drill size, since `KICAD_DEFAULT_RULES.holeClearance` supplies KiCad's enlargement. An unplated pad with copper beyond its hole is a net-less pin, and its drill an unplated hole of the drill's size through every layer, as KiCad 10 drills it. A connected group of tracks and vias that touches pads of exactly one net takes that net, as KiCad 10 does on load, with one `kicad-track-net-from-pad` warning (decision D12 of the M7 plan). Net zones are planes, rule areas keepouts or via keepouts, up to 4 copper layers. Every other construct is an error diagnostic, never dropped.
- **Import.** Append-only: the output is the input with one block of `(segment …)` and `(via …)` inserted before the root's closing parenthesis, in the file's net dialect, without `uuid`. The SES's protected items must equal the board's wiring as multisets of two-point segments and vias, else `ses-not-for-board`. Zones are not refilled.
- **Design rules.** `.kicad_dru` rules lower globally through one table, largest `min` per target: `clearance` → `minimums.clearance`, `track_width` → `minimums.width`, `via_diameter` → `minimums.viaDiameter`, `hole_size` of vias → `minimums.viaDrill`, `edge_clearance` → `edgeClearance`, `hole_clearance` of unplated holes → `holeClearance`. Every constraint gets an outcome; `partial` and `not-enforced` each add a `dru-not-enforced` warning.
- **Not enforced.** Clearance to the hole of a plated pad: the model holds no pad drill (§3.5). KiCad DRC checks it. The drill of an unplated pad, with copper or not, is a hole, so `holeClearance` holds for it.

### 3.7 PCBench classification

**Rule, from `catalog.json` and the DSN header only:** a board is deferred if and only if its catalog tier is `S` or its DSN declares more than 4 layers.

| Set | Boards | Composition |
|---|---|---|
| Deferred | 76 | All 75 Tier S, plus `front-end-modules_LimeSDR_Sony` (Tier D, 6 layers) |
| In scope | 1,066 | A 598, B 300, C 120, D 48 |
| **Parity set** (in scope and baseline-clean) | **996** | A 598, B 281, C 87, D 30 |
| Beat list (in scope, baseline fails) | 70 | B 19, C 33, D 18; tracked, not gating |
| Canary (Tier T tag) | 112 | A 41, B 58, C 13; 86 are in the parity set (A 41, B 39, C 6) |
| Deferred parity target | 32 | 31 Tier S plus the 6-layer board |

Parity set by feature, which drives milestone order:

| | Tier A | B | C | D | Total |
|---|---|---|---|---|---|
| 2-layer, no plane | 117 | 41 | 6 | 0 | 164 |
| 2-layer with planes | 465 | 204 | 63 | 21 | 753 |
| 4-layer (all have planes) | 16 | 36 | 18 | 9 | 79 |

The 117 Tier A two-layer no-plane boards include 9 with two or more wire profiles, 3 with two or more via profiles and 1 with a `jumper` layer; none needs a necked entry. Tier A as a whole has 106 boards with two or more wire profiles.

No board is deferred for diff pairs, length matching, creepage or blind/buried vias, because no DSN contains them.

Per-board time budget is the catalog's `timeout_budget` for its tier (A 10 min, B 25, C 45, D 90), the budget the baseline is held to. The manifest pins each board's DSN hash.

### 3.8 Invariants

1. Input copper is immutable; the SES echoes every pre-existing wire and via, and the count is asserted.
2. An emitted SES never contains a router-introduced violation.
3. Same DSN, options and version give a byte-identical SES for deterministic stops.
4. Core has no Node built-ins, no I/O, no global state, and no `Math.random`, `Date` or engine trig.
5. All stored coordinates are integers in 100 nm units, under 2²⁵. Orientation, dot and squared-length primitives are exact; distance comparisons use float64 with a stated tolerance; the guard band covers snapping.
6. The verifier consumes only `Board`, wiring and `RuleOptions`.
7. Unsupported constructs and every input normalisation are diagnosed, never silent.
8. Router and verifier read layer roles, keepout kinds and normalisations from `Board`; neither re-derives them.
9. Router and verifier measure every gap with the one skeleton-and-radius kernel of §3.3.

### 3.9 Open decisions for the operator (none block)

| # | Decision | Recommendation |
|---|---|---|
| O1 | Corney goal wording | "All 98 / 74 routable nets connected"; fix `nets` in ergogen-bench metadata |
| O2 | Plane semantics | Accept the ideal-conductor model for Phase 1. Pour fragmentation by crossing traces is not detected, by us or by the baseline. Corney has no planes. |
| O3 | Home of the KiCad 10 external check | ergogen-bench; needs KiCad 10 |
| O4 | Commit `bench/pcbench-manifest.json` | Yes; it is metadata and stops the parity set drifting |
| O5 | In-repo regression fixtures | Hand-written DSNs only at first. Of the parity boards, MIT (94), Apache-2.0 (24) and BSD (5) are candidates. Never vendor the 117 copyleft or the 720 unlicensed or unasserted boards. |
| O6 | Roadmap order | Corney directly after the first Tier A subset, ahead of Tiers B to D |
| O7 | Edge and hole clearance | Library default is the class clearance. Corney's 500 / 280 µm belong in ergogen-bench's `board.json`; until then the bench takes flags. PCBench uses the defaults; any change is global, never per board. |
| O8 | `reference.ses` | Regenerate under the current rules or label it "dialect sample" |
| O9 | Edge-anchored entries: when a pad's centre is blocked, a necked wire may end just inside the pad's edge | Accept. Four terminals on `retroreflectors_CONGFLOCK` (Tier B) need it, and with it the Tier B gate stays at 281. It does not trigger on Corney. The alternative is to ledger that board (gate 280). |
| O10 | The four input normalisations (§3.2) | Accept. They are forced by baseline-clean boards and do not trigger on Corney. Where one triggers, KiCad's own DRC would still flag the input. |
| O11 | The 7 secondary ergogen-bench boards | Report at M3, do not gate. They exercise input vias and one plane. |

## 4. Risks, blast radius, verification

| # | Risk | Mitigation and gate |
|---|---|---|
| R1 | The lattice misses exact-fit channels a gridless router finds, costing parity on dense Tier C/D boards | Pitch refinement to k = 8 and k = 16. **Gate at M5:** if Tier B parity is under 95% after tuning, stop and re-plan the core before Tiers C and D. |
| R2 | The baseline's violation counting is not observable | The access census is an M1 gate, so rule mismatches surface before routing work. A board that stays infeasible goes to a ledger that needs operator approval; none is expected. |
| R3 | The verifier reports fewer unrouted connections than the baseline on 89 of 970 plane boards | M0 records each board in the ledger and caps the share at 9.2%. A board we call complete while a pin is truly isolated is the failure to avoid. |
| R4 | Browser memory and time on large boards | Node cap with deterministic coarsening; windowed search. Corney (38 MB) is the browser target; large PCBench boards run in Node. |
| R5 | KiCad rejects or misreads our SES | The writer copies the reference dialect; router ends are anchored inside copper; the external check imports every Corney result. |
| R6 | Cross-engine float drift | Only exactly-rounded operations; a purity test bans the rest. |
| R7 | `noUncheckedIndexedAccess` noise in hot loops | Confine typed-array kernels to `router/` and `geom/` behind one accessor idiom; no suppressions. |
| R8 | Clean-room contamination by tooling | The bench takes `PCBENCH_DIR` pointing at the fixtures directory and never walks upward. Since M7 it opens `.kicad_pcb` and `.kicad_dru` corpus files as black-box inputs; fixtures in this repository stay hand-written. |
| R9 | Fixture licensing | See O5. |
| R10 | The census numbers come from a prototype outside the repo, and most predate the skeleton form of the legality rule | The in-repo census (S09) is the authority; M1 states the expected values so a disagreement is visible. The skeleton form only adds legal nodes, so access cannot get worse. |
| R11 | Access is necessary, not sufficient: `retroreflectors_CONGFLOCK` has entries for all four pads but has not been routed end to end | M5 measures it. If it stays unrouted it goes to the R2 ledger. |

**Blast radius.** The repo is greenfield with no consumers. The only public contract is the API in §3.6, frozen at M6.

**Verification commands.** Existing gates: `pnpm typecheck`, `pnpm test`, `pnpm build`. Added by S08 and S09:
- `pnpm bench parse --pcbench-dir "$PCBENCH_DIR" --ergogen-bench-dir "$ERGOGEN_BENCH_DIR"`
- `pnpm bench calibrate --pcbench-dir "$PCBENCH_DIR" --baseline "$PCBENCH_BASELINE_JSON"`
- `pnpm bench access --set parity --pcbench-dir "$PCBENCH_DIR"` exits non-zero if a terminal outside the ledger has no access.
- `pnpm bench route --set <name> --pcbench-dir "$PCBENCH_DIR"` exits non-zero if a board in the set is not clean within its tier budget.
- `pnpm bench route --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --board corney-island-wired --edge-clearance 500 --hole-clearance 280` (and `-wireless`).

## 5. Execution plan

### Milestones and exit criteria

Corney sits at M3, ahead of Tiers B to D. It needs a strict subset of features (2 layers, no planes, one class), it is the product goal, and it is the only required corpus with pre-existing wiring. The Phase 1 gate at M6 still requires both, so KiCad I/O stays strictly after parity plus Corney.

| M | Scope | Exit criteria |
|---|---|---|
| M0 | Core boundary, DSN/SES I/O, geometry, board model, verifier, bench | See the list below. |
| M1 | Lattice, profiles, access, sequential A* | Access census on the 996 parity boards: every terminal has access; the ledger is expected to be empty. Every synthetic fixture routes clean. On the 117 Tier A two-layer no-plane boards: zero router-introduced violations and no `internal-legality` diagnostic on any output; byte-identical SES across two runs; at least 60% fully clean. |
| M2 | Negotiated congestion, cleanup, worker adapter | 117 of 117 clean within budget. The same result through the worker protocol. The 47 Tier B and C no-plane boards are measured, not gated. |
| M3 | Pre-existing wiring, **Corney Island** | Both boards under the 500 / 280 µm profile: 0 unrouted (98 and 74 nets), 0 router-introduced, 204 / 211 wires echoed unchanged, deterministic, under 10 minutes each in Node, same result via the worker. External KiCad 10 gate of §3.5 passes (conditional on O3). Secondary boards reported. |
| M4 | Planes, more than two routable layers | Tier A 598 of 598. Canary B and C reported, not gated. |
| M5 | Tier B | 281 of 281 Tier B parity boards clean, less any ledgered with operator approval (none expected). R1 gate evaluated here. |
| M6 | Tiers C and D, **Phase 1 gate** | 87 of 87 and 30 of 30, so the whole parity set; canary 86 of 86 follows. Corney re-verified. API frozen. |
| M7 | KiCad 10 I/O | Re-planned at entry as T26a–T26k. Round-trip of both Corney boards, as committed and as saved by KiCad 10, through our own export and import passes KiCad 10.0.9 DRC with 0 unconnected, 0 new violations and every pre-existing track unchanged; `bench kicad-export` 9 of 9 in both variants; Phase 1 unchanged. Met. |
| M8 | Deferred features | Re-plan at entry. More than 4 layers, then Tier S, then diff pairs, length matching, creepage, blind/buried vias. |

**M0 exit criteria.**
- All 1,151 unrouted DSNs and all 1,142 `reference-routed.dsn` build a `Board` with zero error diagnostics, and every pin reference resolves.
- The SES echo of unrouted Corney carries exactly 204 / 211 protected wires.
- Initial unrouted count against the baseline:
  - equal on at least 99% of the 172 no-plane boards, and never below (prototype: 171, 0 below);
  - equal on at least 80% of the 970 plane boards and within 5% on at least 97% (prototype: 80.6%, 98.1%);
  - below the baseline on at most 9.2% of plane boards, each ledgered (prototype: 67 boards).
- `verifyDsn` on the routed references: unrouted count equals the catalog's KiCad `unconnected_count` on at least 89% and exceeds it on at most 1% (prototype: 1,024 of 1,141; 2 boards).
- Pre-existing zero or non-zero agreement with the baseline is reported and every mismatch ledgered.

### PR slices

Each slice must pass `pnpm typecheck && pnpm test && pnpm build`, use no `any`, skip no tests, add no runtime dependency, and read no GPL source. Those lines are not repeated below.

**S01 core-boundary** — Depends on: none
- Goal: make "no Node in core", "deterministic core" and "browser-safe build" compile-time and build-time facts.
- Files: `tsconfig.core.json` (new; `types: []`, `include: ["src/**/*.ts"]`, `exclude: ["src/cli/**"]`), `scripts/check-dist.mjs` (new), `package.json` (typecheck runs core and base projects; build runs `tsc` then the check), `test/purity.test.ts`, `.gitignore`.
- Invariants: a `node:` import, a Node global, `Math.random`, `Date` or engine trig in `src/` outside `src/cli/` fails typecheck or the purity test. A non-relative import in `dist/` outside `dist/cli/` fails the build. The core project compiles no file under `test/` and not `vitest.config.ts`.
- Out of scope: any product code; `bin`; a `./worker` export; a bundler.
- Verify: the three gates; each check demonstrated failing on a temporary violation.

**S02 dsn-parser** — Depends on: S01
- Goal: lexer and typed `DsnDocument` for the dialect in §3.2, with diagnostics.
- Files: `src/dsn/*`, `test/dsn/*.test.ts`, `test/fixtures/*.dsn`.
- Invariants: every quirk in the §3.2 table has a named unit test, including a quoted pin name, a quoted ref, and an image circle with and without a centre. `PN` has four: a value with a nested `)`, a value with an unescaped `"`, a `place` with no `PN`, and a `(PN` line not ending in `))` (error). Numbers never pass through float. Unknown keywords warn with their path.
- Out of scope: world-space geometry; SES.
- Verify: unit tests. The corpus check arrives with S08.

**S03 geometry-kernel** — Depends on: S01
- Goal: units, skeleton-and-radius shapes, exact primitives, shape-to-shape gap with stated tolerance, the §3.2 transform, deterministic trig, bucket-grid index.
- Files: `src/geom/*`, `test/geom/*.test.ts`.
- Invariants: primitives exact below 2²⁵; gap equals dist(S₁, S₂) − r₁ − r₂ for every shape pair; golden tests for front and back placement at 0°, 90° and 15°, with pin rotation and an offset shape; trig output fixed by golden values.
- Out of scope: rasterisation; routing.
- Verify: unit and property tests against brute force.

**S04 board-model** — Depends on: S02, S03
- Goal: `DsnDocument` to immutable `Board`: pads, nets, classes, clearance lookup, layer roles, outline and cutouts, rule areas, holes, planes with windows, input wires and vias, and the four normalisations.
- Files: `src/model/*`, `test/model/*.test.ts`.
- Invariants: pin resolution by placed ref and image pin; back-side layer mirroring; one table for unsupported constructs; one fixture per normalisation and per layer role, each asserting its diagnostic.
- Out of scope: connectivity; DRC.
- Verify: unit tests on synthetic fixtures covering each shape, rotation, side and keepout kind.

**S05 ses-io** — Depends on: S04
- Goal: `writeSes` and `parseSes` in the reference dialect.
- Files: `src/ses/*`, `test/ses/*.test.ts`.
- Invariants: write then parse is lossless; input wires and vias echoed at their own width as `(type protect)`, rounded to 0.1 µm; only used via padstacks appear in `library_out`.
- Out of scope: routing.
- Verify: round-trip tests; a fixture with wiring echoes the exact count.

**S06 verify-connectivity** — Depends on: S04, S05
- Goal: `verifyBoard` core with net components and the unrouted count; public `verifyDsn`.
- Files: `src/verify/connectivity.ts`, `src/verify/report.ts`, `src/index.ts`, tests.
- Invariants: same-net copper intersection on a shared layer; planes joined the same way; components counted over pins.
- Out of scope: clearance.
- Verify: unit tests for pad on pad, a wire through a pad with no vertex inside, a via into a plane, and a window. Calibration numbers come from S08.

**S07 verify-clearance** — Depends on: S06
- Goal: clearance, short, edge, hole, rule-area and router-structure checks with `origin`; public `verifySes`; `RuleOptions`.
- Files: `src/verify/clearance.ts`, `src/verify/verify.ts`, `src/index.ts`, tests.
- Invariants: router-introduced means at least one router item; the pre-existing set is identical before and after routing; structure checks ignore input items; a necked pad-entry segment passes whether it starts at the pad centre or just inside the pad's edge, and a narrow segment elsewhere fails; router coordinates are checked as integer units, never against a pitch.
- Out of scope: zone fill.
- Verify: unit tests with hand-computed gaps at, above and below each threshold; a fixture with 250 µm input wires in a 200 µm class reports no structure violation.

**S08 cli-bench** — Depends on: S07
- Goal: Node CLI with `route`, `verify`, and `bench parse | calibrate | manifest | route`; `bin` in `package.json`.
- Files: `src/cli/*`, `bench/pcbench-manifest.json`, `package.json` (scripts, `bin`).
- Invariants: one child process per board with the tier timeout; tiers from `catalog.json` only; fixture directories by flag or environment; the bench opens only `.dsn` and `.json` files.
- Out of scope: any agent or quota orchestration.
- Verify: M0 exit criteria via `bench parse` and `bench calibrate`.

**S09 routing-lattice** — Depends on: S07, S08
- Goal: pitch rule and lattice origin, wire and via profiles, three-value static owner maps for wires and vias by the skeleton ρ rule, on-net nodes, entry segments with neck-down from centre and edge anchors, node cap, and `bench access`.
- Files: `src/router/lattice.ts`, `profiles.ts`, `static-maps.ts`, `access.ts`, `src/cli/*` (access command), tests.
- Invariants:
  - any path over legal nodes and valid entry segments passes `verifyBoard` (property test, including a pitch coarser than width + clearance);
  - tightness: two finest-class wires on parallel rows k nodes apart are both legal, and k − 1 apart are not;
  - a via node inside only its own net's keep-away is passable by that net;
  - a pad whose centre is blocked by foreign copper gets an edge-anchored entry, and a pad with a centre-anchored entry gets no edge anchor;
  - classes with one wire profile and different vias get separate via maps;
  - the node cap coarsens deterministically.
- Out of scope: search; occupancy.
- Verify: property tests on random synthetic boards; access census via `bench access --set a-2l-noplane` (and 1–4 routable layer static-map unit tests, skipping non-routable `power` layers from S04). Full 996-board `bench access --set parity` (including pad-in-plane and necked-to-plane termination) is gated at S14.

**S10 sequential-router** — Depends on: S09
- Goal: A* with vias, tree growth, occupancy stamping used as hard blocks, the final exact check, and public `autoroute` with progress, abort and deterministic budgets.
- Files: `src/router/search.ts`, `occupancy.ts`, `route.ts`, `clock.ts`, `prng.ts`, `src/index.ts`, pipeline tests.
- Invariants: §3.8 items 2, 3 and 4; the active net is never in the maps; a stamped wire blocks exactly the nodes the legality rule gives for its centre line; abort rejects with `AbortError`.
- Out of scope: rip-up; planes; input wiring as on-net copper.
- Verify: remaining M1 criteria via `bench route --set a-2l-noplane`.

**S11 negotiation** — Depends on: S10
- Goal: PathFinder costs and history, entry-segment counters, conflict-only rerouting, stagnation handling, greedy conflict removal, minimal cleanup.
- Files: `src/router/negotiate.ts`, `net-order.ts`, `cleanup.ts`, tests.
- Invariants: stamp then unstamp restores every counter; output never contains conflicts; cleanup preserves connectivity; no `internal-legality` diagnostic on any fixture.
- Out of scope: any length or via optimisation.
- Verify: M2 routing exit (117 of 117).

**S12 worker-adapter** — Depends on: S10
- Goal: protocol v1, worker entry, `createWorkerClient`, and the `./worker` export.
- Files: `src/worker/*`, `package.json` exports, tests driving the handler through a fake message port.
- Invariants: handler logic is separate from the global binding; cancel maps to abort; results equal the direct call.
- Out of scope: UI code; SharedArrayBuffer.
- Verify: protocol tests; `check-dist` covers the new entry.

**S13 corney-island** — Depends on: S11, S12
- Goal: input wires and vias as fixed on-net copper; edge and hole options through the CLI; Corney gate.
- Files: `src/router/*`, fixtures with wiring and input vias, CLI flags.
- Invariants: §3.8 item 1; all input wiring fixed regardless of `type`; a wire may end inside an input wire's copper.
- Out of scope: planes; non-routable layers.
- Verify: M3 exit via `bench route --board corney-island-wired` and `-wireless` with the Corney profile; secondary boards reported.

**S14 planes-multilayer** — Depends on: S13
- Goal: plane on-net nodes, terminal plane-drop via moves (including 1-routable-layer non-routable `power` planes and classes with `wire_width > via_diam`), search orientation toward plane components, plane-drop preservation in cleanup, three and four routable layers, and pad-in-plane / necked-to-plane access.
- Files: `src/router/planes.ts`, `src/router/static-maps.ts`, `src/router/access.ts`, `src/router/search.ts`, `src/router/cleanup.ts`, fixtures (including a 1-routable-layer power-plane via fixture).
- Invariants: planes never block other nets; no wires on a `power` layer that carries a plane; terminal plane-drop vias connect without requiring destination-layer wire legality; cleanup preserves plane-drop vias; a necked entry may end in its own plane.
- Out of scope: plane fill; more than 4 layers.
- Verify: full 996-board access gate (`bench access --set parity`) + M4 exit via `bench route --set tier-a`.

**S15 tier-b-parity** — Depends on: S14
- Goal: close Tier B. Expected work: cost tuning, pitch refinement, window policy.
- Files: `src/router/*`.
- Invariants: no board-specific special cases; every change keeps Tier A and Corney green.
- Out of scope: a new router core (that is the R1 re-plan).
- Verify: M5 exit via `bench route --set tier-b`; R1 gate reported.

**S16 tier-cd-parity** — Depends on: S15
- Goal: close Tiers C and D; freeze the API.
- Files: `src/router/*`, `README.md`.
- Invariants: as S15.
- Out of scope: Tier S; more than 4 layers.
- Verify: M6 exit via `bench route --set parity` plus both Corney boards.

**S17 kicad10-io** — Depends on: S16 — re-planned at entry against the public KiCad 10 format specification as T26a–T26k; done (§3.6).

**S18 deferred-features** — Depends on: S17 — re-plan at entry.

## 6. Operator Resolution Notes (2026-12-16)
- **Round 3 Review (`P3-1`, `P3-2`, `P3-3`):** All three findings are incorporated above: S09 gates access on `--set a-2l-noplane` (supporting 1–4 routable layers from S04) while S14 gates the full 996-board `--set parity` access census; §3.4 Search adds the terminal plane-drop via move, search orientation toward plane components, and cleanup preservation in S14; §3.1 dependency arrow corrected.
- **Open Decisions `O1`–`O11`:** All recommendations accepted (`routable_nets: 98/74` for Corney, ideal-conductor planes for Phase 1, KiCad 10.0.9 external DRC script in `ergogen-bench`, `bench/pcbench-manifest.json` committed, MIT/synthetic fixtures only, Corney at M3, Corney 500/280 µm profile in `ergogen-bench` `board.json`, edge-anchored entries enabled for 281/281 Tier B parity, four input normalisations accepted, secondary ergogen-bench boards reported at M3).

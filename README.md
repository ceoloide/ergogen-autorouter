# ergogen-autorouter

A PCB autorouter for [Ergogen UI](https://github.com/ceoloide/ergogen-gui), written in TypeScript. It reads a Specctra DSN file from KiCad and returns a Specctra SES file. It checks the routing for clearance violations and reports any missing connections. It also reads a KiCad 10 `.kicad_pcb` and its `.kicad_dru` design rules directly, and writes the routed tracks back into the board file.

- Pure TypeScript with no runtime dependencies, no native code and no WebAssembly. The library runs in a browser Web Worker as well as in Node.
- Wires and vias that are already in the DSN, in `(wiring …)`, stay as they are and count as connections. Ergogen's reversible keyboard footprints rely on this.
- Made and tested for boards with up to 4 routable layers, through vias, power planes, keep-outs and several net classes. Boards with more layers, blind and buried vias, creepage distances, differential pairs and length matching are supported as well (see [Advanced rules](#advanced-rules)).

## Status

All milestones M0–M10 are shipped. Against the benchmark corpora ([`docs/PERF_COMPARISON.md`](docs/PERF_COMPARISON.md) has the method, hardware and caveats):

- PCBench: 996 of 996 boards route with no unrouted connection and no violation. The median is 1.39 s per board against 13.01 s for Freerouting 2.6.0.
- `ergogen-bench`: 100 of 100 gated boards are clean, Corney Island Wired and Corney Island Wireless among them. The 7 secondary footprint-demo boards are reported, not gated; 5 of them are clean and 2 hit the 600 s budget on both routers.

## Install

The package is public as `@ceoloide/ergogen-autorouter`, version 0.1.0. Pick one of:

```sh
# From npm
pnpm add @ceoloide/ergogen-autorouter

# From a GitHub Release tarball (https://github.com/ceoloide/ergogen-autorouter/releases)
pnpm add ./ceoloide-ergogen-autorouter-0.1.0.tgz

# From source
pnpm install && pnpm build
```

The package ships `dist/`, this README and the license only. It is ESM, has no runtime dependencies and needs no credentials or registry token. It has three entry points: `@ceoloide/ergogen-autorouter`, `@ceoloide/ergogen-autorouter/worker` and `@ceoloide/ergogen-autorouter/kicad`. `package.json` carries `exports` for modern resolution and `typesVersions` so that TypeScript with `"moduleResolution": "node"` also finds the types of the `worker` and `kicad` subpaths.

## API

```ts
import { autoroute } from '@ceoloide/ergogen-autorouter';

const result = await autoroute(dsnText, { edgeClearance: 500, holeClearance: 280 });
if (result.status === 'complete') download(result.ses);
console.log(result.report.unrouted, result.stats.passes);
```

| Export | What it does |
| --- | --- |
| `autoroute(dsn, options?)` | Routes the board and resolves to an `AutorouteResult`. The SES never has a violation that the router introduced: a connection that would have one is left out, so the result is `partial` instead. |
| `verifySes(dsn, ses, options?)` | Checks an SES against the DSN it was made from and returns a `VerifyReport`. If the SES does not keep the wiring of the DSN unchanged, that is an `input-changed` violation. |
| `verifyDsn(dsn, options?)` | Checks the DSN as it is, with its own wiring, and returns a `VerifyReport`. |
| `parseDsn(dsn)` | Parses a DSN without throwing. Returns `{ document?, diagnostics }`; `document` is missing if and only if there is an error diagnostic. |
| `createWorkerClient(worker)` | The main-thread side of the worker. See [Web Worker](#web-worker). |
| `DsnParseError` | Thrown, or rejected with, for a DSN or an SES that cannot be read. Carries `diagnostics`. |
| `UnsupportedBoardError` | For a board that the library cannot model, such as one in a unit other than µm or with a pad shape that is neither an oval nor an area. Carries `diagnostics`. |
| `BusyError` | From a worker client that is already routing another board. |
| `VERSION` | The version of the library. |

The types `AutorouteOptions`, `AutorouteResult`, `RoutePhaseTimings`, `BoardMetrics`, `RuleOptions`, `NetClassRule`, `CreepageRule`, `DiffPairRule`, `LengthRule`, `MatchGroupRule`, `RouteProgress`, `VerifyReport`, `Violation`, `ConstraintIssue`, `ConstraintKind`, `NetConnectivity`, `Diagnostic`, `DsnDocument`, `AutorouterClient`, `SerializableOptions`, `Request` and `Response` are exported too. `test/api-surface.test.ts` holds this surface fixed.

### Options

`verifySes`, `verifyDsn` and `autoroute` take the same rules, so the router keeps exactly the rules that the check applies. Lengths are in µm.

| Option | Default | Meaning |
| --- | --- | --- |
| `edgeClearance` | The clearance of the net's class | From copper to the board outline and to cutouts. |
| `holeClearance` | The clearance of the net's class | From copper to unplated holes. |
| `minNeckWidth` | 100 µm, or the wire width of the net's class if that is less | The narrowest wire that may leave a pad. |
| `allNetClasses` | None: the DSN's rules | A `NetClassRule` for every class, and for copper without a net. |
| `netClasses` | None: the DSN's rules | A `NetClassRule` per class, by the DSN's class name. It wins over `allNetClasses` field by field. An unknown class name is a `rule-class-unknown` warning. |
| `minimums` | None | Floors `{ width?, clearance?, viaDiameter?, viaDrill? }` under the rules of every class, from the DSN or from the two options above. `width` also floors `minNeckWidth`. Each raised value is a `rule-raised-to-minimum` warning. |

A `NetClassRule` is `{ width?, clearance?, via? }`, where `via` is `{ diameter, drill }` of a through via. A class's width and clearance are `max(minimums, netClasses[name] ?? allNetClasses ?? the DSN's)`; the board's defaults, which rule copper without a net, take `allNetClasses` and `minimums` the same way. The clearance between two SMD pads never changes. A via that the rules need is named `Via[0-<n-1>]_<diameter>:<drill>_um`, and the DSN's own via padstacks keep their place, so its wiring stays valid. The drill of a DSN via is only known if its padstack has a name of that form; otherwise `minimums.viaDiameter` and `minimums.viaDrill` leave the class's via as it is, with a `rule-via-drill-unknown` warning, unless `netClasses` or `allNetClasses` give the class a `via`. A length that is not finite and above 0, or a drill not smaller than its via, is a `RangeError`. With none of the three options set, every result is the same as without them.

#### Advanced rules

Since version 0.1.0 the rules also take these, all optional; without them every result is the same as in 0.0.1. They name nets and pins of the DSN, and a net or pin that the board does not have, a negative length or a net in two differential pairs is a `RangeError`.

| Option | Default | Meaning |
| --- | --- | --- |
| `creepageRules` | None | `{ netsA, netsB, clearanceUm, outerLayersOnly? }`: copper of `netsA` and of `netsB` keeps `clearanceUm` apart over the board surface, which goes around slots and cutouts. Only on the front and back layers unless `outerLayersOnly` is `false`. |
| `diffPairs` | None | `{ name?, positive, negative, gapUm, widthUm?, maxUncoupledLengthUm?, maxSkewUm? }`: the two nets are routed side by side `gapUm` apart, both at `widthUm` if given, with paired vias. |
| `lengthRules` | None | `{ net, minUm?, maxUm?, fromPin?, toPin? }`: bounds on the length of a net between two pins `{ ref, pin }`, or between its farthest pads. |
| `matchGroups` | None | `{ name, nets, toleranceUm, targetUm? }`: the lengths of the nets are within `toleranceUm` of `targetUm`, or of the longest of them. |
| `allowStackedVias` | `true` | Whether two blind or buried vias whose layers do not overlap may stand at one point. |

Blind and buried vias need no option: a via padstack of the DSN with copper on only some layers is one. The router meets length rules, match groups and `maxSkewUm` by adding 45° lobes to its wires where there is legal room; it never breaks a clearance for them. A creepage distance or a gap between the wires of a pair that is too small is a violation (`creepage`, `diff-pair-gap`). A length or skew that misses its target is not: it is an entry of `report.constraints`, `{ kind, nets, actualUm, targetUm, toleranceUm?, group? }` with `kind` one of `length-min`, `length-max`, `length-match`, `diff-pair-skew` and `diff-pair-uncoupled`, and the router adds a `length-unmet` or `skew-unmet` warning. Nothing is removed for a constraint, and `status` does not depend on them. The DSN cannot carry these rules; they are options only.

`autoroute` also takes:

| Option | Default | Meaning |
| --- | --- | --- |
| `seed` | `1` | Decides the order in which nets that are alike are routed. |
| `maxPasses` | `200` | How many times at most to go over the nets, on all lattices together. Stops with `stoppedBy: 'passes'`. |
| `effortLimit` | `400e6` | How many lattice nodes all searches together may expand. Stops with `stoppedBy: 'effort'`. |
| `timeLimitMs` | No limit | Wall time. Stops with `stoppedBy: 'time'`, and the result then depends on the speed of the machine. |
| `maxLatticeNodes` | `24e6` | A larger board gets a coarser routing lattice. Below the number of routable layers, `autoroute` rejects with a `RangeError`. |
| `layerDirections` | None | The axis, `horizontal` or `vertical`, along which wires should run on a layer, by layer name, such as `{ 'F.Cu': 'horizontal', 'B.Cu': 'vertical' }`. It only makes a step across the axis cost more; what is legal does not change, and the check ignores it. Another value is a `RangeError`; a name that is not a routable layer is a `layer-unknown` warning. |
| `signal` | None | An `AbortSignal`. Aborting rejects with a `DOMException` named `AbortError`. |
| `onProgress` | None | Called with a `RouteProgress`: the phase (`prepare`, `route` or `finalize`), the pass, the nets in all and routed, the conflicts left and the nodes expanded. |

### Result

`AutorouteResult` has:

- `ses`: the SES text. It has the wiring of the DSN, unchanged, and the wires and vias that the router added.
- `status`: `complete` if no connection is missing, else `partial`.
- `stoppedBy`: `converged` if no two nets were in each other's way at the end or their number stopped going down; otherwise the limit that ended the run: `passes`, `effort` or `time`.
- `report`: what `verifySes` returns for `ses` with the same rules. `unrouted` counts the missing connections, `nets` has them per net, `routerIntroduced` holds the violations of the router's copper (always empty here), `preExisting` those that were in the DSN already, and `constraints` the lengths and skews that miss the targets of the [advanced rules](#advanced-rules).
- `diagnostics`: warnings about the input, a `length-unmet`, `skew-unmet` or `length-branched-net-skipped` warning for each length that the router could not tune, and an `internal-legality` warning for each connection that the final check removed.
- `stats`: `passes`, `expansions` and the lattice pitch `pitchNm`.
- `timings` (optional): a `RoutePhaseTimings` with the wall-clock milliseconds of `parse`, `lattice`, `padAccess`, `negotiate`, `cleanup` and `verify`, and the `total`. It is a measurement: it differs from run to run, and nothing in the router reads it.
- `board` (optional): a `BoardMetrics` summary of the board: `nets`, `routableNets`, `layers`, `routableLayers`, and the `widthUm` and `heightUm` of the outline (or of the pad copper if there is none).

### Determinism

With the same DSN, options and library version, runs that finish without hitting a time limit give the same SES byte for byte, in the main thread or in a worker; so do `stats`, `report` and `board`. Only `timings` differs, because it measures the clock. The seed breaks ties between nets. The router uses the clock to schedule yields and enforce an optional time limit. For reproducible work limits, use `maxPasses` or `effortLimit` and omit `timeLimitMs`.

### Cancellation

`autoroute` yields to the event loop every few milliseconds and checks `signal` each time. It runs in the thread that calls it, so in a page it belongs in a worker.

## Web Worker

The `./worker` entry runs the router in a worker. `createWorkerClient` speaks to it and has the same signature as `autoroute`:

```ts
import { createWorkerClient } from '@ceoloide/ergogen-autorouter';

const worker = new Worker(new URL('@ceoloide/ergogen-autorouter/worker', import.meta.url), { type: 'module' });
const client = createWorkerClient(worker);

const controller = new AbortController();
const result = await client.route(dsnText, {
  edgeClearance: 500,
  signal: controller.signal,
  onProgress: ({ phase, pass, netsRouted, netsTotal }) => console.log(phase, pass, `${netsRouted}/${netsTotal}`),
});
client.dispose(); // Terminates the worker.
```

A worker routes one board at a time; a second `route` while it is busy rejects with a `BusyError`. Aborting the signal sends a cancel and rejects with an `AbortError`. `dispose()` rejects the board being routed, and any later one, with an `AbortError`.

The messages are plain structured-clone objects, version 1 of the protocol, if you would rather talk to the worker yourself:

```ts
type Request =
  | { v: 1; type: 'route'; id: string; dsn: string; options?: SerializableOptions } // AutorouteOptions without signal and onProgress
  | { v: 1; type: 'cancel'; id: string };
type Response =
  | { v: 1; type: 'progress'; id: string; progress: RouteProgress }
  | { v: 1; type: 'result'; id: string; result: AutorouteResult }
  | { v: 1; type: 'error'; id: string; error: { name: string; message: string; diagnostics?: Diagnostic[] } };
```

## KiCad boards and projects

The `./kicad` entry turns a `.kicad_pcb` into a DSN for `autoroute`, writes the routed tracks back into the board file, and lowers a `.kicad_dru` to `RuleOptions`. Like the rest of the library, it runs in a browser as well as in Node.

```ts
import { autoroute } from '@ceoloide/ergogen-autorouter';
import { KICAD_DEFAULT_RULES, applySesToKicadPcb, kicadDruToRuleOptions, kicadPcbToDsn, mergeRuleOptions, parseKicadPro } from '@ceoloide/ergogen-autorouter/kicad';

const conversion = { project: proText }; // optional KiCad 8, 9 or 10 project text
const { project } = parseKicadPro(proText);
const dru = kicadDruToRuleOptions(druText);
const rules = mergeRuleOptions(KICAD_DEFAULT_RULES, project?.boardRules, dru.options, { holeClearance: 280 }); // your own rules last
const dsn = kicadPcbToDsn(pcbText, conversion);
const result = await autoroute(dsn, { ...rules, layerDirections: { 'F.Cu': 'horizontal', 'B.Cu': 'vertical' } });
const routedPcbText = applySesToKicadPcb(pcbText, result.ses, rules, conversion);
```

| Export | What it does |
| --- | --- |
| `kicadPcbToDsn(pcbText, conversion?)` | Converts a `.kicad_pcb` to DSN text. Throws `KicadPcbError` if the board cannot be exported. |
| `convertKicadPcb(pcbText, conversion?)` | The same without throwing: `{ dsn?, diagnostics }`, where `dsn` is missing if and only if there is an error diagnostic. Warnings are only here. |
| `applySesToKicadPcb(pcbText, sesText, options?, conversion?)` | Adds the wires and vias that the router added in the SES to the `.kicad_pcb` text it was routed from, and returns the new text. Pass it the rules that `autoroute` had. |
| `parseKicadPro(proText)` | Returns `{ project?, diagnostics }` with board rules, classes, exact assignments and wildcard patterns. |
| `kicadProToRuleOptions(proText)` | Returns `{ options?, diagnostics }` for an existing DSN. Maps `Default` to `allNetClasses` and named classes to `netClasses`. |
| `kicadDruToRuleOptions(druText)` | Lowers a `.kicad_dru` to `{ options?, outcomes, diagnostics }`. `options` is missing if and only if the file has a syntax error (`dru-syntax`). |
| `mergeRuleOptions(...layers)` | Puts layers of `RuleOptions` one over the other. A later layer wins leaf by leaf: scalars and a `via` pair are replaced; `allNetClasses`, `minimums` and each class of `netClasses` merge field by field. `undefined` layers are skipped. |
| `KICAD_DEFAULT_RULES` | `{ edgeClearance: 500, holeClearance: 250 }`, KiCad 10's own board rules for a board without a project. |
| `KicadPcbError` | Thrown for a `.kicad_pcb` that cannot be read or exported, or an SES that is not for it. Carries `diagnostics`. |

The entry also exports the types `KicadConvertOptions`, `KicadPro`, `KicadProNetClass`, `KicadProPattern` and `DruOutcome`. `test/api-surface.test.ts` holds this surface fixed.

### Rule layers

A DSN cannot carry KiCad's board-level clearances or its custom rules, so they travel as `RuleOptions`. Build one object with `mergeRuleOptions`, starting from `KICAD_DEFAULT_RULES`, and give that same object to `autoroute`, `verifySes` and `applySesToKicadPcb`:

1. `KICAD_DEFAULT_RULES`: copper 500 µm from the board edge and 250 µm from unplated holes, as KiCad 10 checks a board without a project. It is KiCad's default, not a fab's limit.
2. The `boardRules` of the parsed `.kicad_pro` project. Export already puts the resolved net classes into the DSN.
3. The `options` of `kicadDruToRuleOptions` for the board's `.kicad_dru`, if it has one.
4. Your own rules, such as a fab's limits.

Pass the same `{ project: proText }` to export and apply. Exact assignments and patterns (`*` and `?`) select classes. For each dimension, the first class in priority order that defines it wins. The remaining dimensions come from `Default`, then KiCad's built-in defaults. Without a project, `kicad_default` uses 200 µm wires, 200 µm clearance, 50 µm between SMD pads and a 0.6 / 0.3 mm via. A positive minimum via annular width produces a `pro-not-enforced` warning.

The library ships no fab presets. As an example, limits in the style of a JLCPCB two-layer board, with 250 µm wires (check the fab's current capabilities before you rely on them):

```ts
const jlcpcb2Layer: RuleOptions = {
  edgeClearance: 300,
  holeClearance: 254,
  allNetClasses: { width: 250, clearance: 200, via: { diameter: 600, drill: 300 } },
  minimums: { width: 127, clearance: 127, viaDiameter: 450, viaDrill: 300 },
};
const rules = mergeRuleOptions(KICAD_DEFAULT_RULES, project?.boardRules, dru.options, jlcpcb2Layer);
```

### Versions

| `(version …)` of the `.kicad_pcb` | Result |
| --- | --- |
| Older than `20240108` (KiCad 8) | Error `kicad-version-unsupported`. |
| `20240108` up to, not including, `20260206` | Read, with one `kicad-legacy-version` warning. |
| `20260206` (KiCad 10) | Read. |
| Newer than `20260206` | Read, with one `kicad-version-untested` warning. |

The only version that is verified to read the routed board is KiCad 10.0.9. Both ways a file can refer to a net are read: by code, through the net table that files before KiCad 10 have, and by name. `applySesToKicadPcb` writes the file's own way and only nets that the file has. Nothing is converted from one version to another.

### Export

- Pads: circles, ovals, rectangles, rounded and chamfered rectangles, and custom pads of polygons, which keep their exact shape, also when it is concave. Pads with no copper, such as paste-only pads, are left out.
- The board outline is made of the Edge.Cuts graphics of the board and its footprints. A closed loop that lies in no other is a ring of the boundary; a loop inside a ring is a cutout. Arcs and circles are flattened to within 1 µm. A board with no Edge.Cuts is exported without a boundary and one `kicad-outline-missing` warning; the router then keeps to the area around the board's contents.
- An unplated pad whose copper lies within its hole is a hole of the drill's size. The DSN export of KiCad 10 enlarges each hole by the board's hole clearance; here `holeClearance` does that, so it is not counted twice. An unplated pad with copper beyond its hole is a pin without a net, and its drill a hole of the drill's size through every layer, as KiCad 10 drills it.
- Tracks and vias: a group of tracks and vias that touch each other and touch the pads of exactly one net gets that net, whatever net it is tagged with, as KiCad 10 does when it loads the board. One `kicad-track-net-from-pad` warning gives the number of items that this changed. The `.kicad_pcb` itself is not rewritten.
- Copper graphics and texts belong to no net: each is a keep-out of its copper grown by the net class's clearance. A text's copper is bounded by a box of its characters' advances in KiCad 10's stroke font, as measured from KiCad 10's copper, plus the stroke. A text with a text variable, a tab or a character other than printable ASCII may reach beyond that box: one `kicad-copper-text-unmeasured` warning each. A graphic with a net is kept out like the others, with a `kicad-copper-graphic-net` warning.
- Zones: a zone with a net is a plane on each of its copper layers. A rule area that forbids tracks is a keep-out, and one that forbids only vias is a via keep-out. Boards of 1 to 4 copper layers are exported, and a layer of type `power` stays one.
- Whatever cannot be exported is an error, never left out: `kicad-arc-track-unsupported` (arc tracks), `kicad-via-unsupported` (blind, buried and micro vias), `kicad-pad-unsupported` (such as trapezoid pads), `kicad-layers-unsupported` (more than 4 copper layers), `kicad-zone-unsupported`, `kicad-copper-graphic-unsupported` (such as a Bézier curve of other than 4 points), `kicad-outline-open`, `kicad-outline-unsupported`, `kicad-duplicate-reference` and `kicad-name-unwritable`.

### Import

`applySesToKicadPcb` changes nothing in the board: the result is the input text with one block of `(segment …)` and `(via …)` lists inserted before its last closing parenthesis, without `uuid` or `locked`, in the file's line endings. A via gets the diameter and drill of its padstack. The SES must keep the board's own tracks and vias as they are, or the call throws a `KicadPcbError` with `ses-not-for-board`; an SES that adds nothing returns the text unchanged.

Zones are not filled. After the import, open the board in KiCad and refill the zones (`B`) before you run DRC or make the fab files.

### Design rules

`kicadDruToRuleOptions` reads `(version 1)` and `(rule …)` lists with `layer`, `severity`, `condition` and `constraint`, lengths in mm, mil, in or um. Rules apply to every net class. A condition only decides whether a constraint may concern a track or a via: it understands `A.Type`, `B.Type`, `A.Pad_Type` and `B.Pad_Type` with `==` and `!=`, `&&`, `||`, `!` and parentheses, and takes any other term, and a `(layer …)` clause, to apply. A constraint lowers through one table, the largest `min` winning per option:

| Constraint | Option |
| --- | --- |
| `clearance` | `minimums.clearance` |
| `track_width` | `minimums.width` |
| `via_diameter` | `minimums.viaDiameter` |
| `hole_size` of vias | `minimums.viaDrill` |
| `edge_clearance` | `edgeClearance` |
| `hole_clearance` of unplated holes | `holeClearance` |

Every constraint gets one `DruOutcome` `{ rule, constraint, outcome, approximated }`. `approximated` is true when whether it concerns a track or via rests on a term that is not understood or on a `(layer …)` clause.

| `outcome` | Meaning |
| --- | --- |
| `applied` | Lowered. The router and the check hold at least its bound wherever it concerns a track or via. |
| `partial` | Lowered, but it may also concern something they do not check, such as a `hole_clearance` to plated holes or a `max` bound. One `dru-not-enforced` warning. |
| `not-enforced` | It may concern a track or via, but nothing is lowered: `hole_clearance` of plated holes only, `annular_width`, `hole_to_hole`, every type outside the table and a `max` without a `min`. One `dru-not-enforced` warning. |
| `input-only` | It cannot concern a track or via, such as a rule on pads only. |
| `ignored` | It has neither `min` nor `max`, or its type is about silkscreen, courtyard, text, solder mask or paste, or zone connections. |

KiCad DRC with the same `.kicad_dru` checks what is not enforced.

### Limits

- Clearance from copper to the hole of a plated pad is not checked: a DSN has no drill size for such a pad. On Ergogen boards the pad's own copper keeps tracks farther away than the hole clearance; KiCad DRC checks it. A `.kicad_dru` rule on those holes is `not-enforced` or `partial`, with a warning. The drill of an unplated pad is a hole whether the pad has copper or not, so `holeClearance` holds for it.
- No arc tracks, no blind, buried or micro vias, at most 4 copper layers.

## CLI

`pnpm build` also builds a Node command, `ergogen-autorouter` (`node dist/cli/main.js`). It needs Node 22 or later.

```sh
ergogen-autorouter route board.dsn -o board.ses [--seed <n>] [--max-passes <n>] [--effort-limit <n>] [--time-limit-ms <n>]
                         [--layer-direction <layer>=horizontal|vertical ...] [<rule flags>] [--json]
ergogen-autorouter verify board.dsn [board.ses] [<rule flags>] [--json]
ergogen-autorouter kicad export board.kicad_pcb -o board.dsn [--pro board.kicad_pro]
ergogen-autorouter kicad route board.kicad_pcb -o routed.kicad_pcb [--pro board.kicad_pro] [--dru board.kicad_dru] [<flags of route>]
ergogen-autorouter kicad apply board.kicad_pcb board.ses -o routed.kicad_pcb [--pro board.kicad_pro] [--dru board.kicad_dru] [<rule flags>]
ergogen-autorouter kicad pro board.kicad_pro [--json]
ergogen-autorouter kicad dru board.kicad_dru [--json]
```

The rule flags are `--rules <file.json>`, a `RuleOptions` object as JSON with lengths in µm, and `--edge-clearance <µm>`, `--hole-clearance <µm>` and `--min-neck-width <µm>`, which win over the file. `--layer-direction` sets `layerDirections`, once per layer.

- `route` writes the SES even if connections are missing. `verify` checks a DSN, or an SES together with its DSN.
- `kicad export`, `kicad route` and `kicad apply` read the sibling `board.kicad_pro` when present. Use `--pro` to select another project.
- `kicad export` writes the DSN. `kicad route` exports, routes and writes the board even if connections are missing. It prints and exits like `route`. `kicad apply` writes SES tracks into the original board. Route and apply layer KiCad defaults, project rules, `--dru`, `--rules` and individual rule flags in increasing precedence.
- `kicad pro` prints the project's standalone rule options and diagnostics.
- `kicad dru` prints the outcome of each constraint and the options that a `.kicad_dru` lowers to.
- Diagnostics go to stderr. `--json` prints the result, the report or the lowering as JSON. The exit code is 0 for a complete and clean result, 1 for a partial or unclean one, and 2 for a usage or input error, such as a board that cannot be exported.

`ergogen-autorouter bench …` (`pnpm bench …`) runs the router over the PCBench and ergogen-bench corpora, which are not part of this repository. Run the command without arguments for its usage. For example:

```sh
pnpm bench route --set parity --pcbench-dir "$PCBENCH_DIR"
pnpm bench route --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --ergogen-set smoke
pnpm bench route --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --board ceoloide_corney_island_wired --repeat 2 --via-worker
pnpm bench kicad-export --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --ergogen-set goal --variant both
pnpm bench kicad-roundtrip --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --ergogen-set goal --variant both --dru --repeat 2
```

`--ergogen-set` selects ergogen-bench boards by a named group in `boards/groups.json` (cadence tiers `smoke`, `quick`, `standard`, `full`; feature suites such as `goal`, `ergogen`, `pre_existing_wires`, `multilayer`, `multi_netclass`, `high_keepouts`, `strict_rules`, `large_dense`; regression suites `fast_regressions`, `hard_regressions`, `ea_wins`) or by catalog `priority`: `required`, `harvest`, `split`, `diy` (`corpus-diy`), `gated` or `all`.

`bench route` holds each ergogen-bench board to the rules of the corpus's KiCad 10 DRC gate: a minimum track width of 200 µm, then the `rule_profile` of the board's `board.json`, then its `.kicad_dru` (`files.rules` / `board.kicad_dru`) if present, then `--edge-clearance` and `--hole-clearance`. Like the gate, it does not read the project file.

`bench kicad-export` compares the board of our DSN of each ergogen-bench `.kicad_pcb` with the board of the `unrouted.dsn` that KiCad exported. `bench kicad-roundtrip` exports, routes and imports each board, then exports the routed board again and checks it, and writes it to `<out>/kicad-roundtrip/<board>.<variant>.routed.kicad_pcb` for KiCad's own DRC. `--variant` picks the board as committed (`committed`, the default), as saved by KiCad 10 (`kicad10`) or `both`. The rules of `bench kicad-roundtrip` are `KICAD_DEFAULT_RULES`, then the `rule_profile` of the board's `board.json`, then its `.kicad_pro` project file (`files.project` / `unrouted.kicad_pro`) if present, then its `.kicad_dru` (`files.rules` / `board.kicad_dru`) with `--dru`, then `--edge-clearance` and `--hole-clearance`. `--repeat <n>` routes each board `n` times and requires the same bytes each time; `--report-only` prints the results without gating them.

## Clean room

This is a clean-room implementation under the MIT license. No code of Freerouting, or of any other GPL-licensed router, was read, ported or adapted to write it. Its inputs are the public Specctra DSN and SES formats, the public KiCad 10 board and custom rules formats, published routing and computational geometry literature (maze routing, A*, PathFinder negotiated congestion), black-box test boards and benchmark scores, and KiCad used as a black-box application. No KiCad source was read. The corpus boards are inputs to the benchmark only and are not copied into this repository. Every runtime dependency must be MIT, Apache-2.0, BSD or ISC; the library has none.

`docs/ARCHITECTURE.md` describes the design, and `docs/ROADMAP.md` the milestones.

## License

MIT. See [LICENSE](LICENSE).

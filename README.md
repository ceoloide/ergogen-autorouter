# ergogen-autorouter

A PCB autorouter for [Ergogen UI](https://github.com/ceoloide/ergogen-gui), written in TypeScript. It reads a Specctra DSN file from KiCad and returns a Specctra SES file. It checks the routing for clearance violations and reports any missing connections.

- Pure TypeScript with no runtime dependencies, no native code and no WebAssembly. The library runs in a browser Web Worker as well as in Node.
- Wires and vias that are already in the DSN, in `(wiring …)`, stay as they are and count as connections. Ergogen's reversible keyboard footprints rely on this.
- Made and tested for boards with up to 4 routable layers, through vias, power planes, keep-outs and several net classes.

The package is not published yet (`"private": true`).

## Install and build

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

`pnpm build` writes the ES modules and their type declarations to `dist/`. The package has two entry points: `.` for the library and `./worker` for the Web Worker.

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

The types `AutorouteOptions`, `AutorouteResult`, `RuleOptions`, `RouteProgress`, `VerifyReport`, `Violation`, `NetConnectivity`, `Diagnostic`, `DsnDocument`, `AutorouterClient`, `SerializableOptions`, `Request` and `Response` are exported too. `test/api-surface.test.ts` holds this surface fixed.

### Options

`verifySes`, `verifyDsn` and `autoroute` take the same rules, so the router keeps exactly the rules that the check applies. Lengths are in µm.

| Option | Default | Meaning |
| --- | --- | --- |
| `edgeClearance` | The clearance of the net's class | From copper to the board outline and to cutouts. |
| `holeClearance` | The clearance of the net's class | From copper to unplated holes. |
| `minNeckWidth` | 100 µm, or the wire width of the net's class if that is less | The narrowest wire that may leave a pad. |

`autoroute` also takes:

| Option | Default | Meaning |
| --- | --- | --- |
| `seed` | `1` | Decides the order in which nets that are alike are routed. |
| `maxPasses` | `200` | How many times at most to go over the nets, on all lattices together. Stops with `stoppedBy: 'passes'`. |
| `effortLimit` | `400e6` | How many lattice nodes all searches together may expand. Stops with `stoppedBy: 'effort'`. |
| `timeLimitMs` | No limit | Wall time. Stops with `stoppedBy: 'time'`, and the result then depends on the speed of the machine. |
| `maxLatticeNodes` | `24e6` | A larger board gets a coarser routing lattice. Below the number of routable layers, `autoroute` rejects with a `RangeError`. |
| `signal` | None | An `AbortSignal`. Aborting rejects with a `DOMException` named `AbortError`. |
| `onProgress` | None | Called with a `RouteProgress`: the phase (`prepare`, `route` or `finalize`), the pass, the nets in all and routed, the conflicts left and the nodes expanded. |

### Result

`AutorouteResult` has:

- `ses`: the SES text. It has the wiring of the DSN, unchanged, and the wires and vias that the router added.
- `status`: `complete` if no connection is missing, else `partial`.
- `stoppedBy`: `converged` if no two nets were in each other's way at the end or their number stopped going down; otherwise the limit that ended the run: `passes`, `effort` or `time`.
- `report`: what `verifySes` returns for `ses` with the same rules. `unrouted` counts the missing connections, `nets` has them per net, `routerIntroduced` holds the violations of the router's copper (always empty here) and `preExisting` those that were in the DSN already.
- `diagnostics`: warnings about the input, and an `internal-legality` warning for each connection that the final check removed.
- `stats`: `passes`, `expansions` and the lattice pitch `pitchNm`.

### Determinism

With the same DSN, options and library version, runs that finish without hitting a time limit give the same SES byte for byte, in the main thread or in a worker. The seed breaks ties between nets. The router uses the clock to schedule yields and enforce an optional time limit. For reproducible work limits, use `maxPasses` or `effortLimit` and omit `timeLimitMs`.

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

## CLI

`pnpm build` also builds a Node command, `ergogen-autorouter` (`node dist/cli/main.js`). It needs Node 22 or later.

```sh
ergogen-autorouter route board.dsn -o board.ses [--seed <n>] [--max-passes <n>] [--effort-limit <n>] [--time-limit-ms <n>]
                         [--edge-clearance <µm>] [--hole-clearance <µm>] [--min-neck-width <µm>] [--json]
ergogen-autorouter verify board.dsn [board.ses] [--edge-clearance <µm>] [--hole-clearance <µm>] [--min-neck-width <µm>] [--json]
```

`route` writes the SES even if connections are missing. `verify` checks a DSN, or an SES together with its DSN. `--json` prints the result, or the report, as JSON. The exit code is 0 for a complete and clean result, 1 for a partial or unclean one, and 2 for a usage or input error.

`ergogen-autorouter bench …` (`pnpm bench …`) runs the router over the PCBench and ergogen-bench corpora, which are not part of this repository. Run the command without arguments for its usage. For example:

```sh
pnpm bench route --set parity --pcbench-dir "$PCBENCH_DIR"
pnpm bench route --ergogen-bench-dir "$ERGOGEN_BENCH_DIR" --board corney-island-wired --edge-clearance 500 --hole-clearance 280 --repeat 2 --via-worker
```

## Clean room

This is a clean-room implementation under the MIT license. No code of Freerouting, or of any other GPL-licensed router, was read, ported or adapted to write it. Its inputs are the public Specctra DSN and SES formats, published routing and computational geometry literature (maze routing, A*, PathFinder negotiated congestion), and black-box test boards and benchmark scores. The corpus boards are inputs to the benchmark only and are not copied into this repository. Every runtime dependency must be MIT, Apache-2.0, BSD or ISC; the library has none.

`docs/ARCHITECTURE.md` describes the design, and `docs/ROADMAP.md` the milestones.

## License

MIT. See [LICENSE](LICENSE).

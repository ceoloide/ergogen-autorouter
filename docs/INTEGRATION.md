# Integration guide

This guide gives step-by-step instructions for integrating `@ceoloide/ergogen-autorouter` into TypeScript apps, browser Web Workers, Ergogen reversible-footprint workflows, and CI pipelines. For full type signatures, defaults, and diagnostic codes, see [docs/API.md](API.md).

## Route an Ergogen or KiCad board in TypeScript

Use the `@ceoloide/ergogen-autorouter/kicad` entry point when your pipeline produces `.kicad_pcb` files directly. This path runs in both the browser and Node without a local KiCad installation.

1. Read the `.kicad_pcb` text, and optionally the matching `.kicad_pro` project file and `.kicad_dru` custom rules file.
2. Layer your rule options with `mergeRuleOptions` so every call shares one rule object. Put KiCad defaults first, then project board rules, then custom `.kicad_dru` rules, and finally your own limits such as a fab profile.
3. Convert the board with `kicadPcbToDsn` and pass `{ project: proText }` if you have a `.kicad_pro` file.
4. Route the returned DSN with `autoroute` using the merged `rules` object.
5. Apply the returned SES back to the original `.kicad_pcb` text with `applySesToKicadPcb`, passing the same `rules` object and the same `{ project: proText }` conversion options.
6. Check `result.status` and `result.diagnostics`, and inspect `result.report.unrouted` if routing stopped with missing connections.
7. Open the routed `.kicad_pcb` in KiCad and press `B` to refill copper zones before running KiCad DRC or exporting Gerber files.

```ts
import { autoroute } from '@ceoloide/ergogen-autorouter';
import type { RuleOptions } from '@ceoloide/ergogen-autorouter';
import {
	KICAD_DEFAULT_RULES,
	applySesToKicadPcb,
	kicadDruToRuleOptions,
	kicadPcbToDsn,
	mergeRuleOptions,
	parseKicadPro,
} from '@ceoloide/ergogen-autorouter/kicad';

// Example 2-layer fab limits. Check your fab's current specs before use.
const fabRules: RuleOptions = {
	edgeClearance: 300,
	holeClearance: 254,
	allNetClasses: {
		width: 250,
		clearance: 200,
		via: { diameter: 600, drill: 300 },
	},
	minimums: {
		width: 127,
		clearance: 127,
		viaDiameter: 450,
		viaDrill: 300,
	},
};

const conversion = proText === undefined ? undefined : { project: proText };
const projectResult = proText === undefined ? undefined : parseKicadPro(proText);
const druResult = druText === undefined ? undefined : kicadDruToRuleOptions(druText);

const rules = mergeRuleOptions(
	KICAD_DEFAULT_RULES,
	projectResult?.project?.boardRules,
	druResult?.options,
	fabRules,
);

const dsn = kicadPcbToDsn(pcbText, conversion);
const result = await autoroute(dsn, {
	...rules,
	layerDirections: { 'F.Cu': 'horizontal', 'B.Cu': 'vertical' },
});
const routedPcbText = applySesToKicadPcb(pcbText, result.ses, rules, conversion);

if (result.status !== 'complete') {
	console.warn(`Stopped by ${result.stoppedBy} with ${result.report.unrouted} unrouted connections`);
}
for (const diagnostic of druResult?.diagnostics ?? []) {
	console.warn(`${diagnostic.severity} ${diagnostic.code}: ${diagnostic.message}`);
}
```

Pass the same `rules` and `conversion` objects to `kicadPcbToDsn`, `autoroute`, and `applySesToKicadPcb`. Mismatched project options or rules can cause `applySesToKicadPcb` to reject the SES with `ses-not-for-board`.

If you want to handle export errors without catching `KicadPcbError`, call `convertKicadPcb(pcbText, conversion)` instead of `kicadPcbToDsn`. It returns `{ dsn?, diagnostics }` and omits `dsn` only when an error diagnostic is present.

## Run the router in a browser Web Worker

Typical keyboard boards take 2 to 20 seconds to route, and complex DIY boards can take over two minutes. Run `autoroute` inside a Web Worker so the browser UI stays responsive.

1. Spawn a module worker pointing at `@ceoloide/ergogen-autorouter/worker`.
2. Wrap the worker with `createWorkerClient(worker)` on the main thread.
3. Pass an `AbortSignal` and an `onProgress` callback to `client.route`.
4. Omit `timeLimitMs` when you want deterministic, byte-identical output across runs and devices.
5. Handle `AbortError` for cancellations and `BusyError` if a second call starts before the first job finishes.
6. Call `client.dispose()` when tearing down the component or after finishing a one-off job.

```ts
import { BusyError, createWorkerClient } from '@ceoloide/ergogen-autorouter';

const worker = new Worker(
	new URL('@ceoloide/ergogen-autorouter/worker', import.meta.url),
	{ type: 'module' },
);
const client = createWorkerClient(worker);
const controller = new AbortController();

cancelButton.addEventListener('click', () => controller.abort());

try {
	const result = await client.route(dsnText, {
		edgeClearance: 500,
		holeClearance: 280,
		signal: controller.signal,
		onProgress: ({ phase, pass, netsRouted, netsTotal, conflicts, expansions }) => {
			updateStatus(`${phase} pass ${pass}: ${netsRouted} of ${netsTotal} nets, ${conflicts} conflicts (${expansions} nodes)`);
		},
	});
	saveSes(result.ses);
} catch (error) {
	if (error instanceof DOMException && error.name === 'AbortError') {
		updateStatus('Routing cancelled');
	} else if (error instanceof BusyError) {
		updateStatus('Worker is already routing a board');
	} else {
		throw error;
	}
} finally {
	client.dispose();
}
```

A worker handles one board at a time. Calling `dispose()` terminates the worker immediately and rejects any active or future `route` calls with `AbortError`.

If your bundler cannot resolve the worker URL directly, talk to the worker using the structured-clone message protocol v1 documented in [docs/API.md](API.md#web-worker-protocol-v1).

## Route and verify Specctra DSN files

Use the root entry point when another tool already produces Specctra DSN text, or when you need Specctra-only features such as more than 4 copper layers, blind and buried vias, differential pairs, creepage rules, or length matching.

1. Call `parseDsn(dsnText)` first if you want syntax diagnostics without throwing.
2. Call `verifyDsn(dsnText, rules)` to inspect pre-existing violations and initial unrouted connections.
3. Call `autoroute(dsnText, { ...rules, ...runOptions })` to route the board.
4. Optionally call `verifySes(dsnText, result.ses, rules)` if you store or post-process the SES separately.

```ts
import { autoroute, parseDsn, verifyDsn, verifySes } from '@ceoloide/ergogen-autorouter';
import type { RuleOptions } from '@ceoloide/ergogen-autorouter';

const rules: RuleOptions = {
	edgeClearance: 500,
	holeClearance: 280,
};

const parsed = parseDsn(dsnText);
if (!parsed.document) {
	throw new Error(parsed.diagnostics.map((d) => `${d.code}: ${d.message}`).join('\n'));
}

const before = verifyDsn(dsnText, rules);
console.log(`Initial unrouted: ${before.unrouted}, pre-existing violations: ${before.preExisting.length}`);

const result = await autoroute(dsnText, {
	...rules,
	seed: 1,
	maxPasses: 200,
	effortLimit: 400e6,
});

const check = verifySes(dsnText, result.ses, rules);
console.log(result.status, result.stoppedBy, check.routerIntroduced.length, check.constraints.length);
```

Note that `autoroute` runs the verifier internally before returning, so `result.report` matches `verifySes` called with the same rules. `result.report.routerIntroduced` is always empty when returned from `autoroute`. If a constraint target such as `lengthRules`, `matchGroups`, or `diffPairs` skew cannot be met legally, the router keeps the route, emits a warning in `result.diagnostics`, and lists the miss in `result.report.constraints`.

## Preserve pre-existing copper in reversible Ergogen footprints

Reversible Ergogen footprints embed wires and vias directly inside the PCB before autorouting starts. You do not need to enable a special flag to protect them.

1. Keep the pre-existing tracks and vias in your `.kicad_pcb` file or DSN `(wiring ...)` section.
2. Route normally with `kicadPcbToDsn` and `autoroute`, or directly with `autoroute`.
3. Inspect `result.report.preExisting` separately from `result.report.routerIntroduced`. Pre-existing copper may sit closer than your clearance rule inside a footprint, and the verifier reports those items in `preExisting` without blocking routing.
4. Confirm immutability with `verifySes(dsnText, result.ses, rules)`. If an external tool alters or drops any protected wire or via from the DSN, `verifySes` emits an `input-changed` violation inside `routerIntroduced`.

When using `applySesToKicadPcb`, the output contains the exact original `.kicad_pcb` text with one new block of `(segment ...)` and `(via ...)` items inserted before the closing parenthesis of `(kicad_pcb ...)`. If the SES modifies or omits any input wire or via, `applySesToKicadPcb` throws `KicadPcbError` with code `ses-not-for-board`.

## Automate routing and DRC checks in the CLI or CI

Install the package or build from source (`pnpm install && pnpm build`), then run `ergogen-autorouter` with Node 22 or newer.

1. Route a KiCad board and apply its custom `.kicad_dru` rules. A sibling `<board>.kicad_pro` file is picked up automatically unless you pass `--pro`.

```sh
ergogen-autorouter kicad route board.kicad_pcb -o routed.kicad_pcb \
	--dru board.kicad_dru \
	--edge-clearance 300 \
	--hole-clearance 254 \
	--layer-direction F.Cu=horizontal \
	--layer-direction B.Cu=vertical \
	--json
```

2. Verify a Specctra DSN and SES pair in CI using a shared JSON rule file.

```sh
ergogen-autorouter verify board.dsn board.ses --rules rules.json --json
```

3. Inspect which `.kicad_dru` constraints are enforced before trusting a CI pass.

```sh
ergogen-autorouter kicad dru board.kicad_dru --json
```

4. Check the command exit code in your CI script. Exit code `0` means complete and clean. Exit code `1` means partial routing or a verification failure. Exit code `2` means a usage or input error such as an unsupported KiCad construct.

For `kicad dru` outcomes labeled `partial` or `not-enforced`, run KiCad DRC after zone refill so rules outside the router's scope (such as plated-pad drill clearance or `max` bounds) are still checked.

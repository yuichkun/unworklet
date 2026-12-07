# Setup

Scaffold an unworklet project: install the `@unworklet/*` packages, register the
Vite plugin (optionally with the DevTools dock), wire TypeScript through the
generated tsconfig, and create the `AudioContext` at any rate. This file
is the project wiring. Authoring the DSP and the load / `createNode` API both live
in dsl.md — §1-4 and §5 respectively.

**`.uwk.ts` is the primary, recommended authoring form.** `.processor.ts` (the
explicit `@unworklet/core` method API) is the secondary, lower-level alternative —
it compiles to the same result; reach for it only when you need a surface
`.uwk.ts` does not expose (e.g. SIMD). Never treat `.uwk.ts` as optional or
skippable sugar. See dsl.md.

## 1. Install the packages

```bash
# runtime dependency — your app imports createNode + the typed node from it
npm install @unworklet/core
# dev — ?worklet loader/compiler, .uwk.ts editor support + the unworklet-tsc CLI
npm install -D @unworklet/unplugin @unworklet/lang
# dev — headless testing toolchain (optional; see testing.md)
npm install -D @unworklet/offline @unworklet/test
```

[cite: README.md :: `## Quick start`]

| package               | install as      | for                                                                                                                                                                        |
| --------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@unworklet/core`     | `dependency`    | the DSL, the WASM compiler, the worklet runtime, and `createNode` — the typed main-thread node. Your app imports it at runtime (export `.` → `createNode`).                |
| `@unworklet/unplugin` | `devDependency` | the Vite plugin: `?worklet` imports, lowering + compiling each processor to WASM, source maps, DevTools panels, analysis JSON.                                             |
| `@unworklet/lang`     | `devDependency` | the `.uwk.ts` authoring frontend (lowers `.uwk.ts` → virtual `.ts`). Provides the editor TS-server plugin `@unworklet/lang/typescript-plugin` and the `unworklet-tsc` bin. |
| `@unworklet/offline`  | `devDependency` | pure-JS offline renderer (Node / Bun / Deno) — headless render of a processor to PCM. See testing.md.                                                                      |
| `@unworklet/test`     | `devDependency` | Vitest matchers (wraps `@unworklet/offline`) — audio / event / MIDI / state assertions. See testing.md.                                                                    |

(descriptions: `packages/core/package.json`, `packages/unplugin/package.json`, `packages/lang/package.json`, `packages/offline/package.json`, `packages/test/package.json`)

- **Why install `@unworklet/lang` directly** even though `@unworklet/unplugin`
  already depends on it (`packages/unplugin/package.json` → `dependencies`): build-time
  lowering resolves it transitively, but the editor plugin
  `@unworklet/lang/typescript-plugin` and the `unworklet-tsc` bin
  [cite: packages/lang/package.json :: `"unworklet-tsc": "./dist/unworklet-tsc.mjs"`] must resolve from _your_ project.
- `vite` (`^7 || ^8`) and `@unworklet/core` are `@unworklet/unplugin` peer
  deps — your app already brings both. (`packages/unplugin/package.json` →
  `peerDependencies`)

## 2. `vite.config.ts`

Minimal (no DevTools):

```ts
// vite.config.ts
import unworklet from "@unworklet/unplugin";
export default { plugins: [unworklet()] };
```

[cite: README.md :: `export default { plugins: [unworklet()] };`]

With the DevTools dock — install the `@vitejs/devtools` host and its 5 kit / adapter packages at `0.4.x` (Vite 8 compatible; the 0.3 line was Vite 6/7 only), and gate the host to `command === "serve" && !process.env.VITEST`:

```bash
npm install -D @vitejs/devtools@0.4 @vitejs/devtools-kit@0.4 \
  @vitejs/devtools-rolldown@0.4 @vitejs/devtools-oxc@0.4 \
  @vitejs/devtools-vitest@0.4 @vitejs/devtools-vite@0.4
```

```ts
// vite.config.ts
import { DevTools } from "@vitejs/devtools";
import unworklet from "@unworklet/unplugin";
import { defineConfig } from "vite";

export default defineConfig(({ command }) => ({
  plugins: [
    unworklet(),
    // Dev only — the host is a long-lived server, pointless in a build and it
    // would keep the test runner from exiting. Vitest passes `command: "serve"`
    // to plugins, so `command === "serve"` alone is NOT enough — also gate on
    // `!process.env.VITEST`, or Vitest opens the host and every `vitest run`
    // hangs 10s at close ("close timed out after 10000ms").
    ...(command === "serve" && !process.env.VITEST ? [DevTools({ builtinDevTools: false })] : []),
  ],
}));
```

- `unworklet()` needs NO extra config — it auto-docks once the `@vitejs/devtools`
  host is present; there is no devtools-enable option.
- The `@vitejs/devtools-kit` major must match `@unworklet/unplugin`'s peer (`^0.4.0`). A different major uses a different anonymous-RPC scope and every panel push is silently rejected. Full rationale, the 4 panels, and cross-origin isolation → devtools.md.
- **`vite.config.ts` itself falls inside the seeded tsconfig's `include`** (the
  glob picks up every `.ts` in the project). The `.uwk.ts` ambient
  `process(cb: () => void)` therefore shadows node's `process` global, so
  writing `process.env.VITEST` above type-errors with `TS2339`. Follow §3's
  extending pattern and add `"node"` to `types` so `process.env` type-checks in
  the config file too: `"types": ["@unworklet/unplugin/client", "node"]`.

(Auto-dock hook: [cite: packages/unplugin/src/index.ts :: `devtools: { setup: async (ctx) => {`].)

## 3. TypeScript — extend the generated tsconfig

The plugin writes `.unworklet/` (a `tsconfig.json` plus a `worklets.d.ts` carrying
your processors' types) on `vite dev` / `vite build`. Extend it with one line —
this wires both the main-thread `?worklet` types AND the `.uwk.ts` editor checker,
so `node.params.<name>` (plus `state` / `events` / `midi` / `inputs` / `outputs`)
are typed and `.uwk.ts` sugar type-checks with **no `@ts-nocheck`**:

```jsonc
// tsconfig.json
{ "extends": "./.unworklet/tsconfig.json" }
```

(The plugin seeds `.unworklet/` synchronously in `configResolved`, and
`unworklet-tsc` self-seeds it too — see `packages/lang/src/seed-unworklet-dir.ts`
for the exact `GENERATED_TSCONFIG` and [cite: packages/unplugin/src/index.ts :: `seedUnworkletDir(projectRoot);`] for
where it's called on Vite's side.)

- Add `.unworklet/` to `.gitignore` — it is a generated artifact.
- Do NOT add your own `include` to this tsconfig: `extends` does not merge
  `include`, so the generated one must own it.
- VS Code: run **"TypeScript: Select TypeScript Version → Use Workspace
  Version"** — the editor plugin loads only under the workspace TypeScript.
- Build / CI typecheck: `@unworklet/lang` ships `unworklet-tsc`, a drop-in `tsc`
  that also checks `.uwk.ts`. See `ide-and-typecheck.md`.

**Cold-checkout gotcha**: on a fresh clone the extending tsconfig points at a
file that doesn't exist yet. Running `unworklet-tsc --noEmit` once (or any
`vite dev` / `vite build`) materialises `.unworklet/tsconfig.json`; both entry
points seed synchronously up front so a single command resolves the chicken/
egg. The IDE has no seeder — VS Code opened on a fresh clone reports TS5083
("Cannot read file `./.unworklet/tsconfig.json`") until you've run one of the
seeding entry points once.

**Cold-checkout per-processor witness (`.processor.ts` needs a build first)**:
seeding is two-stage. Every entry point writes `.unworklet/tsconfig.json` + an
empty `.unworklet/worklets.d.ts`; the per-processor entries in that witness
(which type `import x from "./x?worklet"` more specifically than
`CompiledProcessor<unknown>`) are what make `node.params.<name>` and event
payloads concrete.

For the recommended `.uwk.ts` form there is no ordering gotcha: `unworklet-tsc`
lowers and loads every `.uwk.ts` in the project and writes its witness before it
hands anything to tsc, so a cold clone running `"unworklet-tsc --noEmit && vite
build"` is fully typed on run #1.

The explicit `.processor.ts` form is not covered — populating it would need a
runtime TypeScript loader this toolchain does not pull in — so those entries are
filled only when `vite build` (or `vite dev`) compiles them through the unplugin.
**If your project has `.processor.ts` processors, run `vite build` at least once
before the first `unworklet-tsc --noEmit` on a cold clone**, or write the build
script as `"build": "vite build && unworklet-tsc --noEmit"`. Otherwise run #1
falls back to the wildcard `unknown`-typed `?worklet` module for those files;
subsequent runs are clean either way.

**First `vite build` warning**: esbuild reads the extending tsconfig BEFORE the
plugin's `configResolved` runs, so the very first invocation prints
`▲ [WARNING] Cannot find base config file "./.unworklet/tsconfig.json"` and
then heals itself the same run. Subsequent builds are clean. `unworklet-tsc`
does not have this ordering because it seeds before it hands the config to
tsc.

**Need to override the seeded compilerOptions?** `extends` merges
compilerOptions (consumer wins), so an extending tsconfig can override any
seeded field — for example adding `"strict": true` or replacing `"types"`
with a superset. That's how you re-enable node types on a test file that
imports `node:fs`:

```bash
npm install -D @types/node
```

```jsonc
// tsconfig.json — extending + overriding types to include node
{
  "extends": "./.unworklet/tsconfig.json",
  "compilerOptions": {
    "types": ["@unworklet/unplugin/client", "node"],
  },
}
```

The `npm install -D @types/node` step is required — the seeded
`"types": ["@unworklet/unplugin/client"]` disables automatic `@types`
loading, so consumer test / server code that needs `node:*` must both
`npm install -D @types/node` AND re-add `"node"` in its own `"types"`
list. Without the install, TypeScript reports `TS2688: Cannot find type
definition file for 'node'` on any `.ts` that references `process.env`
or imports `node:*`. Stock TypeScript rule, not unworklet-specific.

Can't restructure an existing tsconfig? Write the settings directly (still no
`vite-env.d.ts`), matching what `GENERATED_TSCONFIG` seeds so a subgraph
import (`./x.uwk.ts` specifier) doesn't fail with `TS5097`:

```jsonc
// tsconfig.json
{
  "compilerOptions": {
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "types": ["@unworklet/unplugin/client"],
    "plugins": [{ "name": "@unworklet/lang/typescript-plugin" }],
    "allowImportingTsExtensions": true,
    "noEmit": true,
  },
  "include": ["src", ".unworklet/worklets.d.ts"],
}
```

List `.unworklet/worklets.d.ts` explicitly in `include` — a `**/*` glob skips
the dot-folder. If this is your first `types` entry, also list the type
packages you already rely on (e.g. `"node"`), since `types` disables automatic
`@types` loading.

## 4. File conventions

| extension       | role                                                                                                                                                                                                                                                                                                                               |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`.uwk.ts`**   | **primary, recommended authoring form** — top-level declarations + a bare `process(() => …)` with operator (`*`) and index (`x[i]`) sugar; no `defineProcessor` wrapper, no imports (the DSL is ambient). The plugin lowers it at build time. One file = one processor — OR a subgraph library module (`export` + no `process()`). |
| `.processor.ts` | secondary, explicit alternative — `defineProcessor(() => ({ process }))` with the `@unworklet/core` method API (`.at(i)`, `.mul()`, `.write()`) and explicit imports.                                                                                                                                                              |

Both compile to the same `CompiledProcessor` and both load identically via
`?worklet`. [cite: packages/unplugin/src/client-types.test.ts :: `expect(diagnose("with-ref.ts")).toEqual([]);`]
[cite: packages/unplugin/src/client-types.test.ts :: `expect(diagnose("with-ref-uwk.ts")).toEqual([]);`] Authoring
detail (sugar, the core method API, subgraphs) → dsl.md §1-4; the `?worklet` import +
`createNode` → dsl.md §5.

## 5. AudioContext — any sample rate and render quantum

A processor's WASM is fixed to one compile target: the sample rate its
coefficients were computed for (`ctx.sampleRate`) and the samples per
`process()` call (`ctx.renderQuantumSize`). A `?worklet` import is built for
**48000 Hz and 128 samples** [cite: packages/core/src/compile/index.ts :: `const DEFAULT_SAMPLE_RATE = 48000;`].
Create the context however the app needs — the device's default rate, a
`renderSizeHint`, an `OfflineAudioContext` at the file's rate:

```ts
const ctx = new AudioContext(); // device rate; or { sampleRate }, { renderSizeHint }
// headless: new OfflineAudioContext({ numberOfChannels: 2, length, sampleRate });
```

When the context matches the build, `createNode` loads the build's WASM. When
its rate or `renderQuantumSize` differs, `createNode` compiles the processor for
the context in a Web Worker, then loads the result:

| Step                     | Where                                                            | Detail                                                                                                                                             |
| ------------------------ | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start the compile worker | page, `new Worker(worklet.compileWorkerUrl, { type: "module" })` | `@unworklet/unplugin` emits one per processor; the compiler (binaryen) never runs on the main thread                                               |
| Compile for the context  | worker                                                           | `{ sampleRate, renderQuantumSize }` of the context; the worker replies with WASM, metadata and a self-contained worklet module, then is terminated |
| Load                     | page                                                             | the module through a Blob URL (`audioWorklet.addModule`, revoked after), the WASM through `WebAssembly.compile`                                    |

[cite: packages/core/src/client.ts :: `const compiled = await compileForContext(context, built, target);`]
[cite: packages/core/src/runtimeCompile.ts :: `export async function compileForContext(`]

- **Cost.** The first node on such a context waits for the worker to load the
  compiler and compile (one compile per processor, rate and quantum per page
  load; later nodes reuse it, and at most two compiles run at once). The
  compiler is a separate chunk of the build, fetched only by the worker: about
  12.6 MB, 2.7 MB gzipped, shared by every processor's worker (measured on a
  minimal Vite+ build with binaryen 129). A compile that takes longer than 60 s
  is abandoned.
- **Content-Security-Policy.** A page with a CSP must allow `blob:` in
  `script-src` (the worklet module), `'wasm-unsafe-eval'` (already needed for
  any WASM), and same-origin workers (`worker-src 'self'`, which `script-src`
  covers when `worker-src` is unset).
- **Cross-origin isolation.** On a cross-origin-isolated page the worker
  script must carry the page's `Cross-Origin-Embedder-Policy`. The plugin's dev
  server and `vite preview` set it; serve the built `*.compile-worker-*.js` with
  the same headers as the page.
- **The worker evaluates the processor module.** Keep a processor file free of
  DOM side effects at module level (`document`, `window`): the worker has none.
- **Snapshots follow the compiled slot schema.** A declaration sized from
  `ctx.sampleRate` or `ctx.renderQuantumSize` (a delay buffer of
  `ctx.sampleRate * seconds` elements) gives each target its own `schemaHash`.
  A node compiled for the context stamps that target's hash into its snapshots
  and uses it as `restore`'s migration target, as `renderOffline` does, so a
  blob saved at another rate needs a migration — or keep persistent slots
  rate-independent. [cite: packages/core/src/client.ts :: `nodeSchemaHash = compiled.schemaHash;`]
- **A target the processor cannot meet fails `createNode`.** `forSample.byN`
  strides must divide the quantum and literal `.at(k)` offsets must lie inside
  it, so a processor valid at 128 can fail at 32; the rejection names the
  target and the diagnostic ID (`illegal-stride`, …).
- **No compile worker** (a hand-built namespace, `compile`, `compileSource`):
  compile for the context yourself, or `createNode` rejects a mismatch before
  loading anything. Pass the context's values as the target:
  `{ sampleRate: ctx.sampleRate, renderQuantumSize: ctx.renderQuantumSize ?? 128 }`
  to `compile(processor, target)`, or to `compileSource(source, target)` in the
  browser. A hand-built namespace takes its metadata from the compiled graph
  (`extractWorkletMeta(result.graph)`) and the processor its `schemaHash` from
  `result.schemaHash`, as `compileSource` does.

(rationale [cite: packages/core/src/types.ts :: `bakedSampleRate?: number;`]) The full
load sequence and the `UnworkletNode` surface (`params` / `state` / `events` /
`midi` / `inputs` / `outputs`) → dsl.md §5.

## Hot reload

A `?worklet` HMR update contains the current processor namespace, including its
parameters and migrations, together with the matching compiled URLs. Worklet
revision identity includes WASM and runtime metadata. A metadata-only edit, such
as a parameter rename, can register alongside the prior revision in the same
AudioContext. Retained revision URLs keep their original contents; revisions
outside the bounded server cache can expire. The consumer decides when to create
or replace nodes and disposes nodes it no longer needs. Updates arrive the same
way when `createNode` compiles through the compile worker (a context at another
sample rate or render quantum).

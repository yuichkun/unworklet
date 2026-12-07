/**
 * `@unworklet/unplugin` — Vite plugin for `@unworklet/core` processors
 * (`07-unplugin.md`).
 *
 * Responsibilities (= `07-unplugin.md` §1):
 * 1. WASM compile invocation (= calls `@unworklet/core`'s `compile`)
 * 2. Asset resolution (= `?worklet` query)
 * 3. HMR boundary (= mark `?worklet` imports as Vite HMR boundaries; Phase 12)
 * 4. Source maps (= `.ts` → AST → `.wasm` propagation as `.wasm.map`; Phase 12)
 * 5. DevTools panels + analysis JSON artifact contract
 *
 * Phase 5 ship surface (per `10-roadmap.md` §Phase 5): real `Plugin` shell
 * + `?worklet` resolve / load + `compile()` invocation + 4 metadata
 * artifact JSON emit + initial 3 DevTools panels.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ANALYSIS_ARTIFACT_MAX_BYTES, partitionAnalysisArtifacts } from "./analysis-artifacts.ts";
import {
  ANONYMOUS_RPC_PREFIX,
  setupDevtoolsPages,
  type DevPageSnapshots,
  type DevPages,
  type PageMidiInject,
} from "./devtools-pages.ts";
import { withExtensionHint } from "./native-import-hint.ts";
import { preserveNativeCommonJs } from "./native-commonjs.ts";
import { discoverWorkletImports } from "./worklet-discovery.ts";

import { compile, extractWorkletMeta } from "@unworklet/core";
import type { CompiledProcessor, WorkletNamespace } from "@unworklet/core";
import {
  importLoweredEntry,
  isUwkSource,
  lowerUwkSource,
  materializeLowered,
  seedUnworkletDir,
} from "@unworklet/lang";
import { createUnplugin, type UnpluginOptions } from "unplugin";
import type { Plugin } from "vite";
import { createServer, version as viteVersion } from "vite-plus";

import { workletsDts } from "@unworklet/lang";

export { ANONYMOUS_RPC_PREFIX } from "./devtools-pages.ts";

// ─────────────────────────────────────────────────────────────────────────
// DevTools live audio-graph topology (Wire 4)
// ─────────────────────────────────────────────────────────────────────────
//
// The dev page-script (injected in serve mode) monkey-patches
// `AudioNode.prototype.connect/disconnect` and reads the `@unworklet/core/dev`
// live-node registry to build the real Web-Audio graph, then pushes it here via
// the `unworklet:page-graph-update` action RPC. The server mirrors it into the
// `unworklet:page-graph` shared state, which the iframe Audio-graph panel renders.
// No app code is involved (zero-config); WASM memory is never read for this.

/** One node in the live audio graph. */
export type DevGraphNode = {
  id: string;
  label: string;
  kind: "unworklet" | "standard";
  audioNodeType: string;
  /** Declared audio port names (unworklet nodes only). */
  inputs?: string[];
  outputs?: string[];
};
/** One directed audio connection. */
export type DevGraphEdge = { id: string; from: string; to: string };
export type DevAudioGraph = { nodes: DevGraphNode[]; edges: DevGraphEdge[] };

// ─────────────────────────────────────────────────────────────────────────
// DevTools live state X-ray (devDump)
// ─────────────────────────────────────────────────────────────────────────
//
// The page-script polls each live node's `devDump()` (the worklet copies its
// WASM slots into bytes), decodes every slot, and pushes them here via the
// `unworklet:page-state-update` action RPC; the server mirrors them into the
// `unworklet:page-state` shared state the Live-state panel reads. Buffers larger than
// `BUFFER_MAX_POINTS` are stride-downsampled for the wire (full resolution is
// not needed to visualize them) — `length` always carries the true element count.

/** Element type of a slot's storage. */
export type DevSlotType = "f32" | "f64" | "i32" | "i64" | "bool" | "u8";
/** One scalar slot's live value (i64 is sent as a decimal string — JSON-safe). */
export type DevStateScalar = {
  name: string;
  kind: "state" | "param";
  type: DevSlotType;
  value: number | boolean | string;
};
/**
 * One buffer slot's live data. `data` is the decoded elements (numbers; bool/u8
 * as 0/1/byte), stride-downsampled when the buffer exceeds `BUFFER_MAX_POINTS`.
 * `length` is the true element count; `downsampled` flags a reduced `data`.
 */
export type DevStateBuffer = {
  name: string;
  type: DevSlotType;
  length: number;
  data: number[];
  exactData?: string[];
  downsampled: boolean;
};
export type DevNodeState = {
  id: string;
  displayName: string;
  scalars: DevStateScalar[];
  buffers: DevStateBuffer[];
};
export type DevLiveState = { nodes: DevNodeState[] };

// ─────────────────────────────────────────────────────────────────────────
// DevTools signals (AnalyserNode taps + declared memory)
// ─────────────────────────────────────────────────────────────────────────
//
// The page-script taps an AnalyserNode on each unworklet output port and pushes
// the live scope (time domain), normalized spectrum (frequency domain), and
// RMS/peak levels here via `unworklet:page-signals-update`. `memory` is the static
// declared linear-memory layout from a one-shot devDump. Per-node DSP timing is
// intentionally absent — it is not observable from the main thread; the panel
// surfaces the AudioContext's reported latencies instead.

export type DevSignalsPort = {
  name: string;
  /** Downsampled time-domain scope, samples in [-1, 1]. */
  time: number[];
  /** Normalized spectrum bins in [0, 1]. */
  freq: number[];
  rms: number;
  peak: number;
};
export type DevSignalsMemoryEntry = { name: string; kind: string; bytes: number };
export type DevSignalsNode = {
  id: string;
  displayName: string;
  ports: DevSignalsPort[];
  memory: DevSignalsMemoryEntry[];
  memoryBytes: number;
};
export type DevSignalsState = {
  nodes: DevSignalsNode[];
  context: { sampleRate: number; baseLatencyMs: number; outputLatencyMs: number };
};

// ─────────────────────────────────────────────────────────────────────────
// DevTools MIDI (real port traffic)
// ─────────────────────────────────────────────────────────────────────────
//
// The page-script taps `onEvent` on every outbound MIDI port for the live log,
// reads each port's real overflow counter, and drains a server-seq'd inject
// queue into `node.midi[port].send`. Directions: `out` events come straight from
// the worklet; `inject` entries are panel key/controller sends into a real input
// port. (A worklet's *inbound* traffic isn't observable from the main thread —
// the main thread is the sender — so there is no honest `in` log direction.)

export type DevMidiEvent =
  | { type: "noteOn"; channel: number; note: number; velocity: number }
  | { type: "noteOff"; channel: number; note: number; velocity: number }
  | { type: "cc"; channel: number; controller: number; value: number }
  | { type: "pitchBend"; channel: number; value: number }
  | { type: "programChange"; channel: number; program: number }
  | { type: "channelPressure"; channel: number; pressure: number }
  | { type: "aftertouch"; channel: number; note: number; pressure: number }
  | { type: "systemRealtime"; status: number }
  | { type: "sysex"; data: number[] };
export type DevMidiPort = {
  nodeId: string;
  node: string;
  name: string;
  direction: "in" | "out";
  overflow: number;
};
export type DevMidiLogEntry = {
  seq: number;
  ts: number;
  dir: "out" | "inject";
  nodeId: string;
  port: string;
  event: DevMidiEvent;
};
export type DevMidiState = { ports: DevMidiPort[]; log: DevMidiLogEntry[] };
export type DevMidiInjectCommand = {
  seq: number;
  nodeId: string;
  port: string;
  event: DevMidiEvent;
};
export type DevMidiInject = { commands: DevMidiInjectCommand[] };

declare module "@vitejs/devtools-kit" {
  interface DevToolsRpcSharedStates {
    "unworklet:pages": DevPages;
    "unworklet:graph": DevAudioGraph;
    "unworklet:page-graph": DevPageSnapshots<DevAudioGraph>;
    "unworklet:state": DevLiveState;
    "unworklet:page-state": DevPageSnapshots<DevLiveState>;
    "unworklet:signals": DevSignalsState;
    "unworklet:page-signals": DevPageSnapshots<DevSignalsState>;
    "unworklet:midi": DevMidiState;
    "unworklet:page-midi": DevPageSnapshots<DevMidiState>;
    "unworklet:midi-inject": DevMidiInject;
    "unworklet:page-midi-inject": PageMidiInject;
  }
}

import { emitWorkletTemplate } from "./worklet-template.ts";
import { defineDevSelfcheck } from "./selfcheck-define.ts";
import { devOptimizeDeps } from "./compile-worker-optimizer.ts";

/**
 * Suffix appended to the processor export name to derive the
 * `AudioWorkletProcessor` registration name. AudioWorklet's
 * `registerProcessor(name, klass)` throws `NotSupportedError` on a
 * duplicate name within the same `BaseAudioContext.audioWorklet` AND has
 * no de-register API — once a name is taken inside a context, it is
 * taken forever for the lifetime of that context.
 *
 * Composition: `<exportName>__<srcHash8>__<revHash8>` where
 * - `srcHash8` = sha-8 of the absolute source path, separates two unrelated
 *   files that happen to share an export identifier (= e.g. both export
 *   `stereoGain` from different paths).
 * - `revHash8` = sha-8 of the WASM and emitted worklet contract,
 *   so a new revision of the same source registers under a NEW name and
 *   can coexist with in-flight nodes from the previous revision until
 *   the consumer disposes them. This is the only browser-API-compliant
 *   path for forward-compatible `?worklet` HMR / `replaceProcessor`
 *   wiring (= `07-unplugin.md` §4, Q50).
 *
 * 8 hex chars per component = 32 bit. Collision probability across the
 * cartesian product of (source path × revision) is negligible for any
 * realistic project / dev session (birthday bound ~65k pairs for 1%).
 */
const PROCESSOR_NAME_HASH_LEN = 8;

const computeProcessorName = (
  exportName: string,
  absSourcePath: string,
  revisionHash: string,
): string => {
  return `${exportName}__${sourcePathHash(absSourcePath)}__${revisionHash}`;
};

/** A short, stable hash of a processor's absolute source path. */
const sourcePathHash = (absSourcePath: string): string =>
  createHash("sha256").update(absSourcePath).digest("hex").slice(0, PROCESSOR_NAME_HASH_LEN);

// A separate graph owns every relative helper evaluation. External packages keep
// their native identity; changing only the entry's URL cannot refresh helpers
// already held in Node's permanent ESM cache.
const importFresh = async (sourcePath: string): Promise<Record<string, unknown>> => {
  const server = await createServer({
    root: path.dirname(sourcePath),
    configFile: false,
    envFile: false,
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true },
    ssr: { external: true },
  });
  preserveNativeCommonJs(server.environments.ssr);
  const sourceModule = await server.ssrLoadModule(sourcePath).catch(async (err: unknown) => {
    // A cleanup failure must not replace the source diagnostic.
    await server.close().catch(() => {});
    throw withExtensionHint(err);
  });
  await server.close();
  return sourceModule as Record<string, unknown>;
};

// ─────────────────────────────────────────────────────────────────────────
// `.uwk.ts` sugar lowering
// ─────────────────────────────────────────────────────────────────────────
//
// A `.uwk.ts` is sugar (RFC-001) that `@unworklet/lang`'s `lower()` desugars to a
// plain core `.ts` exporting a single named `defineProcessor(...)`. The plugin
// lowers it at every site that evaluates processor source: the `transform` hook
// covers the Vite/rolldown pipeline (dev `ssrLoadModule`, the dev WASM middleware,
// the consumer-bundle re-import), while the build path's raw Node `import()` is
// handled explicitly by `loadProcessorModuleFresh` — Node does not run Vite
// transforms. Both derive the export name from the filename identically, so the
// two evaluations of the same source agree on the export key + registration name.

// `isUwkSource`, `deriveExportName`, `lowerUwkSource`, and `materializeLowered`
// live in `@unworklet/lang` (imported above) so both the Vite plugin and offline
// / test callers share the same multi-file `.uwk.ts` lowering.

/**
 * Build-path module load. Plain modules use an isolated Vite SSR graph; a `.uwk.ts`
 * is lowered (with its transitive `.uwk.ts` imports — see {@link materializeLowered})
 * to temp siblings, imported, then removed. (Node `import()` does not run the Vite
 * transform pipeline, so the build path cannot rely on the `transform` hook.)
 */
const loadProcessorModuleFresh = async (sourcePath: string): Promise<Record<string, unknown>> => {
  if (!isUwkSource(sourcePath)) return importFresh(sourcePath);
  const cleanup: string[] = [];
  // Materialization is inside the try so a partial failure cannot strand sibling
  // temps in the consumer's source tree.
  try {
    const entryTemp = await materializeLowered(sourcePath, new Map(), new Set(), cleanup);
    return await importLoweredEntry(entryTemp, sourcePath);
  } finally {
    await Promise.all(cleanup.map((p) => rm(p, { force: true })));
  }
};

/**
 * `ssrLoadModule(...)` runs the source through Vite's dev-server module
 * loader = transitive imports show up in `server.moduleGraph` and the
 * watcher invalidates the virtual `?worklet` module when **any** of them
 * change. Without this path, editing a helper file imported by the
 * processor source leaves the dev server serving stale DSP = a clear
 * dev/build symmetry break.
 *
 * The vite ViteDevServer interface here is intentionally minimal — we only
 * need `ssrLoadModule` for evaluation and `moduleGraph.getModuleById` /
 * `importedModules` for the transitive watch fanout. Typing this against
 * the full `vite` server interface would force a vite dependency at
 * type-resolution time; the shape is well-known and stable.
 */
type ViteDevServerLike = {
  ssrLoadModule: (url: string) => Promise<Record<string, unknown>>;
  moduleGraph: {
    /**
     * Vite indexes the module graph by file path separately from by
     * resolved id — query suffixes, plugin-resolved virtuals, and
     * normalized URLs make `id` and `file` diverge in real code. The
     * file-based lookup returns **every** module node attached to a given
     * file path (since the same file can appear under multiple ids =
     * different `?...` queries). See vite.dev /guide /api-environment-
     * instances.
     */
    getModulesByFile: (file: string) => Set<ViteModuleNodeLike> | undefined;
  };
};

type ViteModuleNodeLike = {
  file?: string | null;
  importedModules: Set<ViteModuleNodeLike> | ReadonlyArray<ViteModuleNodeLike>;
};

const ssrLoadSource = async (
  server: ViteDevServerLike,
  sourcePath: string,
): Promise<Record<string, unknown>> => {
  // Force a fresh evaluation. Vite caches `ssrLoadModule`, so without a
  // cache-buster a `.processor.ts` edit is NOT reflected in dev until the dev
  // server restarts — the watcher reloads the virtual `?worklet` module (so
  // `load` re-runs), but `ssrLoadModule` keeps returning the stale evaluation,
  // so `compile` recompiles old source. Append an integer `?t=` buster (Vite's
  // own HMR cache-bust convention) so each load re-transforms + re-runs the
  // source.
  //
  // `Date.now()` rather than the source mtime: in dev `sourcePath` is a Vite
  // root-relative URL (e.g. `/src/x.ts`), NOT a filesystem path, so it can't be
  // `stat`-ed (the build path resolves an absolute path).
  // An integer (no `.`) is required — a fractional query (`?t=123.45`) makes
  // Vite read the trailing digits as the file extension, dropping the `.ts`
  // transform. `compile` is deterministic, so re-evaluating unchanged source
  // still yields the same revision hash (= no spurious `replaceProcessor` churn);
  // only a real edit changes the WASM bytes → new hash → swap.
  return await server.ssrLoadModule(`${sourcePath}?t=${Date.now()}`);
};

/**
 * Recursively collect every file backing a module reachable from
 * `sourcePath` in the dev server's module graph. The returned `Set`
 * excludes `sourcePath` itself — the plugin's load hook is the canonical
 * watcher for the entry. Callers pass each transitive file through
 * `this.addWatchFile(...)` so vite re-runs `load` when any of them change.
 *
 * The traversal starts from `getModulesByFile(sourcePath)` (file-based
 * index) rather than `getModuleById(...)`: Vite stores the module under
 * possibly multiple ids for the same file (= query-suffixed variants,
 * plugin-resolved virtuals), so id-based lookup misses the dependency
 * fanout whenever `id !== sourcePath` exactly.
 */
const collectTransitiveDeps = (server: ViteDevServerLike, sourcePath: string): Set<string> => {
  const seen = new Set<string>();
  const queue: ViteModuleNodeLike[] = [];
  const roots = server.moduleGraph.getModulesByFile(sourcePath);
  if (!roots) return seen;
  for (const root of roots) {
    for (const imp of root.importedModules) queue.push(imp);
  }
  while (queue.length > 0) {
    const node = queue.shift()!;
    if (!node.file) continue;
    if (node.file === sourcePath) continue;
    if (seen.has(node.file)) continue;
    seen.add(node.file);
    for (const child of node.importedModules) queue.push(child);
  }
  return seen;
};

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Resolve the devtools-ui SPA dist directory across packed vs source layouts.
 * - Packed: `<pkg>/dist/ui` (= built artifact copied next to `dist/index.mjs`
 *   via the `scripts/build.mjs` orchestration)
 * - Source: `<pkg>/devtools-ui/dist` (= sub-project's own build output in dev)
 */
const resolveDevtoolsUiRoot = (): string => {
  const candidates = [
    path.join(PLUGIN_DIR, "ui"),
    path.resolve(PLUGIN_DIR, "..", "devtools-ui", "dist"),
  ];
  return candidates.find((p) => existsSync(p)) ?? candidates[0]!;
};

// ─────────────────────────────────────────────────────────────────────────
// Plugin options
// ─────────────────────────────────────────────────────────────────────────

export type UnworkletPluginOptions = {
  /**
   * Whether to emit analysis JSON artifacts (graph / memory / diagnostics /
   * schema-hash) during `vite build`, one set per processor at fixed names
   * (`<build.assetsDir>/<processor>.graph.json`, …). Default `false`: the graph
   * DAG scales with build-time-unrolled loops and has reached hundreds of MB
   * in `dist/` for ordinary tap/voice unrolls — diagnostic data does not
   * belong in a deployed bundle by default. Opt in when you consume the
   * artifacts; even then, any single artifact past ~8 MB is skipped with a
   * warning.
   */
  emitAnalysisArtifacts?: boolean;
  /**
   * Make the dev server cross-origin isolated — COOP `same-origin` + COEP
   * `credentialless` — so `SharedArrayBuffer`, unworklet's fast main↔worklet
   * transport, works with no app config. Default `true`. `credentialless` is the
   * least-breaking isolation level: cross-origin subresources still load, just
   * without credentials. Set `false` if your app serves its own COOP/COEP headers;
   * an app that already sets either header is left untouched regardless. This
   * affects vite's dev and preview servers — production headers are always your
   * server's job.
   */
  crossOriginIsolation?: boolean;
};

// ─────────────────────────────────────────────────────────────────────────
// Analysis JSON artifact contract (= `07-unplugin.md` §6.3)
// ─────────────────────────────────────────────────────────────────────────
//
// Concrete byte-layout / JSON schema detail per artifact is impl-phase fill
// (Q61). These types name the surfaces; third-party panels / CI integrations
// read these same files (= public extension surface).

/** `dist/<processor>.graph.json` — AST DAG view (per-block + forSample loops + declarations). */
export type GraphArtifact = {
  readonly __graphArtifact: unique symbol;
};

/** `dist/<processor>.memory.json` — per-declaration byte counts (Q30 auto-sum). */
export type MemoryArtifact = {
  readonly __memoryArtifact: unique symbol;
};

/** `dist/<processor>.diagnostics.json` — 3-layer error / warning list with stable IDs. */
export type DiagnosticsArtifact = {
  readonly __diagnosticsArtifact: unique symbol;
};

/** `dist/<processor>.schema-hash.json` — migration anchor (`01-dsl.md` §8.3). */
export type SchemaHashArtifact = {
  readonly __schemaHashArtifact: unique symbol;
};

// ─────────────────────────────────────────────────────────────────────────
// Virtual id convention for `?worklet` imports
// ─────────────────────────────────────────────────────────────────────────
//
// Vite plugin convention = a null-byte (`\0`) prefix marks a virtual module.
// The load hook recognizes `\0unworklet:<absolute-source-path>` and replaces
// its body with a WASM URL produced through `compile(processor)` (= 5-D onward).

const VIRTUAL_ID_PREFIX = "\0unworklet:";
const WORKLET_ENTRY_PREFIX = "\0unworklet-worklet:";
/**
 * Virtual id of a processor's compile worker: a module Web Worker that compiles
 * the processor for an AudioContext whose sample rate or render quantum differs
 * from the build's (`createNode` starts it from `worklet.compileWorkerUrl`).
 */
const COMPILE_WORKER_PREFIX = "\0unworklet-compile-worker:";

/**
 * The compile worker's module: it serves compile requests for the processor the
 * `?worklet` import names, with the inline worklet runtime of the installed core.
 *
 * In dev the module accepts updates of the processor source it imports. The
 * worker serves a single compile and is terminated, and a new revision gets a
 * new `?v=` URL, so there is nothing to update in place; without the accept the
 * module is an HMR dead end for every processor / helper edit, and Vite turns
 * the `?worklet` update into a full page reload (issue #240).
 */
const emitCompileWorkerModule = (sourcePath: string, exportName: string, dev: boolean): string =>
  [
    `import { ${exportName} as __unworkletProcessor } from ${JSON.stringify(sourcePath)};`,
    `import workletRuntime from "@unworklet/core/worklet-runtime";`,
    `import { serveCompileRequests } from "@unworklet/core/compile-worker";`,
    ``,
    `serveCompileRequests(__unworkletProcessor, { workletRuntime });`,
    ...(dev
      ? [`if (import.meta.hot) import.meta.hot.accept(${JSON.stringify(sourcePath)}, () => {});`]
      : []),
    ``,
  ].join("\n");
const WORKLET_QUERY_PARAM = "worklet";

/**
 * Virtual module id for the serve-only DevTools page bridge. The bridge is
 * injected as a `<script type="module" src>` rather than an inline script,
 * because Vite rewrites the bare imports of a real module it loads but NOT those
 * of an inline injected `<script>` (= the page would otherwise throw "Failed to
 * resolve module specifier @unworklet/core/dev").
 */
const DEVBRIDGE_ID = "\0unworklet-devbridge";

/**
 * URL prefix that the dev-server middleware (= `configureServer`) listens on.
 * `${base}__unworklet/<encoded-abs-source-path>/(worklet.js|wasm)`:
 * - `worklet.js` = the `AudioWorkletProcessor` wrapper served as JS, loaded
 *   via `audioWorklet.addModule(...)` on the main thread.
 * - `wasm` = the compiled WASM bytes, fetched on the main thread and handed
 *   to the worklet via `AudioWorkletNodeOptions.processorOptions.wasm`.
 *
 * Build mode emits the same two artifacts via `this.emitFile` so the
 * consumer-side import shape is identical (= dev / build symmetry per
 * `07-unplugin.md` §3 "Vite asset pipeline integration").
 */
const DEV_URL_PREFIX = "__unworklet";

const encodeSourceForDevUrl = (absPath: string): string =>
  Buffer.from(absPath, "utf8").toString("base64url");

const decodeSourceFromDevUrl = (encoded: string): string =>
  Buffer.from(encoded, "base64url").toString("utf8");

/**
 * 8-hex-char content hash over WASM and the emitted worklet contract. Used in dev to
 * pin `moduleUrl` and `wasmUrl` to the same compile revision: both URLs
 * carry this token, so even if the author edits and saves between
 * `audioWorklet.addModule(...)` and `fetch(wasmUrl)` the original URLs
 * still resolve to the snapshot they were minted from (= no inline-meta
 * vs WASM bytes skew, `07-unplugin.md` §3 dev/build symmetry).
 */
const REVISION_HASH_LEN = 8;
const computeRevisionHash = (
  wasm: Uint8Array,
  meta: ReturnType<typeof extractWorkletMeta>,
  exportName: string,
): string =>
  createHash("sha256")
    .update(wasm)
    .update(emitWorkletTemplate({ processorName: exportName, meta }))
    .digest("hex")
    .slice(0, REVISION_HASH_LEN);

const detectWorkletQuery = (source: string): { basePath: string } | null => {
  const queryIdx = source.indexOf("?");
  if (queryIdx < 0) return null;
  const params = new URLSearchParams(source.slice(queryIdx + 1));
  if (!params.has(WORKLET_QUERY_PARAM)) return null;
  return { basePath: source.slice(0, queryIdx) };
};

const resolveAgainstImporter = (
  basePath: string,
  importer: string | undefined,
): string | undefined => {
  if (path.isAbsolute(basePath)) return basePath;
  if (!importer) return undefined;
  return path.resolve(path.dirname(importer), basePath);
};

// ─────────────────────────────────────────────────────────────────────────
// Source module → CompiledProcessor extraction
// ─────────────────────────────────────────────────────────────────────────
//
// v1.0.0 convention = one source file, one processor. As long as the
// `defineProcessor(...)` return value is a named export, the plugin picks
// that single one and hands it to `compile()`. Multiple exports / no export
// throw an error that prompts the user to refactor (= no surface change, just
// a reasonable default at the implementation level).

const isCompiledProcessor = (v: unknown): v is CompiledProcessor<unknown> => {
  return (
    typeof v === "object" &&
    v !== null &&
    "graph" in v &&
    "schemaHash" in v &&
    typeof (v as { schemaHash: unknown }).schemaHash === "string"
  );
};

type PickedProcessor = {
  exportName: string;
  processor: CompiledProcessor<unknown>;
};

const pickCompiledProcessor = (
  sourceModule: Record<string, unknown>,
  sourcePath: string,
): PickedProcessor => {
  // Count DISTINCT processor VALUES, not export bindings: `export const wave =
  // defineProcessor(...); export default wave;` is one processor under two
  // names (the `?worklet` import is a default import, tests import the named
  // binding — both needs pull toward the alias shape, issue #42). Two
  // separately-created processors still reject, even if their graphs match.
  const bindings = new Map<CompiledProcessor<unknown>, string[]>();
  for (const key of Object.keys(sourceModule)) {
    const value = sourceModule[key];
    if (!isCompiledProcessor(value)) continue;
    const names = bindings.get(value);
    if (names === undefined) bindings.set(value, [key]);
    else names.push(key);
  }
  if (bindings.size === 0) {
    throw new Error(
      `@unworklet/unplugin: ${sourcePath} has no defineProcessor exports (a named export of \`defineProcessor(...)\` return value is required).`,
    );
  }
  if (bindings.size > 1) {
    const all = [...bindings.values()].flat();
    throw new Error(
      `@unworklet/unplugin: ${sourcePath} has multiple defineProcessor exports (${all.join(", ")}); v1.0.0 supports one processor per file.`,
    );
  }
  const [processor, names] = [...bindings.entries()][0]!;
  // The canonical name feeds `registerProcessor` / display naming — prefer the
  // named binding over its `default` alias.
  const exportName = names.find((n) => n !== "default") ?? names[0]!;
  return { exportName, processor };
};

const assetBaseName = (sourcePath: string): string => {
  let base = path.basename(sourcePath, path.extname(sourcePath));
  // Strip an optional `.processor` (= `foo.processor.ts`) or `.uwk`
  // (= `foo.uwk.ts`) suffix so emitted assets land at `dist/<processor>.<artifact>`,
  // zipping with the analysis-JSON convention in `07-unplugin.md` §6.3.
  if (base.endsWith(".processor")) base = base.slice(0, -".processor".length);
  if (base.endsWith(".uwk")) base = base.slice(0, -".uwk".length);
  return base;
};

/** A header's value, looked up case-insensitively (HTTP header names are). */
const headerValue = (headers: Record<string, string>, name: string): string | undefined => {
  const lower = name.toLowerCase();
  const key = Object.keys(headers).find((k) => k.toLowerCase() === lower);
  return key === undefined ? undefined : headers[key];
};

const ISOLATION_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["Cross-Origin-Opener-Policy", "same-origin"],
  ["Cross-Origin-Embedder-Policy", "credentialless"],
];

/**
 * The default COOP/COEP an app's own headers leave unset, or `undefined` when it
 * set both. Existing headers are matched case-insensitively and never replaced.
 */
const missingIsolationHeaders = (
  appHeaders: Record<string, string> = {},
): Record<string, string> | undefined => {
  const missing = ISOLATION_HEADERS.filter(([name]) => headerValue(appHeaders, name) === undefined);
  return missing.length > 0 ? Object.fromEntries(missing) : undefined;
};

const compileBuildProcessor = async (sourcePath: string) => {
  const sourceModule = await loadProcessorModuleFresh(sourcePath);
  const { exportName, processor } = pickCompiledProcessor(sourceModule, sourcePath);
  const result = await compile(processor);
  // The worklet must run on the metadata of the graph that produced the bytes.
  const meta = extractWorkletMeta(
    result.graph as unknown as Parameters<typeof extractWorkletMeta>[0],
  );
  const processorName = computeProcessorName(
    exportName,
    sourcePath,
    computeRevisionHash(result.wasm, meta, exportName),
  );
  return { sourceModule, result, meta, processorName };
};

// ─────────────────────────────────────────────────────────────────────────
// Phase 6 final step 5-F DevTools — collapse everything into a single dock
// entry that hosts a Vue SPA
// ─────────────────────────────────────────────────────────────────────────
//
// The `devtools-ui/` Vue SPA is served as a single iframe panel through
// `ctx.views.hostStatic`. Inside the panel a sidebar switches between 4 views
// (= Audio graph / Live state / Signals / MIDI) via Vue Router = a deliberate
// choice not to crowd out other plugins (= Vue/Nuxt DevTools, etc.). Every panel
// receives the data the page-script gathered from the live nodes through
// sharedState (= graph / state / signals / midi).

const setupDevtools = async (
  ctx: import("@vitejs/devtools-kit").ViteDevToolsNodeContext,
  uiRoot: string,
): Promise<() => void> => {
  // Register the dock + host the panel SPA synchronously, before any await:
  // the dock must appear independently of the async graph-state wiring below
  // (and keeps setup robust if the devtools-kit import / shared-state handshake
  // is slow or unavailable).
  ctx.docks.register({
    id: "unworklet",
    title: "unworklet",
    icon: "ph:waveform-duotone",
    type: "iframe",
    url: "/__unworklet/",
    // The panel runs in an iframe the devtools host does NOT inject its client
    // context into (it only does that for the top page). Without `remote`, the
    // panel would self-connect as an anonymous client, and the anonymous-RPC
    // prefix is version-coupled to devframe (`vite:anonymous:` in devtools 0.2.x,
    // `devframe:anonymous:` in 0.3.x, `anonymous:` in 0.4.x) — a panel built
    // against one and embedded in a host of the other is rejected (DTK0013) and
    // renders empty. `remote` makes the host inject a session auth token into the
    // iframe URL; the panel calls `connectRemoteDevTools()` and connects as a
    // TRUSTED client, bypassing the anonymous-scope check. Auth is then by token,
    // not by a version-matched prefix string, so the panel works against any host
    // the user's toolchain ships.
    //
    // `transport: "query"` (not the default `"fragment"`) is REQUIRED here: the
    // panel SPA uses a hash-mode Vue Router, so a descriptor placed in the URL
    // fragment is clobbered by the router before `connectRemoteDevTools()` reads
    // it (the panel then never connects and renders empty). The query string is
    // untouched by hash routing. Verified end-to-end against a real devtools host.
    remote: { transport: "query" },
  });
  ctx.views.hostStatic("/__unworklet/", uiRoot);

  return setupDevtoolsPages(ctx);
};

// ─────────────────────────────────────────────────────────────────────────
// Plugin factory
// ─────────────────────────────────────────────────────────────────────────

/**
 * Construct the Vite plugin instance — the resolve / compile / WASM-emit pipeline
 * plus the Vite-only dev-server features (HMR, COOP/COEP headers, the WASM
 * middleware, the DevTools bridge, and witness generation). `unworklet()` wraps it
 * through unplugin (below) for the public entry.
 *
 * Phase 5-E status (build mode):
 * - `name` declared
 * - `resolveId` translates `?worklet` imports into `\0unworklet:<abs>` virtual ids
 * - `load` evaluates the source module via Node native TS import, picks the
 *   `defineProcessor(...)` export, runs `compile()` on it, emits the WASM as
 *   a build asset via `this.emitFile`, and (when `emitAnalysisArtifacts` is
 *   enabled = default) also emits 4 sibling metadata JSON files
 *   (`<processor>.graph.json` / `.memory.json` / `.diagnostics.json` /
 *   `.schema-hash.json`) per `07-unplugin.md` §6.3. The hook's return
 *   value is a JS module that defers the WASM URL through Rolldown's
 *   `import.meta.ROLLUP_FILE_URL_<refId>`.
 * - Dev-mode middleware path (= ad-hoc WASM serve for `?worklet` requests in
 *   `vp dev`) is filled in a follow-up sub-step.
 */
function buildVitePlugin(options?: UnworkletPluginOptions): Plugin {
  const emitAnalysisArtifacts = options?.emitAnalysisArtifacts ?? false;
  const crossOriginIsolation = options?.crossOriginIsolation ?? true;
  const uiRoot = resolveDevtoolsUiRoot();
  let isServe = false;
  let devtoolsActive = false;
  let disposeDevtools: (() => void) | undefined;
  let devtoolsClosing = false;
  let basePath = "/";
  let projectRoot = "";
  // The page's effective COEP (captured from the resolved config), mirrored onto
  // the DevTools panel iframe so a cross-origin-isolated app can embed it.
  let pageCoep: string | undefined;
  // Every `?worklet`-imported processor's compiled namespace, accumulated as
  // `load` evaluates each one. The aggregate witness `.d.ts` re-emits with the
  // full set on every (re)load — the typed `node.params` surface, no per-file
  // reference needed (mirrors Nuxt's `.nuxt/` codegen + Prisma's generate).
  const workletWitness = new Map<string, WorkletNamespace>();
  let witnessWarned = false;
  let witnessClosing = false;
  const emitWorkletsWitness = async (): Promise<void> => {
    // Only write into an existing project root. A non-existent root means a
    // synthetic config (e.g. a unit test passing a placeholder path), and the
    // recursive mkdir would otherwise materialise that fake tree on disk.
    if (!projectRoot || !existsSync(projectRoot)) return;
    try {
      const outDir = path.join(projectRoot, ".unworklet");
      await mkdir(outDir, { recursive: true });
      const entries = [...workletWitness]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([source, ns]) => ({ source, ns }));
      const next = workletsDts(entries);
      // Write ONLY when the content actually changed. The dev server re-runs every
      // `?worklet` load on each page load, which calls this — rewriting an unchanged
      // file churns its mtime, Vite's watcher fires, and the cycle never settles.
      // The fixed `tsconfig.json` is intentionally NOT written here: it is seeded
      // once by `seedUnworkletDir` (before the watcher starts). Vite watches tsconfig
      // files and a rewrite forces a cache-clearing full reload, so re-emitting it on
      // every load would loop the dev server forever.
      const witnessPath = path.join(outDir, "worklets.d.ts");
      const current = existsSync(witnessPath) ? await readFile(witnessPath, "utf8") : null;
      if (current !== next) await writeFile(witnessPath, next);
    } catch (err) {
      // Type generation is best-effort: the WASM still compiles and runs without
      // it (the wildcard `?worklet` type keeps resolving). Warn once so a real
      // permission / path problem is visible without flooding the dev log.
      if (witnessWarned) return;
      witnessWarned = true;
      const at = path.join(projectRoot, ".unworklet", "worklets.d.ts");
      console.warn(
        `[@unworklet/unplugin] could not write ${at} — node.params types are unavailable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };
  let witnessWrite = Promise.resolve();
  const writeWorkletsWitness = (): Promise<void> => {
    if (witnessClosing) return witnessWrite;
    witnessWrite = witnessWrite.then(emitWorkletsWitness);
    return witnessWrite;
  };
  // Source paths the plugin has accepted via `?worklet` resolveId. Only these
  // are eligible for dev-mode evaluation + `compile(...)`. Without this gate,
  // the middleware would happily evaluate any absolute path that base64url-
  // encodes into the URL = arbitrary local file import via a crafted dev-
  // server request.
  const allowedSources = new Set<string>();
  // Export name of each `?worklet` source's processor, recorded by its load: the
  // compile worker module imports that binding (and serves only recorded sources).
  const compileWorkerExports = new Map<string, string>();
  // Vite dev server reference for `ssrLoadModule` + transitive watch fan-out.
  // Captured during `configureServer` and consulted by the dev paths inside
  // `load` and the middleware = transitive helper-module edits flow through
  // Vite's module graph instead of Node's static ESM cache.
  let viteDevServer: ViteDevServerLike | null = null;
  let activeSources = new Set<string>();
  let witnessRefresh = Promise.resolve();
  let refreshDevWitness: ((file?: string) => Promise<void>) | undefined;
  // Dev cache of (sourcePath, revisionHash) → compile snapshot. Every
  // snapshot holds **all** the per-revision artifacts a single createNode
  // sequence needs (= wasm bytes + extracted meta + processorName) so the
  // moduleUrl's worklet entry load and the wasmUrl's middleware response
  // resolve to the **same** revision even if the author saves between the
  // two requests (= round-5 finding 2 + round-6 finding 2). Snapshots stay
  // in a small LRU-ish ring (= keep last 2 revisions) so an in-flight
  // createNode race completes even after a reload triggers a new revision.
  type CompileSnapshot = {
    hash: string;
    wasm: Uint8Array;
    meta: ReturnType<typeof extractWorkletMeta>;
    processorName: string;
  };
  const snapshotsBySource = new Map<string, CompileSnapshot[]>();
  const latestRevisionBySource = new Map<string, string>();
  const SNAPSHOT_RING_SIZE = 2;
  const recordSnapshot = (sourcePath: string, snap: CompileSnapshot): void => {
    let ring = snapshotsBySource.get(sourcePath);
    if (!ring) {
      ring = [];
      snapshotsBySource.set(sourcePath, ring);
    }
    // De-dupe by hash, push newest to the end, evict oldest beyond ring size.
    const existing = ring.findIndex((s) => s.hash === snap.hash);
    if (existing >= 0) ring.splice(existing, 1);
    ring.push(snap);
    while (ring.length > SNAPSHOT_RING_SIZE) ring.shift();
    latestRevisionBySource.set(sourcePath, snap.hash);
  };
  const findSnapshot = (sourcePath: string, hash: string): CompileSnapshot | undefined =>
    snapshotsBySource.get(sourcePath)?.find((s) => s.hash === hash);
  // Emitted asset / chunk base name of each `?worklet` source. Rolldown hands
  // back one reference for two chunks emitted under the same `name`, so two
  // processors sharing a file name (`reverb/index.uwk.ts`, `delay/index.uwk.ts`)
  // would both point at one worklet chunk and one compile worker (issue #239).
  // A source whose base name another source already holds gets its path hash
  // appended; a source keeps its name for the plugin's lifetime.
  const baseNameOwners = new Map<string, string>();
  const uniqueAssetBaseName = (sourcePath: string): string => {
    const base = assetBaseName(sourcePath);
    const owner = baseNameOwners.get(base);
    if (owner === undefined) baseNameOwners.set(base, sourcePath);
    if (owner === undefined || owner === sourcePath) return base;
    return `${base}-${sourcePathHash(sourcePath)}`;
  };
  // `build.assetsDir`: where the analysis artifacts are written.
  let assetsDir = "assets";
  const buildProcessors = new Map<string, ReturnType<typeof compileBuildProcessor>>();
  const loadBuildProcessor = (sourcePath: string): ReturnType<typeof compileBuildProcessor> => {
    let pending = buildProcessors.get(sourcePath);
    if (!pending) {
      pending = compileBuildProcessor(sourcePath);
      buildProcessors.set(sourcePath, pending);
    }
    return pending;
  };
  return {
    name: "@unworklet/unplugin",
    enforce: "pre",
    buildStart: {
      order: "post",
      sequential: true,
      async handler() {
        buildProcessors.clear();
        if (isServe && this.environment.name === "client") await refreshDevWitness?.();
      },
    },
    async buildEnd() {
      if (isServe) return;
      const modules = new Set(this.getModuleIds());
      for (const source of workletWitness.keys()) {
        if (!modules.has(`${VIRTUAL_ID_PREFIX}${source}`)) workletWitness.delete(source);
      }
      await writeWorkletsWitness();
    },
    async closeBundle() {
      devtoolsClosing = true;
      disposeDevtools?.();
      if (isServe) {
        witnessClosing = true;
        await witnessRefresh;
      }
      await witnessWrite;
    },
    config(userConfig, env) {
      // Dev-only gate for the core registry / page bridge: a single statically-
      // replaced boolean — `true` in serve, `false` in build — so production
      // tree-shakes the devtools wiring and tests (no plugin) leave it undefined.
      const define = {
        __UNWORKLET_DEVTOOLS__: env.command === "serve" ? "true" : "false",
        // Debug-only audio-thread invariant monitor (Layer F): `true` in serve,
        // `false` in build so production tree-shakes every self-check call.
        __UNWORKLET_SELFCHECK__: env.command === "serve" ? "true" : "false",
      };
      // Optimized dependencies bypass transform hooks and do not inherit define;
      // the compile worker's and the worklet entry's dependencies join the first
      // optimizer scan, except those the app excludes.
      const gates =
        env.command === "serve"
          ? {
              define,
              optimizeDeps: devOptimizeDeps(
                viteVersion,
                (userConfig as { optimizeDeps?: { exclude?: string[] } }).optimizeDeps?.exclude,
              ),
            }
          : { define };
      if (!crossOriginIsolation) return gates;
      // `SharedArrayBuffer` needs a cross-origin-isolated page. `credentialless`
      // is the least-breaking isolation level (cross-origin subresources still
      // load, without credentials). Both the dev server and `vite preview` get the
      // headers, so SAB works the same when iterating and when checking the build;
      // production headers stay the app server's job. `mergeConfig` would let a
      // plugin override the app's config, so set only the headers the app left
      // unset (header names are case-insensitive) and never clobber an app's own
      // COOP/COEP. Vite resolves `preview.headers ?? server.headers`, so preview
      // is only filled when the app set preview headers itself; otherwise it
      // inherits the dev headers — the app's own plus the ones filled here.
      const app = userConfig as {
        server?: { headers?: Record<string, string> };
        preview?: { headers?: Record<string, string> };
      };
      const server = missingIsolationHeaders(app.server?.headers);
      const preview = app.preview?.headers && missingIsolationHeaders(app.preview.headers);
      return {
        ...gates,
        ...(server && { server: { headers: server } }),
        ...(preview && { preview: { headers: preview } }),
      };
    },
    configResolved(config) {
      isServe = config.command === "serve";
      projectRoot = config.root;
      assetsDir = (config as { build?: { assetsDir?: string } }).build?.assetsDir ?? "assets";
      witnessClosing = false;
      // Seed `.unworklet/` SYNCHRONOUSLY here so the consumer's `extends` target
      // exists before Vite/Rolldown reads the tsconfig at build start (an async
      // write loses that race — the first build would fail with "Tsconfig not
      // found"). The async pass then fills the witness with the real per-processor
      // types as each `?worklet` loads.
      seedUnworkletDir(projectRoot);
      // Dev internal URLs (= `/@id/...`, `/__unworklet/...`) must be
      // request-path absolute so the middleware's `startsWith(...)` match
      // works. Vite documents `base` may be `'./'` / `''` (= relative,
      // for embedded deployment); in that case the dev server still serves
      // from the absolute origin root, so we fall back to `'/'` for
      // building internal URLs. Absolute bases (= `'/'` / `'/sub/'`) are
      // preserved so sub-path deployments under a dev server also work.
      if (config.base.startsWith("/")) {
        basePath = config.base.endsWith("/") ? config.base : `${config.base}/`;
      } else {
        basePath = "/";
      }
      // The resolved `server.headers` already merge the app's COOP/COEP with the
      // ones this plugin's `config` hook injected, so this is the single source of
      // truth for the page's effective COEP. The DevTools panel iframe mirrors it
      // (see `configureServer`); undefined here means the page is not isolated and
      // the panel needs no COEP.
      const resolvedHeaders =
        (config as { server?: { headers?: Record<string, string> } }).server?.headers ?? {};
      pageCoep = headerValue(resolvedHeaders, "Cross-Origin-Embedder-Policy");
      if (!isServe) {
        workletWitness.clear();
        return writeWorkletsWitness();
      }
    },
    transformIndexHtml() {
      if (!isServe || !devtoolsActive) return;
      // Dev page bridge (zero-config, serve-only): expose the live-node registry
      // + snapshot codec on the page so the DevTools panel — and chrome-devtools
      // verification — can X-ray each node's linear memory. No application code
      // is involved; the plugin injects this automatically.
      // Inject by `src` to a virtual module (`\0` → `__x00__` is Vite's URL
      // encoding for virtual ids) so Vite resolves the bridge's bare imports
      // through the normal pipeline.
      return [
        {
          tag: "script",
          attrs: {
            type: "module",
            src: `${basePath}@id/__x00__${DEVBRIDGE_ID.slice(1)}`,
          },
          injectTo: "head",
        },
      ];
    },
    configureServer(server) {
      viteDevServer = server as unknown as ViteDevServerLike;
      witnessRefresh = Promise.resolve();
      refreshDevWitness = (file) => {
        if (witnessClosing) return witnessRefresh;
        witnessRefresh = witnessRefresh.then(async () => {
          if (witnessClosing || !projectRoot || !existsSync(projectRoot)) return;
          if (file) {
            for (const mod of server.moduleGraph.getModulesByFile(file) ?? []) {
              server.moduleGraph.invalidateModule(mod);
            }
          }
          const sources = new Set<string>();
          for (const { source, importer } of discoverWorkletImports(projectRoot)) {
            const query = detectWorkletQuery(source);
            if (query) sources.add(resolveAgainstImporter(query.basePath, importer)!);
          }
          const importerUrls = new Set<string>();
          for (const source of allowedSources) {
            const mod = server.moduleGraph.getModuleById(`${VIRTUAL_ID_PREFIX}${source}`);
            for (const importer of mod?.importers ?? []) {
              if (!importer.file || existsSync(importer.file)) importerUrls.add(importer.url);
            }
          }
          const currentImporters = new Set<string>();
          for (const url of importerUrls) {
            try {
              // Transforming refreshes Vite's import edges without executing application code.
              if (await server.transformRequest(url)) currentImporters.add(url);
            } catch {
              // An importer being edited must not preserve an obsolete edge.
            }
          }
          for (const source of allowedSources) {
            const mod = server.moduleGraph.getModuleById(`${VIRTUAL_ID_PREFIX}${source}`);
            if (
              [...(mod?.importers ?? [])].some((importer) => currentImporters.has(importer.url))
            ) {
              sources.add(source);
            }
          }
          for (const source of workletWitness.keys()) {
            if (!sources.has(source) || !existsSync(source)) {
              workletWitness.delete(source);
            }
          }
          activeSources = sources;
          for (const source of sources) {
            try {
              const mod = await ssrLoadSource(viteDevServer!, source);
              workletWitness.set(source, pickCompiledProcessor(mod, source).processor.worklet);
            } catch {
              // An invalid or deleted source must not keep a precise, stale contract.
              workletWitness.delete(source);
            }
          }
          await writeWorkletsWitness();
        });
        return witnessRefresh;
      };
      // DevTools panel iframe COEP (serve-only). The `@vitejs/devtools` host serves
      // the panel SPA as a static iframe at `/__unworklet/`, and its static
      // middleware sets only content headers — never COEP. A cross-origin-isolated
      // page (= the default, so `SharedArrayBuffer` works) blocks every embedded
      // iframe that lacks its own COEP header, so the panel "refused to connect".
      // Mirror the page's COEP onto the panel responses so the iframe is embeddable
      // while the page stays isolated. This plugin is `enforce: "pre"` and the
      // devtools host is `enforce: "post"`, so this middleware is registered — and
      // runs — before the host's static serve: the header set here is still on the
      // response when the host pipes the file. Skipped when the page has no COEP.
      const coep = pageCoep;
      if (coep) {
        server.middlewares.use((req, res, next) => {
          const pathOnly = req.url?.split("?", 1)[0];
          if (pathOnly?.startsWith("/__unworklet/")) {
            res.setHeader("Cross-Origin-Embedder-Policy", coep);
          }
          next();
        });
      }
      // Dev-mode middleware = serve compiled WASM bytes at a hash-pinned URL.
      // The worklet entry JS is **not** served here — it goes through
      // Vite's module pipeline (= `\0unworklet-worklet:` virtual id under
      // `/@id/`) so Vite's resolver + transform can rewrite the bare
      // `@unworklet/core/worklet` import to a browser-safe URL. Serving
      // a raw template from custom middleware skips Vite's transform step
      // entirely and the worklet realm would crash on the bare specifier.
      //
      // The URL carries a revision hash so a save between
      // `audioWorklet.addModule(moduleUrl)` and `fetch(wasmUrl)` cannot
      // pair stale inline meta with new WASM bytes — both URLs minted
      // inside a single `createNode` call share the same revision token.
      const devUrlBase = `${basePath}${DEV_URL_PREFIX}/`;
      server.middlewares.use((req, res, next) => {
        if (!req.url) return next();
        const queryIdx = req.url.indexOf("?");
        const pathOnly = queryIdx < 0 ? req.url : req.url.slice(0, queryIdx);
        if (!pathOnly.startsWith(devUrlBase)) return next();
        const rest = pathOnly.slice(devUrlBase.length);
        // Expect `<encoded>/<hash>/wasm`. Any other shape is not ours.
        const segments = rest.split("/");
        if (segments.length !== 3) return next();
        const [encoded, hash, part] = segments as [string, string, string];
        if (part !== "wasm") return next();
        if (!/^[0-9a-f]{8}$/.test(hash)) return next();
        const sourcePath = (() => {
          try {
            return decodeSourceFromDevUrl(encoded);
          } catch {
            return null;
          }
        })();
        if (!sourcePath) return next();
        // Allowlist gate = only paths the plugin itself accepted via
        // `?worklet` resolveId may be served by the middleware.
        if (!allowedSources.has(sourcePath)) return next();

        (async (): Promise<void> => {
          // Prefer the in-memory snapshot for the requested revision so a
          // race between save + outstanding fetch resolves to the matching
          // WASM bytes (= no skew with the moduleUrl's inlined meta). If
          // the requested revision rolled out of the ring, fall through to
          // a fresh compile (last-resort = strict newer-than-cache request).
          let bytes: Uint8Array | undefined = findSnapshot(sourcePath, hash)?.wasm;
          if (!bytes) {
            // The middleware was registered via `configureServer`, which
            // captured `viteDevServer` in the same call. By the time a
            // request reaches here it is guaranteed non-null = assert
            // rather than carry a dead `importFresh` fallback branch
            // that the dev path can never reach.
            const sourceModule = await ssrLoadSource(viteDevServer!, sourcePath);
            const { exportName, processor } = pickCompiledProcessor(sourceModule, sourcePath);
            const result = await compile(processor);
            const freshMeta = extractWorkletMeta(
              result.graph as unknown as Parameters<typeof extractWorkletMeta>[0],
            );
            const freshHash = computeRevisionHash(result.wasm, freshMeta, exportName);
            recordSnapshot(sourcePath, {
              hash: freshHash,
              wasm: result.wasm,
              meta: freshMeta,
              processorName: computeProcessorName(exportName, sourcePath, freshHash),
            });
            if (freshHash !== hash) {
              // Revision the client asked for is gone; signal a hard
              // failure instead of silently serving a different binary.
              res.statusCode = 410;
              res.end(`unworklet: revision ${hash} no longer available (now ${freshHash})`);
              return;
            }
            bytes = result.wasm;
          }
          res.setHeader("Content-Type", "application/wasm");
          res.setHeader("Cache-Control", "no-cache");
          res.end(Buffer.from(bytes));
        })().catch((err: unknown) => {
          console.error("[@unworklet/unplugin] middleware error:", err);
          res.statusCode = 500;
          res.end(String(err));
        });
      });
    },
    async watchChange(file, change) {
      if (isServe && change.event !== "update" && !file.includes("/.unworklet/")) {
        await refreshDevWitness?.(file);
      }
    },
    transform(code, id) {
      // The page's Vite dev defines do not reach AudioWorkletGlobalScope.
      if (isServe) {
        const selfcheck = defineDevSelfcheck(code, id);
        if (selfcheck) return selfcheck;
      }
      // Lower a `.uwk.ts` sugar source to plain core `.ts` before any downstream
      // loader / bundler evaluates it. `enforce: "pre"` runs this ahead of Vite's
      // own TS→JS transform, and it covers every Vite-pipeline evaluation of the
      // source at once: dev `ssrLoadModule`, the dev WASM middleware, and the
      // consumer-bundle re-import emitted by `load`. (The build path's raw Node
      // `import()` does not run transforms — `loadProcessorModuleFresh` lowers
      // there.) The `?worklet` / `?t=` / `?v=` query suffix is stripped first.
      //
      // Skip the plugin's OWN virtual modules: their id is `\0unworklet:<source>`
      // (Vite's `\0` virtual-module convention), so it ends in the source path —
      // possibly `.uwk.ts` — but the code is the already-generated augmented JS,
      // not raw sugar. Lowering it would throw `uwk-no-process`.
      if (id.startsWith("\0")) return undefined;
      const queryIdx = id.indexOf("?");
      const filePath = queryIdx < 0 ? id : id.slice(0, queryIdx);
      if (!isUwkSource(filePath)) return undefined;
      try {
        return { code: lowerUwkSource(filePath, code), map: null };
      } catch (err) {
        // Surface a LowerError (or any lowering failure) as a Vite diagnostic
        // anchored at the source rather than crashing the dev server / build.
        this.error(err instanceof Error ? err.message : String(err));
      }
    },
    resolveId(source, importer) {
      if (source === DEVBRIDGE_ID) return source;
      if (source.startsWith(WORKLET_ENTRY_PREFIX)) return source;
      if (source.startsWith(COMPILE_WORKER_PREFIX)) return source;
      const detect = detectWorkletQuery(source);
      if (!detect) return undefined;
      const resolved = resolveAgainstImporter(detect.basePath, importer);
      if (!resolved) return undefined;
      allowedSources.add(resolved);
      return `${VIRTUAL_ID_PREFIX}${resolved}`;
    },
    async load(id) {
      if (id === DEVBRIDGE_ID) {
        // The DevTools page bridge, served as a real module so Vite rewrites its
        // bare imports. Dev-only + injected by the plugin (the app writes no
        // devtools code). It (1) exposes the live-node registry + snapshot codec
        // for later live-state X-ray, and (2) captures the live audio-graph
        // topology by monkey-patching AudioNode.connect/disconnect, then pushes
        // it to the server via the `unworklet:page-graph-update` action RPC. No WASM
        // memory is read here — this is Web-Audio graph structure only.
        return `
import { getDevNodes, onDevNodesChanged } from "@unworklet/core/dev";
import { decodeScalar, decodeTypedArray } from "@unworklet/core";
import { appendBounded, downsampleTo, drainInjects, foldProxyGraph, frameLevels, normalizeFreqDb, slotMemory, splitSlots, toLoggableMidiEvent, toSendableMidiEvent } from "@unworklet/unplugin/devbridge";
import { getDevToolsClientContext } from "@vitejs/devtools-kit/client";

globalThis.__unworklet_getDevNodes = getDevNodes;
globalThis.__unworklet_decodeScalar = decodeScalar;
globalThis.__unworklet_decodeTypedArray = decodeTypedArray;

const ids = new WeakMap();
let seq = 0;
const seen = new Set();
const edges = new Map();
const idOf = (n) => {
  let id = ids.get(n);
  if (id === undefined) { id = "n" + seq++; ids.set(n, id); seen.add(n); }
  return id;
};

const buildGraph = () => {
  // Extract plain graph data (ids + labels + the proxy-owner map) from the live
  // AudioNodes, then let foldProxyGraph (unit-tested) splice the internal input
  // proxies out so the graph shows exactly the connections the app wrote.
  const uw = new Map();        // AudioWorkletNode -> { label, inputs, outputs }
  const proxyOwner = {};       // proxyGainId -> owning unworklet node id
  const liveIds = new Set();   // node ids that should remain in the graph
  for (const h of getDevNodes()) {
    const awn = h.node.node;
    const ins = h.node.inputs || {};
    uw.set(awn, {
      label: h.displayName || h.processorName,
      inputs: Object.keys(ins),
      outputs: Object.keys(h.node.outputs || {}),
    });
    const ownerId = idOf(awn);
    liveIds.add(ownerId);
    for (const k in ins) { const g = ins[k]; if (g) { proxyOwner[idOf(g)] = ownerId; liveIds.add(idOf(g)); } }
  }
  // A node stays in the graph only while it is a live unworklet node, one of its
  // input proxies, or an endpoint of a current edge. Anything else (a disposed
  // node, a disconnected standard node) is dropped — and freed from the seen/ids
  // maps so the capture doesn't leak every AudioNode for the page's lifetime.
  for (const e of edges.values()) { liveIds.add(e.from); liveIds.add(e.to); }
  const rawNodes = [];
  for (const n of [...seen]) {
    const id = idOf(n);
    if (!liveIds.has(id)) { seen.delete(n); ids.delete(n); continue; }
    const meta = uw.get(n);
    const type = (n.constructor && n.constructor.name) || "AudioNode";
    if (meta) {
      rawNodes.push({ id, label: meta.label, kind: "unworklet", audioNodeType: type, inputs: meta.inputs, outputs: meta.outputs });
    } else {
      rawNodes.push({ id, label: type, kind: "standard", audioNodeType: type });
    }
  }
  return foldProxyGraph(rawNodes, [...edges.values()], proxyOwner);
};

let client = null;
let pageId = "";
let ready = false;
let disposed = false;
let hidden = false;
let offConnection;
let clientTimer;
// Fire an RPC and swallow both a synchronous throw and an async rejection — a
// transient backend hiccup (or a second dev server stealing trust) must never
// surface as an unhandled promise rejection in the app's console.
const rpcCall = (name, data, expectedPageId = pageId) => {
  if (!client || !ready || expectedPageId !== pageId) return;
  const arg = { pageId, data };
  try {
    const r = client.rpc.call(name, arg);
    if (r && typeof r.catch === "function") r.catch(() => {});
  } catch (e) { /* dev only */ }
};
let pending = false;
const push = () => {
  if (pending) return;
  pending = true;
  queueMicrotask(() => {
    pending = false;
    rpcCall(${JSON.stringify(ANONYMOUS_RPC_PREFIX + "unworklet:page-graph-update")}, buildGraph());
  });
};

const endSession = () => {
  releaseInjectedMidi();
  if (pageId) {
    try { Promise.resolve(client.rpc.call(${JSON.stringify(ANONYMOUS_RPC_PREFIX + "unworklet:page-close")}, { pageId })).catch(() => {}); } catch (e) { /* dev only */ }
  }
  ready = false;
  pageId = "";
  clearTimeout(clientTimer);
  for (const queue of Object.values(injectQueues)) {
    queue.off?.();
    queue.off = undefined;
    queue.subscribed = false;
  }
  clearTimeout(stateTimer); stateTimer = null;
  clearTimeout(signalsTimer); signalsTimer = null;
  clearTimeout(midiTimer); midiTimer = null;
};
const startSession = async () => {
  if (disposed || hidden || !client || pageId) return;
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  pageId = id;
  injectQueues.scoped.lastSeq = 0;
  lastMidiSig = "";
  midiLog = [];
  try {
    const accepted = await client.rpc.call(${JSON.stringify(ANONYMOUS_RPC_PREFIX + "unworklet:page-open")}, { id, title: document.title, url: location.origin + location.pathname });
    if (!accepted) throw new Error("Page registration rejected");
    if (disposed || hidden || pageId !== id) return;
    ready = true;
    push(); startStatePoll(); startSignalsPoll(); startMidiPoll();
  } catch (e) {
    if (pageId === id) {
      pageId = "";
      clientTimer = setTimeout(() => { void startSession(); }, 1000);
    }
  }
};
let polls = 0;
const ensureClient = () => {
  if (disposed || client) return;
  client = getDevToolsClientContext() || null;
  if (client) {
    offConnection = client.rpc.events.on("connection:status", (status) => {
      if (status === "connected") void startSession();
      else endSession();
    });
    void startSession();
    return;
  }
  if (polls++ < 40) clientTimer = setTimeout(ensureClient, 100);
};

// Live state X-ray: poll each node's devDump on a gentle cadence, decode every
// slot, and push it to the server. Scalars carry their decoded value (i64 as a
// decimal string — JSON has no bigint); buffers carry their decoded elements,
// stride-downsampled to BUFFER_MAX_POINTS when large (the worklet already copied
// the full bytes — this only keeps the wire light, the audio thread is untouched).
const STATE_POLL_MS = 200;
const BUFFER_MAX_POINTS = 512;
let statePolling = false;
const pollState = async () => {
  if (statePolling || !ready) return;
  const expectedPageId = pageId;
  statePolling = true;
  try {
    const nodes = [];
    for (const h of getDevNodes()) {
      let slots;
      try { slots = (await h.devDump()).slots; } catch (e) { slots = []; }
      // splitSlots (unit-tested) decodes scalars + downsamples buffers.
      const { scalars, buffers } = splitSlots(slots, BUFFER_MAX_POINTS);
      nodes.push({ id: idOf(h.node.node), displayName: h.displayName || h.processorName, scalars, buffers });
    }
    rpcCall(${JSON.stringify(ANONYMOUS_RPC_PREFIX + "unworklet:page-state-update")}, { nodes }, expectedPageId);
  } finally {
    statePolling = false;
  }
};
let stateTimer = null;
const startStatePoll = () => {
  if (stateTimer !== null) return;
  const expectedPageId = pageId;
  const loop = async () => {
    if (!ready || pageId !== expectedPageId) return;
    await pollState();
    if (ready && pageId === expectedPageId) stateTimer = setTimeout(loop, STATE_POLL_MS);
  };
  stateTimer = setTimeout(loop, STATE_POLL_MS);
};

// Signals X-ray: tap an AnalyserNode on every unworklet output port and stream
// the live scope (time domain) + spectrum (frequency domain) + levels to the
// server. The analyser is a fan-out branch — it observes the signal without
// altering what reaches the speakers. Memory is a static one-shot devDump.
const SIGNALS_POLL_MS = 33;
const SCOPE_POINTS = 256;
const SPECTRUM_POINTS = 128;
const analysersByNode = new Map();
const memoryByNode = new Map();
const ensureAnalysers = (awn, outputs) => {
  let map = analysersByNode.get(awn);
  if (map) return map;
  map = new Map();
  const actx = awn.context;
  const names = Object.keys(outputs || {});
  const count = awn.numberOfOutputs || 0;
  for (let i = 0; i < count; i++) {
    const name = names[i] || ("out" + i);
    try {
      const analyser = actx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.4;
      // Connect through the ORIGINAL connect so the AudioNode.connect patch
      // below doesn't capture this devtools-owned tap as an application edge
      // (it would otherwise add a phantom AnalyserNode to the Audio Graph).
      realConnect.call(awn, analyser, i, 0);
      map.set(name, { analyser, index: i, time: new Float32Array(analyser.fftSize), freq: new Float32Array(analyser.frequencyBinCount) });
    } catch (e) { /* dev only: a node may reject the extra fan-out, skip it */ }
  }
  analysersByNode.set(awn, map);
  return map;
};
let signalsBusy = false;
const pollSignals = async () => {
  if (!ready) return;
  const expectedPageId = pageId;
  const nodes = [];
  const liveIds = new Set();
  const liveNodes = new Set();
  let actx = null;
  for (const h of getDevNodes()) {
    const awn = h.node.node;
    actx = awn.context;
    liveNodes.add(awn);
    const id = idOf(awn);
    liveIds.add(id);
    const map = ensureAnalysers(awn, h.node.outputs);
    const ports = [];
    for (const [name, slot] of map) {
      slot.analyser.getFloatTimeDomainData(slot.time);
      slot.analyser.getFloatFrequencyData(slot.freq);
      const lv = frameLevels(slot.time);
      ports.push({ name, time: downsampleTo(slot.time, SCOPE_POINTS), freq: normalizeFreqDb(slot.freq, SPECTRUM_POINTS), rms: lv.rms, peak: lv.peak });
    }
    let mem = memoryByNode.get(id);
    if (!mem) {
      try { mem = slotMemory((await h.devDump()).slots); memoryByNode.set(id, mem); }
      catch (e) { mem = { entries: [], totalBytes: 0 }; }
    }
    nodes.push({ id, displayName: h.displayName || h.processorName, ports, memory: mem.entries, memoryBytes: mem.totalBytes });
  }
  // Drop cached memory layouts for nodes no longer live so this strong map does
  // not retain an entry per disposed node for the page's lifetime as ids climb
  // across processor recreation (mirrors the frame reconcile in useLiveSignals).
  for (const k of memoryByNode.keys()) if (!liveIds.has(k)) memoryByNode.delete(k);
  for (const [node, taps] of analysersByNode) {
    if (liveNodes.has(node)) continue;
    for (const { analyser } of taps.values()) { try { realDisconnect.call(node, analyser); } catch (e) { /* dev only */ } }
    analysersByNode.delete(node);
  }
  const context = actx
    ? { sampleRate: actx.sampleRate || 0, baseLatencyMs: (actx.baseLatency || 0) * 1000, outputLatencyMs: (actx.outputLatency || 0) * 1000 }
    : { sampleRate: 0, baseLatencyMs: 0, outputLatencyMs: 0 };
  rpcCall(${JSON.stringify(ANONYMOUS_RPC_PREFIX + "unworklet:page-signals-update")}, { nodes, context }, expectedPageId);
};
let signalsTimer = null;
const startSignalsPoll = () => {
  if (signalsTimer !== null) return;
  const expectedPageId = pageId;
  const loop = async () => {
    if (!ready || pageId !== expectedPageId) return;
    if (!signalsBusy) { signalsBusy = true; try { await pollSignals(); } finally { signalsBusy = false; } }
    if (ready && pageId === expectedPageId) signalsTimer = setTimeout(loop, SIGNALS_POLL_MS);
  };
  signalsTimer = setTimeout(loop, SIGNALS_POLL_MS);
};

// MIDI X-ray: tap onEvent on every outbound port for the live log, read each
// port's real overflow counter, and drain a server-seq'd inject queue into
// node.midi[port].send so the virtual keyboard plays the real worklet.
const MIDI_TYPES = ["noteOn", "noteOff", "cc", "pitchBend", "programChange", "channelPressure", "aftertouch", "systemRealtime", "sysex"];
const MIDI_LOG_MAX = 200;
const MIDI_POLL_MS = 150;
let midiLog = [];
let midiSeq = 0;
let lastMidiSig = "";
const midiTapped = new Map();
const injectQueues = {
  scoped: { key: "unworklet:page-midi-inject", scoped: true, lastSeq: 0, subscribed: false },
  raw: { key: "unworklet:midi-inject", scoped: false, lastSeq: 0, subscribed: false },
};
const injectedNotes = new Map();
const NOTE_HOLD_CONTROLLERS = new Set([64, 66, 69]);
const injectedHolds = new Map();
const trackInjectedMidi = (port, event) => {
  if (event.type === "cc") {
    let holds = injectedHolds.get(port);
    const key = event.channel + ":" + event.controller;
    if (NOTE_HOLD_CONTROLLERS.has(event.controller)) {
      if (event.value >= 64) {
        if (!holds) { holds = new Map(); injectedHolds.set(port, holds); }
        holds.set(key, { channel: event.channel, controller: event.controller });
      } else holds?.delete(key);
    } else if (holds && event.controller === 121) {
      for (const [key, hold] of holds) if (hold.channel === event.channel) holds.delete(key);
    }
    if (holds?.size === 0) injectedHolds.delete(port);
  }
  let notes = injectedNotes.get(port);
  const key = event.channel + ":" + event.note;
  if (event.type === "noteOn" && event.velocity > 0) {
    if (!notes) { notes = new Map(); injectedNotes.set(port, notes); }
    notes.set(key, { channel: event.channel, note: event.note, count: (notes.get(key)?.count || 0) + 1 });
  } else if (notes) {
    if (event.type === "noteOff" || (event.type === "noteOn" && event.velocity === 0)) {
      const held = notes.get(key);
      if (held && --held.count === 0) notes.delete(key);
    } else if (event.type === "cc" && (event.controller === 120 || event.controller === 123)) {
      for (const [key, note] of notes) if (note.channel === event.channel) notes.delete(key);
    }
    if (notes.size === 0) injectedNotes.delete(port);
  }
};
const releaseInjectedMidi = (livePorts) => {
  for (const [port, notes] of injectedNotes) {
    if (livePorts?.has(port)) continue;
    // Keep the exact port reference: a replacement node or page must never receive cleanup.
    for (const [key, held] of notes) {
      const count = held.count;
      for (let i = 0; i < count; i++) {
        try {
          port.send({ type: "noteOff", channel: held.channel, note: held.note, velocity: 0 });
          held.count--;
        } catch (e) { /* dev only */ }
      }
      if (held.count === 0) notes.delete(key);
    }
    if (notes.size === 0) injectedNotes.delete(port);
  }
  for (const [port, holds] of injectedHolds) {
    if (livePorts?.has(port)) continue;
    for (const [key, { channel, controller }] of holds) {
      try {
        port.send({ type: "cc", channel, controller, value: 0 });
        holds.delete(key);
      } catch (e) { /* dev only */ }
    }
    if (holds.size === 0) injectedHolds.delete(port);
  }
};
const tapMidiOut = (h) => {
  const awn = h.node.node;
  if (midiTapped.has(awn)) return;
  const subscriptions = [];
  midiTapped.set(awn, subscriptions);
  const id = idOf(awn);
  const midi = h.node.midi || {};
  for (const pm of h.midiPorts || []) {
    if (pm.direction !== "out") continue;
    const port = midi[pm.name];
    if (!port || typeof port.onEvent !== "function") continue;
    for (const t of MIDI_TYPES) {
      try {
        subscriptions.push(port.onEvent(t, (e) => {
          if (!ready) return;
          midiLog = appendBounded(midiLog, { seq: ++midiSeq, ts: Date.now(), dir: "out", nodeId: id, port: pm.name, event: toLoggableMidiEvent(e) }, MIDI_LOG_MAX);
        }));
      } catch (err) { /* dev only */ }
    }
  }
};
const findHandleById = (id) => {
  for (const h of getDevNodes()) { if (idOf(h.node.node) === id) return h; }
  return null;
};
const ensureMidiInjectSub = () => {
  if (!client || !client.rpc || !client.rpc.sharedState) return;
  for (const queue of Object.values(injectQueues)) {
    if (queue.subscribed) continue;
    queue.subscribed = true;
    const expectedPageId = pageId;
    client.rpc.sharedState.get(queue.key).then((shared) => {
      if (!ready || pageId !== expectedPageId) return;
      const onInject = (state) => {
        if (!ready || pageId !== expectedPageId) return;
        const cmds = (state && state.commands) || [];
        const drained = drainInjects(cmds, queue.lastSeq);
        queue.lastSeq = drained.lastSeq;
        for (const c of drained.fresh) {
          if (queue.scoped && c.pageId !== pageId) continue;
          const h = findHandleById(c.nodeId);
          if (!h || (queue.scoped && !(h.midiPorts || []).some((p) => p.name === c.port && p.direction === "in"))) continue;
          const port = (h.node.midi || {})[c.port];
          if (!port || typeof port.send !== "function") continue;
          // Panel events arrive RPC-serialized (sysex data = number[]); convert
          // to the Uint8Array shape send() expects, refusing malformed bytes
          // rather than letting Uint8Array.from wrap them into a different message.
          const sendable = toSendableMidiEvent(c.event);
          if (!sendable) { console.warn("unworklet devtools: dropped malformed MIDI inject", c.event); continue; }
          try {
            port.send(sendable);
            trackInjectedMidi(port, sendable);
            midiLog = appendBounded(midiLog, { seq: ++midiSeq, ts: Date.now(), dir: "inject", nodeId: c.nodeId, port: c.port, event: toLoggableMidiEvent(sendable) }, MIDI_LOG_MAX);
          } catch (err) { /* dev only */ }
        }
      };
      onInject(shared.value());
      queue.off = shared.on("updated", onInject);
    }).catch(() => { if (pageId === expectedPageId) queue.subscribed = false; });
  }
};
const pollMidi = () => {
  if (!ready) return;
  ensureMidiInjectSub();
  const ports = [];
  const liveNodes = new Set();
  const liveInputs = new Set();
  for (const h of getDevNodes()) {
    liveNodes.add(h.node.node);
    tapMidiOut(h);
    const id = idOf(h.node.node);
    const midi = h.node.midi || {};
    for (const pm of h.midiPorts || []) {
      if (pm.direction === "in" && midi[pm.name]) liveInputs.add(midi[pm.name]);
      let overflow = 0;
      try { const p = midi[pm.name]; if (p && p.diagnostics) overflow = p.diagnostics.overflowCount() || 0; } catch (e) { /* dev only */ }
      ports.push({ nodeId: id, node: h.displayName || h.processorName, name: pm.name, direction: pm.direction, overflow });
    }
  }
  releaseInjectedMidi(liveInputs);
  for (const [node, subscriptions] of midiTapped) {
    if (!liveNodes.has(node)) { for (const off of subscriptions) off(); midiTapped.delete(node); }
  }
  // Only push when ports / overflow / log actually changed — avoids re-rendering
  // the panel every poll while the app is idle (no MIDI traffic).
  const sig = JSON.stringify({ ports, log: midiLog });
  if (sig === lastMidiSig) return;
  lastMidiSig = sig;
  rpcCall(${JSON.stringify(ANONYMOUS_RPC_PREFIX + "unworklet:page-midi-update")}, { ports, log: midiLog });
};
let midiTimer = null;
const startMidiPoll = () => {
  if (midiTimer !== null) return;
  const loop = () => { pollMidi(); if (ready) midiTimer = setTimeout(loop, MIDI_POLL_MS); };
  midiTimer = setTimeout(loop, MIDI_POLL_MS);
};

const AN = AudioNode.prototype;
const realConnect = AN.connect;
const realDisconnect = AN.disconnect;
AN.connect = function (target) {
  const r = realConnect.apply(this, arguments);
  if (target instanceof AudioNode) {
    const from = idOf(this), to = idOf(target);
    // Track the source output AND destination input so disconnect overloads drop
    // exactly the right edges. The graph id stays from>to (foldProxyGraph dedups
    // on it); the map key carries out:in so parallel connections coexist.
    const out = (typeof arguments[1] === "number") ? arguments[1] : 0;
    const inp = (typeof arguments[2] === "number") ? arguments[2] : 0;
    edges.set(from + ">" + to + "#" + out + ":" + inp, { id: from + ">" + to, from, to, out, in: inp });
    push();
  }
  return r;
};
// Re-attach a node's DevTools analyser tap(s) after the app's own disconnect
// severs them — a tap shares the node's output, so disconnect() / disconnect(output)
// cut it too, and ensureAnalysers() returns the cached (now-detached) analyser.
// Without this the Signals panel would poll a dead analyser and show stale data.
const isLiveDevNode = (node) => {
  for (const h of getDevNodes()) if (h.node && h.node.node === node) return true;
  return false;
};
const reattachTaps = (node, outputIndex) => {
  const map = analysersByNode.get(node);
  if (!map) return;
  // A zero-arg disconnect during dispose() (the handle is unregistered first)
  // must NOT re-wire taps onto a dead node — drop them so disposed nodes don't
  // accumulate detached analyser subgraphs across play/stop cycles.
  if (outputIndex === null && !isLiveDevNode(node)) { analysersByNode.delete(node); return; }
  for (const slot of map.values()) {
    if (outputIndex !== null && slot.index !== outputIndex) continue;
    try { realConnect.call(node, slot.analyser, slot.index, 0); } catch (e) { /* dev only */ }
  }
};
AN.disconnect = function (target) {
  const r = realDisconnect.apply(this, arguments);
  const from = idOf(this);
  // Mirror every AudioNode.disconnect overload so the captured graph never keeps
  // an edge the real graph dropped.
  const removeWhere = (pred) => {
    for (const [k, e] of [...edges]) if (e.from === from && pred(e)) edges.delete(k);
  };
  if (arguments.length === 0) { removeWhere(() => true); reattachTaps(this, null); }
  else if (typeof target === "number") { removeWhere((e) => e.out === target); reattachTaps(this, target); }
  else if (target instanceof AudioNode) {
    const to = idOf(target);
    const out = (typeof arguments[1] === "number") ? arguments[1] : null;
    const inp = (typeof arguments[2] === "number") ? arguments[2] : null;
    removeWhere((e) => e.to === to && (out === null || e.out === out) && (inp === null || e.in === inp));
    // disconnect(destinationNode, ...) targets the destination, never the tap.
  }
  push();
  return r;
};

const offNodes = onDevNodesChanged(push);
const onPageHide = () => { hidden = true; endSession(); };
const onPageShow = () => {
  hidden = false;
  if (client) void startSession();
  else {
    clearTimeout(clientTimer);
    polls = 0;
    ensureClient();
  }
};
addEventListener("pagehide", onPageHide);
addEventListener("pageshow", onPageShow);
if (import.meta.hot) import.meta.hot.dispose(() => {
  disposed = true;
  endSession();
  clearTimeout(clientTimer);
  offConnection?.();
  offNodes();
  removeEventListener("pagehide", onPageHide);
  removeEventListener("pageshow", onPageShow);
  AN.connect = realConnect;
  AN.disconnect = realDisconnect;
  for (const [node, taps] of analysersByNode) {
    for (const { analyser } of taps.values()) { try { realDisconnect.call(node, analyser); } catch (e) { /* dev only */ } }
  }
  analysersByNode.clear();
  for (const subscriptions of midiTapped.values()) for (const off of subscriptions) off();
  midiTapped.clear();
  memoryByNode.clear();
  seen.clear();
  edges.clear();
});
ensureClient();
`;
      }
      if (id.startsWith(COMPILE_WORKER_PREFIX)) {
        // The dev URL carries a `?v=<hash>` revision query so a new revision gets a
        // new URL (createNode caches compiles by URL); the module itself only names
        // the source. Trust boundary as for the worklet entry: only a source the
        // plugin accepted via `?worklet`, whose export the `?worklet` load recorded.
        const rest = id.slice(COMPILE_WORKER_PREFIX.length);
        const queryIdx = rest.indexOf("?");
        const sourcePath = queryIdx < 0 ? rest : rest.slice(0, queryIdx);
        const exportName = compileWorkerExports.get(sourcePath);
        if (exportName === undefined || (isServe && !allowedSources.has(sourcePath))) {
          return null;
        }
        return emitCompileWorkerModule(sourcePath, exportName, isServe);
      }
      if (id.startsWith(WORKLET_ENTRY_PREFIX)) {
        // The id can arrive with a `?v=<hash>` revision query in dev (=
        // Vite passes the full request id including query into `load`).
        // The query is the only way to look the right per-revision snapshot
        // up — drop the prefix, split off the query, keep going.
        const idAfterPrefix = id.slice(WORKLET_ENTRY_PREFIX.length);
        const queryIdx = idAfterPrefix.indexOf("?");
        const sourcePath = queryIdx < 0 ? idAfterPrefix : idAfterPrefix.slice(0, queryIdx);
        const query = queryIdx < 0 ? "" : idAfterPrefix.slice(queryIdx + 1);
        this.addWatchFile(sourcePath);

        if (isServe) {
          // Dev path = strictly snapshot-driven. Trust boundary: only
          // sourcePaths the plugin itself accepted via `?worklet`
          // `resolveId` may be evaluated. Vite exposes virtual ids as
          // `/@id/__x00__<rest>` so an unaudited client could otherwise
          // craft a request for any local file (= round-6 finding 1).
          if (!allowedSources.has(sourcePath)) {
            return null;
          }
          const params = new URLSearchParams(query);
          const requestedHash = params.get("v") ?? "";
          if (!/^[0-9a-f]{8}$/.test(requestedHash)) {
            return null;
          }
          const snap = findSnapshot(sourcePath, requestedHash);
          if (!snap) {
            // Revision rolled out of the ring. Refuse to silently emit a
            // template against a different revision (= would pair stale
            // meta with new WASM the same way round-5 was meant to close).
            // Returning `null` makes Vite respond 404, surfacing the skew
            // as a clean addModule() rejection on the consumer side.
            return null;
          }
          return emitWorkletTemplate({
            processorName: snap.processorName,
            meta: snap.meta,
          });
        }

        // The client module and emitted worklet must describe the same evaluation,
        // even if a helper changes while the bundler is producing the chunks.
        const { processorName, meta } = await loadBuildProcessor(sourcePath);
        return emitWorkletTemplate({
          processorName,
          meta,
        });
      }

      if (!id.startsWith(VIRTUAL_ID_PREFIX)) return undefined;
      const sourcePath = id.slice(VIRTUAL_ID_PREFIX.length);
      // Declare the virtual module's dependency on the source so vite invalidates
      // it when the file changes (= full-page reload picks up edits without
      // restarting the dev server).
      this.addWatchFile(sourcePath);
      const sourceModule = isServe
        ? viteDevServer
          ? await ssrLoadSource(viteDevServer, sourcePath)
          : await loadProcessorModuleFresh(sourcePath)
        : (await loadBuildProcessor(sourcePath)).sourceModule;
      // Dev mode: fan watch dependencies out across every transitive file
      // reachable from the processor source = a helper edit invalidates this
      // virtual module just like editing the entry would (= 07-unplugin.md
      // §3 dev/build symmetry).
      if (isServe && viteDevServer) {
        for (const dep of collectTransitiveDeps(viteDevServer, sourcePath)) {
          this.addWatchFile(dep);
        }
      }
      const { exportName, processor } = pickCompiledProcessor(sourceModule, sourcePath);
      compileWorkerExports.set(sourcePath, exportName);

      // Record this processor's compiled namespace and (re-)emit the aggregate
      // witness so the consumer's `node.params.<name>` (and friends) is typed.
      workletWitness.set(sourcePath, processor.worklet);
      await writeWorkletsWitness();

      const baseName = uniqueAssetBaseName(sourcePath);

      let moduleUrlExpr: string;
      let wasmUrlExpr: string;
      let compileWorkerUrlExpr: string;
      let processorName: string;
      let bakedSampleRate: number;

      if (isServe) {
        // Dev: compile up front so we can mint a revision token + cache the
        // snapshot. Both URLs carry the hash = `addModule(moduleUrl)` and
        // `fetch(wasmUrl)` inside a single `createNode()` always resolve to
        // the same compile snapshot, even if the author saves between the
        // two requests (= no inline-meta vs WASM byte skew).
        //
        // The worklet entry URL goes through Vite's `/@id/` virtual-module
        // route (= `__x00__` is vite's URL-safe encoding of the `\0` prefix
        // that marks virtual ids), so Vite's transform pipeline can resolve
        // the bare `@unworklet/core/worklet` import inside the emitted
        // template. Raw middleware output would skip that step and the
        // worklet realm would choke on the bare specifier.
        const result = await compile(processor);
        const devMeta = extractWorkletMeta(
          result.graph as unknown as Parameters<typeof extractWorkletMeta>[0],
        );
        const hash = computeRevisionHash(result.wasm, devMeta, exportName);
        const devProcessorName = computeProcessorName(exportName, sourcePath, hash);
        // Snapshot the full per-revision bundle = wasm + meta + processorName.
        // The worklet-entry virtual load and the wasm middleware both look
        // their per-request hash up here; both find the same artifacts or
        // both 410, so no path through createNode can pair a stale meta
        // with new bytes (= round-6 finding 2).
        recordSnapshot(sourcePath, {
          hash,
          wasm: result.wasm,
          meta: devMeta,
          processorName: devProcessorName,
        });

        const encoded = encodeSourceForDevUrl(sourcePath);
        const virtualWorkletId = `${WORKLET_ENTRY_PREFIX}${sourcePath}`;
        // `\0` → `__x00__` is Vite's standard URL encoding for virtual ids
        // (the dev server decodes it back into the null-byte prefix that
        // resolveId / load hooks see).
        const virtualWorkletUrlPath = `${basePath}@id/__x00__${virtualWorkletId.slice(1)}`;
        moduleUrlExpr = JSON.stringify(`${virtualWorkletUrlPath}?v=${hash}`);
        wasmUrlExpr = JSON.stringify(`${basePath}${DEV_URL_PREFIX}/${encoded}/${hash}/wasm`);
        compileWorkerUrlExpr = JSON.stringify(
          `${basePath}@id/__x00__${COMPILE_WORKER_PREFIX.slice(1)}${sourcePath}?v=${hash}`,
        );
        processorName = devProcessorName;
        bakedSampleRate = result.sampleRate;
      } else {
        // Build mode: emit chunk + asset via rolldown's `emitFile`. URLs are
        // resolved through `import.meta.ROLLUP_FILE_URL_<refId>` placeholders
        // which rolldown rewrites to `new URL(...)` at output time.
        const { result, processorName: buildProcessorName } = await loadBuildProcessor(sourcePath);
        const wasmRefId = this.emitFile({
          type: "asset",
          name: `${baseName}.wasm`,
          source: result.wasm,
        });
        const workletRefId = this.emitFile({
          type: "chunk",
          id: `${WORKLET_ENTRY_PREFIX}${sourcePath}`,
          name: `${baseName}.worklet`,
        });
        const compileWorkerRefId = this.emitFile({
          type: "chunk",
          id: `${COMPILE_WORKER_PREFIX}${sourcePath}`,
          name: `${baseName}.compile-worker`,
        });
        moduleUrlExpr = `import.meta.ROLLUP_FILE_URL_${workletRefId}`;
        wasmUrlExpr = `import.meta.ROLLUP_FILE_URL_${wasmRefId}`;
        compileWorkerUrlExpr = `import.meta.ROLLUP_FILE_URL_${compileWorkerRefId}`;
        processorName = buildProcessorName;
        bakedSampleRate = result.sampleRate;

        if (emitAnalysisArtifacts) {
          // Opt-in only (default false): the graph DAG serializes to hundreds
          // of MB for loop-heavy processors, and dist/ is what deploy pipelines
          // ship. Values are handed over unserialized so the gate can charge
          // the cap as it walks them and abandon one that cannot fit, rather
          // than building the string first and measuring it (issue #40).
          const { emit, skipped } = partitionAnalysisArtifacts([
            { name: `${baseName}.graph.json`, value: result.graph },
            { name: `${baseName}.memory.json`, value: result.memory },
            { name: `${baseName}.diagnostics.json`, value: result.diagnostics },
            { name: `${baseName}.schema-hash.json`, value: { schemaHash: result.schemaHash } },
          ]);
          // A fixed `fileName` per processor: assets named by `name` alone are
          // merged by content, so processors with identical artifacts (two
          // warning-free processors' `[]` diagnostics) lost theirs (issue #253).
          for (const artifact of emit) {
            this.emitFile({
              type: "asset",
              name: artifact.name,
              fileName: path.posix.join(assetsDir, artifact.name),
              source: artifact.source,
            });
          }
          for (const s of skipped) {
            console.warn(
              `@unworklet/unplugin: skipped analysis artifact ${s.name} — past the ${ANALYSIS_ARTIFACT_MAX_BYTES / 1024 / 1024} MB cap. The graph DAG scales with build-time-unrolled loops; consume it from a dev-side tool instead of dist/.`,
            );
          }
        }
      }

      // virtual module = re-import the user source to recover the
      // CompiledProcessor, then export a form whose worklet namespace carries
      // the bundler URLs (moduleUrl / wasmUrl / processorName). The function
      // entries (initialize / process / parameterDescriptors) are inherited
      // from the original namespace via spread. `processorName` was already
      // computed with the WASM and metadata revision hash (in each of the dev /
      // build branches), so different revisions of the same source never
      // collide on `registerProcessor`.
      return [
        `import { ${exportName} as __unworkletRaw } from ${JSON.stringify(sourcePath)};`,
        ``,
        `const __unworkletAugmented = {`,
        `  ...__unworkletRaw,`,
        `  worklet: {`,
        `    ...__unworkletRaw.worklet,`,
        `    moduleUrl: ${moduleUrlExpr},`,
        `    wasmUrl: ${wasmUrlExpr},`,
        `    processorName: ${JSON.stringify(processorName)},`,
        `    displayName: ${JSON.stringify(exportName)},`,
        `    bakedSampleRate: ${bakedSampleRate},`,
        `    compileWorkerUrl: ${compileWorkerUrlExpr},`,
        `  },`,
        `};`,
        ``,
        `export default __unworkletAugmented;`,
        ...(exportName === "default" ? [] : [`export { __unworkletAugmented as ${exportName} };`]),
        ``,
      ].join("\n");
    },
    async handleHotUpdate(ctx) {
      // A processor source edit must re-run the `?worklet` virtual module's
      // `load` (= recompile). `addWatchFile` alone does not invalidate the
      // virtual module here, so Vite serves the cached transform and edits are
      // not reflected until the dev server restarts. Explicitly invalidate the
      // virtual module and steer the HMR update to it: its importer's
      // `import.meta.hot.accept('...?worklet', ...)` then receives a freshly
      // compiled processor (= live-coding via `replaceProcessor`, `07-unplugin.md` §4).
      //
      // Which processor(s) does this edit affect? A processor edit affects itself;
      // a helper / subgraph edit (a `.uwk.ts` imported by a processor) affects every
      // processor whose transitive deps include it — so editing a subgraph file
      // recompiles the processors that instantiate it, not just the entry.
      const server = viteDevServer;
      const sources = new Set([...allowedSources, ...activeSources]);
      const affected = sources.has(ctx.file)
        ? [ctx.file]
        : isServe && server
          ? [...sources].filter((p) => collectTransitiveDeps(server, p).has(ctx.file))
          : [];
      if (refreshDevWitness && !ctx.file.includes("/.unworklet/")) {
        await refreshDevWitness(ctx.file);
      }
      if (affected.length === 0) return;
      // Re-evaluate each affected processor and re-emit the witness so the editor's
      // file watch refreshes node.params completions even with no browser attached
      // to drive an HMR `load` (best-effort: a parse error mid-edit must not break HMR).
      for (const proc of refreshDevWitness ? [] : affected) {
        try {
          const mod =
            isServe && server
              ? await ssrLoadSource(server, proc)
              : await loadProcessorModuleFresh(proc);
          workletWitness.set(proc, pickCompiledProcessor(mod, proc).processor.worklet);
        } catch {
          // keep the previous witness; the next successful edit refreshes it
        }
      }
      await writeWorkletsWitness();
      const mods = affected
        .map((proc) => ctx.server.moduleGraph.getModuleById(`${VIRTUAL_ID_PREFIX}${proc}`))
        .filter((m): m is NonNullable<typeof m> => m != null);
      for (const m of mods) ctx.server.moduleGraph.invalidateModule(m);
      // Vite must also timestamp the changed raw modules so the wrapper's imports
      // bypass the browser ESM cache, including edits to transitive helpers.
      return mods.length > 0 ? [...new Set([...ctx.modules, ...mods])] : undefined;
    },
    devtools: {
      setup: async (ctx) => {
        // This hook fires only when the `@vitejs/devtools` host is present in the
        // config — which is exactly when `@vitejs/devtools-kit` is installed and
        // browser-resolvable. Gate the page-bridge injection on it so apps without
        // the DevTools panel (examples, test runners) never get the bridge's
        // `@vitejs/devtools-kit/client` import, which they cannot resolve.
        devtoolsActive = true;
        const dispose = await setupDevtools(ctx, uiRoot);
        if (devtoolsClosing) dispose();
        else disposeDevtools = dispose;
      },
    },
  };
}

/**
 * unplugin wrapper. The plugin is authored against Vite's plugin context; routing
 * it through unplugin lets the package grow bundler-agnostic build entries
 * (webpack / rollup / esbuild) without a second implementation. For the `.vite()`
 * output unplugin keeps the plugin's native context untouched, so the produced
 * value is exactly what `buildVitePlugin` constructs. The dev-server features (HMR,
 * COOP/COEP, the WASM middleware, the DevTools bridge, witness generation) are
 * Vite-only by design and live under the `vite` key; lifting the portable
 * resolve/compile/emit hooks onto the universal surface is a later step (it needs a
 * per-bundler asset-emit strategy, since the build path relies on rolldown's
 * `emitFile` chunk + `import.meta.ROLLUP_FILE_URL_*`).
 */
const unworkletUnplugin = createUnplugin<UnworkletPluginOptions | undefined, false>((options) => ({
  name: "@unworklet/unplugin",
  enforce: "pre",
  // unplugin types its `vite` field against the real `vite` package's `Plugin`,
  // while this repo aliases `vite` → `@voidzero-dev/vite-plus-core`. The two `Plugin`
  // shapes are structurally identical but nominally distinct, so a direct assignment
  // overruns the structural-comparison depth; bridge the single boundary here. The
  // runtime value is exactly a Vite plugin (the hook tests exercise it).
  vite: buildVitePlugin(options) as unknown as UnpluginOptions["vite"],
}));

/**
 * The unworklet Vite plugin. Default export per Vite convention; also re-exported
 * as the named `unworkletPlugin` for explicit import.
 */
export default function unworklet(options?: UnworkletPluginOptions): Plugin {
  return unworkletUnplugin.vite(options) as unknown as Plugin;
}

export { unworklet as unworkletPlugin };

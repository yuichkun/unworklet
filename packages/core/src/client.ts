/**
 * Main-thread client surface (`05-client.md` §1 + §2).
 *
 * - `createNode(context, processor, options?)` — takes the `CompiledProcessor`
 *   augmented via `?worklet` and returns a typed `UnworkletNode<C>` after
 *   `addModule` + `fetch(wasmUrl)` + `new AudioWorkletNode(...)` + the readiness
 *   handshake. `audioWorklet.addModule` is cached per (context, moduleUrl) to
 *   prevent double registration.
 * - `UnworkletNode<C>` full surface = `node` / `inputs.<name>` /
 *   `outputs.<name>` / `params.<name>` / `state` / `events` / `messages` /
 *   `midi` / `snapshot` / `restore` / `onError` / `diagnostics` / `dispose()`.
 * - `inspect(blob)` — non-realtime free function (Q48); needs no `AudioContext`.
 */

import type {
  AudioPortDescriptor,
  BufferElementType,
  CompiledProcessor,
  CreateNodeOptions,
  EventSurface,
  InspectionResult,
  MidiEvent,
  MidiEventType,
  MidiPortSurface,
  NodeErrorEvent,
  ScalarType,
  StateValueProxy,
  UnworkletNode,
} from "./types.ts";
import { midiEventToWire, wireToMidiEvent } from "./midiWire.ts";
import { DEFAULT_RENDER_QUANTUM_SIZE } from "./dsl/constants.ts";
import { compileForContext } from "./runtimeCompile.ts";
import {
  EGRESS_HEADER_BYTES,
  EGRESS_POOL_COUNT,
  EGRESS_SECTION_HEADER_BYTES,
  alignUp4,
  egressPoolBufferBytes,
} from "./egressFrame.ts";
import { ringLeads, ringSlotIndex } from "./ringIndex.ts";
import { bindSabIngress, createSabIngressWriter, type SabIngressWriter } from "./sabIngress.ts";
import { captureOutRing, createOutRingSnapshot } from "./outRingSnapshot.ts";
import { decodeScalar, encodeScalar, type SnapshotSlot } from "./snapshot.ts";
import { decodeSnapshot, encodeSnapshot, inspectSnapshot, runMigrations } from "./snapshotBlob.ts";
import type { RestoreResult } from "./types.ts";
import {
  type DevDump,
  type DevNodeHandle,
  registerDevNode,
  unregisterDevNode,
} from "./devRegistry.ts";

// Dev-only gate (DevTools integration §4): the Vite plugin defines this as
// `true` in serve mode and `false` in build, so production tree-shakes the
// registry wiring. In source / tests it is an undeclared global until set on
// `globalThis`, hence the `typeof` guard at each use site.
declare const __UNWORKLET_DEVTOOLS__: boolean;

/**
 * Convert an i32 bit pattern in the publishShared region into its user-surface
 * type. `f32` reinterprets the bit pattern through a Float32Array, `bool` maps
 * 0/1 → boolean, `i32` passes through unchanged. Per Q42 the publishable types
 * are limited to f32 / i32 / bool, so this function covers every path. These
 * module-level temps are allocated once and reused: the main thread is outside
 * the audio-thread no-alloc invariant, but holding a shared buffer still avoids
 * per-call allocation under heavy polling.
 */
const F32_REINTERPRET_BUF = new ArrayBuffer(4);
const F32_REINTERPRET_FLOAT = new Float32Array(F32_REINTERPRET_BUF);
const F32_REINTERPRET_INT = new Int32Array(F32_REINTERPRET_BUF);

/**
 * Read a per-field value out of an event ring slot and reinterpret it as a
 * plain JS value. `wireType` is the type sealed at the first emit (Q71); on the
 * main thread the value is exposed as a plain JS value (number / boolean /
 * bigint) — the `Node<T>` form in `EmitPayload` exists only on the worklet
 * side, the main thread sees natural JS.
 */
function readEventFieldValue(
  view: DataView,
  byteOffset: number,
  wireType: ScalarType,
): number | boolean | bigint {
  switch (wireType) {
    case "i32":
      return view.getInt32(byteOffset, true);
    case "f32":
      return view.getFloat32(byteOffset, true);
    case "f64":
      return view.getFloat64(byteOffset, true);
    case "i64":
      return view.getBigInt64(byteOffset, true);
    case "bool":
      return view.getInt32(byteOffset, true) !== 0;
  }
}

/**
 * §4.3 — reinterpret the content bytes of a typed-array event field into a
 * fresh typed array of the matching element type (worklet→main; the main side
 * gets a natural JS typed array). `bytes` is copied via `slice` into a
 * non-shared, 0-aligned ArrayBuffer before a view is placed over it.
 */
function sliceTypedArray(bytes: Uint8Array, elementType: BufferElementType): ArrayBufferView {
  const copy = bytes.slice();
  switch (elementType) {
    case "f64":
      return new Float64Array(copy.buffer);
    case "u8":
      return copy;
    case "i32":
    case "bool":
      return new Int32Array(copy.buffer);
    case "i64":
      return new BigInt64Array(copy.buffer);
    case "f32":
      return new Float32Array(copy.buffer);
  }
}

function convertStateValue(bits: number, type: ScalarType): number | boolean {
  if (type === "f32") {
    F32_REINTERPRET_INT[0] = bits;
    return F32_REINTERPRET_FLOAT[0]!;
  }
  if (type === "bool") {
    return bits !== 0;
  }
  return bits; // i32 / anything else = pass through (per Q42 publishable types are limited to f32 / i32 / bool)
}

// Per-context `addModule` deduplication. The cache stores the in-flight (or
// settled) Promise itself, NOT just a "registered" flag — concurrent
// `createNode()` calls for the same `(context, moduleUrl)` would otherwise
// both miss the cache during the addModule round-trip and both call
// `audioWorklet.addModule(...)`, which then hits `registerProcessor()` twice
// with the same name (= MDN: duplicate name throws `NotSupportedError`).
const moduleCache = new WeakMap<object, Map<string, Promise<void>>>();

const addModuleOnce = (
  context: { audioWorklet: { addModule: (url: string) => Promise<void> } },
  url: string,
): Promise<void> => {
  const key = context as unknown as object;
  let perContext = moduleCache.get(key);
  if (!perContext) {
    perContext = new Map();
    moduleCache.set(key, perContext);
  }
  const existing = perContext.get(url);
  if (existing) return existing;
  // Drop a rejected entry so a subsequent call can retry (= a transient
  // network blip should not permanently poison this (context, url)).
  const promise = context.audioWorklet.addModule(url).catch((err: unknown) => {
    perContext!.delete(url);
    throw err;
  });
  perContext.set(url, promise);
  return promise;
};

/**
 * Fetch WASM bytes + asynchronously compile to a `WebAssembly.Module` on
 * the main thread. The compiled `Module` is structured-clone-safe (= W3C
 * wasm-web-api spec) and is what we hand off via
 * `AudioWorkletNodeOptions.processorOptions.module`, so the audio thread
 * only has to `new WebAssembly.Instance(module)` (= fast, deterministic
 * cost) instead of a sync `new WebAssembly.Module(bytes)` (= MDN
 * explicitly recommends the async path for production). First-quantum
 * glitch potential disappears + Chrome's 4KB sync-compile reject path is
 * sidestepped entirely.
 */
const fetchAndCompileWasm = async (url: string): Promise<WebAssembly.Module> => {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `unworklet: fetch(${JSON.stringify(url)}) for WASM bytes failed: ${response.status} ${response.statusText}`,
    );
  }
  // Use `WebAssembly.compileStreaming` when the response is the
  // `application/wasm` MIME — it skips the intermediate ArrayBuffer
  // copy in conformant browsers. Fall back to `WebAssembly.compile`
  // with the buffer for other content types / older engines.
  const ct = response.headers?.get?.("Content-Type") ?? "";
  if (typeof WebAssembly.compileStreaming === "function" && /application\/wasm\b/.test(ct)) {
    return await WebAssembly.compileStreaming(response);
  }
  const bytes = await response.arrayBuffer();
  return await WebAssembly.compile(bytes);
};

/**
 * Build per-`audioInput` AudioNode destinations. Each port gets a
 * pass-through `GainNode(gain=1)` pre-wired to the underlying
 * `AudioWorkletNode` at the correct input port index. Users write
 * `source.connect(node.inputs.main)` and Web Audio routes the signal through
 * the gain proxy onto the right worklet input port — no wrapper / monkey
 * patching is in the path, just standard `AudioNode.connect(...)`.
 *
 * Returned array is index-aligned with `inputs` so `dispose()` can tear
 * down each gain proxy with one pass.
 */
const buildInputProxies = (
  context: BaseAudioContext,
  node: AudioWorkletNode,
  inputs: readonly AudioPortDescriptor[],
): { handles: Record<string, AudioNode>; proxies: GainNode[] } => {
  const handles: Record<string, AudioNode> = {};
  const proxies: GainNode[] = [];
  for (let portIdx = 0; portIdx < inputs.length; portIdx++) {
    const desc = inputs[portIdx]!;
    const gain = context.createGain();
    gain.gain.value = 1;
    gain.connect(node, 0, portIdx);
    handles[desc.name] = gain;
    proxies.push(gain);
  }
  return { handles, proxies };
};

const buildOutputs = (
  node: AudioWorkletNode,
  outputs: readonly AudioPortDescriptor[],
): Record<string, { connect(target: AudioNode | AudioParam): void; disconnect(): void }> => {
  const result: Record<
    string,
    { connect(target: AudioNode | AudioParam): void; disconnect(): void }
  > = {};
  for (let portIdx = 0; portIdx < outputs.length; portIdx++) {
    const desc = outputs[portIdx]!;
    const idx = portIdx;
    result[desc.name] = {
      connect(target: AudioNode | AudioParam): void {
        // AudioWorkletNode.connect has overloads for AudioNode (= 3-arg)
        // and AudioParam (= 2-arg) destinations. AudioNode exposes a
        // `connect` method, AudioParam does not = duck-type discriminate
        // rather than `instanceof AudioNode` (avoids relying on globals
        // for offline / test environments).
        if (typeof (target as { connect?: unknown }).connect === "function") {
          node.connect(target as AudioNode, idx, 0);
        } else {
          node.connect(target as AudioParam, idx);
        }
      },
      disconnect(): void {
        node.disconnect(idx);
      },
    };
  }
  return result;
};

const buildParams = (
  node: AudioWorkletNode,
  params: readonly { name: string }[],
): Record<string, AudioParam> => {
  const result: Record<string, AudioParam> = {};
  for (const p of params) {
    const got = node.parameters.get(p.name);
    if (got) result[p.name] = got;
  }
  return result;
};

/**
 * Default timeout (ms) for the `createNode` ready handshake. Triggers a
 * reject if the worklet never posts `{ kind: "ready" }` or `{ kind:
 * "init-error" }` — last-resort safety net for cases the structured paths
 * miss (= bug in the worklet template, message dropped, etc.).
 */
const READY_TIMEOUT_MS = 10_000;

const awaitReady = (node: AudioWorkletNode): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    // `cleanup()` runs exactly once per settle path — it synchronously
    // removes both event listeners and clears the timer, so once it runs
    // the corresponding handler can no longer fire. No defensive
    // `if (settled) return` guard is needed in the handlers themselves.
    const cleanup = (): void => {
      node.port.removeEventListener("message", onMessage);
      node.removeEventListener("processorerror", onProcessorError);
      clearTimeout(timer);
    };
    const onMessage = (event: MessageEvent): void => {
      const data = event.data as { kind?: unknown; message?: unknown } | null | undefined;
      if (typeof data !== "object" || data === null) return;
      if (data.kind === "ready") {
        cleanup();
        resolve();
        return;
      }
      if (data.kind === "init-error") {
        cleanup();
        const message = typeof data.message === "string" ? data.message : "(no message)";
        reject(new Error(`unworklet: AudioWorkletProcessor initialize() failed: ${message}`));
      }
    };
    const onProcessorError = (event: Event): void => {
      cleanup();
      // `processorerror` carries no payload per MDN — surface what we can.
      const errEvent = event as ErrorEvent;
      const message = errEvent.message || "AudioWorkletProcessor constructor threw";
      reject(new Error(`unworklet: processorerror during init — ${message}`));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `unworklet: createNode() timed out after ${READY_TIMEOUT_MS}ms waiting for the worklet ready ack`,
        ),
      );
    }, READY_TIMEOUT_MS);
    node.port.addEventListener("message", onMessage);
    node.addEventListener("processorerror", onProcessorError);
    // Spec-compliant `MessagePort.start()` is a no-op when the port is
    // already started by `addEventListener('message', ...)` semantics, but
    // some polyfilled / older engines surface `InvalidStateError` here.
    // Wrap so the Promise rejects cleanly with cleanup instead of leaving
    // listeners + timer pinned.
    try {
      node.port.start();
    } catch (err) {
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });

/** Rate a compile targets when neither the context nor the namespace names one. */
const DEFAULT_COMPILE_SAMPLE_RATE = 48000;

/** "44100 Hz with 128-sample render quanta" — a compile target in error messages. */
const describeTarget = (sampleRate: number, renderQuantumSize: number): string =>
  `${sampleRate} Hz with ${renderQuantumSize}-sample render quanta`;

/**
 * Samples per render quantum of a context: `renderQuantumSize` where the engine
 * exposes it (a context created with `renderSizeHint`), else the Web Audio
 * default of 128.
 */
const contextRenderQuantumOf = (context: BaseAudioContext): number => {
  const size = (context as unknown as { renderQuantumSize?: unknown }).renderQuantumSize;
  return typeof size === "number" ? size : DEFAULT_RENDER_QUANTUM_SIZE;
};

/**
 * Contexts already warned about an unavailable SharedArrayBuffer, so the dev
 * notice fires once per AudioContext instead of once per node.
 */
const sabUnavailableWarned = new WeakSet<BaseAudioContext>();

export async function createNode<C>(
  context: BaseAudioContext,
  processor: CompiledProcessor<C>,
  options?: CreateNodeOptions<C>,
): Promise<UnworkletNode<C>> {
  const built = processor.worklet;
  const moduleUrl = built.moduleUrl;
  const wasmUrl = built.wasmUrl;
  const displayName = built.displayName;
  if (!moduleUrl) {
    throw new Error(
      "unworklet: createNode() requires processor.worklet.moduleUrl — import via `?worklet` or supply equivalent bundler URLs",
    );
  }
  if (!wasmUrl) {
    throw new Error(
      "unworklet: createNode() requires processor.worklet.wasmUrl — import via `?worklet` or supply equivalent bundler URLs",
    );
  }
  if (!built.processorName) {
    throw new Error(
      "unworklet: createNode() requires processor.worklet.processorName — import via `?worklet` or supply equivalent bundler URLs",
    );
  }

  // The WASM fixes its compile target: rate-dependent coefficients (a filter's
  // `tan(pi*fc/sr)`, a delay length, a phase increment) and the samples per call,
  // which size its I/O scratch and loops (the worklet runtime silences the node on
  // any other block length). A context created with a `renderSizeHint` renders
  // `renderQuantumSize` samples per call (absent on engines without the hint = the
  // Web Audio default of 128). A field the namespace lacks is not checked.
  const bakedSampleRate = built.bakedSampleRate;
  const bakedRenderQuantumSize = built.bakedRenderQuantumSize;
  const contextSampleRateRaw = (context as unknown as { sampleRate?: unknown }).sampleRate;
  const contextSampleRate =
    typeof contextSampleRateRaw === "number" ? contextSampleRateRaw : undefined;
  const contextRenderQuantumSize = contextRenderQuantumOf(context);
  const rateDiffers =
    bakedSampleRate !== undefined &&
    contextSampleRate !== undefined &&
    contextSampleRate !== bakedSampleRate;
  const quantumDiffers =
    bakedRenderQuantumSize !== undefined && contextRenderQuantumSize !== bakedRenderQuantumSize;

  let ns = built;
  let wasmModule: WebAssembly.Module;
  // The slot schema this node's snapshots and restores are keyed to: the
  // processor's own, or that of the declarations compiled for this context (a
  // declaration sized from the rate or quantum changes it).
  let nodeSchemaHash = processor.schemaHash;
  if (rateDiffers || quantumDiffers) {
    const target = {
      sampleRate: contextSampleRate ?? bakedSampleRate ?? DEFAULT_COMPILE_SAMPLE_RATE,
      renderQuantumSize: contextRenderQuantumSize,
    };
    if (built.compileWorkerUrl === undefined) {
      const compiledFor = describeTarget(
        bakedSampleRate ?? target.sampleRate,
        bakedRenderQuantumSize ?? target.renderQuantumSize,
      );
      throw new Error(
        `unworklet: createNode() — this processor was compiled for ${compiledFor}, but the ` +
          `AudioContext runs at ${describeTarget(target.sampleRate, target.renderQuantumSize)}. ` +
          `Its coefficients and loop lengths are fixed at compile time, and it carries no compile ` +
          `worker (\`worklet.compileWorkerUrl\`) to rebuild it for this context. Import it with ` +
          `\`?worklet\` (@unworklet/unplugin builds one), compile it for the context ` +
          `(\`compile(processor, { sampleRate, renderQuantumSize })\`, or ` +
          `\`compileSource(source, { sampleRate, renderQuantumSize })\` from @unworklet/lang/browser), ` +
          `or create the context at ${compiledFor}.`,
      );
    }
    // Compile for the context in the processor's compile worker; the returned
    // namespace describes the compiled layout, so every descriptor below is its.
    const compiled = await compileForContext(context, built, target);
    ns = compiled.ns;
    wasmModule = compiled.wasmModule;
    nodeSchemaHash = compiled.schemaHash;
  } else {
    await addModuleOnce(
      context as unknown as { audioWorklet: { addModule: (url: string) => Promise<void> } },
      moduleUrl,
    );
    wasmModule = await fetchAndCompileWasm(wasmUrl);
  }
  const processorName = ns.processorName!;
  // Samples per process() call of this node (bounds scheduled atSample offsets).
  const nodeRenderQuantumSize = ns.bakedRenderQuantumSize ?? contextRenderQuantumSize;

  const inputs = ns.inputs;
  const outputs = ns.outputs;
  const publishSlots = ns.publishSlots;
  const eventRings = ns.eventRings;
  const messageRings = ns.messageRings;
  const midiRings = ns.midiRings;

  // Detect the transport mode. Compute transport even when publishSlots is
  // empty — the event<T> / message<T> / midi SAB ringbuffer paths reuse the
  // same transport mode, which lines up with the already-declared diagnostics
  // surface.
  const sabAvailable =
    typeof SharedArrayBuffer === "function" &&
    typeof globalThis !== "undefined" &&
    (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
  const transportMode: "sab" | "postMessage" = sabAvailable ? "sab" : "postMessage";
  const egressAccessBuffer =
    sabAvailable && (eventRings.length > 0 || midiRings.some((ring) => ring.direction === "out"))
      ? new SharedArrayBuffer((eventRings.length + midiRings.length) * 4)
      : null;
  const egressAccess = egressAccessBuffer === null ? null : new Int32Array(egressAccessBuffer);
  const ingressAccessBuffer =
    sabAvailable && (messageRings.length > 0 || midiRings.some((ring) => ring.direction === "in"))
      ? new SharedArrayBuffer((messageRings.length + midiRings.length) * 4)
      : null;
  const ingressAccess = ingressAccessBuffer === null ? null : new Int32Array(ingressAccessBuffer);

  // Make the SAB fallback visible by default. `onError({ code: 'sab-unavailable' })`
  // is opt-in, so a dev who never subscribes would otherwise hit the slower
  // postMessage path with no signal. Warn once per context (not per node).
  if (!sabAvailable && !sabUnavailableWarned.has(context)) {
    sabUnavailableWarned.add(context);
    console.warn(
      "unworklet: SharedArrayBuffer is unavailable, so audio I/O falls back to a slower " +
        "postMessage transport. This usually means the page is not cross-origin isolated — serve " +
        "Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: credentialless " +
        "to enable it (@unworklet/unplugin sets these on the dev server by default).",
    );
  }

  // 12 bytes per publish slot (= 4 byte publishShared + 8 byte publishCounters).
  // Allocate only under SAB — on the postMessage path structured clone gives
  // main / worklet separate ArrayBuffer instances, so they cannot mirror; the
  // worklet notifies via port.postMessage instead, so the main side needs no
  // buffer at all.
  const publishBufferByteLength = publishSlots.length * 12;
  let publishBuffer: SharedArrayBuffer | null = null;
  if (publishBufferByteLength > 0 && sabAvailable) {
    publishBuffer = new SharedArrayBuffer(publishBufferByteLength);
  }

  // event ring buffer. Allocate only under SAB — on the postMessage path
  // structured clone gives main / worklet separate ring instances, so they
  // cannot mirror; the worklet ships each new emit individually via
  // port.postMessage, so the main side needs no buffer at all. Under SAB all
  // event rings sit contiguously in one SAB, and each ring's offset is the
  // running total in declaration order (computed identically on main / worklet).
  let eventRingsByteLength = 0;
  const eventRingSabOffsets: number[] = [];
  for (const ring of eventRings) {
    eventRingSabOffsets.push(eventRingsByteLength);
    eventRingsByteLength += 12 + ring.capacity * ring.slotSize;
  }
  let eventRingsBuffer: SharedArrayBuffer | null = null;
  if (eventRingsByteLength > 0 && sabAvailable) {
    eventRingsBuffer = new SharedArrayBuffer(eventRingsByteLength);
  }

  // §4.3 content buffer (worklet→main): for each event with a typed-array
  // field, lay out payloadContent.capacity bytes contiguously (aligned with the
  // ring index). The worklet mirrors WASM content here; the main side slices it
  // by the slot's [len, offset] during drain.
  let eventContentByteLength = 0;
  const eventContentSabOffsets: number[] = [];
  for (const ring of eventRings) {
    eventContentSabOffsets.push(eventContentByteLength);
    if (ring.payloadContent !== undefined) {
      eventContentByteLength += ring.payloadContent.capacity;
    }
  }
  let eventContentBuffer: SharedArrayBuffer | null = null;
  if (eventContentByteLength > 0 && sabAvailable) {
    eventContentBuffer = new SharedArrayBuffer(eventContentByteLength);
  }

  // message ring buffer. Allocate only under SAB — on the postMessage path the
  // main side sends directly via
  // `port.postMessage({ kind: 'message', ringIndex, payload })`, and the worklet
  // receives it in self.port.onmessage, pushes onto messageQueueMirrors, and
  // injects into the WASM ring once processing starts; the main side needs no
  // buffer at all. Under SAB it mirrors the event-ring pattern (= contiguous in
  // one SAB, with the main-side sender pushing into the SAB).
  let messageRingsByteLength = 0;
  const messageRingSabOffsets: number[] = [];
  for (const ring of messageRings) {
    messageRingSabOffsets.push(messageRingsByteLength);
    messageRingsByteLength += 12 + ring.capacity * ring.slotSize;
  }
  let messageRingsBuffer: SharedArrayBuffer | null = null;
  if (messageRingsByteLength > 0 && sabAvailable) {
    messageRingsBuffer = new SharedArrayBuffer(messageRingsByteLength);
  }

  // §5.2 variable-length content buffer: for each message with a typed-array
  // field, lay out `payloadContent.capacity` bytes contiguously (aligned with
  // the ring index; rings without content still hold an offset, and the
  // consumer keys off whether descriptor.payloadContent is present). Under SAB
  // the main side pushes the array here and the worklet mirrors it into the
  // WASM content region.
  let messageContentByteLength = 0;
  const messageContentSabOffsets: number[] = [];
  for (const ring of messageRings) {
    messageContentSabOffsets.push(messageContentByteLength);
    if (ring.payloadContent !== undefined) {
      messageContentByteLength += ring.payloadContent.capacity;
    }
  }
  let messageContentBuffer: SharedArrayBuffer | null = null;
  if (messageContentByteLength > 0 && sabAvailable) {
    messageContentBuffer = new SharedArrayBuffer(messageContentByteLength);
  }

  // MIDI ring buffer (`11-midi.md` §4.4). An `in` port uses the same transport
  // as message (main → SAB / postMessage → worklet); an `out` port uses the
  // same as event (worklet → SAB / postMessage → main). Fixed 8-byte slot =
  // 12 + capacity × 8 byte. Allocate only under SAB.
  let midiRingsByteLength = 0;
  const midiRingSabOffsets: number[] = [];
  for (const ring of midiRings) {
    midiRingSabOffsets.push(midiRingsByteLength);
    midiRingsByteLength += 12 + ring.capacity * 8;
  }
  let midiRingsBuffer: SharedArrayBuffer | null = null;
  if (midiRingsByteLength > 0 && sabAvailable) {
    midiRingsBuffer = new SharedArrayBuffer(midiRingsByteLength);
  }
  // §4.3 sysex content buffer: for each sysex port, lay out perChunk × chunks
  // bytes contiguously (aligned with the ring index; ports without sysex still
  // hold an offset). Allocate only under SAB.
  let sysexContentByteLength = 0;
  const sysexContentSabOffsets: number[] = [];
  for (const ring of midiRings) {
    sysexContentSabOffsets.push(sysexContentByteLength);
    if (ring.sysex !== undefined) {
      sysexContentByteLength += ring.sysex.perChunk * ring.sysex.chunks;
    }
  }
  let sysexContentBuffer: SharedArrayBuffer | null = null;
  if (sysexContentByteLength > 0 && sabAvailable) {
    sysexContentBuffer = new SharedArrayBuffer(sysexContentByteLength);
  }
  // For an `in` port, the per-port head cursor used when main pushes into the
  // SAB ring lives in the SAB header (= head/tail manipulated via Atomics for
  // the drop-oldest decision). The per-port write cursor for sysex content is
  // determined per send by head%chunks, so no separate cursor is needed.

  // Build the main-side state surface; the path forks on transport mode:
  //
  // - SAB available: the `.value` getter on each slot does Atomics.load on
  //   publishBuffer's Int32Array view + per-type reinterpret.
  //   `.subscribe(handler)` starts the rAF polling driver, which detects
  //   version-counter advances and fires the handler.
  // - SAB unavailable: no shared buffer; on a version advance the worklet posts
  //   `port.postMessage({ kind: 'publish', slotIndex, valueBits, ... })`, and
  //   the main side receives it in port.onmessage, immediately updating internal
  //   mirror state + dispatching to subscribers (= no rAF, zero polling
  //   latency). The `.value` getter reads bits from the mirror; `.subscribe`
  //   merely adds to the subscriber set.
  const stateSurface: Record<string, StateValueProxy<unknown>> = {};
  const stateSubscribers: Map<string, Set<(value: unknown) => void>> = new Map();
  const lastSeenVersions: number[] = publishSlots.map(() => 0);
  let rafHandle: number | null = null;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  const ingressWriters: SabIngressWriter[] = [];
  let ingressTimer: ReturnType<typeof setTimeout> | null = null;
  const retryIngress = (): void => {
    ingressTimer = null;
    if (disposed) return;
    for (const writer of ingressWriters) writer.flush();
    scheduleIngress();
  };
  const scheduleIngress = (): void => {
    if (!disposed && ingressTimer === null && ingressWriters.some((writer) => writer.pending())) {
      ingressTimer = setTimeout(retryIngress, 4);
    }
  };
  let draining = false;
  let publishSharedView: Int32Array | null = null;
  // Internal mirror for the postMessage path (= holds valueBits / version in
  // slotIndex order, updated in port.onmessage and read by the `.value` getter /
  // dedupe diagnostic).
  const postMessageMirrorBits: number[] = publishSlots.map(() => 0);
  const postMessageMirrorVersions: number[] = publishSlots.map(() => 0);
  if (publishBuffer !== null && publishSlots.length > 0) {
    publishSharedView = new Int32Array(publishBuffer);
  }
  if (publishSlots.length > 0) {
    for (let i = 0; i < publishSlots.length; i++) {
      const slot = publishSlots[i]!;
      const valueSlotIdx = i * 3;
      const subscribers = new Set<(value: unknown) => void>();
      stateSubscribers.set(slot.name, subscribers);
      const slotIndex = i;
      stateSurface[slot.name] = {
        get value() {
          if (transportMode === "sab" && publishSharedView !== null) {
            const bits = Atomics.load(publishSharedView, valueSlotIdx);
            return convertStateValue(bits, slot.type);
          }
          // postMessage path = read from the internal mirror (= the worklet's
          // latest value, posted via port.postMessage, has already been applied
          // to the mirror in onPublishMessage).
          return convertStateValue(postMessageMirrorBits[slotIndex]!, slot.type);
        },
        subscribe(handler) {
          subscribers.add(handler);
          // SAB path = rAF polling detects version-counter advances + dispatches.
          // postMessage path = port.onmessage-driven immediate dispatch = no polling.
          if (transportMode === "sab") {
            ensureRafLoopRunning();
          }
          return () => {
            subscribers.delete(handler);
            // Stop rAF polling once every surface has zero subscribers
            // (= avoids wasting the main thread by polling every frame until
            // dispose when a node only ever sees temporary subscribe / unsubscribe).
            if (!hasAnySubscribers()) stopRafLoop();
          };
        },
      };
    }
  }

  // Build the event ring surface; the path forks on transport mode:
  //
  // - SAB available: the main side rAF-polls and drains the event ring the
  //   worklet mirrored into the SAB, reinterprets each slot per field, and hands
  //   it to the handler. head / tail / overflowCount are observed via Atomics
  //   inside the SAB.
  // - SAB unavailable: no shared buffer; at the end of each quantum the worklet
  //   ships new emits via `port.postMessage({ kind: 'event', ringIndex,
  //   newSlotsBytes, newSlotCount, overflowCount })`, and the main side
  //   dispatches to subscribers immediately in port.onmessage (= no rAF).
  //   overflowCount is carried into eventOverflowMirror and read by
  //   diagnostics.overflowCount().
  const eventSurface: Record<string, EventSurface<unknown>> = {};
  const eventSubscribers: Map<string, Set<(payload: Record<string, unknown>) => void>> = new Map();
  const eventLocalTails: number[] = eventRings.map(() => 0);
  // For the postMessage path = per-ring overflowCount mirror (= read by diagnostics).
  const eventOverflowMirror: number[] = eventRings.map(() => 0);
  let eventRingsView: DataView | null = null;
  let eventRingsHeaderView: Int32Array | null = null;
  if (eventRingsBuffer !== null && eventRings.length > 0) {
    eventRingsView = new DataView(eventRingsBuffer);
    eventRingsHeaderView = new Int32Array(eventRingsBuffer);
  }
  // Byte view of the §4.3 content buffer (= SAB only). During drain, read the
  // slot's [len, offset] and slice a fresh typed array from here.
  const eventContentBytes: Uint8Array | null =
    eventContentBuffer !== null ? new Uint8Array(eventContentBuffer) : null;
  const eventSnapshots = eventRings.map((ring, i) =>
    eventRingsBuffer === null
      ? null
      : createOutRingSnapshot(
          eventRingsBuffer,
          eventRingSabOffsets[i]!,
          ring.capacity * ring.slotSize,
          ring.payloadContent === undefined
            ? null
            : eventContentBytes!.subarray(
                eventContentSabOffsets[i]!,
                eventContentSabOffsets[i]! + ring.payloadContent.capacity,
              ),
          egressAccess!,
          i,
        ),
  );
  if (eventRings.length > 0) {
    for (let i = 0; i < eventRings.length; i++) {
      const ring = eventRings[i]!;
      const subscribers = new Set<(payload: Record<string, unknown>) => void>();
      eventSubscribers.set(ring.name, subscribers);
      const sabOffset = eventRingSabOffsets[i]!;
      const overflowSabWordIdx = (sabOffset + 8) >>> 2;
      const ringIndex = i;
      eventSurface[ring.name] = {
        on(handler) {
          subscribers.add(handler as (payload: Record<string, unknown>) => void);
          // SAB path = rAF polling drains + dispatches.
          // postMessage path = port.onmessage-driven (= no polling).
          if (transportMode === "sab") {
            ensureRafLoopRunning();
          }
          return () => {
            subscribers.delete(handler as (payload: Record<string, unknown>) => void);
            if (!hasAnySubscribers()) stopRafLoop();
          };
        },
        diagnostics: {
          overflowCount(): number {
            if (transportMode === "sab" && eventRingsHeaderView !== null) {
              return Atomics.load(eventRingsHeaderView, overflowSabWordIdx);
            }
            // postMessage path = read from the mirror (= the worklet has already
            // shipped the latest value, carried into eventOverflowMirror).
            return eventOverflowMirror[ringIndex]!;
          },
        },
      } as EventSurface<unknown>;
    }
  }

  // Build the message ring sender surface; the path forks on transport mode:
  //
  // - SAB available: the main side pushes a slot into the SAB + head += 1. The
  //   overflow path = drop-oldest when head - tail >= capacity (= tail += 1 +
  //   overflowCount += 1). diagnostics.overflowCount() = Atomics.load from the SAB.
  // - SAB unavailable: no shared buffer = send directly via
  //   `node.port.postMessage({ kind: 'message', ringIndex, payload })`; the
  //   worklet receives it in self.port.onmessage + injects into the WASM ring,
  //   and when WASM-internal drop-oldest fires it notifies main via
  //   port.postMessage (= updates messageOverflowMirror).
  //   diagnostics.overflowCount() = read from the mirror.
  const messageOverflowMirror: number[] = messageRings.map(() => 0);
  let messageRingsHeaderView: Int32Array | null = null;
  if (messageRingsBuffer !== null && messageRings.length > 0) {
    messageRingsHeaderView = new Int32Array(messageRingsBuffer);
  }
  if (messageRings.length > 0) {
    for (let i = 0; i < messageRings.length; i++) {
      const ring = messageRings[i]!;
      const sabOffset = messageRingSabOffsets[i]!;
      const headWordIdx = sabOffset >>> 2;
      const overflowWordIdx = headWordIdx + 2;
      const isSab = transportMode === "sab";
      const ringIndex = i;
      const writer =
        isSab && messageRingsBuffer !== null
          ? createSabIngressWriter(
              ingressAccess!,
              i,
              bindSabIngress(
                new Uint8Array(messageRingsBuffer, sabOffset, 12 + ring.capacity * ring.slotSize),
                messageContentBuffer !== null && ring.payloadContent !== undefined
                  ? new Uint8Array(
                      messageContentBuffer,
                      messageContentSabOffsets[i]!,
                      ring.payloadContent.capacity,
                    )
                  : null,
                ring.capacity,
                (ring.fields.find((field) => field.payloadElementType !== undefined)
                  ?.offsetInSlot ?? -5) + 4,
                false,
              ),
            )
          : null;
      if (writer !== null) ingressWriters.push(writer);
      const sender = (payload: Record<string, unknown>): void => {
        if (disposed) return;
        if (writer !== null) {
          writer.enqueue((slot, content) => {
            for (const field of ring.fields) {
              const value = payload[field.name];
              const byteOffset = field.offsetInSlot;
              if (field.payloadElementType !== undefined) {
                if (content !== null && ArrayBuffer.isView(value)) {
                  const copyBytes = Math.min(value.byteLength, content.byteLength);
                  content.set(new Uint8Array(value.buffer, value.byteOffset, copyBytes));
                  slot.setUint32(byteOffset, copyBytes, true);
                }
              } else if (typeof value === "number" || typeof value === "boolean") {
                switch (field.wireType) {
                  case "bool":
                    slot.setInt32(byteOffset, value ? 1 : 0, true);
                    break;
                  case "i32":
                    slot.setInt32(byteOffset, Number(value) | 0, true);
                    break;
                  default:
                    slot.setFloat32(byteOffset, Number(value), true);
                    break;
                }
              }
            }
          });
          scheduleIngress();
        } else {
          node.port.postMessage({ kind: "message", ringIndex, payload });
        }
      };
      const emit = sender as EventSurface<unknown>["emit"];
      const diagnostics = {
        overflowCount(): number {
          if (isSab && messageRingsHeaderView !== null) {
            return Atomics.load(messageRingsHeaderView, overflowWordIdx);
          }
          // postMessage path = read from the mirror (= updated by the worklet's
          // message-overflow notification)
          return messageOverflowMirror[ringIndex]!;
        },
      };
      // Merge the message ring's sender into the event surface (Q88). For a
      // same-name in/out pair (Q87), add send (.emit) onto the existing receive
      // (.on) entry, keeping the outbound event side's diagnostics.
      const existingEntry = eventSurface[ring.name] as EventSurface<unknown> | undefined;
      if (existingEntry !== undefined) {
        existingEntry.emit = emit;
      } else {
        eventSurface[ring.name] = { emit, diagnostics } as EventSurface<unknown>;
      }
    }
  }

  // Build the MIDI surface (`11-midi.md` §3). An `in` port uses the same
  // transport as message and exposes `send` / `connectFromWebMIDI`; an `out`
  // port uses the same as event and exposes `onEvent`. Both have
  // `diagnostics.overflowCount`. The fixed 8-byte wire slot is encoded/decoded
  // by the midiWire codec.
  const midiSurface: Record<string, MidiPortSurface> = {};
  // Per-port subscriber for an out port (= event-like): a handler set per type.
  // An in port has none.
  const midiOutSubscribers: Map<
    string,
    Map<MidiEventType, Set<(e: MidiEvent) => void>>
  > = new Map();
  const midiOutLocalTails: number[] = midiRings.map(() => 0);
  // Overflow mirror for the postMessage path (= shared by in/out; a ring index
  // is exclusively in or out, so there is no ambiguity).
  const midiOverflowMirror: number[] = midiRings.map(() => 0);
  let midiRingsView: DataView | null = null;
  let midiRingsHeaderView: Int32Array | null = null;
  if (midiRingsBuffer !== null && midiRings.length > 0) {
    midiRingsView = new DataView(midiRingsBuffer);
    midiRingsHeaderView = new Int32Array(midiRingsBuffer);
  }
  const sysexContentBytes: Uint8Array | null =
    sysexContentBuffer !== null ? new Uint8Array(sysexContentBuffer) : null;
  const midiOutSnapshots = midiRings.map((ring, i) =>
    midiRingsBuffer === null || ring.direction !== "out"
      ? null
      : createOutRingSnapshot(
          midiRingsBuffer,
          midiRingSabOffsets[i]!,
          ring.capacity * 8,
          ring.sysex === undefined
            ? null
            : sysexContentBytes!.subarray(
                sysexContentSabOffsets[i]!,
                sysexContentSabOffsets[i]! + ring.sysex.perChunk * ring.sysex.chunks,
              ),
          egressAccess!,
          eventRings.length + i,
        ),
  );

  // atTime → block-local atSample (§4.2). Omitting atTime = 0 (= the next block
  // boundary). A given atTime clamps the sample offset from now into one block
  // (= sub-block accuracy for the near future; the far future saturates to the
  // start of the block, matching the postMessage default).
  const ctxTimeOf = (): number => {
    const t = (context as unknown as { currentTime?: number }).currentTime;
    return typeof t === "number" ? t : 0;
  };
  const sampleRateOf = (): number => {
    const r = (context as unknown as { sampleRate?: number }).sampleRate;
    return typeof r === "number" && r > 0 ? r : 48000;
  };
  const atSampleFromTime = (atTime: number | undefined): number => {
    if (atTime === undefined) return 0;
    const offset = Math.round((atTime - ctxTimeOf()) * sampleRateOf());
    if (offset <= 0) return 0;
    return offset >= nodeRenderQuantumSize ? nodeRenderQuantumSize - 1 : offset;
  };

  // Decode a single 8-byte wire slot (= status/data1/data2 + atSample). For
  // sysex, status 0xF0 reads length-prefixed bytes from content. Shared by both
  // the SAB-poll and postMessage paths (= contentBytes is either the SAB region
  // or the snapshot bundled with the postMessage).
  const decodeMidiSlot = (
    view: DataView,
    slotByteOffset: number,
    ringIndex: number,
    contentBytes: Uint8Array | null,
  ): { event: MidiEvent; atSample: number } => {
    const status = view.getUint8(slotByteOffset);
    const data1 = view.getUint8(slotByteOffset + 1);
    const data2 = view.getUint8(slotByteOffset + 2);
    const atSample = view.getUint32(slotByteOffset + 4, true);
    const sysex = midiRings[ringIndex]!.sysex;
    if (status === 0xf0 && sysex !== undefined && contentBytes !== null) {
      const base = (view.getUint16(slotByteOffset + 1, true) % sysex.chunks) * sysex.perChunk;
      const len = new DataView(contentBytes.buffer, contentBytes.byteOffset).getUint32(base, true);
      const data = contentBytes.slice(base + 4, base + 4 + len);
      return { event: { type: "sysex", data }, atSample };
    }
    return { event: wireToMidiEvent(status, data1, data2), atSample };
  };

  // Dispatch a decoded event to out-port subscribers (= only fire handlers whose
  // type matches). The main-side `MidiEvent` has no atSample (§2.1: the
  // sample-offset is for the worklet's internal sample-accurate gating, and by
  // the time the block completes it is already in the past for main), so pass a
  // plain event.
  const dispatchMidiEvent = (ringName: string, event: MidiEvent): void => {
    const byType = midiOutSubscribers.get(ringName);
    if (byType === undefined) return;
    const handlers = byType.get(event.type);
    if (handlers === undefined || handlers.size === 0) return;
    for (const handler of handlers) {
      try {
        handler(event);
      } catch (err) {
        console.error("unworklet: midi onEvent handler threw", err);
      }
    }
  };

  if (midiRings.length > 0) {
    for (let i = 0; i < midiRings.length; i++) {
      const ring = midiRings[i]!;
      const ringIndex = i;
      const sabOffset = midiRingSabOffsets[i]!;
      const headWordIdx = sabOffset >>> 2;
      const overflowWordIdx = headWordIdx + 2;
      const isSab = transportMode === "sab";

      // inbound (= main → worklet). SAB = write a slot into the ring + head++
      // (drop-oldest); postMessage = send `{ kind:'midi', ringIndex, item }` directly.
      const writer =
        isSab && ring.direction === "in" && midiRingsBuffer !== null
          ? createSabIngressWriter(
              ingressAccess!,
              messageRings.length + i,
              bindSabIngress(
                new Uint8Array(midiRingsBuffer, sabOffset, 12 + ring.capacity * 8),
                sysexContentBuffer !== null && ring.sysex !== undefined
                  ? new Uint8Array(
                      sysexContentBuffer,
                      sysexContentSabOffsets[i]!,
                      ring.sysex.chunks * ring.sysex.perChunk,
                    )
                  : null,
                ring.capacity,
                -1,
                true,
              ),
            )
          : null;
      if (writer !== null) ingressWriters.push(writer);
      const send = (event: MidiEvent, atTime?: number): void => {
        if (disposed || ring.direction !== "in") return;
        // Sysex boundary validation — `send` is main-thread JS, so a programmer
        // error throws HERE instead of corrupting the ring or silently mangling
        // the message (issues #19 / #20):
        // - a port has a sysex content region only when the processor handles
        //   or emits sysex on it; without one there is nowhere to put the
        //   bytes, and the pre-guard path advanced `head` over a slot it never
        //   wrote (a consumer then decoded stale bytes).
        // - a payload larger than a content chunk cannot ship whole, and a
        //   truncated sysex (no 0xF7 terminator) corrupts downstream device
        //   state — worse than no message.
        if (event.type === "sysex") {
          if (ring.sysex === undefined) {
            throw new Error(
              `unworklet: node.midi.${ring.name}.send() — port "${ring.name}" has no sysex content ` +
                `region: the processor neither handles ("sysex" onEvent) nor emits sysex on it, so ` +
                `there is nowhere to deliver the bytes. Add a sysex handler on the port, or send ` +
                `short (non-sysex) events. (stable ID 'sysex-unsupported-port')`,
            );
          }
          const limit = ring.sysex.perChunk - 4;
          if (event.data.length > limit) {
            throw new Error(
              `unworklet: node.midi.${ring.name}.send() — sysex payload of ${event.data.length} bytes ` +
                `exceeds the ${limit}-byte slot content limit. A truncated sysex loses its 0xF7 ` +
                `terminator, so it is refused rather than mangled — split the transfer into ` +
                `<= ${limit}-byte messages. (stable ID 'sysex-payload-too-large')`,
            );
          }
        }
        const atSample = atSampleFromTime(atTime);
        if (writer !== null) {
          writer.enqueue((slot, content) => {
            if (event.type === "sysex") {
              new DataView(content!.buffer, content!.byteOffset).setUint32(
                0,
                event.data.length,
                true,
              );
              content!.set(event.data, 4);
              slot.setUint8(0, 0xf0);
            } else {
              const { status, data1, data2 } = midiEventToWire(event);
              slot.setUint8(0, status);
              slot.setUint8(1, data1);
              slot.setUint8(2, data2);
            }
            slot.setUint32(4, atSample, true);
          });
          scheduleIngress();
        } else {
          const item =
            event.type === "sysex"
              ? { status: 0xf0, data1: 0, data2: 0, atSample, sysex: event.data }
              : { ...midiEventToWire(event), atSample };
          node.port.postMessage({ kind: "midi", ringIndex, item });
        }
      };

      const connectFromWebMIDI = (input: unknown): void => {
        const midiInput = input as { onmidimessage?: ((e: { data: Uint8Array }) => void) | null };
        // Reconstruct a MidiEvent from Web MIDI's MIDIMessageEvent.data (= raw
        // bytes) and send it. For sysex (0xF0), the raw bytes including the
        // trailing 0xF7 go straight into data.
        midiInput.onmidimessage = (e: { data: Uint8Array }): void => {
          const bytes = e.data;
          if (bytes.length === 0) return;
          if (bytes[0]! === 0xf0) {
            send({ type: "sysex", data: bytes });
            return;
          }
          send(wireToMidiEvent(bytes[0]!, bytes[1] ?? 0, bytes[2] ?? 0));
        };
      };

      // outbound (= worklet → main). Register a handler per type; SAB drains via
      // rAF poll, postMessage dispatches in onEgressMessage. Returns an
      // unsubscribe function.
      const onEvent = <K extends MidiEventType>(
        type: K,
        handler: (event: Extract<MidiEvent, { type: K }>) => void,
      ): (() => void) => {
        let byType = midiOutSubscribers.get(ring.name);
        if (byType === undefined) {
          byType = new Map();
          midiOutSubscribers.set(ring.name, byType);
        }
        let handlers = byType.get(type);
        if (handlers === undefined) {
          handlers = new Set();
          byType.set(type, handlers);
        }
        handlers.add(handler as (e: MidiEvent) => void);
        if (transportMode === "sab") ensureRafLoopRunning();
        return () => {
          handlers.delete(handler as (e: MidiEvent) => void);
          if (!hasAnySubscribers()) stopRafLoop();
        };
      };

      midiSurface[ring.name] = {
        send,
        connectFromWebMIDI,
        onEvent,
        diagnostics: {
          overflowCount(): number {
            if (isSab && midiRingsHeaderView !== null) {
              return Atomics.load(midiRingsHeaderView, overflowWordIdx);
            }
            return midiOverflowMirror[ringIndex]!;
          },
        },
      };
    }
  }

  // SAB out-ring drain = on each rAF poll, consume the WASM-mirrored SAB ring
  // tail→head + decode + dispatch (= same lifecycle as the event ring poll).
  // Skip in ports.
  function pollMidiOutRings(): void {
    if (disposed || midiRingsView === null || midiRingsHeaderView === null) return;
    for (let i = 0; i < midiRings.length; i++) {
      const ring = midiRings[i]!;
      if (ring.direction !== "out") continue;
      const snapshot = midiOutSnapshots[i]!;
      if (!captureOutRing(snapshot, midiOutLocalTails[i]!)) continue;
      const currentHead = snapshot.head;
      let tail = snapshot.from;
      midiOutLocalTails[i] = currentHead;
      while (ringLeads(currentHead, tail) && !disposed) {
        const slotByteOffset = ringSlotIndex(tail, ring.capacity) * 8;
        const { event } = decodeMidiSlot(snapshot.view, slotByteOffset, i, snapshot.content);
        dispatchMidiEvent(ring.name, event);
        tail = (tail + 1) | 0;
      }
    }
  }

  // rAF polling driver = walk every publish slot + every event ring. For
  // publish, fire subscribers on detecting a version increase; for event, drain
  // however far head has advanced past the main-local tail + fire the per-slot
  // handler. Starts on the first subscribe and stops once all subscribers
  // unsubscribe or on dispose (= matching the rAF lifecycle).
  function pollPublishSlots(): void {
    if (publishSharedView === null) return;
    for (let i = 0; i < publishSlots.length; i++) {
      const slot = publishSlots[i]!;
      const versionSlotIdx = i * 3 + 2;
      const currentVersion = Atomics.load(publishSharedView, versionSlotIdx);
      if (currentVersion === lastSeenVersions[i]) continue;
      lastSeenVersions[i] = currentVersion;
      const subscribers = stateSubscribers.get(slot.name);
      if (!subscribers || subscribers.size === 0) continue;
      const valueSlotIdx = i * 3;
      const bits = Atomics.load(publishSharedView, valueSlotIdx);
      const value = convertStateValue(bits, slot.type);
      for (const handler of subscribers) {
        try {
          handler(value);
        } catch (err) {
          console.error("unworklet: state subscribe handler threw", err);
        }
      }
    }
  }

  function pollEventRings(): void {
    if (disposed || eventRingsView === null || eventRingsHeaderView === null) return;
    for (let i = 0; i < eventRings.length; i++) {
      const snapshot = eventSnapshots[i]!;
      if (!captureOutRing(snapshot, eventLocalTails[i]!)) continue;
      const ring = eventRings[i]!;
      const currentHead = snapshot.head;
      let tail = snapshot.from;
      eventLocalTails[i] = currentHead;
      const subscribers = eventSubscribers.get(ring.name);
      while (ringLeads(currentHead, tail) && !disposed) {
        const slotByteOffset = ringSlotIndex(tail, ring.capacity) * ring.slotSize;
        if (subscribers !== undefined && subscribers.size > 0) {
          const payload: Record<string, unknown> = {};
          for (const field of ring.fields) {
            const fieldByteOffset = slotByteOffset + field.offsetInSlot;
            if (field.payloadElementType !== undefined && snapshot.content !== null) {
              const payloadLen = snapshot.view.getInt32(fieldByteOffset, true);
              const payloadOffset = snapshot.view.getInt32(fieldByteOffset + 4, true);
              payload[field.name] = sliceTypedArray(
                snapshot.content.subarray(payloadOffset, payloadOffset + payloadLen),
                field.payloadElementType,
              );
            } else {
              payload[field.name] = readEventFieldValue(
                snapshot.view,
                fieldByteOffset,
                field.wireType,
              );
            }
          }
          for (const handler of subscribers) {
            try {
              handler(payload);
            } catch (err) {
              console.error("unworklet: event handler threw", err);
            }
          }
        }
        tail = (tail + 1) | 0;
      }
    }
  }

  // Drain cadence while the timer backend drives (hidden tab / no-rAF realm).
  // Browsers clamp hidden-tab timers (typically to ≥1 s), which is accepted:
  // the point is that draining CONTINUES — an rAF-only loop stops entirely
  // when the tab hides while the audio thread keeps emitting into the rings,
  // so a dropped note-off became a stuck note (issue #26). Residual loss under
  // clamping is bounded by ring capacity and is observable through the honest
  // overflowCount (consumer→producer tail feedback).
  const HIDDEN_DRAIN_INTERVAL_MS = 250;

  type PageDocumentLike = {
    visibilityState?: string;
    addEventListener?: (kind: string, fn: () => void) => void;
    removeEventListener?: (kind: string, fn: () => void) => void;
  };
  const pageDocument = (): PageDocumentLike | null =>
    (globalThis as { document?: PageDocumentLike }).document ?? null;

  const pageHidden = (): boolean => pageDocument()?.visibilityState === "hidden";

  let egressFlushPending = false;

  function drainOnce(): boolean {
    if (draining || disposed) return false;
    draining = true;
    try {
      pollPublishSlots();
      pollEventRings();
      pollMidiOutRings();
      // A final render quantum can lose the nonblocking SAB publication lock.
      // While rendering is stopped, retry on the control port so its retained
      // output does not depend on a future process() call. One bounded attempt
      // per existing drain tick, with at most one request in flight even if the
      // worklet stops servicing its port. Never wait or advance DSP.
      if (
        !disposed &&
        transportMode === "sab" &&
        !egressFlushPending &&
        (context.state === "suspended" ||
          context.state === "closed" ||
          context.state === "interrupted") &&
        (eventRings.length > 0 || midiRings.some((ring) => ring.direction === "out"))
      ) {
        egressFlushPending = true;
        node.port.postMessage({ kind: "egress-flush" });
      }
      return true;
    } finally {
      draining = false;
    }
  }

  // The polls fire user handlers synchronously, and a handler may dispose() the
  // node or unsubscribe the last subscriber — both run stopDrainLoop, but a
  // cancel cannot stop the tick already on the call stack. Without the
  // disposed / hasAnySubscribers guard the trailing re-arm would resurrect the
  // loop for the page lifetime, polling forever and pinning the SAB-backed
  // views (a leak that defeats dispose()).
  function drainTick(): void {
    rafHandle = null;
    drainTimer = null;
    if (!drainOnce()) return;
    if (disposed || !hasAnySubscribers()) return;
    armDrain();
  }

  // Pick the backend per arm: rAF while the page is visible (frame-aligned,
  // idles with the display), a recursive timer when rAF is missing (worker-ish
  // realms) or the page is hidden (rAF throttles to ~0 there).
  function armDrain(): void {
    if (rafHandle !== null || drainTimer !== null) return;
    const raf = (globalThis as { requestAnimationFrame?: (cb: () => void) => number })
      .requestAnimationFrame;
    if (raf !== undefined && !pageHidden()) {
      rafHandle = raf(drainTick);
      return;
    }
    drainTimer = setTimeout(drainTick, HIDDEN_DRAIN_INTERVAL_MS);
  }

  function ensureRafLoopRunning(): void {
    if (rafHandle !== null || drainTimer !== null || disposed) return;
    /* v8 ignore next 1 — the publish / event / midi-out surfaces are already wired via the subscribe path = unreachable defensive */
    if (publishSharedView === null && eventRingsView === null && midiRingsView === null) return;
    armDrain();
  }

  function stopRafLoop(): void {
    if (rafHandle !== null) {
      const cancel = (globalThis as { cancelAnimationFrame?: (handle: number) => void })
        .cancelAnimationFrame;
      if (cancel) cancel(rafHandle);
      rafHandle = null;
    }
    if (drainTimer !== null) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
  }

  // A visibility transition swaps the backend AND flushes immediately: the
  // hide→timer switch must not wait out a throttled rAF that will never fire,
  // and the show flush delivers whatever accumulated while hidden without
  // waiting a frame.
  const onVisibilityChange = (): void => {
    if (disposed || draining) return;
    if (rafHandle === null && drainTimer === null) return; // no active loop = nothing to swap
    stopRafLoop();
    drainOnce();
    if (disposed || !hasAnySubscribers()) return;
    armDrain();
  };

  // Whether every publish slot + every event ring + every midi-out port has
  // zero subscribers. Used to decide when to stop rAF polling once unsubscribe
  // has brought them all to zero.
  function hasAnySubscribers(): boolean {
    for (const subs of stateSubscribers.values()) {
      if (subs.size > 0) return true;
    }
    for (const subs of eventSubscribers.values()) {
      if (subs.size > 0) return true;
    }
    for (const byType of midiOutSubscribers.values()) {
      for (const handlers of byType.values()) {
        if (handlers.size > 0) return true;
      }
    }
    return false;
  }

  // Drop `undefined` entries from initial param data — Web Audio's
  // `parameterData` is a `Record<string, double>`, and Firefox throws
  // `TypeError` when a key carries an undefined value (Chrome treats it
  // as no-op). Normalize here so both engines see the same shape.
  const parameterData = options?.initial
    ? (Object.fromEntries(
        Object.entries(options.initial).filter(([, v]) => typeof v === "number"),
      ) as Record<string, number>)
    : undefined;

  // Web Audio requires at least one native input or output. A portless DSP
  // gets a silent native output, without adding a public audio port.
  const needsSilentOutput = inputs.length === 0 && outputs.length === 0;
  const nodeOptions: AudioWorkletNodeOptions = {
    numberOfInputs: inputs.length,
    numberOfOutputs: needsSilentOutput ? 1 : outputs.length,
    parameterData,
    // Hand the audio thread a pre-compiled `WebAssembly.Module` (= structured
    // cloneable per W3C wasm-web-api spec) so the worklet only needs to
    // `new WebAssembly.Instance(module)` (= no sync compile on the audio
    // thread = no first-quantum glitch potential).
    processorOptions: {
      ...(egressAccessBuffer === null ? {} : { egressAccessBuffer }),
      ...(ingressAccessBuffer === null ? {} : { ingressAccessBuffer }),
      module: wasmModule,
      // When there are publish slots = hand over the descriptor + transport for
      // both transport modes (= the worklet template receives them in initialize
      // and runs the publish-copy logic at the end of each quantum). publishBuffer
      // is handed over only under SAB (= on the postMessage path structured clone
      // makes a separate instance = cannot mirror; the worklet notifies
      // individually via port.postMessage = no buffer needed).
      ...(publishSlots.length > 0
        ? {
            publishSlots,
            transport: transportMode,
            ...(publishBuffer !== null ? { publishBuffer } : {}),
          }
        : {}),
      // When there are event rings = hand over the descriptor + transport for
      // both transport modes. eventRingsBuffer is handed over only under SAB
      // (= on the postMessage path structured clone makes a separate instance =
      // cannot mirror; the worklet ships each new emit individually via
      // port.postMessage).
      ...(eventRings.length > 0
        ? {
            eventRings,
            eventRingSabOffsets,
            transport: transportMode,
            ...(eventRingsBuffer !== null ? { eventRingsBuffer } : {}),
            eventContentSabOffsets,
            ...(eventContentBuffer !== null ? { eventContentBuffer } : {}),
          }
        : {}),
      // When there are message rings = hand over the descriptor + transport for
      // both transport modes. messageRingsBuffer is handed over only under SAB
      // (= on the postMessage path the main side sends directly via
      // port.postMessage and the worklet receives it in self.port.onmessage =
      // no buffer needed at all).
      ...(messageRings.length > 0
        ? {
            messageRings,
            messageRingSabOffsets,
            transport: transportMode,
            ...(messageRingsBuffer !== null ? { messageRingsBuffer } : {}),
            messageContentSabOffsets,
            ...(messageContentBuffer !== null ? { messageContentBuffer } : {}),
          }
        : {}),
      // When there are MIDI rings = hand over the descriptor + offset + transport.
      // The buffer is handed over only under SAB (= on the postMessage path main
      // sends `{ kind:'midi' }` directly and the worklet ships `{ kind:'midiOut' }`
      // = no main-side buffer needed).
      ...(midiRings.length > 0
        ? {
            midiRings,
            midiRingSabOffsets,
            sysexContentSabOffsets,
            transport: transportMode,
            ...(midiRingsBuffer !== null ? { midiRingsBuffer } : {}),
            ...(sysexContentBuffer !== null ? { sysexContentBuffer } : {}),
          }
        : {}),
    },
  };
  if (needsSilentOutput) {
    nodeOptions.outputChannelCount = [1];
  } else if (outputs.length > 0) {
    nodeOptions.outputChannelCount = outputs.map((o) => o.channels);
  }

  const node = new (
    globalThis as unknown as { AudioWorkletNode: typeof AudioWorkletNode }
  ).AudioWorkletNode(context as unknown as BaseAudioContext, processorName, nodeOptions);

  try {
    await awaitReady(node);
  } catch (err) {
    // The constructor succeeded but the handshake failed (= init-error
    // posted by the worklet, `processorerror` fired, or the 10s timeout
    // tripped). Caller never sees an `UnworkletNode`, so they cannot call
    // `dispose()` themselves — tear down the half-built node here. MDN
    // documents that a `processorerror`-d node outputs silence for the
    // rest of its lifetime, so without this cleanup repeated retries
    // accumulate silent processor instances + open ports inside the
    // AudioContext. Best-effort: swallow secondary errors so the original
    // failure is what surfaces to the caller.
    try {
      node.port.postMessage({ kind: "shutdown" });
    } catch {
      // Preserve the handshake failure if the port cannot send.
    }
    try {
      node.disconnect();
    } catch {
      // Already disconnected; ignore.
    }
    try {
      node.port.close();
    } catch {
      // Port may already be closed; ignore.
    }
    throw err;
  }

  // Registered only once the node is live. `dispose()` is the sole way to
  // remove it, and a caller of a rejected `createNode` never receives one — a
  // listener attached before this point would outlive the failed attempt,
  // retaining this whole closure, once per retry. Nothing is missed by waiting:
  // the drain arms on subscribe, which needs the node this call returns.
  pageDocument()?.addEventListener?.("visibilitychange", onVisibilityChange);

  const paramDescriptors = ns.parameterDescriptors as readonly { name: string }[];
  const params = buildParams(node, paramDescriptors);

  // Long-lived error forwarder = installed AFTER awaitReady's init-time
  // listeners are removed so the runtime error path (= worklet `{ kind:
  // "error", ... }` messages + `processorerror` event) keeps flowing to
  // `onError(handler)` subscribers for the node's lifetime.
  const errorSubscribers = new Set<(event: NodeErrorEvent) => void>();
  const dispatchError = (event: NodeErrorEvent): void => {
    for (const fn of errorSubscribers) {
      try {
        fn(event);
      } catch (subscriberErr) {
        console.error("unworklet: onError subscriber threw", subscriberErr);
      }
    }
  };
  /**
   * Set of `NodeErrorEvent.code` values the runtime posts. Used
   * to drop unknown / malformed `{ kind: "error", ... }` messages instead
   * of forwarding their raw shape to subscribers as if they were typed
   * `NodeErrorEvent`s (= prevents the structured-union contract from
   * silently widening when an unrelated message slips through).
   */
  const KNOWN_ERROR_CODES = new Set<NodeErrorEvent["code"]>([
    "wasm-trap",
    "sab-unavailable",
    "block-length-mismatch",
    "worklet-initialize-not-called",
  ]);
  const onErrorMessage = (event: MessageEvent): void => {
    const data = event.data as { kind?: unknown; code?: unknown } | null | undefined;
    if (typeof data !== "object" || data === null) return;
    if (data.kind !== "error") return;
    if (typeof data.code !== "string") return;
    if (!KNOWN_ERROR_CODES.has(data.code as NodeErrorEvent["code"])) return;
    // Strip the internal `kind` framing field so subscribers receive an
    // exact `NodeErrorEvent` (= docs/05-client.md §2 + 04-worklet-runtime
    // §8 declared shape, no extra `kind`).
    const { kind: _kind, ...rest } = data as Record<string, unknown> & { kind: "error" };
    dispatchError(rest as unknown as NodeErrorEvent);
  };
  const onErrorProcessor = (_event: Event): void => {
    // MDN documents the `processorerror` event as a plain `Event` with no
    // payload — there is no portable `.message` to read. The structured
    // wasm-trap details (= the actual error message) come through the
    // `{ kind: "error", code: "wasm-trap", message }` path on the port.
    // This handler only fires when the audio thread couldn't post that
    // message (= constructor / process trap before the structured catch
    // ran), so emit a fixed fallback marker.
    dispatchError({
      code: "wasm-trap",
      message: "AudioWorkletProcessor reported a failure (processorerror)",
    });
  };
  // Debug-build only: the audio-thread self-check (Layer F, gated behind the
  // `__UNWORKLET_SELFCHECK__` define) posts a ring-header invariant violation
  // here. Surface it loudly to the console so corruption is visible while
  // developing; production tree-shakes the self-check, so this never fires there.
  const onSelfcheckMessage = (event: MessageEvent): void => {
    const data = event.data as { kind?: unknown; ring?: unknown; detail?: unknown } | null;
    if (typeof data !== "object" || data === null || data.kind !== "selfcheck-violation") return;
    console.error(
      `unworklet: audio-thread self-check violation on ${String(data.ring)} — ${String(data.detail)}`,
    );
  };
  node.port.addEventListener("message", onErrorMessage);
  node.port.addEventListener("message", onSelfcheckMessage);
  node.addEventListener("processorerror", onErrorProcessor);

  // Publish listener for the postMessage path (= when SAB is unavailable, on a
  // version advance the worklet posts `port.postMessage({ kind: 'publish',
  // slotIndex, valueBits, sampleCounter, version })` = the main side immediately
  // updates the mirror + dispatches to subscribers. Under SAB the worklet
  // Atomics.stores directly into the SAB = this listener does nothing and drops).
  const onPublishMessage = (event: MessageEvent): void => {
    const data = event.data as
      | { kind?: unknown; slotIndex?: unknown; valueBits?: unknown; version?: unknown }
      | null
      | undefined;
    if (typeof data !== "object" || data === null) return;
    if (data.kind !== "publish") return;
    if (typeof data.slotIndex !== "number") return;
    if (typeof data.valueBits !== "number") return;
    if (typeof data.version !== "number") return;
    const slotIndex = data.slotIndex;
    if (slotIndex < 0 || slotIndex >= publishSlots.length) return;
    const slot = publishSlots[slotIndex]!;
    postMessageMirrorBits[slotIndex] = data.valueBits;
    postMessageMirrorVersions[slotIndex] = data.version;
    const subscribers = stateSubscribers.get(slot.name);
    if (!subscribers || subscribers.size === 0) return;
    const value = convertStateValue(data.valueBits, slot.type);
    for (const handler of subscribers) {
      try {
        handler(value);
      } catch (err) {
        console.error("unworklet: state subscribe handler threw", err);
      }
    }
  };
  if (transportMode === "postMessage" && publishSlots.length > 0) {
    node.port.addEventListener("message", onPublishMessage);
  }

  // Egress-frame listener for the postMessage path (= the worklet encodes one
  // pooled transferable frame per quantum carrying every worklet→main ring's
  // news — event + MIDI out; `egressFrame.ts` documents the wire format). The
  // main side decodes + dispatches, then returns the buffer together with
  // consumed-tail acknowledgements — the consumer→producer feedback that keeps
  // the WASM-side overflow check honest (the SAB path commits the shared tail
  // word instead). Drops under SAB.
  const onEgressMessage = (event: MessageEvent): void => {
    const data = event.data as { kind?: unknown; buffer?: unknown } | null | undefined;
    if (typeof data !== "object" || data === null) return;
    if (data.kind !== "egress") return;
    if (!(data.buffer instanceof ArrayBuffer)) return;
    const frame = new DataView(data.buffer);
    const frameBytes = new Uint8Array(data.buffer);
    const eventSections = frame.getUint32(0, true);
    const midiSections = frame.getUint32(4, true);
    let cursor = EGRESS_HEADER_BYTES;
    const eventTails: Array<[number, number]> = [];
    const midiTails: Array<[number, number]> = [];
    for (let s = 0; s < eventSections; s++) {
      const ringIndex = frame.getUint32(cursor, true);
      const head = frame.getInt32(cursor + 4, true);
      const newSlotCount = frame.getUint32(cursor + 8, true);
      const overflowCount = frame.getInt32(cursor + 12, true);
      const contentLen = frame.getUint32(cursor + 16, true);
      cursor += EGRESS_SECTION_HEADER_BYTES;
      if (ringIndex >= eventRings.length) break;
      const ring = eventRings[ringIndex]!;
      const slotsBase = cursor;
      cursor += newSlotCount * ring.slotSize;
      // Typed-array payloads ride as the ring's whole content region; the
      // slot's [payloadLen, payloadOffset] indexes into it region-relative.
      const contentBytes = contentLen > 0 ? frameBytes.subarray(cursor, cursor + contentLen) : null;
      cursor = alignUp4(cursor + contentLen);
      eventOverflowMirror[ringIndex] = overflowCount;
      eventTails.push([ringIndex, head]);
      const subscribers = eventSubscribers.get(ring.name);
      if (!subscribers || subscribers.size === 0) continue;
      for (let k = 0; k < newSlotCount; k++) {
        const slotByteOffset = slotsBase + k * ring.slotSize;
        const payload: Record<string, unknown> = {};
        for (const field of ring.fields) {
          const fieldByteOffset = slotByteOffset + field.offsetInSlot;
          if (field.payloadElementType !== undefined && contentBytes !== null) {
            const payloadLen = frame.getInt32(fieldByteOffset, true);
            const payloadOffset = frame.getInt32(fieldByteOffset + 4, true);
            payload[field.name] = sliceTypedArray(
              contentBytes.subarray(payloadOffset, payloadOffset + payloadLen),
              field.payloadElementType,
            );
            continue;
          }
          payload[field.name] = readEventFieldValue(frame, fieldByteOffset, field.wireType);
        }
        for (const handler of subscribers) {
          try {
            handler(payload);
          } catch (err) {
            console.error("unworklet: event handler threw", err);
          }
        }
      }
    }
    for (let s = 0; s < midiSections; s++) {
      const ringIndex = frame.getUint32(cursor, true);
      const head = frame.getInt32(cursor + 4, true);
      const newSlotCount = frame.getUint32(cursor + 8, true);
      const overflowCount = frame.getInt32(cursor + 12, true);
      const sysexLen = frame.getUint32(cursor + 16, true);
      cursor += EGRESS_SECTION_HEADER_BYTES;
      if (ringIndex >= midiRings.length) break;
      const ring = midiRings[ringIndex]!;
      const slotsBase = cursor;
      cursor += newSlotCount * 8;
      const contentBytes = sysexLen > 0 ? frameBytes.subarray(cursor, cursor + sysexLen) : null;
      cursor = alignUp4(cursor + sysexLen);
      midiOverflowMirror[ringIndex] = overflowCount;
      midiTails.push([ringIndex, head]);
      for (let k = 0; k < newSlotCount; k++) {
        const { event: decoded } = decodeMidiSlot(
          frame,
          slotsBase + k * 8,
          ringIndex,
          contentBytes,
        );
        dispatchMidiEvent(ring.name, decoded);
      }
    }
    // Return the buffer to the worklet's pool with the consumed-tail acks
    // (`sliceTypedArray` / sysex decode already copied every payload out, so
    // nothing dispatched above aliases the transferred buffer).
    node.port.postMessage({ kind: "egress-recycle", buffer: data.buffer, eventTails, midiTails }, [
      data.buffer,
    ]);
  };
  const hasWorkletToMainRings =
    eventRings.length > 0 || midiRings.some((r) => r.direction === "out");
  if (transportMode === "postMessage" && hasWorkletToMainRings) {
    node.port.addEventListener("message", onEgressMessage);
    // Seed the worklet's egress pool: the frame buffers are pre-allocated here
    // on main for reuse during egress encoding, and ownership is handed
    // over; they ping-pong via egress / egress-recycle from then on. Sized to
    // the worst case from the same ring descriptors the worklet received, so
    // the encoder never overruns.
    const poolBytes = egressPoolBufferBytes(eventRings, midiRings);
    for (let k = 0; k < EGRESS_POOL_COUNT; k++) {
      const buffer = new ArrayBuffer(poolBytes);
      node.port.postMessage({ kind: "egress-buffer", buffer }, [buffer]);
    }
  }

  // Message overflow listener for the postMessage path (= when SAB is
  // unavailable and drop-oldest fires on the worklet-side WASM ring, raising
  // overflowCount, it is notified via
  // `port.postMessage({ kind: 'message-overflow', ringIndex, overflowCount })` =
  // the main side updates messageOverflowMirror so diagnostics.overflowCount()
  // can read it). Under SAB the main side observes the SAB header directly = drops.
  const onMessageOverflowMessage = (event: MessageEvent): void => {
    const data = event.data as
      | { kind?: unknown; ringIndex?: unknown; overflowCount?: unknown }
      | null
      | undefined;
    if (typeof data !== "object" || data === null) return;
    if (data.kind !== "message-overflow") return;
    if (typeof data.ringIndex !== "number") return;
    if (typeof data.overflowCount !== "number") return;
    const ringIndex = data.ringIndex;
    if (ringIndex < 0 || ringIndex >= messageRings.length) return;
    messageOverflowMirror[ringIndex] = data.overflowCount;
  };
  if (transportMode === "postMessage" && messageRings.length > 0) {
    node.port.addEventListener("message", onMessageOverflowMessage);
  }

  // MIDI inbound overflow listener for the postMessage path (= when drop-oldest
  // fires on the worklet-side in-ring, it is notified via
  // `{ kind:'midi-overflow', ringIndex, overflowCount }` = the main side updates
  // the mirror so diagnostics.overflowCount() can read it).
  const onMidiOverflowMessage = (event: MessageEvent): void => {
    const data = event.data as
      | { kind?: unknown; ringIndex?: unknown; overflowCount?: unknown }
      | null
      | undefined;
    if (typeof data !== "object" || data === null) return;
    if (data.kind !== "midi-overflow") return;
    if (typeof data.ringIndex !== "number") return;
    if (typeof data.overflowCount !== "number") return;
    const ringIndex = data.ringIndex;
    if (ringIndex < 0 || ringIndex >= midiRings.length) return;
    midiOverflowMirror[ringIndex] = data.overflowCount;
  };
  if (transportMode === "postMessage" && midiRings.length > 0) {
    node.port.addEventListener("message", onMidiOverflowMessage);
  }

  // snapshot / restore request-response (`05-client.md` §2.6 + `01-dsl.md` §8).
  // Round-trips over port messages rather than the SAB = the worklet reads /
  // writes linear memory in onmessage (= the render-quantum boundary), so it is
  // block-atomic (= §6.1). Each request gets a sequential id, and the worklet's
  // response is matched against the pending map to resolve.
  let snapshotRequestSeq = 0;
  type RestoreReport = { applied: string[]; skipped: string[]; missing: string[] };
  const pendingSnapshots = new Map<
    number,
    { resolve: (slots: SnapshotSlot[]) => void; reject: (err: Error) => void }
  >();
  type PendingRestore = {
    slots: SnapshotSlot[];
    profile: string | undefined;
    phase: "queued" | "prepare" | "barrier" | "commit";
    captures: Array<() => void>;
    resolve: (report: RestoreReport) => void;
    reject: (err: unknown) => void;
  };
  const pendingRestores = new Map<number, PendingRestore>();
  const startNextRestore = (): void => {
    for (const [requestId, pending] of pendingRestores) {
      if (pending.phase !== "queued") return;
      pending.phase = "prepare";
      try {
        node.port.postMessage({
          kind: "restore-prepare",
          requestId,
          slots: pending.slots,
          profile: pending.profile,
        });
        return;
      } catch (err) {
        pendingRestores.delete(requestId);
        pending.reject(err);
        for (const capture of pending.captures) capture();
      }
    }
  };
  const afterPendingRestores = (capture: () => void): void => {
    const preceding = Array.from(pendingRestores.values()).at(-1);
    if (preceding) preceding.captures.push(capture);
    else capture();
  };
  // Dev X-ray dumps share the request-id sequence + the snapshot port listener.
  const pendingDevDumps = new Map<
    number,
    { resolve: (dump: DevDump) => void; reject: (err: Error) => void }
  >();
  // Settle (= reject) every in-flight snapshot / restore, then clear. The worklet
  // response is the only resolve signal, so on teardown (dispose) or a dead audio
  // thread (processorerror) an un-settled promise would hang the caller forever.
  const rejectAllPending = (reason: string): void => {
    const err = new Error(`unworklet: ${reason}`);
    for (const pending of pendingSnapshots.values()) pending.reject(err);
    pendingSnapshots.clear();
    for (const pending of pendingRestores.values()) pending.reject(err);
    pendingRestores.clear();
    for (const pending of pendingDevDumps.values()) pending.reject(err);
    pendingDevDumps.clear();
  };
  const onProcessorErrorSettle = (): void => {
    rejectAllPending("the audio thread reported a failure (processorerror)");
  };
  node.addEventListener("processorerror", onProcessorErrorSettle);
  // `close()` stops a realtime context's audio thread, so the worklet never answers
  // again. An OfflineAudioContext also reports "closed" once rendering ends, yet its
  // worklet keeps answering port messages.
  const realtime = !("startRendering" in context);
  const contextClosed = (): boolean => realtime && context.state === "closed";
  const onContextStateChange = (): void => {
    if (contextClosed())
      rejectAllPending("the AudioContext was closed before the worklet responded");
  };
  context.addEventListener("statechange", onContextStateChange);
  const captureParamSettings = (): ReadonlyMap<string, number> | undefined =>
    context.state === "suspended"
      ? new Map(Object.entries(params).map(([name, param]) => [name, param.value]))
      : undefined;
  const currentSnapshotSlots = (
    slots: SnapshotSlot[],
    settings: ReadonlyMap<string, number> | undefined,
  ): SnapshotSlot[] => {
    if (settings === undefined) return slots;
    return slots.map((slot) => {
      const value = slot.kind === "param" ? settings.get(slot.name) : undefined;
      return value === undefined ? slot : { ...slot, data: encodeScalar("f32", value) };
    });
  };
  const onSnapshotMessage = (event: MessageEvent): void => {
    const data = event.data as
      | {
          kind?: unknown;
          requestId?: unknown;
          slots?: unknown;
          scrubbedSamples?: unknown;
          applied?: unknown;
          skipped?: unknown;
          missing?: unknown;
        }
      | null
      | undefined;
    if (typeof data !== "object" || data === null) return;
    if (data.kind === "egress-flushed") {
      egressFlushPending = false;
      return;
    }
    if (typeof data.requestId !== "number") return;
    if (data.kind === "snapshot-response") {
      const pending = pendingSnapshots.get(data.requestId);
      if (pending === undefined) return;
      pendingSnapshots.delete(data.requestId);
      pending.resolve(Array.isArray(data.slots) ? (data.slots as SnapshotSlot[]) : []);
    } else if (
      data.kind === "restore-prepared" ||
      data.kind === "restore-barrier-done" ||
      data.kind === "restore-done"
    ) {
      const pending = pendingRestores.get(data.requestId);
      if (pending === undefined) return;
      try {
        if (data.kind === "restore-prepared" && pending.phase === "prepare") {
          const applied = Array.isArray(data.applied) ? (data.applied as string[]) : [];
          const settings: Array<[AudioParam, number]> = [];
          for (const slot of pending.slots) {
            if (slot.kind !== "param" || !applied.includes(slot.name)) continue;
            const ap = params[slot.name];
            if (ap) settings.push([ap, Number(decodeScalar("f32", slot.data))]);
          }
          for (const [ap, value] of settings) ap.value = value;
          pending.phase = "barrier";
          node.port.postMessage({ kind: "restore-barrier", requestId: data.requestId });
        } else if (data.kind === "restore-barrier-done" && pending.phase === "barrier") {
          // Web Audio drains control messages before a captured batch of port tasks.
          // The barrier reply forces commit into a later batch, after native param
          // updates have crossed that drain, without replacing automation/modulation.
          pending.phase = "commit";
          node.port.postMessage({
            kind: "restore",
            requestId: data.requestId,
            slots: pending.slots,
            profile: pending.profile,
          });
        } else if (data.kind === "restore-done" && pending.phase === "commit") {
          pendingRestores.delete(data.requestId);
          pending.resolve({
            applied: Array.isArray(data.applied) ? (data.applied as string[]) : [],
            skipped: Array.isArray(data.skipped) ? (data.skipped as string[]) : [],
            missing: Array.isArray(data.missing) ? (data.missing as string[]) : [],
          });
          for (const capture of pending.captures) capture();
          startNextRestore();
        }
      } catch (err) {
        pendingRestores.delete(data.requestId);
        pending.reject(err);
        for (const capture of pending.captures) capture();
        startNextRestore();
      }
    } else if (data.kind === "dev-dump-response") {
      const pending = pendingDevDumps.get(data.requestId);
      if (pending === undefined) return;
      pendingDevDumps.delete(data.requestId);
      pending.resolve({
        slots: Array.isArray(data.slots) ? (data.slots as SnapshotSlot[]) : [],
        scrubbedSamples: typeof data.scrubbedSamples === "number" ? data.scrubbedSamples : 0,
      });
    }
  };
  node.port.addEventListener("message", onSnapshotMessage);

  const snapshot = (options?: { profile?: string }): Promise<Uint8Array> => {
    if (disposed) {
      // No worklet to answer a disposed node — reject rather than pend forever.
      return Promise.reject(new Error("unworklet: snapshot() called on a disposed node"));
    }
    if (contextClosed()) {
      return Promise.reject(
        new Error("unworklet: snapshot() called after the AudioContext was closed"),
      );
    }
    const requestId = snapshotRequestSeq++;
    const profile = options?.profile;
    const settings = captureParamSettings();
    return new Promise<Uint8Array>((resolve, reject) => {
      pendingSnapshots.set(requestId, {
        resolve: (slots) =>
          resolve(
            encodeSnapshot(
              nodeSchemaHash,
              profile ?? null,
              currentSnapshotSlots(slots, settings),
              processor.id ?? null,
            ),
          ),
        reject,
      });
      afterPendingRestores(() => {
        try {
          node.port.postMessage({ kind: "snapshot-request", requestId, profile });
        } catch (err) {
          pendingSnapshots.delete(requestId);
          reject(err);
        }
      });
    });
  };

  const restore = async (blob: Uint8Array): Promise<RestoreResult> => {
    if (disposed) {
      // A disposed node has no worklet to apply into — fail loud, never pend.
      return {
        ok: false,
        error: {
          step: "restore",
          message: "restore() called on a disposed node",
          cause: undefined,
        },
        applied: [],
        restored: 0,
        skipped: [],
        missing: [],
      };
    }
    if (contextClosed()) {
      return {
        ok: false,
        error: {
          step: "restore",
          message: "restore() called after the AudioContext was closed",
          cause: undefined,
        },
        applied: [],
        restored: 0,
        skipped: [],
        missing: [],
      };
    }
    // Identity gate BEFORE migrations (issue #28): schemaHash is declaration-
    // shape only, so a preset from a logically different processor can match it
    // and land in the wrong slots (reported ok:true). Refuse up front when both
    // sides declare an id and they differ; id-less blobs / processors keep the
    // legacy hash-and-name matching. A blob too corrupt to peek falls through —
    // runMigrations produces the proper decode failure shape below.
    let blobId: string | null = null;
    try {
      blobId = decodeSnapshot(blob).processorId;
    } catch {
      blobId = null;
    }
    if (blobId !== null && processor.id !== undefined && blobId !== processor.id) {
      return {
        ok: false,
        error: {
          step: "identity",
          message:
            `snapshot belongs to processor "${blobId}", not "${processor.id}" — refusing to ` +
            `restore across processors. (stable ID 'processor-mismatch')`,
          cause: undefined,
        },
        applied: [],
        restored: 0,
        skipped: [],
        missing: [],
      };
    }
    // Migrate the blob to the current schema first (`01-dsl.md` §8.3). A throwing
    // migrate step fails the whole restore = the live node keeps its current state.
    const migrated = runMigrations(blob, processor.migrations ?? [], nodeSchemaHash);
    if (!migrated.ok) {
      return {
        ok: false,
        error: migrated.error,
        applied: [],
        restored: 0,
        skipped: [],
        missing: [],
      };
    }
    const decoded = decodeSnapshot(migrated.blob);
    const requestId = snapshotRequestSeq++;
    // Serialize complete restores so another request cannot replace the native
    // parameter settings between this request's barrier and state commit.
    let report: RestoreReport;
    try {
      report = await new Promise<RestoreReport>((resolve, reject) => {
        pendingRestores.set(requestId, {
          slots: decoded.slots,
          profile: decoded.profile ?? undefined,
          phase: "queued",
          captures: [],
          resolve,
          reject,
        });
        startNextRestore();
      });
    } catch (err) {
      pendingRestores.delete(requestId);
      return {
        ok: false,
        error: {
          step: "restore",
          message: err instanceof Error ? err.message : "restore did not complete",
          cause: err,
        },
        applied: [],
        restored: 0,
        skipped: [],
        missing: [],
      };
    }
    return {
      ok: true,
      applied: report.applied,
      restored: report.applied.length,
      skipped: report.skipped,
      missing: report.missing,
    };
  };

  const { handles: inputHandles, proxies: inputProxies } = buildInputProxies(context, node, inputs);

  // Pending flag to fire the sab-unavailable event exactly once (= 04-worklet-
  // runtime.md §8). Unneeded when SAB is available; in a fallback environment it
  // notifies the first onError subscriber exactly once (= assuming a subscriber
  // can subscribe right after createNode; later subscribes drop).
  // (= the `disposed` latch is already declared above on the state-surface build
  // path = not re-declared here)
  let pendingSabUnavailable = !sabAvailable;
  // Dev registry handle: built + registered below only when devtools is active;
  // referenced here so `dispose()` can unregister it.
  let devHandle: DevNodeHandle | undefined;

  const unworkletNode: { [K in keyof UnworkletNode<unknown>]: UnworkletNode<C>[K] } = {
    node,
    inputs: inputHandles as UnworkletNode<C>["inputs"],
    outputs: buildOutputs(node, outputs) as UnworkletNode<C>["outputs"],
    params: params as UnworkletNode<C>["params"],
    state: stateSurface as UnworkletNode<C>["state"],
    events: eventSurface as UnworkletNode<C>["events"],
    midi: midiSurface as UnworkletNode<C>["midi"],
    diagnostics: { transport: transportMode },
    snapshot,
    restore,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      node.port.postMessage({ kind: "shutdown" });
      if (ingressTimer !== null) clearTimeout(ingressTimer);
      ingressTimer = null;
      // Settle any in-flight snapshot / restore before tearing down listeners, so
      // awaiting callers get a rejection instead of hanging on a dead node.
      rejectAllPending("node disposed before the worklet responded");
      if (devHandle !== undefined) unregisterDevNode(devHandle);
      stopRafLoop();
      pageDocument()?.removeEventListener?.("visibilitychange", onVisibilityChange);
      node.port.removeEventListener("message", onErrorMessage);
      node.port.removeEventListener("message", onSelfcheckMessage);
      node.port.removeEventListener("message", onPublishMessage);
      node.port.removeEventListener("message", onEgressMessage);
      node.port.removeEventListener("message", onMessageOverflowMessage);
      node.port.removeEventListener("message", onMidiOverflowMessage);
      node.port.removeEventListener("message", onSnapshotMessage);
      node.removeEventListener("processorerror", onErrorProcessor);
      node.removeEventListener("processorerror", onProcessorErrorSettle);
      context.removeEventListener("statechange", onContextStateChange);
      errorSubscribers.clear();
      for (const subs of stateSubscribers.values()) subs.clear();
      for (const subs of eventSubscribers.values()) subs.clear();
      for (const byType of midiOutSubscribers.values()) {
        for (const handlers of byType.values()) handlers.clear();
      }
      // Cut each input proxy's outgoing edge to `node` so audio stops flowing
      // through the disposed processor. Upstream sources connected by the
      // user to `node.inputs.<name>` are their own to disconnect — unworklet
      // does not own the user's graph (= Q4-a / Q6: typed wrappers compose
      // with Web Audio, framework does not mutate user-constructed edges).
      for (const gain of inputProxies) {
        try {
          gain.disconnect();
        } catch {
          // Already disconnected; ignore.
        }
      }
      try {
        node.disconnect();
      } catch {
        // Already disconnected; ignore.
      }
      try {
        node.port.close();
      } catch {
        // Port may already be closed; ignore.
      }
    },
    onError(handler: (event: NodeErrorEvent) => void): () => void {
      if (disposed) {
        // Subscribing after dispose is a no-op (= docs/05-client.md §4 = all
        // subscribers torn down at dispose). Returning a no-op unsubscribe
        // keeps the caller's cleanup path symmetric.
        return () => {};
      }
      errorSubscribers.add(handler);
      // Fire the pending sab-unavailable event exactly once. In a SAB-available
      // environment pendingSabUnavailable = false, so nothing happens. In a
      // fallback environment, notify only the first subscriber; later subscribes
      // drop because the pending flag has already been cleared.
      if (pendingSabUnavailable) {
        pendingSabUnavailable = false;
        try {
          handler({ code: "sab-unavailable" });
        } catch (subscriberErr) {
          console.error("unworklet: onError subscriber threw", subscriberErr);
        }
      }
      return () => {
        errorSubscribers.delete(handler);
      };
    },
    __processor: undefined as unknown as UnworkletNode<C>["__processor"],
  };

  // Dev-only: auto-register this node so the injected page-script can X-ray it
  // (zero-config — no app code involved). The dump round-trips through the same
  // block-atomic port + pending map / listener as snapshot.
  if (typeof __UNWORKLET_DEVTOOLS__ !== "undefined" && __UNWORKLET_DEVTOOLS__ === true) {
    const devDump = (): Promise<DevDump> => {
      if (disposed) {
        return Promise.reject(new Error("unworklet: devDump() called on a disposed node"));
      }
      const requestId = snapshotRequestSeq++;
      const settings = captureParamSettings();
      return new Promise<DevDump>((resolve, reject) => {
        pendingDevDumps.set(requestId, {
          resolve: (dump) =>
            resolve({ ...dump, slots: currentSnapshotSlots(dump.slots, settings) }),
          reject,
        });
        afterPendingRestores(() => {
          try {
            node.port.postMessage({ kind: "dev-dump-request", requestId });
          } catch (err) {
            pendingDevDumps.delete(requestId);
            reject(err);
          }
        });
      });
    };
    devHandle = {
      node: unworkletNode as UnworkletNode<unknown>,
      processorName,
      displayName: displayName ?? processorName,
      schemaHash: nodeSchemaHash,
      midiPorts: midiRings.map((r) => ({ name: r.name, direction: r.direction })),
      devDump,
    };
    registerDevNode(devHandle);
  }

  // The mapped shape checks every member while C's conditional branch is unresolved.
  return unworkletNode as UnworkletNode<C>;
}

export function inspect(blob: Uint8Array): InspectionResult {
  // Pure blob decode (= no AudioContext / live processor needed, Q48).
  return inspectSnapshot(blob);
}

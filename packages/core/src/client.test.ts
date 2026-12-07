/**
 * Behavioral tests for `createNode(ctx, processor, options?)` — Phase 6 A-3
 * implementation of `05-client.md` §1 + §2 (= minimum surface for the main
 * thread entrypoint that boots a processor via AudioWorklet).
 *
 * Mock strategy:
 * - `audioContext.audioWorklet.addModule` → mock function returning a Promise
 * - `globalThis.fetch` → mock function returning a WASM bytes Promise
 * - `globalThis.AudioWorkletNode` → mock class whose constructor accepts
 *   options and exposes `port` and `parameters` fields
 * - the mock port has a self-delivery path via `postMessage` so the test can
 *   control exactly when the ready ack is dispatched
 */

import { afterEach, expect, test, vi } from "vite-plus/test";

import "./dsl/primitives.ts";
import { createNode, inspect } from "./client.ts";
import { compile } from "./compile/index.ts";
import { f32 } from "./dsl/constructors.ts";
import { audioOutput, event, state } from "./dsl/declarations.ts";
import { forSample } from "./dsl/loop.ts";
import { defineProcessor } from "./processor.ts";
import { extractWorkletMeta } from "./worklet.ts";
import { getDevNodes } from "./devRegistry.ts";
import { replaceProcessor } from "./replaceProcessor.ts";
import { encodeScalar } from "./snapshot.ts";
import { decodeSnapshot, encodeSnapshot } from "./snapshotBlob.ts";
import type { CompiledProcessor, MidiEvent } from "./types.ts";

type MockAudioParam = { value: number };

type ConstructorRecord = {
  context: unknown;
  name: string;
  options: AudioWorkletNodeOptions;
};

type PortListener = (e: { data: unknown }) => void;
type NodeListener = (e: Event) => void;

type MockAudioWorkletNode = {
  port: {
    postMessage: (msg: unknown) => void;
    onmessage: PortListener | null;
    addEventListener: (kind: string, fn: PortListener) => void;
    removeEventListener: (kind: string, fn: PortListener) => void;
    start: () => void;
    close: () => void;
    __listeners: PortListener[];
  };
  addEventListener: (kind: string, fn: NodeListener) => void;
  removeEventListener: (kind: string, fn: NodeListener) => void;
  parameters: { get: (name: string) => MockAudioParam | undefined };
  connect: (target: unknown, output?: number, input?: number) => unknown;
  disconnect: (...args: unknown[]) => void;
  __constructorRecord: ConstructorRecord;
  __processorErrorListeners: NodeListener[];
};

type MockHarnessOptions = {
  fetchOk?: boolean;
  fetchStatus?: number;
  fetchStatusText?: string;
  /**
   * When true, every constructed mock port's `start()` throws — exercises
   * the cleanup-on-throw branch inside `awaitReady`.
   */
  portStartThrows?: boolean;
  /**
   * Whether to set `crossOriginIsolated` on the mock global. Defaults to true
   * because most tests assume SAB is available. Pass `false` for explicit deny
   * or `"deleted"` to remove the property entirely (mirroring real environments
   * where the header is absent) when exercising the sab-unavailable path.
   */
  crossOriginIsolated?: boolean | "deleted";
};

type MockGainNode = {
  gain: { value: number };
  connect: (target: unknown, output?: number, input?: number) => unknown;
  disconnect: () => void;
  __outgoing: Array<{ target: unknown; output: number; input?: number }>;
};

type MockHarness = {
  context: {
    stateListeners: Set<() => void>;
    audioWorklet: { addModule: (url: string) => Promise<void> };
    createGain: () => MockGainNode;
  };
  addModuleCalls: string[];
  fetchCalls: string[];
  /** First argument of every `console.warn` during the harness lifetime. */
  warnCalls: string[];
  constructed: ConstructorRecord[];
  nodes: MockAudioWorkletNode[];
  createdGains: MockGainNode[];
  lastNode: MockAudioWorkletNode | null;
  fireReady: () => void;
  fireReadyAll: () => void;
  fireInitError: (message: string) => void;
  fireProcessorError: (message?: string) => void;
  cleanup: () => void;
};

const installMockGlobals = (
  wasmBytes: Uint8Array,
  harnessOpts: MockHarnessOptions = {},
): MockHarness => {
  const fetchOk = harnessOpts.fetchOk ?? true;
  const fetchStatus = harnessOpts.fetchStatus ?? 200;
  const fetchStatusText = harnessOpts.fetchStatusText ?? "OK";
  const portStartThrows = harnessOpts.portStartThrows ?? false;
  // Most tests assume a SAB-available environment. Defaulting to true avoids
  // spurious sab-unavailable notifications on the onError path. Tests that
  // exercise the sab-unavailable path pass `crossOriginIsolated: 'deleted'`
  // to mock an environment where the property is absent.
  const coiOption = harnessOpts.crossOriginIsolated ?? true;
  const coiTarget = globalThis as unknown as { crossOriginIsolated?: boolean };
  const prevCoi = coiTarget.crossOriginIsolated;
  if (coiOption === "deleted") {
    delete coiTarget.crossOriginIsolated;
  } else {
    coiTarget.crossOriginIsolated = coiOption;
  }

  const addModuleCalls: string[] = [];
  const fetchCalls: string[] = [];
  const constructed: ConstructorRecord[] = [];
  const nodes: MockAudioWorkletNode[] = [];
  let lastNode: MockAudioWorkletNode | null = null;

  // Track every `GainNode` created via `context.createGain()` and its
  // outgoing edges so input-proxy tests can observe routing without a real
  // Web Audio engine.
  const createdGains: MockGainNode[] = [];
  const stateListeners = new Set<() => void>();
  const context = {
    stateListeners,
    addEventListener(type: string, listener: () => void): void {
      if (type === "statechange") stateListeners.add(listener);
    },
    removeEventListener(type: string, listener: () => void): void {
      if (type === "statechange") stateListeners.delete(listener);
    },
    audioWorklet: {
      addModule(url: string): Promise<void> {
        addModuleCalls.push(url);
        return Promise.resolve();
      },
    },
    createGain(): MockGainNode {
      const outgoing: Array<{ target: unknown; output: number; input?: number }> = [];
      const gain: MockGainNode = {
        gain: { value: 0 },
        connect(target: unknown, output?: number, input?: number): unknown {
          outgoing.push({ target, output: output ?? 0, input });
          return target;
        },
        disconnect(): void {
          outgoing.length = 0;
        },
        __outgoing: outgoing,
      };
      createdGains.push(gain);
      return gain;
    },
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((url: string) => {
    fetchCalls.push(url);
    return Promise.resolve({
      ok: fetchOk,
      status: fetchStatus,
      statusText: fetchStatusText,
      headers: { get: (_name: string) => "application/octet-stream" },
      arrayBuffer: (): Promise<ArrayBuffer> =>
        Promise.resolve(
          wasmBytes.buffer.slice(
            wasmBytes.byteOffset,
            wasmBytes.byteOffset + wasmBytes.byteLength,
          ) as ArrayBuffer,
        ),
    });
  }) as typeof globalThis.fetch;

  // Stub `WebAssembly.compile` so tests run without real WASM bytes.
  // The returned object only needs an identity the production path can
  // forward through `processorOptions.module`; createNode tests assert
  // it round-trips, no Module method is invoked.
  const originalWasmCompile = WebAssembly.compile;
  const compiledModuleSentinels: unknown[] = [];
  WebAssembly.compile = ((_bytes: BufferSource) => {
    const sentinel = { __mockModuleId: compiledModuleSentinels.length };
    compiledModuleSentinels.push(sentinel);
    return Promise.resolve(sentinel as unknown as WebAssembly.Module);
  }) as typeof WebAssembly.compile;

  // Capture `console.warn` so the SAB-unavailable dev notice (and any other warn)
  // doesn't print across the suite, and the dedicated test can assert on it.
  const originalWarn = console.warn;
  const warnCalls: string[] = [];
  console.warn = ((...args: unknown[]) => {
    warnCalls.push(String(args[0]));
  }) as typeof console.warn;

  class MockWorkletNodeImpl {
    port: MockAudioWorkletNode["port"];
    parameters: MockAudioWorkletNode["parameters"];
    context: unknown;
    __constructorRecord: ConstructorRecord;
    __processorErrorListeners: NodeListener[];
    constructor(ctx: unknown, name: string, opts: AudioWorkletNodeOptions) {
      this.context = ctx; // AudioNode.context — read by replaceProcessor
      this.__constructorRecord = { context: ctx, name, options: opts };
      constructed.push(this.__constructorRecord);
      const portListeners: PortListener[] = [];
      this.__processorErrorListeners = [];
      this.port = {
        postMessage: (_msg: unknown) => {},
        onmessage: null,
        addEventListener: (_kind: string, fn) => {
          portListeners.push(fn);
        },
        removeEventListener: (_kind: string, fn) => {
          const idx = portListeners.indexOf(fn);
          if (idx >= 0) portListeners.splice(idx, 1);
        },
        start: () => {
          if (portStartThrows) {
            throw new Error("InvalidStateError: port already started");
          }
        },
        close: () => {},
        __listeners: portListeners,
      };
      this.parameters = {
        get: (paramName: string): MockAudioParam | undefined => {
          const params = opts.parameterData ?? {};
          return paramName in params ? { value: params[paramName] as number } : { value: 0 };
        },
      };
      lastNode = this as unknown as MockAudioWorkletNode;
      nodes.push(lastNode);
    }
    addEventListener(kind: string, fn: NodeListener): void {
      if (kind === "processorerror") this.__processorErrorListeners.push(fn);
    }
    removeEventListener(kind: string, fn: NodeListener): void {
      if (kind !== "processorerror") return;
      const idx = this.__processorErrorListeners.indexOf(fn);
      if (idx >= 0) this.__processorErrorListeners.splice(idx, 1);
    }
    connect(_target: unknown, _output?: number, _input?: number): unknown {
      return _target;
    }
    disconnect(..._args: unknown[]): void {}
  }
  (globalThis as Record<string, unknown>).AudioWorkletNode = MockWorkletNodeImpl;

  return {
    context,
    addModuleCalls,
    fetchCalls,
    warnCalls,
    constructed,
    nodes,
    createdGains,
    get lastNode() {
      return lastNode;
    },
    fireReady() {
      if (!lastNode) throw new Error("no AudioWorkletNode constructed yet");
      for (const listener of lastNode.port.__listeners) {
        listener({ data: { kind: "ready" } });
      }
    },
    fireReadyAll() {
      if (nodes.length === 0) throw new Error("no AudioWorkletNode constructed yet");
      for (const n of nodes) {
        for (const listener of n.port.__listeners) {
          listener({ data: { kind: "ready" } });
        }
      }
    },
    fireInitError(message: string) {
      if (!lastNode) throw new Error("no AudioWorkletNode constructed yet");
      for (const listener of lastNode.port.__listeners) {
        listener({ data: { kind: "init-error", message } });
      }
    },
    fireProcessorError(message?: string) {
      if (!lastNode) throw new Error("no AudioWorkletNode constructed yet");
      const event = { message } as unknown as Event;
      for (const listener of lastNode.__processorErrorListeners) {
        listener(event);
      }
    },
    cleanup() {
      globalThis.fetch = originalFetch;
      WebAssembly.compile = originalWasmCompile;
      console.warn = originalWarn;
      delete (globalThis as Record<string, unknown>).AudioWorkletNode;
      if (prevCoi === undefined) {
        delete coiTarget.crossOriginIsolated;
      } else {
        coiTarget.crossOriginIsolated = prevCoi;
      }
    },
  };
};

const makeMockProcessor = (overrides?: {
  moduleUrl?: string | undefined;
  wasmUrl?: string | undefined;
  processorName?: string | undefined;
  displayName?: string | undefined;
  inputs?: Array<{ name: string; channels: number }>;
  outputs?: Array<{ name: string; channels: number }>;
  params?: Array<{ name: string }>;
  publishSlots?: Array<{
    name: string;
    type: "f32" | "i32" | "bool";
    sharedOffset: number;
    counterOffset: number;
  }>;
  eventRings?: Array<{
    name: string;
    wasmRingBase: number;
    capacity: number;
    slotSize: number;
    fields: Array<{
      name: string;
      wireType: "f32" | "f64" | "i32" | "i64" | "bool";
      offsetInSlot: number;
      byteSize: number;
    }>;
  }>;
  messageRings?: Array<{
    name: string;
    wasmRingBase: number;
    capacity: number;
    slotSize: number;
    fields: Array<{
      name: string;
      wireType: "f32" | "f64" | "i32" | "i64" | "bool";
      offsetInSlot: number;
      byteSize: number;
    }>;
  }>;
  midiRings?: Array<{
    name: string;
    direction: "in" | "out";
    wasmRingBase: number;
    capacity: number;
    sysex?: { wasmBase: number; perChunk: number; chunks: number };
  }>;
  migrations?: CompiledProcessor<unknown>["migrations"];
  bakedSampleRate?: number;
  bakedRenderQuantumSize?: number;
  id?: string;
}): CompiledProcessor<unknown> =>
  ({
    graph: {} as never,
    schemaHash: "test",
    migrations: overrides?.migrations,
    ...(overrides && "id" in overrides ? { id: overrides.id } : {}),
    worklet: {
      initialize: () => {},
      process: () => true,
      parameterDescriptors: (overrides?.params ?? [{ name: "gain" }]).map((p) => ({
        name: p.name,
      })),
      inputs: overrides?.inputs ?? [{ name: "main", channels: 2 }],
      outputs: overrides?.outputs ?? [{ name: "main", channels: 2 }],
      publishSlots: overrides?.publishSlots ?? [],
      eventRings: overrides?.eventRings ?? [],
      messageRings: overrides?.messageRings ?? [],
      midiRings: overrides?.midiRings ?? [],
      moduleUrl:
        overrides && "moduleUrl" in overrides ? overrides.moduleUrl : "/_assets/x.worklet.js",
      wasmUrl: overrides && "wasmUrl" in overrides ? overrides.wasmUrl : "/_assets/x.wasm",
      processorName:
        overrides && "processorName" in overrides ? overrides.processorName : "stereoGain",
      ...(overrides && "displayName" in overrides ? { displayName: overrides.displayName } : {}),
      ...(overrides && "bakedSampleRate" in overrides
        ? { bakedSampleRate: overrides.bakedSampleRate }
        : {}),
      ...(overrides && "bakedRenderQuantumSize" in overrides
        ? { bakedRenderQuantumSize: overrides.bakedRenderQuantumSize }
        : {}),
    },
    __compiledProcessor: undefined,
  }) as unknown as CompiledProcessor<unknown>;

/**
 * Nodes handed out by `startCreate`, disposed after every test.
 *
 * A subscribed node keeps a drain loop armed until `dispose()`, and in a realm
 * without `requestAnimationFrame` — which is every test that does not install
 * the rAF mock — that loop is a self-renewing 250 ms timer. Left running, it
 * fires inside a LATER test and arms itself against whatever scheduler that
 * test installed, so a test asserting on the rAF mock sees a poll it never
 * made. Disposal here is idempotent, so a test that tears its own node down
 * loses nothing.
 */
const liveNodes: Array<{ dispose: () => void }> = [];

afterEach(() => {
  for (const node of liveNodes.splice(0)) {
    try {
      node.dispose();
    } catch {
      // The test may already have restored the globals the node was built on.
    }
  }
});

const startCreate = async <T>(fn: () => Promise<T>, fire: () => void): Promise<T> => {
  const promise = fn();
  // Allow microtasks (= addModule + fetch) to resolve before firing ready.
  await new Promise((r) => setTimeout(r, 0));
  fire();
  const created = await promise;
  if (typeof (created as { dispose?: unknown } | null)?.dispose === "function") {
    liveNodes.push(created as { dispose: () => void });
  }
  return created;
};

test("createNode throws when processor has no moduleUrl", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    await expect(
      createNode(h.context as never, makeMockProcessor({ moduleUrl: undefined }), undefined),
    ).rejects.toThrow(/moduleUrl/);
  } finally {
    h.cleanup();
  }
});

test("createNode throws when processor has no wasmUrl", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    await expect(
      createNode(h.context as never, makeMockProcessor({ wasmUrl: undefined }), undefined),
    ).rejects.toThrow(/wasmUrl/);
  } finally {
    h.cleanup();
  }
});

test("createNode throws when processor has no processorName", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    await expect(
      createNode(h.context as never, makeMockProcessor({ processorName: undefined }), undefined),
    ).rejects.toThrow(/processorName/);
  } finally {
    h.cleanup();
  }
});

test("createNode throws when context.sampleRate differs from the processor's baked sampleRate", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    await expect(
      createNode(
        { ...h.context, sampleRate: 44100 } as never,
        makeMockProcessor({ bakedSampleRate: 48000 }),
        undefined,
      ),
    ).rejects.toThrow(/compiled for 48000 Hz.*runs at 44100 Hz/);
  } finally {
    h.cleanup();
  }
});

test("createNode proceeds when context.sampleRate matches the baked sampleRate", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          { ...h.context, sampleRate: 48000 } as never,
          makeMockProcessor({ bakedSampleRate: 48000 }),
        ),
      h.fireReady,
    );
    expect(node).toBeTruthy();
  } finally {
    h.cleanup();
  }
});

test("createNode does not guard the rate when the processor carries no baked sampleRate", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode({ ...h.context, sampleRate: 44100 } as never, makeMockProcessor()),
      h.fireReady,
    );
    expect(node).toBeTruthy();
  } finally {
    h.cleanup();
  }
});

test("createNode throws when the context's render quantum differs from the processor's", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    await expect(
      createNode(
        { ...h.context, renderQuantumSize: 256 } as never,
        makeMockProcessor({ bakedRenderQuantumSize: 128 }),
        undefined,
      ),
    ).rejects.toThrow(
      /with 128-sample render quanta, but the AudioContext runs at .* with 256-sample/,
    );
    expect(h.addModuleCalls).toEqual([]);
  } finally {
    h.cleanup();
  }
});

test("createNode treats a context without renderQuantumSize as rendering 128 samples", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ bakedRenderQuantumSize: 128 })),
      h.fireReady,
    );
    expect(node).toBeTruthy();
    await expect(
      createNode(h.context as never, makeMockProcessor({ bakedRenderQuantumSize: 64 })),
    ).rejects.toThrow(
      /with 64-sample render quanta, but the AudioContext runs at .* with 128-sample/,
    );
  } finally {
    h.cleanup();
  }
});

test("createNode proceeds when the context's render quantum matches the processor's", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          { ...h.context, renderQuantumSize: 32 } as never,
          makeMockProcessor({ bakedRenderQuantumSize: 32 }),
        ),
      h.fireReady,
    );
    expect(node).toBeTruthy();
  } finally {
    h.cleanup();
  }
});

test("createNode does not guard the render quantum when the processor carries none", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode({ ...h.context, renderQuantumSize: 256 } as never, makeMockProcessor()),
      h.fireReady,
    );
    expect(node).toBeTruthy();
  } finally {
    h.cleanup();
  }
});

test("createNode compiles for a context at another rate in the processor's compile worker", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  const tone = defineProcessor((ctx) => {
    const out = audioOutput({ channels: 1, name: "main" });
    const meter = event<{ value: number }>({ to: "main", name: "meter", capacity: 16 });
    return {
      process: () => {
        meter.emitIf(false, { value: 0 });
        forSample((i) =>
          out
            .ch(0)
            .at(i)
            .write(f32(440 / ctx.sampleRate)),
        );
      },
    };
  });
  const atContext = await compile(tone, { sampleRate: 44100 });
  const meta = extractWorkletMeta(
    atContext.graph as unknown as Parameters<typeof extractWorkletMeta>[0],
  );
  const requests: unknown[] = [];
  class FakeWorker {
    private listeners: Array<(event: { data: unknown }) => void> = [];
    constructor(readonly url: string) {
      setTimeout(() => this.emit({ type: "ready" }), 0);
    }
    addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
      if (type === "message") this.listeners.push(listener);
    }
    postMessage(request: unknown): void {
      requests.push(request);
      setTimeout(() =>
        this.emit({ type: "result", wasm: atContext.wasm, meta, moduleSource: "/* module */" }),
      );
    }
    terminate(): void {}
    private emit(data: unknown): void {
      for (const listener of this.listeners) listener({ data });
    }
  }
  (globalThis as { Worker?: unknown }).Worker = FakeWorker;
  try {
    const processor = {
      ...tone,
      worklet: {
        ...tone.worklet,
        moduleUrl: "/assets/tone.worklet.js",
        wasmUrl: "/assets/tone.wasm",
        processorName: "tone__abc",
        displayName: "tone",
        bakedSampleRate: 48000,
        compileWorkerUrl: "/assets/tone.compile-worker.js",
      },
    };
    const created = createNode({ ...h.context, sampleRate: 44100 } as never, processor);
    for (let tries = 0; h.constructed.length === 0 && tries < 200; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    h.fireReady();
    liveNodes.push(await created);
    expect(requests).toEqual([
      {
        type: "compile",
        id: 1,
        sampleRate: 44100,
        renderQuantumSize: 128,
        processorName: "tone__abc@44100x128",
      },
    ]);
    // The compiled module is registered from a Blob; the build's module and WASM are untouched.
    expect(h.addModuleCalls).toEqual([expect.stringMatching(/^blob:/)]);
    expect(h.fetchCalls).toEqual([]);
    expect(h.constructed[0]!.name).toBe("tone__abc@44100x128");
    const options = h.constructed[0]!.options.processorOptions as {
      eventRings: Array<{ wasmRingBase: number }>;
    };
    expect(options.eventRings[0]!.wasmRingBase).toBe(
      meta.layout.regions.eventRings.slots.meter!.base,
    );
  } finally {
    delete (globalThis as { Worker?: unknown }).Worker;
    h.cleanup();
  }
});

test("a node compiled for another rate labels its snapshots with the compiled schema hash", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  // A buffer sized from the rate: the 44.1 kHz slot schema differs from the build's.
  const delay = defineProcessor((ctx) => {
    const out = audioOutput({ channels: 1, name: "main" });
    state.buffer.f32({ size: Math.round(ctx.sampleRate / 100) }).named("line");
    return { process: () => forSample((i) => out.ch(0).at(i).write(f32(0))) };
  });
  const atContext = await compile(delay, { sampleRate: 44100 });
  expect(atContext.schemaHash).not.toBe(delay.schemaHash);
  class FakeWorker {
    private listeners: Array<(event: { data: unknown }) => void> = [];
    constructor() {
      setTimeout(() => this.emit({ type: "ready" }), 0);
    }
    addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
      if (type === "message") this.listeners.push(listener);
    }
    postMessage(): void {
      setTimeout(() =>
        this.emit({
          type: "result",
          wasm: atContext.wasm,
          meta: extractWorkletMeta(
            atContext.graph as unknown as Parameters<typeof extractWorkletMeta>[0],
          ),
          moduleSource: "/* module */",
          schemaHash: atContext.schemaHash,
        }),
      );
    }
    terminate(): void {}
    private emit(data: unknown): void {
      for (const listener of this.listeners) listener({ data });
    }
  }
  (globalThis as { Worker?: unknown }).Worker = FakeWorker;
  try {
    const processor = {
      ...delay,
      worklet: {
        ...delay.worklet,
        moduleUrl: "/assets/delay.worklet.js",
        wasmUrl: "/assets/delay.wasm",
        processorName: "delay__abc",
        bakedSampleRate: 48000,
        compileWorkerUrl: "/assets/delay.compile-worker.js",
      },
    };
    const created = createNode({ ...h.context, sampleRate: 44100 } as never, processor);
    for (let tries = 0; h.constructed.length === 0 && tries < 200; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    h.fireReady();
    const node = await created;
    liveNodes.push(node);
    autoAnswer(h.lastNode!, { applied: [], skipped: [], missing: [] });
    const blob = await node.snapshot();
    expect(decodeSnapshot(blob).schemaHash).toBe(atContext.schemaHash);
    // The compiled hash is also restore's migration target: its own blob needs no migration.
    const restored = await node.restore(blob);
    expect(restored.ok).toBe(true);
  } finally {
    delete (globalThis as { Worker?: unknown }).Worker;
    h.cleanup();
  }
});

test("createNode calls audioWorklet.addModule with the moduleUrl", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    await startCreate(() => createNode(h.context as never, makeMockProcessor()), h.fireReady);
    expect(h.addModuleCalls).toEqual(["/_assets/x.worklet.js"]);
  } finally {
    h.cleanup();
  }
});

test("createNode fetches the wasmUrl", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    await startCreate(() => createNode(h.context as never, makeMockProcessor()), h.fireReady);
    expect(h.fetchCalls).toEqual(["/_assets/x.wasm"]);
  } finally {
    h.cleanup();
  }
});

test("createNode constructs AudioWorkletNode with correct port counts + channel layout", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            inputs: [{ name: "main", channels: 2 }],
            outputs: [
              { name: "main", channels: 2 },
              { name: "send", channels: 1 },
            ],
          }),
        ),
      h.fireReady,
    );
    expect(h.constructed).toHaveLength(1);
    const rec = h.constructed[0]!;
    expect(rec.name).toBe("stereoGain");
    expect(rec.options.numberOfInputs).toBe(1);
    expect(rec.options.numberOfOutputs).toBe(2);
    expect(rec.options.outputChannelCount).toEqual([2, 1]);
  } finally {
    h.cleanup();
  }
});

test("createNode passes a pre-compiled WebAssembly.Module through processorOptions (= no audio-thread sync compile)", async () => {
  const wasm = new Uint8Array([1, 2, 3, 4]);
  const h = installMockGlobals(wasm);
  try {
    await startCreate(() => createNode(h.context as never, makeMockProcessor()), h.fireReady);
    const opts = h.constructed[0]!.options;
    const sent = (opts.processorOptions as { module: WebAssembly.Module }).module;
    // The mock `WebAssembly.compile` stubs each call with a sentinel object;
    // the production path forwards that exact reference into processorOptions
    // so the audio thread can `new WebAssembly.Instance(module)` directly.
    expect(sent).toBeDefined();
    expect((sent as unknown as { __mockModuleId?: number }).__mockModuleId).toBe(0);
    // Old bytes-bag path must NOT be sent on the declarative path α (= avoids
    // sync `new WebAssembly.Module(bytes)` on the audio thread).
    expect((opts.processorOptions as { wasm?: Uint8Array }).wasm).toBeUndefined();
  } finally {
    h.cleanup();
  }
});

test("createNode forwards initial param values via parameterData", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    await startCreate(
      () => createNode(h.context as never, makeMockProcessor(), { initial: { gain: 0.5 } }),
      h.fireReady,
    );
    expect(h.constructed[0]!.options.parameterData).toEqual({ gain: 0.5 });
  } finally {
    h.cleanup();
  }
});

test("createNode resolves the Promise after the ready ack", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    expect(node).toBeDefined();
    expect(node.node).toBe(h.lastNode);
  } finally {
    h.cleanup();
  }
});

test("createNode caches addModule per (context, moduleUrl) — same context + same URL not re-loaded", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    await startCreate(() => createNode(h.context as never, makeMockProcessor()), h.fireReady);
    await startCreate(() => createNode(h.context as never, makeMockProcessor()), h.fireReady);
    expect(h.addModuleCalls).toEqual(["/_assets/x.worklet.js"]);
  } finally {
    h.cleanup();
  }
});

test("createNode dedupes addModule for concurrent calls with the same (context, moduleUrl)", async () => {
  // Regression for codex round-2 finding (high): two concurrent
  // `createNode()` calls for the same processor URL would each miss the
  // settled cache during `addModule`'s round-trip and both invoke
  // `audioWorklet.addModule(...)`. Browsers reject duplicate
  // `registerProcessor()` names with NotSupportedError, so the second of two
  // parallel loads would crash on real engines.
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  // Replace the synchronous mock addModule with an async one that resolves
  // only when the test releases it, so both `createNode` invocations are
  // genuinely in-flight when the cache lookup happens.
  let releaseAddModule!: () => void;
  const addModuleGate = new Promise<void>((resolve) => {
    releaseAddModule = resolve;
  });
  h.context.audioWorklet.addModule = (url: string): Promise<void> => {
    h.addModuleCalls.push(url);
    return addModuleGate;
  };
  try {
    const promiseA = createNode(h.context as never, makeMockProcessor());
    const promiseB = createNode(h.context as never, makeMockProcessor());
    // Let microtasks resolve so both calls enter `addModuleOnce` and the
    // cache decision is made before addModule settles.
    await new Promise((r) => setTimeout(r, 0));
    expect(h.addModuleCalls).toEqual(["/_assets/x.worklet.js"]);
    releaseAddModule();
    // Allow `addModule` to resolve and both flows to construct their nodes
    // before we fire the ready ack for both.
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    h.fireReadyAll();
    await Promise.all([promiseA, promiseB]);
    expect(h.addModuleCalls).toEqual(["/_assets/x.worklet.js"]);
    expect(h.nodes).toHaveLength(2);
  } finally {
    h.cleanup();
  }
});

test("UnworkletNode.params.<name> wraps node.parameters.get(name)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({ params: [{ name: "gain" }, { name: "cutoff" }] }),
          { initial: { gain: 1, cutoff: 1000 } },
        ),
      h.fireReady,
    );
    expect(node.params.gain).toBeDefined();
    expect(node.params.cutoff).toBeDefined();
    expect(node.params.gain!.value).toBe(1);
    expect(node.params.cutoff!.value).toBe(1000);
  } finally {
    h.cleanup();
  }
});

test("UnworkletNode.outputs.<name>.connect routes through the node's output port index (AudioNode form)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            outputs: [
              { name: "main", channels: 2 },
              { name: "send", channels: 1 },
            ],
          }),
        ),
      h.fireReady,
    );
    const calls: Array<[unknown, number?, number?]> = [];
    h.lastNode!.connect = ((target, output, input) => {
      calls.push([target, output, input]);
      return target;
    }) as MockAudioWorkletNode["connect"];

    // AudioNode-shape destination (= has `.connect` method).
    const destinationNode = { connect: () => undefined };
    node.outputs.main!.connect(destinationNode as never);
    node.outputs.send!.connect(destinationNode as never);

    expect(calls).toEqual([
      [destinationNode, 0, 0],
      [destinationNode, 1, 0],
    ]);
  } finally {
    h.cleanup();
  }
});

test("UnworkletNode.outputs.<name>.connect uses the 2-arg overload for AudioParam destinations", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const calls: Array<[unknown, number?, number?]> = [];
    h.lastNode!.connect = ((target, output, input) => {
      calls.push([target, output, input]);
      return target;
    }) as MockAudioWorkletNode["connect"];

    // AudioParam shape = no `.connect` method.
    const paramTarget = { value: 0 };
    node.outputs.main!.connect(paramTarget as never);

    expect(calls).toEqual([[paramTarget, 0, undefined]]);
  } finally {
    h.cleanup();
  }
});

test("UnworkletNode.inputs.<name> is an AudioNode destination already wired to the worklet port", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            inputs: [
              { name: "main", channels: 2 },
              { name: "sidechain", channels: 2 },
            ],
          }),
        ),
      h.fireReady,
    );
    // Spec: `source.connect(node.inputs.main)` — `.inputs.<name>` must be
    // an AudioNode the framework has already wired into the worklet's
    // input port at `portIdx`. The plugin uses a passthrough GainNode
    // proxy per port (= GainNode is an AudioNode and stays out of the
    // user's way).
    expect(h.createdGains).toHaveLength(2);
    expect(node.inputs.main).toBe(h.createdGains[0]);
    expect(node.inputs.sidechain).toBe(h.createdGains[1]);
    expect(h.createdGains[0]!.__outgoing).toEqual([{ target: h.lastNode, output: 0, input: 0 }]);
    expect(h.createdGains[1]!.__outgoing).toEqual([{ target: h.lastNode, output: 0, input: 1 }]);
  } finally {
    h.cleanup();
  }
});

test("UnworkletNode.dispose() disconnects every input proxy from the worklet node", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            inputs: [
              { name: "main", channels: 2 },
              { name: "sidechain", channels: 2 },
            ],
          }),
        ),
      h.fireReady,
    );
    expect(h.createdGains[0]!.__outgoing).toHaveLength(1);
    expect(h.createdGains[1]!.__outgoing).toHaveLength(1);
    node.dispose();
    // Internal `proxy → worklet` edges are gone = audio path through the
    // disposed node is dead, even if user sources are still wired into
    // the input proxies (= user owns the upstream graph).
    expect(h.createdGains[0]!.__outgoing).toHaveLength(0);
    expect(h.createdGains[1]!.__outgoing).toHaveLength(0);
  } finally {
    h.cleanup();
  }
});

test("UnworkletNode.onError receives block-length-mismatch messages posted by the worklet after ready", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const received: unknown[] = [];
    node.onError((event) => {
      received.push(event);
    });
    for (const listener of h.lastNode!.port.__listeners) {
      listener({
        data: { kind: "error", code: "block-length-mismatch", expected: 128, received: 256 },
      });
    }
    // Subscriber receives a clean `NodeErrorEvent` shape = the worklet's
    // internal `kind: "error"` framing field is stripped by the
    // dispatcher.
    expect(received).toEqual([{ code: "block-length-mismatch", expected: 128, received: 256 }]);
  } finally {
    h.cleanup();
  }
});

test("UnworkletNode.onError translates a post-ready `processorerror` into a fixed-fallback wasm-trap event", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const received: unknown[] = [];
    node.onError((event) => {
      received.push(event);
    });
    // MDN: `processorerror` is a plain `Event` with no portable payload.
    // Real structured trap info comes through the port message. Verify
    // the fallback marker does NOT read non-existent `.message`.
    for (const listener of h.lastNode!.__processorErrorListeners) {
      listener({} as Event);
    }
    expect(received).toEqual([
      { code: "wasm-trap", message: "AudioWorkletProcessor reported a failure (processorerror)" },
    ]);
  } finally {
    h.cleanup();
  }
});

test("createNode surfaces a debug self-check violation to the console", async () => {
  // Layer F: the audio-thread self-check (behind the __UNWORKLET_SELFCHECK__
  // define) posts `selfcheck-violation`; createNode must forward it so a dev
  // build's invariant monitor is actually visible, not silent on the raw port.
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  const errors: string[] = [];
  const originalError = console.error;
  console.error = ((...args: unknown[]) => {
    errors.push(String(args[0]));
  }) as typeof console.error;
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    for (const listener of h.lastNode!.port.__listeners) {
      listener({
        data: {
          kind: "selfcheck-violation",
          ring: "event[0]",
          detail: "fill 99 exceeds capacity 16",
        },
      });
    }
    expect(errors.some((e) => e.includes("self-check violation") && e.includes("event[0]"))).toBe(
      true,
    );
    node.dispose();
  } finally {
    console.error = originalError;
    h.cleanup();
  }
});

test("UnworkletNode.onError unsubscribe stops further dispatch", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const received: unknown[] = [];
    const unsub = node.onError((event) => {
      received.push(event);
    });
    unsub();
    for (const listener of h.lastNode!.port.__listeners) {
      listener({
        data: { kind: "error", code: "block-length-mismatch", expected: 128, received: 64 },
      });
    }
    expect(received).toEqual([]);
  } finally {
    h.cleanup();
  }
});

test("UnworkletNode.dispose() clears onError subscribers + removes long-lived listeners", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const received: unknown[] = [];
    node.onError((event) => {
      received.push(event);
    });
    node.dispose();
    // After dispose, the long-lived message + processorerror listeners are
    // gone, so even if a stray event slips through nothing should reach the
    // subscriber.
    for (const listener of h.lastNode!.port.__listeners) {
      listener({
        data: { kind: "error", code: "block-length-mismatch", expected: 1, received: 2 },
      });
    }
    for (const listener of h.lastNode!.__processorErrorListeners) {
      listener({ message: "stray" } as unknown as Event);
    }
    expect(received).toEqual([]);
  } finally {
    h.cleanup();
  }
});

test("UnworkletNode.dispose() disconnects the underlying node + closes the port", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    let disconnectCalls = 0;
    let closeCalls = 0;
    h.lastNode!.disconnect = () => {
      disconnectCalls++;
    };
    h.lastNode!.port.close = () => {
      closeCalls++;
    };
    node.dispose();
    expect(disconnectCalls).toBe(1);
    expect(closeCalls).toBe(1);
  } finally {
    h.cleanup();
  }
});

test("createNode rejects when fetch(wasmUrl) returns a non-ok response", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), {
    fetchOk: false,
    fetchStatus: 404,
    fetchStatusText: "Not Found",
  });
  try {
    await expect(createNode(h.context as never, makeMockProcessor(), undefined)).rejects.toThrow(
      /404 Not Found/,
    );
  } finally {
    h.cleanup();
  }
});

test("createNode tears down the half-built worklet node when the handshake fails (init-error path)", async () => {
  // Codex round-7 finding 2: if the worklet posts init-error / fires
  // processorerror / never acks within the timeout, the caller never
  // receives an UnworkletNode and therefore cannot dispose() the
  // constructed AudioWorkletNode themselves. createNode() must clean up
  // the half-built node before rejecting, otherwise silent processors
  // accumulate inside the AudioContext.
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    let disconnectCalls = 0;
    let closeCalls = 0;
    const promise = createNode(h.context as never, makeMockProcessor(), undefined);
    await new Promise((r) => setTimeout(r, 0));
    // Hook the constructed node's cleanup paths before firing init-error.
    h.lastNode!.disconnect = () => {
      disconnectCalls++;
    };
    h.lastNode!.port.close = () => {
      closeCalls++;
    };
    h.fireInitError("WASM compile failed: bogus magic");
    await expect(promise).rejects.toThrow(/initialize\(\) failed/);
    expect(disconnectCalls).toBe(1);
    expect(closeCalls).toBe(1);
  } finally {
    h.cleanup();
  }
});

test("createNode rejects with the worklet message when it posts { kind: 'init-error' }", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const promise = createNode(h.context as never, makeMockProcessor(), undefined);
    await new Promise((r) => setTimeout(r, 0));
    h.fireInitError("WASM compile failed: invalid magic");
    await expect(promise).rejects.toThrow(/initialize\(\) failed.*invalid magic/);
  } finally {
    h.cleanup();
  }
});

test("createNode rejects on the `processorerror` event with whatever payload is available", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const promise = createNode(h.context as never, makeMockProcessor(), undefined);
    await new Promise((r) => setTimeout(r, 0));
    h.fireProcessorError("constructor blew up");
    await expect(promise).rejects.toThrow(/processorerror.*constructor blew up/);
  } finally {
    h.cleanup();
  }
});

test("createNode rejects with a timeout error when no ready / init-error / processorerror ever fires", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  vi.useFakeTimers();
  try {
    const promise = createNode(h.context as never, makeMockProcessor(), undefined);
    // Attach the rejection assertion synchronously (= before any timer
    // advance) to avoid `PromiseRejectionHandledWarning` from the timeout
    // firing before the .rejects handler observes it.
    const assertion = expect(promise).rejects.toThrow(/timed out after 10000ms/);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
  } finally {
    vi.useRealTimers();
    h.cleanup();
  }
});

test("createNode rejects with cleanup if `port.start()` throws", async () => {
  // Spec-conformant engines no-op on `port.start()` after `addEventListener
  // ('message', ...)`; polyfilled / older engines can throw
  // InvalidStateError. Cover the cleanup-on-throw branch so the Promise
  // rejects cleanly + listeners / timer are not left pinned.
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { portStartThrows: true });
  try {
    const promise = createNode(h.context as never, makeMockProcessor(), undefined);
    await expect(promise).rejects.toThrow(/port already started/);
  } finally {
    h.cleanup();
  }
});

test("onError subscriber that throws does not break dispatch to other subscribers", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const received: unknown[] = [];
    const originalConsoleError = console.error;
    const consoleErrorCalls: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      consoleErrorCalls.push(args);
    };
    try {
      node.onError(() => {
        throw new Error("first subscriber blew up");
      });
      node.onError((event) => {
        received.push(event);
      });
      for (const listener of h.lastNode!.port.__listeners) {
        listener({
          data: { kind: "error", code: "block-length-mismatch", expected: 128, received: 64 },
        });
      }
      // Second subscriber must still have received the event despite the
      // first subscriber throwing. The throw is surfaced via console.error.
      expect(received).toEqual([{ code: "block-length-mismatch", expected: 128, received: 64 }]);
      expect(consoleErrorCalls.length).toBeGreaterThan(0);
    } finally {
      console.error = originalConsoleError;
    }
  } finally {
    h.cleanup();
  }
});

test("UnworkletNode.onError after dispose() is a no-op (= returns no-op unsubscribe, does not add handler)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    node.dispose();
    const received: unknown[] = [];
    const unsub = node.onError((event) => {
      received.push(event);
    });
    // Calling the returned unsubscribe must not throw, even though it is
    // a no-op (= we never added the handler in the first place).
    expect(() => unsub()).not.toThrow();
    // Dispatching after dispose cannot reach the late subscriber because
    // the listener has been removed from the underlying port + the
    // subscriber Set is cleared. Verify the late subscriber stays empty.
    for (const listener of h.lastNode!.port.__listeners) {
      listener({
        data: { kind: "error", code: "block-length-mismatch", expected: 1, received: 2 },
      });
    }
    expect(received).toEqual([]);
  } finally {
    h.cleanup();
  }
});

test("addModule cache drops rejected entries so a subsequent call can retry", async () => {
  // Transient network failures must not permanently poison
  // (context, moduleUrl). First call rejects → cache entry removed →
  // second call enters addModule fresh.
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    let callIdx = 0;
    h.context.audioWorklet.addModule = (url: string): Promise<void> => {
      h.addModuleCalls.push(url);
      callIdx++;
      if (callIdx === 1) {
        return Promise.reject(new Error("net::ERR_CONNECTION_REFUSED"));
      }
      return Promise.resolve();
    };
    const first = createNode(h.context as never, makeMockProcessor(), undefined);
    await expect(first).rejects.toThrow(/CONNECTION_REFUSED/);
    // Second attempt enters addModule again (= cache evicted).
    const second = createNode(h.context as never, makeMockProcessor(), undefined);
    await new Promise((r) => setTimeout(r, 0));
    h.fireReady();
    await second;
    expect(h.addModuleCalls).toEqual(["/_assets/x.worklet.js", "/_assets/x.worklet.js"]);
  } finally {
    h.cleanup();
  }
});

test("fetchAndCompileWasm uses WebAssembly.compileStreaming when the response is application/wasm", async () => {
  // Override fetch + compileStreaming to confirm the streaming branch
  // fires for application/wasm + the bytes path is skipped.
  const originalCompileStreaming = WebAssembly.compileStreaming;
  let streamingCalls = 0;
  const fakeModule = { __via: "streaming" };
  WebAssembly.compileStreaming = ((_response: Response | Promise<Response>) => {
    streamingCalls++;
    return Promise.resolve(fakeModule as unknown as WebAssembly.Module);
  }) as typeof WebAssembly.compileStreaming;
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    // Override the mock fetch to advertise application/wasm.
    globalThis.fetch = ((url: string) => {
      h.fetchCalls.push(url);
      return Promise.resolve({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: { get: (_n: string) => "application/wasm" },
        arrayBuffer: (): Promise<ArrayBuffer> => Promise.resolve(new ArrayBuffer(0)),
      });
    }) as typeof globalThis.fetch;
    await startCreate(() => createNode(h.context as never, makeMockProcessor()), h.fireReady);
    expect(streamingCalls).toBe(1);
  } finally {
    WebAssembly.compileStreaming = originalCompileStreaming;
    h.cleanup();
  }
});

test("outputs.<name>.disconnect calls node.disconnect with the right port index", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            outputs: [
              { name: "main", channels: 2 },
              { name: "send", channels: 1 },
            ],
          }),
        ),
      h.fireReady,
    );
    const calls: number[] = [];
    h.lastNode!.disconnect = ((arg: unknown) => {
      if (typeof arg === "number") calls.push(arg);
    }) as MockAudioWorkletNode["disconnect"];
    node.outputs.main!.disconnect();
    node.outputs.send!.disconnect();
    expect(calls).toEqual([0, 1]);
  } finally {
    h.cleanup();
  }
});

test("awaitReady: init-error message without a string payload falls back to '(no message)' in the rejection", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const promise = createNode(h.context as never, makeMockProcessor(), undefined);
    await new Promise((r) => setTimeout(r, 0));
    // Send init-error with no message field — covers the `typeof data.message
    // === "string"` false branch in awaitReady's onMessage handler.
    for (const listener of h.lastNode!.port.__listeners) {
      listener({ data: { kind: "init-error" } });
    }
    await expect(promise).rejects.toThrow(/\(no message\)/);
  } finally {
    h.cleanup();
  }
});

test("onErrorMessage drops non-object / null event.data without dispatching", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const received: unknown[] = [];
    node.onError((event) => {
      received.push(event);
    });
    // Cover each early-return branch of onErrorMessage:
    for (const listener of h.lastNode!.port.__listeners) {
      listener({ data: null });
      listener({ data: 42 });
      listener({ data: "string event" });
    }
    expect(received).toEqual([]);
  } finally {
    h.cleanup();
  }
});

test("onErrorMessage drops messages whose kind is not 'error'", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const received: unknown[] = [];
    node.onError((event) => {
      received.push(event);
    });
    for (const listener of h.lastNode!.port.__listeners) {
      listener({ data: { kind: "ready" } });
      listener({ data: { kind: "other-kind", code: "wasm-trap" } });
    }
    expect(received).toEqual([]);
  } finally {
    h.cleanup();
  }
});

test("onErrorMessage drops error messages with non-string or unknown code", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const received: unknown[] = [];
    node.onError((event) => {
      received.push(event);
    });
    for (const listener of h.lastNode!.port.__listeners) {
      // Non-string code → early return.
      listener({ data: { kind: "error", code: 42 } });
      // Unknown code (= future / typo) → early return = guard against the
      // structured-union contract widening silently.
      listener({ data: { kind: "error", code: "some-future-code" } });
    }
    expect(received).toEqual([]);
  } finally {
    h.cleanup();
  }
});

test("UnworkletNode.dispose() is idempotent (= second call is a no-op)", async () => {
  // Cover the `if (disposed) return` guard.
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    let disconnectCalls = 0;
    h.lastNode!.disconnect = () => {
      disconnectCalls++;
    };
    node.dispose();
    node.dispose();
    // Second dispose() must short-circuit before re-running cleanup.
    expect(disconnectCalls).toBe(1);
  } finally {
    h.cleanup();
  }
});

test("awaitReady: stray events after settle are early-returned (= no double settle)", async () => {
  // Cover the `if (settled) return` guards in onMessage / onProcessorError /
  // timer. Drive a ready ack first (= settles), then fire init-error /
  // processorerror / advance the timer past timeout = no rejection should
  // occur because the promise already resolved.
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  vi.useFakeTimers();
  try {
    const promise = createNode(h.context as never, makeMockProcessor(), undefined);
    await vi.advanceTimersByTimeAsync(0);
    h.fireReady();
    const node = await promise;
    expect(node).toBeDefined();
    // The original awaitReady listeners are already removed by cleanup()
    // inside awaitReady — driving extra events should hit `settled === true`
    // returns inside the (already-detached) handlers if they are still
    // reachable through any closure. In practice cleanup removes them, so
    // these calls just verify no throws & no spurious rejection.
    expect(() => h.fireInitError("late")).not.toThrow();
    expect(() => h.fireProcessorError("late")).not.toThrow();
    await vi.advanceTimersByTimeAsync(15_000);
  } finally {
    vi.useRealTimers();
    h.cleanup();
  }
});

test("`inspect(blob)` decodes a snapshot blob into a structured view", async () => {
  const { encodeScalar } = await import("./snapshot.ts");
  const { encodeSnapshot } = await import("./snapshotBlob.ts");
  const blob = encodeSnapshot("schemaX", null, [
    { name: "gain", kind: "param", type: "f32", data: encodeScalar("f32", 0.5) },
    { name: "count", kind: "state", type: "i32", data: encodeScalar("i32", 9) },
  ]);
  const r = inspect(blob);
  expect(r.schemaHash).toBe("schemaX");
  expect(r.slots.gain).toEqual({ kind: "param", value: 0.5 });
  expect(r.slots.count).toEqual({ kind: "state", type: "i32", value: 9 });
});

test("`inspect(blob)` rejects a non-snapshot blob", () => {
  expect(() => inspect(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).toThrow(/bad magic/);
});

test("fetchAndCompileWasm falls back to '' when the response exposes no headers / get accessor", async () => {
  // Cover the `?? ""` fallback in `response.headers?.get?.("Content-Type") ?? ""`.
  // Some fetch polyfills / non-standard responses can omit `headers` entirely
  // or omit the `get` method on the headers bag — optional chaining must
  // resolve to "" so the regex test runs against an empty string rather than
  // throwing.
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    globalThis.fetch = ((url: string) => {
      h.fetchCalls.push(url);
      return Promise.resolve({
        ok: true,
        status: 200,
        statusText: "OK",
        // No `headers` property at all = optional chain resolves to undefined.
        arrayBuffer: (): Promise<ArrayBuffer> => Promise.resolve(new ArrayBuffer(0)),
      });
    }) as typeof globalThis.fetch;
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    expect(node).toBeDefined();
  } finally {
    h.cleanup();
  }
});

test("buildParams skips params whose `node.parameters.get(name)` returns undefined", async () => {
  // Cover the `if (got)` else branch in buildParams — exercised when the
  // host engine returns `undefined` for a declared param name (= conservative
  // engines may return undefined if parameterData is partially populated).
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    // Override the parameters.get to return undefined for `cutoff`, a valid
    // AudioParam shape for `gain`.
    const originalAWN = (globalThis as Record<string, unknown>).AudioWorkletNode as new (
      ctx: unknown,
      name: string,
      opts: AudioWorkletNodeOptions,
    ) => MockAudioWorkletNode;
    (globalThis as Record<string, unknown>).AudioWorkletNode = class extends originalAWN {
      constructor(ctx: unknown, name: string, opts: AudioWorkletNodeOptions) {
        super(ctx, name, opts);
        this.parameters = {
          get: (paramName: string): MockAudioParam | undefined =>
            paramName === "gain" ? { value: 1 } : undefined,
        };
      }
    };
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({ params: [{ name: "gain" }, { name: "cutoff" }] }),
        ),
      h.fireReady,
    );
    // Only the param the host engine returned a non-undefined handle for
    // should appear on the node.
    expect(node.params.gain).toBeDefined();
    expect(node.params.cutoff).toBeUndefined();
  } finally {
    h.cleanup();
  }
});

test("awaitReady drops non-object / null data without rejecting (= early return + later ready settles)", async () => {
  // Cover the `if (typeof data !== 'object' || data === null) return` branch
  // inside `awaitReady`'s onMessage handler — exercised when an upstream
  // process posts arbitrary primitives through the port before the proper
  // `{ kind: "ready" }` ack arrives.
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const promise = createNode(h.context as never, makeMockProcessor(), undefined);
    await new Promise((r) => setTimeout(r, 0));
    for (const listener of h.lastNode!.port.__listeners) {
      // Each of these must be ignored by awaitReady (= no resolve, no reject).
      listener({ data: null });
      listener({ data: 42 });
      listener({ data: "string event" });
    }
    // Now send the real ready — promise should still resolve cleanly.
    h.fireReady();
    const node = await promise;
    expect(node).toBeDefined();
  } finally {
    h.cleanup();
  }
});

test("awaitReady ignores object data whose kind is neither 'ready' nor 'init-error'", async () => {
  // Cover the `if (data.kind === 'init-error')` else branch inside awaitReady.
  // An out-of-band message during handshake (= the long-lived runtime path
  // may post `{ kind: "error", ... }` before ready in some test orderings)
  // must be ignored by the handshake handler so the real `ready` still settles.
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const promise = createNode(h.context as never, makeMockProcessor(), undefined);
    await new Promise((r) => setTimeout(r, 0));
    for (const listener of h.lastNode!.port.__listeners) {
      // Object with a kind that is neither "ready" nor "init-error" = no-op.
      listener({ data: { kind: "error", code: "wasm-trap", message: "stray" } });
      listener({ data: { kind: "future-handshake-frame" } });
      // Object without a `kind` field at all.
      listener({ data: { unrelated: true } });
    }
    h.fireReady();
    const node = await promise;
    expect(node).toBeDefined();
  } finally {
    h.cleanup();
  }
});

test("awaitReady falls back to a fixed message when processorerror fires with no payload", async () => {
  // Cover the `errEvent.message || ...` fallback branch in awaitReady's
  // `onProcessorError` handler — MDN documents `processorerror` as a plain
  // `Event` with no portable `.message`, so the fallback string is what
  // surfaces in conformant engines.
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const promise = createNode(h.context as never, makeMockProcessor(), undefined);
    await new Promise((r) => setTimeout(r, 0));
    // Fire with NO message field = `errEvent.message` is undefined =
    // falsy → fallback string is used.
    for (const listener of h.lastNode!.__processorErrorListeners) {
      listener({} as Event);
    }
    await expect(promise).rejects.toThrow(
      /processorerror during init — AudioWorkletProcessor constructor threw/,
    );
  } finally {
    h.cleanup();
  }
});

test("awaitReady wraps non-Error throws from port.start() into a fresh Error", async () => {
  // Cover the `err instanceof Error ? err : new Error(String(err))` non-Error
  // branch — `port.start()` could conceivably throw a string / number /
  // plain object (= non-Error) in obscure polyfilled engines. The Promise
  // must still reject with an Error so downstream `.catch()` consumers see
  // a uniform shape.
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    // Re-install the mock node so port.start throws a non-Error string.
    const originalAWN = (globalThis as Record<string, unknown>).AudioWorkletNode as new (
      ctx: unknown,
      name: string,
      opts: AudioWorkletNodeOptions,
    ) => MockAudioWorkletNode;
    (globalThis as Record<string, unknown>).AudioWorkletNode = class extends originalAWN {
      constructor(ctx: unknown, name: string, opts: AudioWorkletNodeOptions) {
        super(ctx, name, opts);
        this.port.start = (): never => {
          // eslint-disable-next-line @typescript-eslint/only-throw-error
          throw "raw-string-thrown-as-error";
        };
      }
    };
    const promise = createNode(h.context as never, makeMockProcessor(), undefined);
    await expect(promise).rejects.toThrow(/raw-string-thrown-as-error/);
  } finally {
    h.cleanup();
  }
});

// ─────────────────────────────────────────────────────────────────────────
// Transport mode detection + SAB / fallback buffer allocation (sub-phase 7.4)
// ─────────────────────────────────────────────────────────────────────────

test("createNode without publishSlots omits publishBuffer from processorOptions entirely", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ publishSlots: [] })),
      h.fireReady,
    );
    const opts = h.lastNode!.__constructorRecord.options.processorOptions as Record<
      string,
      unknown
    >;
    expect(opts).not.toHaveProperty("publishBuffer");
    expect(opts).not.toHaveProperty("publishSlots");
  } finally {
    h.cleanup();
  }
});

test("createNode with publishSlots + crossOriginIsolated = SAB allocate + transport 'sab'", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            publishSlots: [{ name: "meter", type: "f32", sharedOffset: 0, counterOffset: 4 }],
          }),
        ),
      h.fireReady,
    );
    const opts = h.lastNode!.__constructorRecord.options.processorOptions as {
      publishBuffer: unknown;
      publishSlots: unknown;
      transport: string;
    };
    expect(opts.publishBuffer).toBeInstanceOf(SharedArrayBuffer);
    expect((opts.publishBuffer as SharedArrayBuffer).byteLength).toBe(12);
    expect(opts.transport).toBe("sab");
    expect(node.diagnostics.transport).toBe("sab");
  } finally {
    h.cleanup();
  }
});

test("createNode with messageRings + crossOriginIsolated = allocates SAB + passes messageRings to processorOptions", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const messageRingsFixture = [
      {
        name: "preset",
        wasmRingBase: 0,
        capacity: 16,
        slotSize: 4,
        fields: [{ name: "slot", wireType: "i32" as const, offsetInSlot: 0, byteSize: 4 }],
      },
    ];
    await startCreate(
      () =>
        createNode(h.context as never, makeMockProcessor({ messageRings: messageRingsFixture })),
      h.fireReady,
    );
    const opts = h.lastNode!.__constructorRecord.options.processorOptions as {
      messageRingsBuffer: unknown;
      messageRings: unknown;
      messageRingSabOffsets: number[];
      transport: string;
    };
    expect(opts.messageRingsBuffer).toBeInstanceOf(SharedArrayBuffer);
    // 1 ring = header 12 + 16 × 4 = 76
    expect((opts.messageRingsBuffer as SharedArrayBuffer).byteLength).toBe(76);
    expect(opts.messageRingSabOffsets).toEqual([0]);
    expect(opts.transport).toBe("sab");
  } finally {
    h.cleanup();
  }
});

test("createNode without messageRings omits messageRingsBuffer from processorOptions", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    await startCreate(() => createNode(h.context as never, makeMockProcessor()), h.fireReady);
    const opts = h.lastNode!.__constructorRecord.options.processorOptions as Record<
      string,
      unknown
    >;
    expect("messageRingsBuffer" in opts).toBe(false);
    expect("messageRings" in opts).toBe(false);
  } finally {
    h.cleanup();
  }
});

test("createNode with messageRings + !crossOriginIsolated = no messageRingsBuffer + descriptor only", async () => {
  // postMessage path: the main side sends directly via
  // `port.postMessage({ kind: 'message', ... })`; the worklet receives it
  // via self.port.onmessage and injects into the WASM ring, so no shared
  // buffer is needed.
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            messageRings: [
              {
                name: "preset",
                wasmRingBase: 0,
                capacity: 16,
                slotSize: 4,
                fields: [{ name: "slot", wireType: "i32" as const, offsetInSlot: 0, byteSize: 4 }],
              },
            ],
          }),
        ),
      h.fireReady,
    );
    const opts = h.lastNode!.__constructorRecord.options.processorOptions as {
      messageRingsBuffer?: unknown;
      messageRings?: unknown;
      transport?: string;
    };
    expect(opts.messageRingsBuffer).toBeUndefined();
    expect(opts.messageRings).toBeDefined();
    expect(opts.transport).toBe("postMessage");
  } finally {
    h.cleanup();
  }
});

test("createNode with eventRings + crossOriginIsolated = allocates SAB + passes eventRings to processorOptions", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const eventRingsFixture = [
      {
        name: "peak",
        wasmRingBase: 0,
        capacity: 16,
        slotSize: 8, // atSample (4) + level (4)
        fields: [
          { name: "atSample", wireType: "i32" as const, offsetInSlot: 0, byteSize: 4 },
          { name: "level", wireType: "f32" as const, offsetInSlot: 4, byteSize: 4 },
        ],
      },
    ];
    await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ eventRings: eventRingsFixture })),
      h.fireReady,
    );
    const opts = h.lastNode!.__constructorRecord.options.processorOptions as {
      eventRingsBuffer: unknown;
      eventRings: unknown;
      eventRingSabOffsets: number[];
      transport: string;
    };
    expect(opts.eventRingsBuffer).toBeInstanceOf(SharedArrayBuffer);
    // 1 ring = header 12 + 16 × 8 = 140
    expect((opts.eventRingsBuffer as SharedArrayBuffer).byteLength).toBe(140);
    expect(opts.eventRingSabOffsets).toEqual([0]);
    expect(opts.transport).toBe("sab");
  } finally {
    h.cleanup();
  }
});

test("createNode with 2 eventRings = contiguous SAB layout with cumulative sabOffsets", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const eventRingsFixture = [
      {
        name: "evt1",
        wasmRingBase: 0,
        capacity: 16,
        slotSize: 8,
        fields: [
          { name: "atSample", wireType: "i32" as const, offsetInSlot: 0, byteSize: 4 },
          { name: "level", wireType: "f32" as const, offsetInSlot: 4, byteSize: 4 },
        ],
      },
      {
        name: "evt2",
        wasmRingBase: 140,
        capacity: 4,
        slotSize: 4,
        fields: [{ name: "atSample", wireType: "i32" as const, offsetInSlot: 0, byteSize: 4 }],
      },
    ];
    await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ eventRings: eventRingsFixture })),
      h.fireReady,
    );
    const opts = h.lastNode!.__constructorRecord.options.processorOptions as {
      eventRingsBuffer: SharedArrayBuffer;
      eventRingSabOffsets: number[];
    };
    // evt1 = 140 bytes, evt2 = 12 + 4 × 4 = 28 bytes, total 168
    expect(opts.eventRingsBuffer.byteLength).toBe(168);
    expect(opts.eventRingSabOffsets).toEqual([0, 140]);
  } finally {
    h.cleanup();
  }
});

test("createNode without eventRings omits eventRingsBuffer from processorOptions", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    await startCreate(() => createNode(h.context as never, makeMockProcessor()), h.fireReady);
    const opts = h.lastNode!.__constructorRecord.options.processorOptions as Record<
      string,
      unknown
    >;
    expect("eventRingsBuffer" in opts).toBe(false);
    expect("eventRings" in opts).toBe(false);
  } finally {
    h.cleanup();
  }
});

test("createNode with eventRings + !crossOriginIsolated = no eventRingsBuffer + descriptor only", async () => {
  // postMessage path: structured-clone would produce separate ring instances
  // on main and worklet (= mirroring impossible), so no buffer is handed over.
  // The worklet delivers new events individually via port.postMessage.
  // Only the eventRings descriptor + transport are passed.
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            eventRings: [
              {
                name: "peak",
                wasmRingBase: 0,
                capacity: 16,
                slotSize: 8,
                fields: [
                  { name: "atSample", wireType: "i32" as const, offsetInSlot: 0, byteSize: 4 },
                  { name: "level", wireType: "f32" as const, offsetInSlot: 4, byteSize: 4 },
                ],
              },
            ],
          }),
        ),
      h.fireReady,
    );
    const opts = h.lastNode!.__constructorRecord.options.processorOptions as {
      eventRingsBuffer?: unknown;
      eventRings?: unknown;
      transport?: string;
    };
    expect(opts.eventRingsBuffer).toBeUndefined();
    expect(opts.eventRings).toBeDefined();
    expect(opts.transport).toBe("postMessage");
  } finally {
    h.cleanup();
  }
});

test("createNode with publishSlots + !crossOriginIsolated = no publishBuffer + transport 'postMessage' + descriptor only", async () => {
  // postMessage path: structured-clone would produce a separate ArrayBuffer
  // instance (= mirroring impossible), so publishBuffer is not handed over.
  // The worklet notifies via port.postMessage, making the main-side buffer
  // unnecessary. Only the publishSlots descriptor + transport are passed.
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            publishSlots: [
              { name: "a", type: "f32", sharedOffset: 0, counterOffset: 4 },
              { name: "b", type: "i32", sharedOffset: 12, counterOffset: 16 },
            ],
          }),
        ),
      h.fireReady,
    );
    const opts = h.lastNode!.__constructorRecord.options.processorOptions as {
      publishBuffer?: unknown;
      publishSlots?: unknown;
      transport?: string;
    };
    expect(opts.publishBuffer).toBeUndefined();
    expect(opts.publishSlots).toBeDefined();
    expect(opts.transport).toBe("postMessage");
    expect(node.diagnostics.transport).toBe("postMessage");
  } finally {
    h.cleanup();
  }
});

test("createNode without publishSlots inherits transport from environment (= sab when crossOriginIsolated)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ publishSlots: [] })),
      h.fireReady,
    );
    expect(node.diagnostics.transport).toBe("sab");
  } finally {
    h.cleanup();
  }
});

test("createNode warns once per context when the page is not cross-origin isolated", async () => {
  // `onError({ code: 'sab-unavailable' })` is opt-in; a dev who never subscribes
  // would get no signal. A default console warning makes the fallback visible.
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ publishSlots: [] })),
      h.fireReady,
    );
    await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ publishSlots: [] })),
      h.fireReady,
    );
    // One warning for the context, not one per node …
    expect(h.warnCalls).toHaveLength(1);
    // … and it names the fix.
    expect(h.warnCalls[0]).toMatch(/cross-origin isolated/i);
    expect(h.warnCalls[0]).toMatch(/Cross-Origin-Embedder-Policy/);
  } finally {
    h.cleanup();
  }
});

test("createNode does not warn when the page is cross-origin isolated", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2])); // isolated by default
  try {
    await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ publishSlots: [] })),
      h.fireReady,
    );
    expect(h.warnCalls).toHaveLength(0);
  } finally {
    h.cleanup();
  }
});

test("first onError subscriber receives `{ code: 'sab-unavailable' }` exactly once in a sab-unavailable environment", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ publishSlots: [] })),
      h.fireReady,
    );
    const events: unknown[] = [];
    node.onError((e) => events.push(e));
    expect(events).toEqual([{ code: "sab-unavailable" }]);
    // second subscriber: pending already cleared, receives nothing
    const events2: unknown[] = [];
    node.onError((e) => events2.push(e));
    expect(events2).toEqual([]);
  } finally {
    h.cleanup();
  }
});

test("onError does not fire sab-unavailable in a SAB-available environment (regression guard)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ publishSlots: [] })),
      h.fireReady,
    );
    const events: unknown[] = [];
    node.onError((e) => events.push(e));
    expect(events).toEqual([]);
  } finally {
    h.cleanup();
  }
});

test("node.state.<name>.value synchronously reads published values in SAB mode (f32 / i32 / bool)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            publishSlots: [
              { name: "vF32", type: "f32", sharedOffset: 0, counterOffset: 4 },
              { name: "vI32", type: "i32", sharedOffset: 12, counterOffset: 16 },
              { name: "vBool", type: "bool", sharedOffset: 24, counterOffset: 28 },
            ],
          }),
        ),
      h.fireReady,
    );
    // Write directly into the SAB, simulating the worklet's copy path
    const buf = h.lastNode!.__constructorRecord.options.processorOptions!
      .publishBuffer as SharedArrayBuffer;
    const view = new Int32Array(buf);
    // write f32 0.5 as its bit pattern
    const f32Buf = new Float32Array([0.5]);
    const f32Bits = new Int32Array(f32Buf.buffer)[0]!;
    Atomics.store(view, 0, f32Bits);
    Atomics.store(view, 3, 42); // i32
    Atomics.store(view, 6, 1); // bool: true
    expect(node.state["vF32"]!.value).toBe(0.5);
    expect(node.state["vI32"]!.value).toBe(42);
    expect(node.state["vBool"]!.value).toBe(true);
    // bool: false
    Atomics.store(view, 6, 0);
    expect(node.state["vBool"]!.value).toBe(false);
  } finally {
    h.cleanup();
  }
});

test("node.state.<name>.value reads mirror updated via onPublishMessage in postMessage mode", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            publishSlots: [{ name: "vI32", type: "i32", sharedOffset: 0, counterOffset: 4 }],
          }),
        ),
      h.fireReady,
    );
    // initial value = mirror at 0, so .value is 0
    expect(node.state["vI32"]!.value).toBe(0);
    // simulate the publish message the worklet sends on version advance
    // (= onPublishMessage updates the mirror via the port listener)
    for (const listener of h.lastNode!.port.__listeners) {
      listener({
        data: { kind: "publish", slotIndex: 0, valueBits: 99, sampleCounter: 0, version: 1 },
      } as MessageEvent);
    }
    expect(node.state["vI32"]!.value).toBe(99);
  } finally {
    h.cleanup();
  }
});

test("node.state.<name>.subscribe(handler) registers a subscriber and returns an unsubscribe function", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            publishSlots: [{ name: "v", type: "f32", sharedOffset: 0, counterOffset: 4 }],
          }),
        ),
      h.fireReady,
    );
    const calls: unknown[] = [];
    const unsub = node.state["v"]!.subscribe((v) => calls.push(v));
    expect(typeof unsub).toBe("function");
    unsub();
    // after unsubscribe the handler does not fire on polling driver fill; confirm the subscriber set is cleared
    expect(calls).toEqual([]);
  } finally {
    h.cleanup();
  }
});

test("processor with no publishSlots produces an empty node.state object (regression guard)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ publishSlots: [] })),
      h.fireReady,
    );
    expect(Object.keys(node.state)).toEqual([]);
  } finally {
    h.cleanup();
  }
});

/**
 * rAF mock: drives requestAnimationFrame manually.
 * Collects ticks and invokes them synchronously on `flush()`, letting tests
 * observe the polling driver. cancelAnimationFrame removes handles so
 * dispose-time stop checks are verifiable.
 */
type RafHook = {
  flush: () => void;
  cancelledHandles: number[];
  pending: number;
  restore: () => void;
};

const installRafMock = (): RafHook => {
  const callbacks = new Map<number, () => void>();
  let nextHandle = 1;
  const cancelledHandles: number[] = [];
  const target = globalThis as unknown as {
    requestAnimationFrame?: (cb: () => void) => number;
    cancelAnimationFrame?: (handle: number) => void;
  };
  const prevRaf = target.requestAnimationFrame;
  const prevCancel = target.cancelAnimationFrame;
  target.requestAnimationFrame = (cb: () => void): number => {
    const handle = nextHandle++;
    callbacks.set(handle, cb);
    return handle;
  };
  target.cancelAnimationFrame = (handle: number): void => {
    cancelledHandles.push(handle);
    callbacks.delete(handle);
  };
  return {
    flush(): void {
      // Invoke all currently pending callbacks. Re-schedules made during flush
      // are deferred to the next flush call.
      const snapshot = [...callbacks.entries()];
      callbacks.clear();
      for (const [, cb] of snapshot) {
        cb();
      }
    },
    cancelledHandles,
    get pending(): number {
      return callbacks.size;
    },
    restore(): void {
      if (prevRaf === undefined) {
        delete target.requestAnimationFrame;
      } else {
        target.requestAnimationFrame = prevRaf;
      }
      if (prevCancel === undefined) {
        delete target.cancelAnimationFrame;
      } else {
        target.cancelAnimationFrame = prevCancel;
      }
    },
  };
};

test("polling driver fires handler when a version increment is detected on a rAF tick after subscribe", async () => {
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            publishSlots: [{ name: "v", type: "i32", sharedOffset: 0, counterOffset: 4 }],
          }),
        ),
      h.fireReady,
    );
    const buf = h.lastNode!.__constructorRecord.options.processorOptions!
      .publishBuffer as SharedArrayBuffer;
    const view = new Int32Array(buf);
    const calls: unknown[] = [];
    node.state["v"]!.subscribe((value) => calls.push(value));

    // first flush: version 0 = no change = no fire
    raf.flush();
    expect(calls).toEqual([]);

    // mock the worklet publish path: write value 42, version 1 directly into SAB
    Atomics.store(view, 0, 42);
    Atomics.store(view, 2, 1);
    raf.flush();
    expect(calls).toEqual([42]);

    // second publish: value 99, version 2
    Atomics.store(view, 0, 99);
    Atomics.store(view, 2, 2);
    raf.flush();
    expect(calls).toEqual([42, 99]);
  } finally {
    h.cleanup();
    raf.restore();
  }
});

test("polling driver stops the rAF loop when all subscribers unsubscribe (no polling wasted at zero subscribers)", async () => {
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            publishSlots: [{ name: "v", type: "i32", sharedOffset: 0, counterOffset: 4 }],
          }),
        ),
      h.fireReady,
    );
    const unsub = node.state["v"]!.subscribe(() => {});
    // SAB mode: subscribe starts the rAF polling loop (1 tick scheduled)
    expect(raf.pending).toBe(1);

    unsub();
    // All subscribers on all slots are now zero: rAF loop stops. This avoids
    // per-frame polling waste on the main thread after a temporary subscribe →
    // unsubscribe while the node is still alive.
    expect(raf.pending).toBe(0);
    expect(raf.cancelledHandles.length).toBeGreaterThan(0);
  } finally {
    h.cleanup();
    raf.restore();
  }
});

test("polling driver fires on every version increment even when the value is unchanged (no deduplication, Q39-b)", async () => {
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            publishSlots: [{ name: "v", type: "i32", sharedOffset: 0, counterOffset: 4 }],
          }),
        ),
      h.fireReady,
    );
    const buf = h.lastNode!.__constructorRecord.options.processorOptions!
      .publishBuffer as SharedArrayBuffer;
    const view = new Int32Array(buf);
    const calls: unknown[] = [];
    node.state["v"]!.subscribe((value) => calls.push(value));
    Atomics.store(view, 0, 50);
    Atomics.store(view, 2, 1);
    raf.flush();
    Atomics.store(view, 0, 50); // same value
    Atomics.store(view, 2, 2); // version incremented
    raf.flush();
    expect(calls).toEqual([50, 50]);
  } finally {
    h.cleanup();
    raf.restore();
  }
});

test("polling driver fires all subscribers with the same value; first subscriber throwing does not block the second", async () => {
  const raf = installRafMock();
  const originalConsoleError = console.error;
  const errLogs: unknown[] = [];
  console.error = ((...a: unknown[]) => {
    errLogs.push(a);
  }) as typeof console.error;
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            publishSlots: [{ name: "v", type: "i32", sharedOffset: 0, counterOffset: 4 }],
          }),
        ),
      h.fireReady,
    );
    const buf = h.lastNode!.__constructorRecord.options.processorOptions!
      .publishBuffer as SharedArrayBuffer;
    const view = new Int32Array(buf);
    const calls: unknown[] = [];
    node.state["v"]!.subscribe(() => {
      throw new Error("first sub blew up");
    });
    node.state["v"]!.subscribe((value) => calls.push(value));
    Atomics.store(view, 0, 7);
    Atomics.store(view, 2, 1);
    raf.flush();
    expect(calls).toEqual([7]);
    expect(errLogs.length).toBeGreaterThan(0);
  } finally {
    console.error = originalConsoleError;
    h.cleanup();
    raf.restore();
  }
});

test("polling driver skips unsubscribed handler and stops rAF on dispose", async () => {
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            publishSlots: [{ name: "v", type: "i32", sharedOffset: 0, counterOffset: 4 }],
          }),
        ),
      h.fireReady,
    );
    const buf = h.lastNode!.__constructorRecord.options.processorOptions!
      .publishBuffer as SharedArrayBuffer;
    const view = new Int32Array(buf);
    const calls: unknown[] = [];
    const unsub = node.state["v"]!.subscribe((value) => calls.push(value));
    Atomics.store(view, 0, 1);
    Atomics.store(view, 2, 1);
    raf.flush();
    expect(calls).toEqual([1]);
    unsub();
    Atomics.store(view, 0, 2);
    Atomics.store(view, 2, 2);
    raf.flush();
    expect(calls).toEqual([1]); // no increase
    // dispose stops rAF: pending = 0 + the previous handle is cancelled
    node.dispose();
    expect(raf.cancelledHandles.length).toBeGreaterThan(0);
  } finally {
    h.cleanup();
    raf.restore();
  }
});

test("publish dispatch in postMessage mode fires subscribers immediately via port.onmessage (no rAF polling)", async () => {
  // postMessage path: no rAF polling needed. A dispatched port.onmessage fires
  // subscribers immediately. The rAF mock is installed to confirm no firing
  // happens before flush (= polling driver is not started).
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            publishSlots: [{ name: "v", type: "i32", sharedOffset: 0, counterOffset: 4 }],
          }),
        ),
      h.fireReady,
    );
    const calls: unknown[] = [];
    node.state["v"]!.subscribe((value) => calls.push(value));
    // simulate a worklet publish (confirms subscriber fires before any rAF flush)
    for (const listener of h.lastNode!.port.__listeners) {
      listener({
        data: { kind: "publish", slotIndex: 0, valueBits: 88, sampleCounter: 0, version: 1 },
      } as MessageEvent);
    }
    expect(calls).toEqual([88]);
    // rAF flush produces no additional fires: polling driver is not started
    // on the postMessage path and the already-fired event is port-driven
    raf.flush();
    expect(calls).toEqual([88]);
  } finally {
    h.cleanup();
    raf.restore();
  }
});

test("polling driver: dispose in an environment without cancelAnimationFrame only nulls the handle (no throw)", async () => {
  const target = globalThis as unknown as {
    requestAnimationFrame?: (cb: () => void) => number;
    cancelAnimationFrame?: (handle: number) => void;
  };
  const prevRaf = target.requestAnimationFrame;
  const prevCancel = target.cancelAnimationFrame;
  target.requestAnimationFrame = (_cb: () => void): number => 999;
  delete target.cancelAnimationFrame;
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            publishSlots: [{ name: "v", type: "i32", sharedOffset: 0, counterOffset: 4 }],
          }),
        ),
      h.fireReady,
    );
    node.state["v"]!.subscribe(() => {});
    // cancelAnimationFrame absent on dispose: guard skips the call and nulls the handle
    expect(() => node.dispose()).not.toThrow();
  } finally {
    h.cleanup();
    if (prevRaf !== undefined) target.requestAnimationFrame = prevRaf;
    else delete target.requestAnimationFrame;
    if (prevCancel !== undefined) target.cancelAnimationFrame = prevCancel;
  }
});

test("polling driver: subscribe in an environment without requestAnimationFrame only adds to the subscriber set (rAF skipped)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  // Remove rAF to mock an environment without a polyfill
  const target = globalThis as unknown as {
    requestAnimationFrame?: (cb: () => void) => number;
  };
  const prevRaf = target.requestAnimationFrame;
  delete target.requestAnimationFrame;
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            publishSlots: [{ name: "v", type: "i32", sharedOffset: 0, counterOffset: 4 }],
          }),
        ),
      h.fireReady,
    );
    const unsub = node.state["v"]!.subscribe(() => {});
    expect(typeof unsub).toBe("function");
  } finally {
    h.cleanup();
    if (prevRaf !== undefined) target.requestAnimationFrame = prevRaf;
  }
});

test("pending sab-unavailable is cleared even when the first onError subscriber throws (second subscriber receives nothing)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  const originalConsoleError = console.error;
  const errs: unknown[] = [];
  console.error = ((...a: unknown[]) => {
    errs.push(a);
  }) as typeof console.error;
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ publishSlots: [] })),
      h.fireReady,
    );
    node.onError(() => {
      throw new Error("first sub blew up");
    });
    expect(errs.length).toBeGreaterThan(0);
    const events: unknown[] = [];
    node.onError((e) => events.push(e));
    expect(events).toEqual([]);
  } finally {
    console.error = originalConsoleError;
    h.cleanup();
  }
});

// ─────────────────────────────────────────────────────────────────────────
// node.events.<name>.on / diagnostics (sub-phase 7.6 commit 6)
//
// Main-thread surface for the worklet → main moment-in-time delivery path.
// Shares the rAF polling loop with the state subscribe path; drains the SAB
// via the zip path, reinterprets each slot per-field, and hands plain JS
// values to handlers.
// ─────────────────────────────────────────────────────────────────────────

const peakEventRing = {
  name: "peak",
  wasmRingBase: 0,
  capacity: 16,
  slotSize: 8,
  fields: [
    { name: "atSample", wireType: "i32" as const, offsetInSlot: 0, byteSize: 4 },
    { name: "level", wireType: "f32" as const, offsetInSlot: 4, byteSize: 4 },
  ],
};

test("node.events.<name>.on: subscribe + emit simulation fires handler on rAF tick", async () => {
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ eventRings: [peakEventRing] })),
      h.fireReady,
    );
    const eventBuf = h.lastNode!.__constructorRecord.options.processorOptions!
      .eventRingsBuffer as SharedArrayBuffer;
    const calls: Array<{ atSample: number; level: number }> = [];
    node.events["peak"]!.on((p) => calls.push(p as { atSample: number; level: number }));

    // head = 0: nothing to drain
    raf.flush();
    expect(calls).toEqual([]);

    // simulate a worklet emit: head = 1, slot 0 = atSample 5 / level 0.75
    const header = new Int32Array(eventBuf, 0, 3);
    const slot0 = new DataView(eventBuf, 12);
    slot0.setInt32(0, 5, true);
    slot0.setFloat32(4, 0.75, true);
    Atomics.store(header, 0, 1);
    raf.flush();
    expect(calls).toEqual([{ atSample: 5, level: 0.75 }]);

    // second emit: head = 2, slot 1 = atSample 7 / level 0.5
    slot0.setInt32(8, 7, true);
    slot0.setFloat32(12, 0.5, true);
    Atomics.store(header, 0, 2);
    raf.flush();
    expect(calls).toEqual([
      { atSample: 5, level: 0.75 },
      { atSample: 7, level: 0.5 },
    ]);
  } finally {
    h.cleanup();
    raf.restore();
  }
});

test("node.events.<name>.on: multiple subscribers fire in registration order", async () => {
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ eventRings: [peakEventRing] })),
      h.fireReady,
    );
    const eventBuf = h.lastNode!.__constructorRecord.options.processorOptions!
      .eventRingsBuffer as SharedArrayBuffer;
    const order: string[] = [];
    node.events["peak"]!.on(() => order.push("a"));
    node.events["peak"]!.on(() => order.push("b"));

    const header = new Int32Array(eventBuf, 0, 3);
    const slot0 = new DataView(eventBuf, 12);
    slot0.setInt32(0, 0, true);
    slot0.setFloat32(4, 1, true);
    Atomics.store(header, 0, 1);
    raf.flush();
    expect(order).toEqual(["a", "b"]);
  } finally {
    h.cleanup();
    raf.restore();
  }
});

test("node.events.<name>.on: handler does not fire after unsubscribe", async () => {
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ eventRings: [peakEventRing] })),
      h.fireReady,
    );
    const eventBuf = h.lastNode!.__constructorRecord.options.processorOptions!
      .eventRingsBuffer as SharedArrayBuffer;
    const calls: unknown[] = [];
    const unsub = node.events["peak"]!.on((p) => calls.push(p));

    const header = new Int32Array(eventBuf, 0, 3);
    const slot0 = new DataView(eventBuf, 12);
    slot0.setInt32(0, 0, true);
    slot0.setFloat32(4, 0.1, true);
    Atomics.store(header, 0, 1);
    raf.flush();
    expect(calls.length).toBe(1);

    unsub();
    slot0.setInt32(8, 1, true);
    slot0.setFloat32(12, 0.2, true);
    Atomics.store(header, 0, 2);
    raf.flush();
    expect(calls.length).toBe(1); // after unsubscribe: no further fires
  } finally {
    h.cleanup();
    raf.restore();
  }
});

test("node.events.<name>.diagnostics.overflowCount reads from the SAB via Atomics.load", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ eventRings: [peakEventRing] })),
      h.fireReady,
    );
    const eventBuf = h.lastNode!.__constructorRecord.options.processorOptions!
      .eventRingsBuffer as SharedArrayBuffer;
    const header = new Int32Array(eventBuf, 0, 3);
    expect(node.events["peak"]!.diagnostics.overflowCount()).toBe(0);
    Atomics.store(header, 2, 42); // set overflowCount = 42
    expect(node.events["peak"]!.diagnostics.overflowCount()).toBe(42);
  } finally {
    h.cleanup();
  }
});

test("node.events.<name>.on: dispose clears all subscribers and stops further fires", async () => {
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ eventRings: [peakEventRing] })),
      h.fireReady,
    );
    const eventBuf = h.lastNode!.__constructorRecord.options.processorOptions!
      .eventRingsBuffer as SharedArrayBuffer;
    const calls: unknown[] = [];
    node.events["peak"]!.on((p) => calls.push(p));
    node.dispose();

    const header = new Int32Array(eventBuf, 0, 3);
    const slot0 = new DataView(eventBuf, 12);
    slot0.setInt32(0, 0, true);
    slot0.setFloat32(4, 0.1, true);
    Atomics.store(header, 0, 1);
    raf.flush();
    expect(calls).toEqual([]);
  } finally {
    h.cleanup();
    raf.restore();
  }
});

test("node.events is an empty object for a processor with no event rings", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    expect(node.events).toEqual({});
  } finally {
    h.cleanup();
  }
});

test("node.events.<name>.on: f64 / i64 / bool fields are delivered as plain JS values", async () => {
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const wideRing = {
      name: "wide",
      wasmRingBase: 0,
      capacity: 4,
      slotSize: 24, // atSample (4) + f64 (8) + i64 (8) + bool (4) = 24
      fields: [
        { name: "atSample", wireType: "i32" as const, offsetInSlot: 0, byteSize: 4 },
        { name: "amp", wireType: "f64" as const, offsetInSlot: 4, byteSize: 8 },
        { name: "tick", wireType: "i64" as const, offsetInSlot: 12, byteSize: 8 },
        { name: "flag", wireType: "bool" as const, offsetInSlot: 20, byteSize: 4 },
      ],
    };
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ eventRings: [wideRing] })),
      h.fireReady,
    );
    const eventBuf = h.lastNode!.__constructorRecord.options.processorOptions!
      .eventRingsBuffer as SharedArrayBuffer;
    const calls: Array<Record<string, unknown>> = [];
    node.events["wide"]!.on((p) => calls.push(p as Record<string, unknown>));

    const header = new Int32Array(eventBuf, 0, 3);
    const slot0 = new DataView(eventBuf, 12);
    slot0.setInt32(0, 9, true); // atSample
    slot0.setFloat64(4, 1.5, true); // amp
    slot0.setBigInt64(12, 42n, true); // tick
    slot0.setInt32(20, 1, true); // flag = true
    Atomics.store(header, 0, 1);
    raf.flush();
    expect(calls).toEqual([{ atSample: 9, amp: 1.5, tick: 42n, flag: true }]);
  } finally {
    h.cleanup();
    raf.restore();
  }
});

/**
 * Build a postMessage-path egress frame (`egressFrame.ts` wire format) the way
 * the worklet's `postEgressFrame` would — for injecting into the port listener.
 */
const buildEgressFrame = (
  events: Array<{
    ringIndex: number;
    head: number;
    overflowCount: number;
    slotSize: number;
    slotsBytes: Uint8Array;
    contentBytes?: Uint8Array;
  }>,
  midis: Array<{
    ringIndex: number;
    head: number;
    overflowCount: number;
    slotsBytes: Uint8Array;
    sysexBytes?: Uint8Array;
  }>,
): ArrayBuffer => {
  const align4 = (n: number): number => (n + 3) & ~3;
  let total = 8;
  for (const s of events)
    total += 20 + s.slotsBytes.byteLength + align4(s.contentBytes?.byteLength ?? 0);
  for (const s of midis)
    total += 20 + s.slotsBytes.byteLength + align4(s.sysexBytes?.byteLength ?? 0);
  const buf = new ArrayBuffer(total);
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);
  dv.setUint32(0, events.length, true);
  dv.setUint32(4, midis.length, true);
  let cursor = 8;
  const writeSection = (
    s: { ringIndex: number; head: number; overflowCount: number; slotsBytes: Uint8Array },
    slotSize: number,
    extra: Uint8Array | undefined,
  ): void => {
    dv.setUint32(cursor, s.ringIndex, true);
    dv.setInt32(cursor + 4, s.head, true);
    dv.setUint32(cursor + 8, s.slotsBytes.byteLength / slotSize, true);
    dv.setInt32(cursor + 12, s.overflowCount, true);
    dv.setUint32(cursor + 16, extra?.byteLength ?? 0, true);
    cursor += 20;
    u8.set(s.slotsBytes, cursor);
    cursor += s.slotsBytes.byteLength;
    if (extra !== undefined) u8.set(extra, cursor);
    cursor = align4(cursor + (extra?.byteLength ?? 0));
  };
  for (const s of events) writeSection(s, s.slotSize, s.contentBytes);
  for (const s of midis) writeSection(s, 8, s.sysexBytes);
  return buf;
};

test("node.events.<name>.on: postMessage transport updates subscribers and diagnostics immediately via port.onmessage", async () => {
  // postMessage path: the worklet posts one `{ kind: 'egress' }` frame per
  // quantum (`egressFrame.ts`). The main side decodes it via onEgressMessage,
  // fires subscribers immediately, mirrors overflowCount, and returns the
  // buffer with consumed-tail acks. No rAF flush needed.
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ eventRings: [peakEventRing] })),
      h.fireReady,
    );
    const calls: unknown[] = [];
    node.events["peak"]!.on((p) => calls.push(p));
    // One slot (atSample i32 + level f32 = 8 bytes), producer head at 1.
    const slotBytes = new Uint8Array(8);
    const slotView = new DataView(slotBytes.buffer);
    slotView.setInt32(0, 3, true);
    slotView.setFloat32(4, 0.5, true);
    const frame = buildEgressFrame(
      [{ ringIndex: 0, head: 1, overflowCount: 7, slotSize: 8, slotsBytes: slotBytes }],
      [],
    );
    // Capture the recycle ack the client posts back after consuming.
    const posted: unknown[] = [];
    h.lastNode!.port.postMessage = (m: unknown) => posted.push(m);
    for (const listener of h.lastNode!.port.__listeners) {
      listener({ data: { kind: "egress", buffer: frame } } as MessageEvent);
    }
    expect(calls).toEqual([{ atSample: 3, level: 0.5 }]);
    expect(node.events["peak"]!.diagnostics.overflowCount()).toBe(7);
    // The buffer went back to the pool with the consumed tail (= head).
    expect(posted).toEqual([
      { kind: "egress-recycle", buffer: frame, eventTails: [[0, 1]], midiTails: [] },
    ]);
    // rAF flush produces no additional fires (port-driven, no polling needed)
    raf.flush();
    expect(calls).toEqual([{ atSample: 3, level: 0.5 }]);
  } finally {
    h.cleanup();
    raf.restore();
  }
});

test("egress frame: an out-of-range ring index stops the parse and a subscriber-less section still acks — the buffer always recycles", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ eventRings: [peakEventRing] })),
      h.fireReady,
    );
    const posted: unknown[] = [];
    h.lastNode!.port.postMessage = (m: unknown) => posted.push(m);

    // Out-of-range ring index: the section cannot be attributed, so the parse
    // stops — but the buffer must still return to the pool (an unreturned
    // buffer would shrink the pool forever).
    const bogus = buildEgressFrame(
      [{ ringIndex: 5, head: 1, overflowCount: 0, slotSize: 8, slotsBytes: new Uint8Array(8) }],
      [],
    );
    for (const l of h.lastNode!.port.__listeners) {
      l({ data: { kind: "egress", buffer: bogus } } as MessageEvent);
    }
    expect(posted).toEqual([
      { kind: "egress-recycle", buffer: bogus, eventTails: [], midiTails: [] },
    ]);

    // A valid section with zero subscribers: no dispatch, but the consumed
    // tail is still acknowledged (the data was delivered to main; nobody
    // listening is main's business, not the producer's).
    posted.length = 0;
    const quiet = buildEgressFrame(
      [{ ringIndex: 0, head: 2, overflowCount: 0, slotSize: 8, slotsBytes: new Uint8Array(16) }],
      [],
    );
    for (const l of h.lastNode!.port.__listeners) {
      l({ data: { kind: "egress", buffer: quiet } } as MessageEvent);
    }
    expect(posted).toEqual([
      { kind: "egress-recycle", buffer: quiet, eventTails: [[0, 2]], midiTails: [] },
    ]);
    expect(node.events["peak"]).toBeDefined();
  } finally {
    h.cleanup();
  }
});

test("node.events.<name>.on: when drop-oldest advances sabTail past the local tail, main resets its drain start position", async () => {
  // When the worklet fires drop-oldest, the SAB tail advances past the main
  // local tail. The main side then resets drain start to max(localTail, sabTail).
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ eventRings: [peakEventRing] })),
      h.fireReady,
    );
    const eventBuf = h.lastNode!.__constructorRecord.options.processorOptions!
      .eventRingsBuffer as SharedArrayBuffer;
    const calls: Array<Record<string, unknown>> = [];
    node.events["peak"]!.on((p) => calls.push(p as Record<string, unknown>));
    const header = new Int32Array(eventBuf, 0, 3);
    const slotsView = new DataView(eventBuf, 12);
    // After many emits + repeated drop-oldest on the worklet: head = 20, tail = 4
    // (ring filled with 16 slots, 4 dropped). Main local tail = 0, sabTail = 4,
    // so drain resets to tail = 4.
    for (let i = 0; i < 16; i++) {
      const slotIdx = (4 + i) % 16;
      slotsView.setInt32(slotIdx * 8, 4 + i, true); // atSample
      slotsView.setFloat32(slotIdx * 8 + 4, (4 + i) * 0.01, true); // level
    }
    Atomics.store(header, 1, 4); // tail = 4
    Atomics.store(header, 0, 20); // head = 20
    raf.flush();
    // drain resets to tail = 4, draining 16 slots in atSample order 4..19
    expect(calls.length).toBe(16);
    expect(calls[0]).toEqual({ atSample: 4, level: Math.fround(0.04) });
    expect(calls[15]).toEqual({ atSample: 19, level: Math.fround(0.19) });
  } finally {
    h.cleanup();
    raf.restore();
  }
});

test("node.events.<name>.on: handler throw is caught and logged to console.error; subsequent handlers still fire", async () => {
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  const originalConsoleError = console.error;
  const errs: unknown[] = [];
  console.error = (...args: unknown[]) => errs.push(args);
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ eventRings: [peakEventRing] })),
      h.fireReady,
    );
    const eventBuf = h.lastNode!.__constructorRecord.options.processorOptions!
      .eventRingsBuffer as SharedArrayBuffer;
    const goodCalls: unknown[] = [];
    node.events["peak"]!.on(() => {
      throw new Error("handler blew up");
    });
    node.events["peak"]!.on((p) => goodCalls.push(p));

    const header = new Int32Array(eventBuf, 0, 3);
    const slot0 = new DataView(eventBuf, 12);
    slot0.setInt32(0, 0, true);
    slot0.setFloat32(4, 0.1, true);
    Atomics.store(header, 0, 1);
    raf.flush();
    expect(errs.length).toBeGreaterThan(0); // throw surfaced via console.error
    expect(goodCalls.length).toBe(1); // subsequent handler still fired
  } finally {
    console.error = originalConsoleError;
    h.cleanup();
    raf.restore();
  }
});

// ─────────────────────────────────────────────────────────────────────────
// node.events.<name>.emit(payload) sender + diagnostics (= sub-phase 7.7e)
// ─────────────────────────────────────────────────────────────────────────

const presetMessageRing = {
  name: "preset",
  wasmRingBase: 0,
  capacity: 16,
  slotSize: 4,
  fields: [{ name: "slot", wireType: "i32" as const, offsetInSlot: 0, byteSize: 4 }],
};

test("node.events.<name>.emit(payload): pushes field values into a SAB slot and increments head", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(h.context as never, makeMockProcessor({ messageRings: [presetMessageRing] })),
      h.fireReady,
    );
    const msgBuf = h.lastNode!.__constructorRecord.options.processorOptions!
      .messageRingsBuffer as SharedArrayBuffer;
    node.events["preset"].emit({ slot: 42 });
    const header = new Int32Array(msgBuf, 0, 3);
    expect(Atomics.load(header, 0)).toBe(1);
    const slotsView = new Int32Array(msgBuf, 12);
    expect(slotsView[0]).toBe(42);
  } finally {
    h.cleanup();
  }
});

test("node.events.<name>.emit(payload): sequential sends fill slots in order", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(h.context as never, makeMockProcessor({ messageRings: [presetMessageRing] })),
      h.fireReady,
    );
    const msgBuf = h.lastNode!.__constructorRecord.options.processorOptions!
      .messageRingsBuffer as SharedArrayBuffer;
    const send = node.events["preset"].emit;
    send({ slot: 1 });
    send({ slot: 2 });
    send({ slot: 3 });
    const header = new Int32Array(msgBuf, 0, 3);
    expect(Atomics.load(header, 0)).toBe(3);
    const slotsView = new Int32Array(msgBuf, 12);
    expect([slotsView[0], slotsView[1], slotsView[2]]).toEqual([1, 2, 3]);
  } finally {
    h.cleanup();
  }
});

test("node.events.<name>.emit(payload): overflow path increments overflowCount when capacity is exceeded (capacity 4, 5 sends)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const smallRing = { ...presetMessageRing, capacity: 4 };
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ messageRings: [smallRing] })),
      h.fireReady,
    );
    const msgBuf = h.lastNode!.__constructorRecord.options.processorOptions!
      .messageRingsBuffer as SharedArrayBuffer;
    const send = node.events["preset"].emit;
    send({ slot: 1 });
    send({ slot: 2 });
    send({ slot: 3 });
    send({ slot: 4 });
    send({ slot: 5 });
    const header = new Int32Array(msgBuf, 0, 3);
    expect(Atomics.load(header, 0)).toBe(5);
    expect(Atomics.load(header, 1)).toBe(1);
    expect(Atomics.load(header, 2)).toBe(1);
    expect(node.events["preset"].diagnostics.overflowCount()).toBe(1);
  } finally {
    h.cleanup();
  }
});

test("node.events.<name>.emit(payload): ownership transfer uses the consumer's fresh acknowledgment", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  const compare = Atomics.compareExchange;
  try {
    const smallRing = { ...presetMessageRing, capacity: 4 };
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ messageRings: [smallRing] })),
      h.fireReady,
    );
    const options = h.lastNode!.__constructorRecord.options.processorOptions!;
    const header = new Int32Array(options.messageRingsBuffer as SharedArrayBuffer, 0, 3);
    const access = options.ingressAccessBuffer;
    for (let k = 1; k <= 4; k++) node.events.preset.emit({ slot: k });
    let fired = false;
    Atomics.compareExchange = ((
      view: Int32Array,
      index: number,
      expected: number,
      value: number,
    ): number => {
      if (!fired && view.buffer === access) {
        fired = true;
        Atomics.store(header, 1, 4);
      }
      return compare(view, index, expected, value);
    }) as typeof Atomics.compareExchange;
    node.events.preset.emit({ slot: 5 });
    expect(fired).toBe(true);
    expect(Atomics.load(header, 0)).toBe(5);
    expect(Atomics.load(header, 1)).toBe(4);
    expect(node.events.preset.diagnostics.overflowCount()).toBe(0);
    node.dispose();
  } finally {
    Atomics.compareExchange = compare;
    h.cleanup();
  }
});

test("node.events.<name>.diagnostics.overflowCount reads from the SAB via Atomics.load (message ring)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(h.context as never, makeMockProcessor({ messageRings: [presetMessageRing] })),
      h.fireReady,
    );
    const msgBuf = h.lastNode!.__constructorRecord.options.processorOptions!
      .messageRingsBuffer as SharedArrayBuffer;
    const header = new Int32Array(msgBuf, 0, 3);
    const diag = node.events["preset"].diagnostics;
    expect(diag.overflowCount()).toBe(0);
    Atomics.store(header, 2, 77);
    expect(diag.overflowCount()).toBe(77);
  } finally {
    h.cleanup();
  }
});

test("node.events.<name>.emit(): void payload (no fields) increments head without writing slot data", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const voidRing = {
      name: "ping",
      wasmRingBase: 0,
      capacity: 8,
      slotSize: 0,
      fields: [],
    };
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ messageRings: [voidRing] })),
      h.fireReady,
    );
    const msgBuf = h.lastNode!.__constructorRecord.options.processorOptions!
      .messageRingsBuffer as SharedArrayBuffer;
    node.events["ping"].emit({});
    node.events["ping"].emit({});
    const header = new Int32Array(msgBuf, 0, 3);
    expect(Atomics.load(header, 0)).toBe(2);
  } finally {
    h.cleanup();
  }
});

test("node.events is an empty object for a processor with no message/event rings, and node.messages is absent", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    expect(node.events).toEqual({});
    expect((node as { messages?: unknown }).messages).toBeUndefined();
  } finally {
    h.cleanup();
  }
});

test("node.events.<name>.emit(payload): boolean fields are encoded as 0/1 i32 (Q46 lift)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const flagRing = {
      name: "toggle",
      wasmRingBase: 0,
      capacity: 8,
      slotSize: 4,
      fields: [{ name: "active", wireType: "bool" as const, offsetInSlot: 0, byteSize: 4 }],
    };
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ messageRings: [flagRing] })),
      h.fireReady,
    );
    const msgBuf = h.lastNode!.__constructorRecord.options.processorOptions!
      .messageRingsBuffer as SharedArrayBuffer;
    node.events["toggle"].emit({ active: true });
    node.events["toggle"].emit({ active: false });
    const slotsView = new Int32Array(msgBuf, 12);
    expect(slotsView[0]).toBe(1);
    expect(slotsView[1]).toBe(0);
  } finally {
    h.cleanup();
  }
});

test("node.events.<name>.emit(payload): postMessage transport sends directly via port.postMessage; overflow mirrors via worklet notification", async () => {
  // The main sender uses `port.postMessage({ kind: 'message', ringIndex, payload })`
  // rather than SAB writes. When the WASM ring exceeds capacity, the worklet
  // fires drop-oldest and notifies via `{ kind: 'message-overflow', ringIndex,
  // overflowCount }`, which mirrors the count for diagnostics. This test hooks
  // port.postMessage via spy to confirm all 5 sends go through, then simulates
  // the worklet notification and observes the mirrored diagnostics.
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    const smallRing = { ...presetMessageRing, capacity: 4 };
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ messageRings: [smallRing] })),
      h.fireReady,
    );
    const posted: unknown[] = [];
    h.lastNode!.port.postMessage = (m: unknown) => {
      posted.push(m);
    };
    const send = node.events["preset"].emit;
    send({ slot: 1 });
    send({ slot: 2 });
    send({ slot: 3 });
    send({ slot: 4 });
    send({ slot: 5 });
    // all 5 sends delivered via port.postMessage
    expect(posted).toHaveLength(5);
    expect(posted[0]).toEqual({ kind: "message", ringIndex: 0, payload: { slot: 1 } });
    expect(posted[4]).toEqual({ kind: "message", ringIndex: 0, payload: { slot: 5 } });
    // initial overflow = 0 (no worklet notification received yet)
    const diag = node.events["preset"].diagnostics;
    expect(diag.overflowCount()).toBe(0);
    // simulate the worklet's drop-oldest notification
    for (const listener of h.lastNode!.port.__listeners) {
      listener({
        data: { kind: "message-overflow", ringIndex: 0, overflowCount: 1 },
      } as MessageEvent);
    }
    expect(diag.overflowCount()).toBe(1);
  } finally {
    h.cleanup();
  }
});

test("node.events.<name>.emit(payload): postMessage transport delivers payload unchanged via port.postMessage", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    const node = await startCreate(
      () =>
        createNode(h.context as never, makeMockProcessor({ messageRings: [presetMessageRing] })),
      h.fireReady,
    );
    const posted: unknown[] = [];
    h.lastNode!.port.postMessage = (m: unknown) => {
      posted.push(m);
    };
    node.events["preset"].emit({ slot: 99 });
    expect(posted).toEqual([{ kind: "message", ringIndex: 0, payload: { slot: 99 } }]);
  } finally {
    h.cleanup();
  }
});

// ───────────────────────────────────────────────────────────────────────────
// node.midi.<name> surface (`11-midi.md` §3) — main-thread MIDI transport.
// send (inbound) encodes through the production `midiEventToWire` codec; onEvent
// (outbound) decodes incoming slots. postMessage paths are fully synchronous via
// the mock port; SAB paths read/write the shared ring buffer directly.
// ───────────────────────────────────────────────────────────────────────────

const midiInFixture = { name: "in", direction: "in" as const, wasmRingBase: 1024, capacity: 256 };
const midiOutFixture = {
  name: "out",
  direction: "out" as const,
  wasmRingBase: 4096,
  capacity: 256,
};

test("node.midi.<in>.send: postMessage transport encodes to wire bytes and delivers via port.postMessage", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ midiRings: [midiInFixture] })),
      h.fireReady,
    );
    const posted: unknown[] = [];
    h.lastNode!.port.postMessage = (m: unknown) => posted.push(m);
    node.midi["in"]!.send({ type: "noteOn", channel: 3, note: 60, velocity: 100 });
    expect(posted).toEqual([
      { kind: "midi", ringIndex: 0, item: { status: 0x93, data1: 60, data2: 100, atSample: 0 } },
    ]);
  } finally {
    h.cleanup();
  }
});

test("node.midi.<in>.send clamps a future atTime to the last sample of the node's render quantum", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    const context = { ...h.context, renderQuantumSize: 32, sampleRate: 48000, currentTime: 0 };
    const node = await startCreate(
      () =>
        createNode(
          context as never,
          makeMockProcessor({ midiRings: [midiInFixture], bakedRenderQuantumSize: 32 }),
        ),
      h.fireReady,
    );
    const posted: Array<{ item: { atSample: number } }> = [];
    h.lastNode!.port.postMessage = (m: unknown) => posted.push(m as { item: { atSample: number } });
    const noteOn = { type: "noteOn" as const, channel: 0, note: 60, velocity: 100 };
    node.midi["in"]!.send(noteOn, 10 / 48000);
    node.midi["in"]!.send(noteOn, 1);
    expect(posted.map((m) => m.item.atSample)).toEqual([10, 31]);
  } finally {
    h.cleanup();
  }
});

const midiInSysexFixture = {
  name: "sin",
  direction: "in" as const,
  wasmRingBase: 1024,
  capacity: 256,
  sysex: { wasmBase: 8192, perChunk: 1024, chunks: 16 },
};

test("node.midi.<in>.send: sysex larger than the slot content limit throws at the API boundary (never truncate-and-deliver)", async () => {
  // A truncated sysex loses its 0xF7 terminator and corrupts downstream device
  // state — worse than no message. `send` is main-thread JS, so the boundary
  // can throw; nothing reaches the ring.
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ midiRings: [midiInSysexFixture] })),
      h.fireReady,
    );
    const posted: unknown[] = [];
    h.lastNode!.port.postMessage = (m: unknown) => posted.push(m);
    const oversized = new Uint8Array(1021); // limit is perChunk - 4 = 1020
    oversized[0] = 0xf0;
    expect(() => node.midi["sin"]!.send({ type: "sysex", data: oversized })).toThrow(
      /sysex-payload-too-large/,
    );
    expect(() => node.midi["sin"]!.send({ type: "sysex", data: oversized })).toThrow(/1020/);
    expect(posted).toEqual([]);
    // At the limit it goes through.
    const maxed = new Uint8Array(1020);
    maxed[0] = 0xf0;
    expect(() => node.midi["sin"]!.send({ type: "sysex", data: maxed })).not.toThrow();
    expect(posted.length).toBe(1);
  } finally {
    h.cleanup();
  }
});

test("node.midi.<in>.send: sysex to a port with no sysex region throws instead of corrupting the ring", async () => {
  // A port's sysex content region exists only when the processor handles or
  // emits sysex on it. Pre-guard, the SAB path advanced `head` over a slot it
  // never wrote — a consumer then decoded stale bytes (issue #19).
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ midiRings: [midiInFixture] })),
      h.fireReady,
    );
    const options = h.lastNode!.__constructorRecord.options.processorOptions as {
      midiRingsBuffer?: SharedArrayBuffer;
      midiRingSabOffsets?: number[];
    };
    expect(() =>
      node.midi["in"]!.send({ type: "sysex", data: new Uint8Array([0xf0, 0x7e, 0xf7]) }),
    ).toThrow(/sysex-unsupported-port/);
    // The ring header is untouched: head still 0, no stale slot published.
    const header = new Int32Array(options.midiRingsBuffer!, options.midiRingSabOffsets![0]!, 3);
    expect(header[0]).toBe(0);
  } finally {
    h.cleanup();
  }
});

test("node.midi.<out>.onEvent: postMessage transport decodes a midiOut slot and dispatches to matching type handler", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ midiRings: [midiOutFixture] })),
      h.fireReady,
    );
    const got: MidiEvent[] = [];
    node.midi["out"]!.onEvent("noteOn", (e) => got.push(e));
    const slotBytes = new Uint8Array(8);
    const dv = new DataView(slotBytes.buffer);
    dv.setUint8(0, 0x95); // noteOn channel 5
    dv.setUint8(1, 64);
    dv.setUint8(2, 120);
    dv.setUint32(4, 7, true);
    const frame = buildEgressFrame(
      [],
      [{ ringIndex: 0, head: 1, overflowCount: 0, slotsBytes: slotBytes }],
    );
    for (const l of h.lastNode!.port.__listeners) {
      l({ data: { kind: "egress", buffer: frame } } as MessageEvent);
    }
    expect(got).toEqual([{ type: "noteOn", channel: 5, note: 64, velocity: 120 }]);
  } finally {
    h.cleanup();
  }
});

test("node.midi.<out>.onEvent: handler does not fire when the event type does not match", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ midiRings: [midiOutFixture] })),
      h.fireReady,
    );
    const notes: MidiEvent[] = [];
    const ccs: MidiEvent[] = [];
    node.midi["out"]!.onEvent("noteOn", (e) => notes.push(e));
    node.midi["out"]!.onEvent("cc", (e) => ccs.push(e));
    // a cc slot — only the cc handler should fire
    const slotBytes = new Uint8Array(8);
    const dv = new DataView(slotBytes.buffer);
    dv.setUint8(0, 0xb2); // cc channel 2
    dv.setUint8(1, 74);
    dv.setUint8(2, 33);
    const frame = buildEgressFrame(
      [],
      [{ ringIndex: 0, head: 1, overflowCount: 0, slotsBytes: slotBytes }],
    );
    for (const l of h.lastNode!.port.__listeners) {
      l({ data: { kind: "egress", buffer: frame } } as MessageEvent);
    }
    expect(notes).toEqual([]);
    expect(ccs).toEqual([{ type: "cc", channel: 2, controller: 74, value: 33 }]);
  } finally {
    h.cleanup();
  }
});

test("node.midi.<name>.diagnostics.overflowCount: postMessage transport mirrors the count via midi-overflow notification", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ midiRings: [midiInFixture] })),
      h.fireReady,
    );
    expect(node.midi["in"]!.diagnostics.overflowCount()).toBe(0);
    for (const l of h.lastNode!.port.__listeners) {
      l({ data: { kind: "midi-overflow", ringIndex: 0, overflowCount: 3 } } as MessageEvent);
    }
    expect(node.midi["in"]!.diagnostics.overflowCount()).toBe(3);
  } finally {
    h.cleanup();
  }
});

test("node.midi.<in>.connectFromWebMIDI: injects MIDIInput.onmidimessage raw bytes via send", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ midiRings: [midiInFixture] })),
      h.fireReady,
    );
    const posted: unknown[] = [];
    h.lastNode!.port.postMessage = (m: unknown) => posted.push(m);
    const fakeInput: { onmidimessage: ((e: { data: Uint8Array }) => void) | null } = {
      onmidimessage: null,
    };
    node.midi["in"]!.connectFromWebMIDI(fakeInput);
    fakeInput.onmidimessage!({ data: new Uint8Array([0x90, 60, 100]) });
    expect(posted).toEqual([
      { kind: "midi", ringIndex: 0, item: { status: 0x90, data1: 60, data2: 100, atSample: 0 } },
    ]);
  } finally {
    h.cleanup();
  }
});

test("node.midi.<in>.send: SAB transport writes a wire slot into the shared ring and increments head", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ midiRings: [midiInFixture] })),
      h.fireReady,
    );
    const opts = h.lastNode!.__constructorRecord.options.processorOptions as {
      midiRingsBuffer: SharedArrayBuffer;
    };
    node.midi["in"]!.send({ type: "cc", channel: 0, controller: 7, value: 127 });
    const header = new Int32Array(opts.midiRingsBuffer);
    expect(header[0]).toBe(1); // head advanced 0 → 1
    const dv = new DataView(opts.midiRingsBuffer);
    expect(dv.getUint8(12)).toBe(0xb0); // cc status at slot 0 (after 12-byte header)
    expect(dv.getUint8(13)).toBe(7);
    expect(dv.getUint8(14)).toBe(127);
  } finally {
    h.cleanup();
  }
});

test("node.midi.<out>.onEvent: SAB transport drains the shared out-ring and dispatches via rAF poll", async () => {
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ midiRings: [midiOutFixture] })),
      h.fireReady,
    );
    const opts = h.lastNode!.__constructorRecord.options.processorOptions as {
      midiRingsBuffer: SharedArrayBuffer;
    };
    const got: MidiEvent[] = [];
    node.midi["out"]!.onEvent("noteOn", (e) => got.push(e));
    // worklet writes one out-ring slot (out is the only ring → SAB offset 0).
    const dv = new DataView(opts.midiRingsBuffer);
    dv.setUint8(12, 0x90);
    dv.setUint8(13, 50);
    dv.setUint8(14, 64);
    Atomics.store(new Int32Array(opts.midiRingsBuffer), 0, 1); // head = 1
    raf.flush();
    expect(got).toEqual([{ type: "noteOn", channel: 0, note: 50, velocity: 64 }]);
  } finally {
    h.cleanup();
    raf.restore();
  }
});

test("node.midi is an empty object for a processor with no MIDI rings", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    expect(node.midi).toEqual({});
  } finally {
    h.cleanup();
  }
});

// ───────────────────────────────────────────────────────────────────────────
// node.snapshot() / node.restore() (`05-client.md` §2.6, `01-dsl.md` §8).
// Request-response over the port: snapshot() awaits the worklet's captured
// slots and wraps them in a blob; restore() migrates + decodes the blob, hands
// slots to the worklet, applies param values to AudioParams, and returns the
// worklet's authoritative applied/skipped/missing report.
// ───────────────────────────────────────────────────────────────────────────

const findPosted = (posted: unknown[], kind: string): Record<string, unknown> | undefined =>
  posted.find((m) => (m as Record<string, unknown>)?.["kind"] === kind) as
    | Record<string, unknown>
    | undefined;

test("node.snapshot(): request → worklet response slots → encodeSnapshot blob", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const posted: unknown[] = [];
    h.lastNode!.port.postMessage = (m: unknown) => posted.push(m);
    const p = node.snapshot({ profile: "preset" });
    const req = findPosted(posted, "snapshot-request")!;
    expect(req).toBeDefined();
    expect(req["profile"]).toBe("preset");
    for (const l of h.lastNode!.port.__listeners) {
      l({
        data: {
          kind: "snapshot-response",
          requestId: req["requestId"],
          slots: [{ name: "gain", kind: "state", type: "f32", data: encodeScalar("f32", 0.5) }],
        },
      } as MessageEvent);
    }
    const blob = await p;
    const decoded = decodeSnapshot(blob);
    expect(decoded.schemaHash).toBe("test");
    expect(decoded.profile).toBe("preset");
    expect(decoded.slots).toHaveLength(1);
    expect(decoded.slots[0]!.name).toBe("gain");
  } finally {
    h.cleanup();
  }
});

test("node.restore(blob): ok path → worklet applies + param set on AudioParam + RestoreOk", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ params: [{ name: "freq" }] })),
      h.fireReady,
    );
    const posted: unknown[] = [];
    h.lastNode!.port.postMessage = (m: unknown) => posted.push(m);
    const blob = encodeSnapshot("test", null, [
      { name: "gain", kind: "state", type: "f32", data: encodeScalar("f32", 0.5) },
      { name: "freq", kind: "param", type: "f32", data: encodeScalar("f32", 440) },
    ]);
    const p = node.restore(blob);
    replyRestore(h.lastNode!, posted, "restore-prepare");
    replyRestore(h.lastNode!, posted, "restore-barrier");
    const req = findPosted(posted, "restore")!;
    expect((req["slots"] as unknown[]).length).toBe(2);
    for (const l of h.lastNode!.port.__listeners) {
      l({
        data: {
          kind: "restore-done",
          requestId: req["requestId"],
          applied: ["gain", "freq"],
          skipped: [],
          missing: [],
        },
      } as MessageEvent);
    }
    const result = await p;
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.applied).toEqual(["gain", "freq"]);
      expect(result.restored).toBe(2);
    }
    // the param slot was applied to the live AudioParam
    expect(node.params["freq"]!.value).toBeCloseTo(440);
  } finally {
    h.cleanup();
  }
});

test("node.restore(blob): worklet skipped / missing report is forwarded verbatim", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const posted: unknown[] = [];
    h.lastNode!.port.postMessage = (m: unknown) => posted.push(m);
    const blob = encodeSnapshot("test", null, [
      { name: "ghost", kind: "state", type: "f32", data: encodeScalar("f32", 1) },
    ]);
    const p = node.restore(blob);
    replyRestore(h.lastNode!, posted, "restore-prepare");
    replyRestore(h.lastNode!, posted, "restore-barrier");
    const req = findPosted(posted, "restore")!;
    for (const l of h.lastNode!.port.__listeners) {
      l({
        data: {
          kind: "restore-done",
          requestId: req["requestId"],
          applied: [],
          skipped: ["ghost"],
          missing: ["gain"],
        },
      } as MessageEvent);
    }
    const result = await p;
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.applied).toEqual([]);
      expect(result.skipped).toEqual(["ghost"]);
      expect(result.missing).toEqual(["gain"]);
      expect(result.restored).toBe(0);
    }
  } finally {
    h.cleanup();
  }
});

// ── hang safety: pending snapshot / restore must always settle ────────────────
// The worklet response is the only resolve signal. If the node is torn down or
// the audio thread dies, an un-settled promise hangs the caller forever. These
// guard the dispose / processorerror / post-dispose settle paths.

test("node.snapshot() after dispose() rejects instead of hanging", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    node.dispose();
    await expect(node.snapshot()).rejects.toThrow(/dispos/i);
  } finally {
    h.cleanup();
  }
});

test("node.restore() after dispose() resolves ok:false instead of hanging", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    node.dispose();
    const blob = encodeSnapshot("test", null, [
      { name: "gain", kind: "state", type: "f32", data: encodeScalar("f32", 0.5) },
    ]);
    const result = await node.restore(blob);
    expect(result.ok).toBe(false);
  } finally {
    h.cleanup();
  }
});

test("dispose() while a snapshot() is pending rejects the pending promise (no hang)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    // The default mock port swallows the request (never responds).
    const p = node.snapshot();
    node.dispose();
    await expect(p).rejects.toThrow(/dispos/i);
  } finally {
    h.cleanup();
  }
});

test("processorerror while a restore() is pending settles it as ok:false (no hang)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const blob = encodeSnapshot("test", null, [
      { name: "gain", kind: "state", type: "f32", data: encodeScalar("f32", 0.5) },
    ]);
    const p = node.restore(blob);
    h.fireProcessorError("boom"); // audio thread died → it will never respond
    const result = await p;
    expect(result.ok).toBe(false);
  } finally {
    h.cleanup();
  }
});

const setContextState = (h: MockHarness, state: AudioContextState): void => {
  Object.assign(h.context, { state });
  for (const listener of h.context.stateListeners) listener();
};

test("AudioContext close settles pending snapshot / restore and every later call", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const blob = encodeSnapshot("test", null, [
      { name: "gain", kind: "state", type: "f32", data: encodeScalar("f32", 0.5) },
    ]);
    const pendingSnapshot = node.snapshot();
    const pendingRestore = node.restore(blob);
    setContextState(h, "suspended");
    setContextState(h, "closed");
    await expect(pendingSnapshot).rejects.toThrow(/AudioContext was closed/);
    expect(await pendingRestore).toMatchObject({
      ok: false,
      error: { step: "restore", message: expect.stringMatching(/AudioContext was closed/) },
    });
    const posted: unknown[] = [];
    h.lastNode!.port.postMessage = (m: unknown) => posted.push(m);
    await expect(node.snapshot()).rejects.toThrow(/after the AudioContext was closed/);
    expect(await node.restore(blob)).toEqual({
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
    });
    expect(posted).toEqual([]);
    node.dispose();
    expect(h.context.stateListeners.size).toBe(0);
  } finally {
    h.cleanup();
  }
});

test("an OfflineAudioContext closed by finished rendering still answers snapshot", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    Object.assign(h.context, { startRendering: () => {} });
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const posted: unknown[] = [];
    h.lastNode!.port.postMessage = (m: unknown) => posted.push(m);
    const p = node.snapshot();
    const req = findPosted(posted, "snapshot-request")!;
    for (const l of h.lastNode!.port.__listeners) {
      l({
        data: { kind: "snapshot-response", requestId: req["requestId"], slots: [] },
      } as MessageEvent);
    }
    expect(decodeSnapshot(await p).slots).toEqual([]);
  } finally {
    h.cleanup();
  }
});

test("node.restore() forwards the blob's profile to the worklet (= profile-scoped missing)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const posted: unknown[] = [];
    h.lastNode!.port.postMessage = (m: unknown) => posted.push(m);
    const blob = encodeSnapshot("test", "preset", [
      { name: "a", kind: "state", type: "f32", data: encodeScalar("f32", 1) },
    ]);
    const p = node.restore(blob);
    replyRestore(h.lastNode!, posted, "restore-prepare");
    replyRestore(h.lastNode!, posted, "restore-barrier");
    const req = findPosted(posted, "restore")!;
    // The worklet needs the profile to scope its `missing` report correctly.
    expect(req["profile"]).toBe("preset");
    for (const l of h.lastNode!.port.__listeners) {
      l({
        data: {
          kind: "restore-done",
          requestId: req["requestId"],
          applied: ["a"],
          skipped: [],
          missing: [],
        },
      } as MessageEvent);
    }
    await p;
  } finally {
    h.cleanup();
  }
});

test("node.restore(blob): a throwing migration step fails the restore (RestoreFailure)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            migrations: [
              {
                from: "old",
                to: "test",
                migrate: () => {
                  throw new Error("migration boom");
                },
              },
            ],
          }),
        ),
      h.fireReady,
    );
    // Blob minted under the OLD hash → migration path old → test runs → throws.
    const blob = encodeSnapshot("old", null, [
      { name: "gain", kind: "state", type: "f32", data: encodeScalar("f32", 1) },
    ]);
    const result = await node.restore(blob);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("migration boom");
      expect(result.restored).toBe(0);
    }
  } finally {
    h.cleanup();
  }
});

// ───────────────────────────────────────────────────────────────────────────
// replaceProcessor (`05-client.md` §8) — snapshot old → createNode new →
// restore → ReplaceResult. Orchestration of already-tested pieces; the test
// auto-responds to the snapshot / restore port round-trips + fires the new
// node's ready handshake so the full async chain resolves.
// ───────────────────────────────────────────────────────────────────────────

const macrotask = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

// Patch a mock node so its port auto-answers snapshot-request → snapshot-response
// and restore → restore-done (with the given report), letting snapshot()/restore()
// resolve without manual message firing.
const autoAnswer = (
  mockNode: MockAudioWorkletNode,
  report: { applied: string[]; skipped: string[]; missing: string[] },
): void => {
  mockNode.port.postMessage = (m: unknown) => {
    const msg = m as { kind?: string; requestId?: number };
    if (msg?.kind === "snapshot-request") {
      for (const l of mockNode.port.__listeners) {
        l({
          data: { kind: "snapshot-response", requestId: msg.requestId, slots: [] },
        } as MessageEvent);
      }
    } else if (
      msg?.kind === "restore" ||
      msg?.kind === "restore-prepare" ||
      msg?.kind === "restore-barrier"
    ) {
      const kind = msg.kind === "restore-prepare" ? "restore-prepared" : `${msg.kind}-done`;
      for (const l of mockNode.port.__listeners) {
        l({ data: { kind, requestId: msg.requestId, ...report } } as MessageEvent);
      }
    }
  };
};

test("replaceProcessor: snapshots old, stands up new node, restores, returns ReplaceResult", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const oldNode = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const oldMock = h.lastNode!;
    autoAnswer(oldMock, { applied: [], skipped: [], missing: [] });

    const newProc = makeMockProcessor({
      processorName: "new-proc",
      moduleUrl: "/new.worklet.js",
      wasmUrl: "/new.wasm",
      params: [{ name: "gain" }],
    });
    const p = replaceProcessor(oldNode, newProc as never);

    // Wait for createNode(newProc) to construct the new node, then wire it up.
    for (let i = 0; i < 20 && h.lastNode === oldMock; i++) await macrotask();
    const newMock = h.lastNode!;
    expect(newMock).not.toBe(oldMock);
    autoAnswer(newMock, { applied: ["gain"], skipped: [], missing: [] });
    for (const l of newMock.port.__listeners) l({ data: { kind: "ready" } } as MessageEvent);

    const result = await p;
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.applied).toEqual(["gain"]);
      expect(result.restored).toBe(1);
    }
    // The returned node is the freshly-created wrapper, not the old one.
    expect(result.node).toBeDefined();
    expect(result.node.node).toBe(newMock as unknown);
  } finally {
    h.cleanup();
  }
});

test("replaceProcessor: a failed migration still returns a running node (ok:false + node)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    // The new processor has a migration that throws; the old node's snapshot blob
    // is minted under "test", so the migrate path runs + fails inside restore.
    const oldNode = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const oldMock = h.lastNode!;
    // snapshot returns a blob under hash "test"; the new proc's current hash is
    // "v2" with a throwing migration test → v2, so restore fails before the port.
    oldMock.port.postMessage = (m: unknown) => {
      const msg = m as { kind?: string; requestId?: number };
      if (msg?.kind === "snapshot-request") {
        for (const l of oldMock.port.__listeners) {
          l({
            data: { kind: "snapshot-response", requestId: msg.requestId, slots: [] },
          } as MessageEvent);
        }
      }
    };
    const newProc = {
      ...makeMockProcessor({ processorName: "v2-proc", moduleUrl: "/v2.js", wasmUrl: "/v2.wasm" }),
      schemaHash: "v2",
      migrations: [
        {
          from: "test",
          to: "v2",
          migrate: () => {
            throw new Error("swap migration boom");
          },
        },
      ],
    };
    const p = replaceProcessor(oldNode, newProc as never);
    for (let i = 0; i < 20 && h.lastNode === oldMock; i++) await macrotask();
    const newMock = h.lastNode!;
    for (const l of newMock.port.__listeners) l({ data: { kind: "ready" } } as MessageEvent);

    const result = await p;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain("swap migration boom");
    }
    // Even on failure the new node is returned (runs on declaration defaults).
    expect(result.node).toBeDefined();
  } finally {
    h.cleanup();
  }
});

test("replaceProcessor: warns once it exceeds 50 swaps on one AudioContext (Q63)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    let current = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    autoAnswer(h.lastNode!, { applied: [], skipped: [], missing: [] });

    const swap = async (): Promise<void> => {
      const prevMock = h.lastNode!;
      const newProc = makeMockProcessor({
        processorName: "swap-proc",
        moduleUrl: "/swap.worklet.js",
        wasmUrl: "/swap.wasm",
      });
      const p = replaceProcessor(current, newProc as never);
      for (let i = 0; i < 20 && h.lastNode === prevMock; i++) await macrotask();
      const mock = h.lastNode!;
      autoAnswer(mock, { applied: [], skipped: [], missing: [] });
      for (const l of mock.port.__listeners) l({ data: { kind: "ready" } } as MessageEvent);
      const result = await p;
      current = result.node as never;
    };

    // 50 swaps: still under the threshold, no warning.
    for (let i = 0; i < 50; i++) await swap();
    expect(warnSpy).not.toHaveBeenCalled();
    // 51st swap crosses the threshold (count > 50) and warns.
    await swap();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]![0])).toContain("more than 50 times");
    // The warning is one-shot per AudioContext — further swaps must NOT re-warn.
    await swap();
    await swap();
    expect(warnSpy).toHaveBeenCalledTimes(1);
  } finally {
    warnSpy.mockRestore();
    h.cleanup();
  }
});

// ─────────────────────────────────────────────────────────────────────────
// DevTools dev-node registry + dev-dump round-trip (gated on __UNWORKLET_DEVTOOLS__)
// ─────────────────────────────────────────────────────────────────────────

test("devtools off (default): createNode does not register the node", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    expect(getDevNodes().some((x) => x.node === node)).toBe(false);
  } finally {
    h.cleanup();
  }
});

test("devtools on: createNode auto-registers, devDump round-trips, dispose unregisters", async () => {
  (globalThis as { __UNWORKLET_DEVTOOLS__?: boolean }).__UNWORKLET_DEVTOOLS__ = true;
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const handle = getDevNodes().find((x) => x.node === node);
    expect(handle).toBeDefined();
    expect(handle!.processorName).toBe("stereoGain");
    // No `worklet.displayName` supplied → handle falls back to processorName.
    expect(handle!.displayName).toBe("stereoGain");

    // devDump posts a dev-dump-request; capture it + reply with a response.
    const posted: unknown[] = [];
    h.lastNode!.port.postMessage = (m: unknown) => {
      posted.push(m);
    };
    const dumpPromise = handle!.devDump();
    const req = posted.find(
      (m): m is { kind: string; requestId: number } =>
        typeof m === "object" &&
        m !== null &&
        (m as { kind?: unknown }).kind === "dev-dump-request",
    );
    expect(req).toBeDefined();
    for (const listener of h.lastNode!.port.__listeners) {
      listener({
        data: {
          kind: "dev-dump-response",
          requestId: req!.requestId,
          slots: [
            { name: "meterL", kind: "state", type: "f32", data: new Uint8Array([0, 0, 128, 63]) },
          ],
        },
      } as MessageEvent);
    }
    const dump = await dumpPromise;
    expect(dump.slots).toHaveLength(1);
    expect(dump.slots[0]!.name).toBe("meterL");
    // The worklet reports the render-health counter alongside the slots; a
    // response without one reads as a healthy render.
    expect(dump.scrubbedSamples).toBe(0);

    node.dispose();
    expect(getDevNodes().some((x) => x.node === node)).toBe(false);
  } finally {
    delete (globalThis as { __UNWORKLET_DEVTOOLS__?: boolean }).__UNWORKLET_DEVTOOLS__;
    h.cleanup();
  }
});

test("devtools on: handle carries the clean displayName, not the hashed processorName", async () => {
  (globalThis as { __UNWORKLET_DEVTOOLS__?: boolean }).__UNWORKLET_DEVTOOLS__ = true;
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    // The plugin mints `processorName` with HMR hash suffixes and carries the
    // clean export name separately as `worklet.displayName`.
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            processorName: "tapeDelay__24133496__81634d92",
            displayName: "tapeDelay",
          }),
        ),
      h.fireReady,
    );
    const handle = getDevNodes().find((x) => x.node === node);
    expect(handle).toBeDefined();
    expect(handle!.processorName).toBe("tapeDelay__24133496__81634d92");
    expect(handle!.displayName).toBe("tapeDelay");
    node.dispose();
  } finally {
    delete (globalThis as { __UNWORKLET_DEVTOOLS__?: boolean }).__UNWORKLET_DEVTOOLS__;
    h.cleanup();
  }
});

test("devtools on: devDump on a disposed node rejects instead of hanging", async () => {
  (globalThis as { __UNWORKLET_DEVTOOLS__?: boolean }).__UNWORKLET_DEVTOOLS__ = true;
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const handle = getDevNodes().find((x) => x.node === node)!;
    node.dispose();
    await expect(handle.devDump()).rejects.toThrow(/disposed/);
  } finally {
    delete (globalThis as { __UNWORKLET_DEVTOOLS__?: boolean }).__UNWORKLET_DEVTOOLS__;
    h.cleanup();
  }
});

test("rAF loop does not re-arm after dispose() is called from inside a subscriber handler", async () => {
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            publishSlots: [{ name: "v", type: "i32", sharedOffset: 0, counterOffset: 4 }],
          }),
        ),
      h.fireReady,
    );
    const buf = h.lastNode!.__constructorRecord.options.processorOptions!
      .publishBuffer as SharedArrayBuffer;
    const view = new Int32Array(buf);
    // Self-dispose from inside the handler (a normal one-shot pattern).
    node.state["v"]!.subscribe(() => node.dispose());
    // Publish version 1 → handler fires → disposes the node mid-tick.
    Atomics.store(view, 0, 42);
    Atomics.store(view, 2, 1);
    raf.flush();
    // dispose()'s stopRafLoop ran during the tick; the loop must NOT re-arm itself
    // (a trailing re-arm would poll every frame for the page lifetime, pinning the SAB).
    expect(raf.pending).toBe(0);
  } finally {
    h.cleanup();
    raf.restore();
  }
});

// ── drain scheduler: hidden-tab / no-rAF fallback (issue #26) ────────────────
// rAF throttles to ~0 in a hidden tab while the audio thread keeps emitting
// into the rings (drop-oldest) — an rAF-only drain loses MIDI note-offs (stuck
// notes) exactly when the UI goes away. The scheduler must fall back to a
// timer whenever rAF is unavailable OR the page is hidden, flush immediately
// on visibility transitions, and tear its listener down on dispose.

type FakeDocument = {
  visibilityState: "visible" | "hidden";
  addEventListener: (kind: string, fn: () => void) => void;
  removeEventListener: (kind: string, fn: () => void) => void;
  __listeners: Array<() => void>;
  __fire: () => void;
};

const installFakeDocument = (
  initial: "visible" | "hidden",
): { doc: FakeDocument; restore: () => void } => {
  const listeners: Array<() => void> = [];
  const doc: FakeDocument = {
    visibilityState: initial,
    addEventListener: (kind, fn) => {
      if (kind === "visibilitychange") listeners.push(fn);
    },
    removeEventListener: (kind, fn) => {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    __listeners: listeners,
    __fire: () => {
      // oxlint-disable-next-line unicorn/no-useless-spread -- snapshot against listener removal during dispatch
      for (const fn of [...listeners]) fn();
    },
  };
  const target = globalThis as unknown as { document?: unknown };
  const prev = target.document;
  const had = "document" in target;
  target.document = doc;
  return {
    doc,
    restore: () => {
      if (had) target.document = prev;
      else delete target.document;
    },
  };
};

const publishFixture = {
  publishSlots: [{ name: "v", type: "i32" as const, sharedOffset: 0, counterOffset: 4 }],
};

test("drain scheduler: without requestAnimationFrame, a timer still drives the drain (no-rAF realm)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  const target = globalThis as unknown as { requestAnimationFrame?: (cb: () => void) => number };
  const prevRaf = target.requestAnimationFrame;
  delete target.requestAnimationFrame;
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor(publishFixture)),
      h.fireReady,
    );
    const buf = h.lastNode!.__constructorRecord.options.processorOptions!
      .publishBuffer as SharedArrayBuffer;
    const view = new Int32Array(buf);
    const calls: unknown[] = [];
    // Fake timers AFTER the ready handshake (which needs real timers), BEFORE
    // subscribe (which arms the drain timer).
    vi.useFakeTimers();
    node.state["v"]!.subscribe((value) => calls.push(value));
    Atomics.store(view, 0, 42);
    Atomics.store(view, 2, 1);
    await vi.advanceTimersByTimeAsync(600);
    expect(calls).toEqual([42]);
    node.dispose();
  } finally {
    vi.useRealTimers();
    h.cleanup();
    if (prevRaf !== undefined) target.requestAnimationFrame = prevRaf;
  }
});

test("drain scheduler: a hidden page drains on the timer even though rAF never fires", async () => {
  const fakeDoc = installFakeDocument("hidden");
  const raf = installRafMock(); // present but never flushed = the throttled hidden tab
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor(publishFixture)),
      h.fireReady,
    );
    const buf = h.lastNode!.__constructorRecord.options.processorOptions!
      .publishBuffer as SharedArrayBuffer;
    const view = new Int32Array(buf);
    const calls: unknown[] = [];
    vi.useFakeTimers();
    node.state["v"]!.subscribe((value) => calls.push(value));
    Atomics.store(view, 0, 7);
    Atomics.store(view, 2, 1);
    await vi.advanceTimersByTimeAsync(600);
    expect(calls).toEqual([7]);
    node.dispose();
  } finally {
    vi.useRealTimers();
    h.cleanup();
    raf.restore();
    fakeDoc.restore();
  }
});

test("drain scheduler: visibility transitions flush immediately and swap the backend", async () => {
  const fakeDoc = installFakeDocument("visible");
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor(publishFixture)),
      h.fireReady,
    );
    const buf = h.lastNode!.__constructorRecord.options.processorOptions!
      .publishBuffer as SharedArrayBuffer;
    const view = new Int32Array(buf);
    const calls: unknown[] = [];
    vi.useFakeTimers();
    node.state["v"]!.subscribe((value) => calls.push(value));
    expect(raf.pending).toBeGreaterThan(0); // visible = rAF backend

    // Emissions land, then the tab goes hidden: the transition itself flushes
    // (no rAF tick, no timer advance needed).
    Atomics.store(view, 0, 1);
    Atomics.store(view, 2, 1);
    fakeDoc.doc.visibilityState = "hidden";
    fakeDoc.doc.__fire();
    expect(calls).toEqual([1]);

    // While hidden the timer keeps draining.
    Atomics.store(view, 0, 2);
    Atomics.store(view, 2, 2);
    await vi.advanceTimersByTimeAsync(600);
    expect(calls).toEqual([1, 2]);

    // Back to visible: the transition flushes and re-arms rAF.
    Atomics.store(view, 0, 3);
    Atomics.store(view, 2, 3);
    fakeDoc.doc.visibilityState = "visible";
    fakeDoc.doc.__fire();
    expect(calls).toEqual([1, 2, 3]);
    expect(raf.pending).toBeGreaterThan(0);
    node.dispose();
  } finally {
    vi.useRealTimers();
    h.cleanup();
    raf.restore();
    fakeDoc.restore();
  }
});

test("drain scheduler: dispose removes the visibilitychange listener", async () => {
  const fakeDoc = installFakeDocument("visible");
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor(publishFixture)),
      h.fireReady,
    );
    node.state["v"]!.subscribe(() => {});
    expect(fakeDoc.doc.__listeners.length).toBe(1);
    node.dispose();
    expect(fakeDoc.doc.__listeners.length).toBe(0);
  } finally {
    h.cleanup();
    raf.restore();
    fakeDoc.restore();
  }
});

test("drain scheduler: a failed createNode leaves no visibilitychange listener behind", async () => {
  // The caller of a rejected createNode has no handle to dispose, so a listener
  // registered before the node exists is unreachable — and it retains the whole
  // creation closure. Retrying the connection would stack one per attempt.
  const fakeDoc = installFakeDocument("visible");
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  const RealNode = (globalThis as Record<string, unknown>)["AudioWorkletNode"];
  (globalThis as Record<string, unknown>)["AudioWorkletNode"] = class {
    constructor() {
      throw new Error("AudioWorkletNode construction failed");
    }
  };
  try {
    await expect(createNode(h.context as never, makeMockProcessor(publishFixture))).rejects.toThrow(
      /AudioWorkletNode construction failed/,
    );
    expect(fakeDoc.doc.__listeners.length).toBe(0);
  } finally {
    (globalThis as Record<string, unknown>)["AudioWorkletNode"] = RealNode;
    h.cleanup();
    raf.restore();
    fakeDoc.restore();
  }
});

// ── restore identity gate (issue #28) ────────────────────────────────────────
// schemaHash hashes declarations only, so two logically different processors
// with the same slot schema share it — a lowpass preset restored into a
// distortion landed in its slots and reported ok:true. When both the blob and
// the processor carry an id, a mismatch refuses BEFORE anything reaches the
// worklet; id-less blobs/processors keep the legacy matching.

test("restore refuses a blob whose processor id differs (nothing reaches the worklet)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ id: "distortion" })),
      h.fireReady,
    );
    const posted: unknown[] = [];
    h.lastNode!.port.postMessage = (m: unknown) => posted.push(m);
    const blob = encodeSnapshot("test", null, [], "lowpass"); // schemaHash matches, id does not
    const result = await node.restore(blob);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.step).toBe("identity");
      expect(result.error.message).toContain("processor-mismatch");
      expect(result.error.message).toContain("lowpass");
      expect(result.error.message).toContain("distortion");
    }
    expect(posted).toEqual([]); // the worklet never saw a restore request
  } finally {
    h.cleanup();
  }
});

test("restore proceeds when the blob carries no id (legacy blobs keep working)", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ id: "distortion" })),
      h.fireReady,
    );
    const posted: Array<{ kind?: string }> = [];
    h.lastNode!.port.postMessage = (m: unknown) => posted.push(m as { kind?: string });
    const legacy = encodeSnapshot("test", null, []); // no id
    void node.restore(legacy); // resolves only when the worklet answers; the send is the assertion
    await new Promise((r) => setTimeout(r, 0));
    expect(posted.map((m) => m.kind)).toEqual(["restore-prepare"]);
  } finally {
    h.cleanup();
  }
});

test("node.snapshot() stamps the processor id into the blob", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ id: "my-synth" })),
      h.fireReady,
    );
    const pending = node.snapshot();
    await new Promise((r) => setTimeout(r, 0));
    // Answer the worklet's snapshot request through the port listeners.
    const req = 0; // first request id
    for (const listener of h.lastNode!.port.__listeners) {
      listener({ data: { kind: "snapshot-response", requestId: req, slots: [] } });
    }
    const blob = await pending;
    expect(decodeSnapshot(blob).processorId).toBe("my-synth");
  } finally {
    h.cleanup();
  }
});

for (const [elementType, value] of [
  ["f64", Float64Array.from([1.25, -2.5])],
  ["u8", Uint8Array.from([0, 255])],
  ["i32", Int32Array.from([-1, 2147483647])],
  ["bool", Int32Array.from([0, 1])],
  ["i64", BigInt64Array.from([-1n, 9007199254740993n])],
] as const) {
  for (const sab of [false, true]) {
    test(`typed events deliver owned ${elementType} data on ${sab ? "SAB" : "postMessage"}`, async () => {
      const raf = installRafMock();
      const h = installMockGlobals(new Uint8Array([0, 1, 2]), {
        crossOriginIsolated: sab ? true : "deleted",
      });
      const typedRing = {
        name: "typed",
        wasmRingBase: 0,
        capacity: 16,
        slotSize: 12,
        fields: [
          { name: "atSample", wireType: "i32" as const, offsetInSlot: 0, byteSize: 4 },
          {
            name: "data",
            wireType: "i32" as const,
            payloadElementType: elementType,
            offsetInSlot: 4,
            byteSize: 8,
          },
        ],
        payloadContent: { wasmBase: 256, capacity: value.byteLength * 16 },
      };
      try {
        const node = await startCreate(
          () => createNode(h.context as never, makeMockProcessor({ eventRings: [typedRing] })),
          h.fireReady,
        );
        const received: unknown[] = [];
        node.events.typed!.on((event) => received.push(event));
        const slots = new Uint8Array(12);
        const slot = new DataView(slots.buffer);
        slot.setInt32(0, 7, true);
        slot.setInt32(4, value.byteLength, true);
        const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        if (sab) {
          const options = h.lastNode!.__constructorRecord.options.processorOptions!;
          const ringBuffer = options.eventRingsBuffer as SharedArrayBuffer;
          new Uint8Array(ringBuffer, 12, 12).set(slots);
          new Uint8Array(options.eventContentBuffer as SharedArrayBuffer).set(bytes);
          Atomics.store(new Int32Array(ringBuffer, 0, 3), 0, 1);
          raf.flush();
          new Uint8Array(options.eventContentBuffer as SharedArrayBuffer).fill(0);
        } else {
          const frame = buildEgressFrame(
            [
              {
                ringIndex: 0,
                head: 1,
                overflowCount: 0,
                slotSize: 12,
                slotsBytes: slots,
                contentBytes: bytes,
              },
            ],
            [],
          );
          for (const listener of h.lastNode!.port.__listeners)
            listener({ data: { kind: "egress", buffer: frame } });
          new Uint8Array(frame).fill(0);
        }
        expect(received).toEqual([{ atSample: 7, data: value }]);
      } finally {
        h.cleanup();
        raf.restore();
      }
    });
  }
}

test("fallback port listeners ignore malformed control traffic and keep valid counters and publish values usable", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            ...publishFixture,
            eventRings: [peakEventRing],
            messageRings: [presetMessageRing],
            midiRings: [midiInFixture, midiOutFixture],
          }),
        ),
      h.fireReady,
    );
    const received: unknown[] = [];
    node.state.v!.subscribe((value) => received.push(value));
    const deliver = (data: unknown) => {
      for (const listener of h.lastNode!.port.__listeners) listener({ data });
    };
    const malformed: unknown[] = [
      null,
      undefined,
      7,
      {},
      { kind: "unrelated" },
      { kind: "egress", buffer: 42 },
    ];
    for (const kind of ["publish", "message-overflow", "midi-overflow"]) {
      malformed.push({ kind });
      for (const ringIndex of ["0", -1, 99]) malformed.push({ kind, ringIndex, overflowCount: 4 });
      malformed.push({ kind, ringIndex: 0, overflowCount: "4" });
    }
    malformed.push(
      { kind: "publish", slotIndex: "0", valueBits: 1, version: 1 },
      { kind: "publish", slotIndex: -1, valueBits: 1, version: 1 },
      { kind: "publish", slotIndex: 99, valueBits: 1, version: 1 },
      { kind: "publish", slotIndex: 0, valueBits: "1", version: 1 },
      { kind: "publish", slotIndex: 0, valueBits: 1, version: "1" },
    );
    expect(() => malformed.forEach(deliver)).not.toThrow();
    expect(received).toEqual([]);
    expect(node.events.preset!.diagnostics.overflowCount()).toBe(0);
    expect(node.midi.in!.diagnostics.overflowCount()).toBe(0);
    deliver({ kind: "publish", slotIndex: 0, valueBits: 42, version: 1 });
    deliver({ kind: "message-overflow", ringIndex: 0, overflowCount: 3 });
    deliver({ kind: "midi-overflow", ringIndex: 0, overflowCount: 5 });
    expect(received).toEqual([42]);
    expect(node.events.preset!.diagnostics.overflowCount()).toBe(3);
    expect(node.midi.in!.diagnostics.overflowCount()).toBe(5);
    const bogus = buildEgressFrame(
      [],
      [{ ringIndex: 99, head: 1, overflowCount: 0, slotsBytes: new Uint8Array(8) }],
    );
    expect(() => deliver({ kind: "egress", buffer: bogus })).not.toThrow();
  } finally {
    h.cleanup();
  }
});

test("MIDI scheduling clamps explicit times and the Web MIDI bridge handles empty, short, and sysex packets", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    Object.assign(h.context, { currentTime: 2, sampleRate: 48000 });
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            midiRings: [midiInSysexFixture, midiOutFixture],
          }),
        ),
      h.fireReady,
    );
    const posted: Array<{
      item: { atSample: number; status: number; data1: number; data2: number; sysex?: Uint8Array };
    }> = [];
    h.lastNode!.port.postMessage = (m) => posted.push(m as (typeof posted)[number]);
    for (const time of [1, 2.0005, 3]) {
      node.midi.sin!.send({ type: "noteOn", channel: 0, note: 60, velocity: 100 }, time);
    }
    expect(posted.map((m) => m.item.atSample)).toEqual([0, 24, 127]);
    node.midi.out!.send({ type: "noteOn", channel: 0, note: 60, velocity: 100 });
    expect(posted).toHaveLength(3);
    const input: { onmidimessage: ((event: { data: Uint8Array }) => void) | null } = {
      onmidimessage: null,
    };
    node.midi.sin!.connectFromWebMIDI(input);
    input.onmidimessage!({ data: new Uint8Array(0) });
    input.onmidimessage!({ data: Uint8Array.from([0xf8]) });
    input.onmidimessage!({ data: Uint8Array.from([0x90, 64]) });
    input.onmidimessage!({ data: Uint8Array.from([0xf0, 0x7e, 0xf7]) });
    expect(posted).toHaveLength(6);
    expect(posted[3]!.item).toMatchObject({ status: 0xf8, data1: 0, data2: 0 });
    expect(posted[4]!.item).toMatchObject({ status: 0x90, data1: 64, data2: 0 });
    expect(posted[5]!.item.sysex).toEqual(Uint8Array.from([0xf0, 0x7e, 0xf7]));
  } finally {
    h.cleanup();
  }
});

test("SAB MIDI input records real drop-oldest overflow and preserves wraparound counters", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            midiRings: [{ ...midiInFixture, capacity: 16 }],
          }),
        ),
      h.fireReady,
    );
    const buffer = h.lastNode!.__constructorRecord.options.processorOptions!
      .midiRingsBuffer as SharedArrayBuffer;
    const header = new Int32Array(buffer, 0, 3);
    header.set([-1, -17, 0]);
    node.midi.in!.send({ type: "noteOn", channel: 0, note: 60, velocity: 100 });
    expect(Array.from(header)).toEqual([0, -16, 1]);
    expect(node.midi.in!.diagnostics.overflowCount()).toBe(1);
  } finally {
    h.cleanup();
  }
});

test("SAB out-ring cursors cross both signed and unsigned wrap without duplicate delivery", async () => {
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ eventRings: [peakEventRing] })),
      h.fireReady,
    );
    const buffer = h.lastNode!.__constructorRecord.options.processorOptions!
      .eventRingsBuffer as SharedArrayBuffer;
    const header = new Int32Array(buffer, 0, 3);
    const slots = new DataView(buffer, 12);
    const received: number[] = [];
    node.events.peak!.on((value) => received.push((value as unknown as { level: number }).level));
    for (const [head, tail, value] of [
      [0x7ffffffe, 0x7ffffffd, 1],
      [0x80000001, 0x7ffffffe, 2],
      [0xfffffffe, 0xfffffffd, 3],
      [1, 0xfffffffe, 4],
    ]) {
      for (let i = 0; i < 16; i++) {
        slots.setInt32(i * 8, 0, true);
        slots.setFloat32(i * 8 + 4, value!, true);
      }
      header.set([head! | 0, tail! | 0, 0]);
      raf.flush();
      expect(header[1]).toBe(head! | 0);
    }
    expect(received).toEqual([1, 2, 2, 2, 3, 4, 4, 4]);
    raf.flush();
    expect(received).toHaveLength(8);
  } finally {
    h.cleanup();
    raf.restore();
  }
});

test("snapshot replies tolerate missing lists and ignore duplicate or unrelated request ids", async () => {
  (globalThis as { __UNWORKLET_DEVTOOLS__?: boolean }).__UNWORKLET_DEVTOOLS__ = true;
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const posted: unknown[] = [];
    h.lastNode!.port.postMessage = (message) => posted.push(message);
    const deliver = (data: unknown) => {
      for (const listener of h.lastNode!.port.__listeners) listener({ data });
    };
    for (const kind of ["snapshot-response", "restore-done", "dev-dump-response"])
      deliver({ kind, requestId: 12345 });
    const snapshot = node.snapshot();
    const request = findPosted(posted, "snapshot-request")!;
    deliver({ kind: "snapshot-response", requestId: request.requestId, slots: null });
    deliver({ kind: "snapshot-response", requestId: request.requestId, slots: [] });
    expect(decodeSnapshot(await snapshot).slots).toEqual([]);
    const restore = node.restore(encodeSnapshot("test", null, []));
    replyRestore(h.lastNode!, posted, "restore-prepare");
    replyRestore(h.lastNode!, posted, "restore-barrier");
    const restoreRequest = findPosted(posted, "restore")!;
    deliver({
      kind: "restore-done",
      requestId: restoreRequest.requestId,
      applied: 42,
      skipped: null,
      missing: false,
    });
    expect(await restore).toMatchObject({ ok: true, applied: [], skipped: [], missing: [] });
    const dump = getDevNodes()
      .find((handle) => handle.node === node)!
      .devDump();
    const dumpRequest = findPosted(posted, "dev-dump-request")!;
    deliver({
      kind: "dev-dump-response",
      requestId: dumpRequest.requestId,
      slots: false,
      scrubbedSamples: 7,
    });
    expect(await dump).toEqual({ slots: [], scrubbedSamples: 7 });
  } finally {
    delete (globalThis as { __UNWORKLET_DEVTOOLS__?: boolean }).__UNWORKLET_DEVTOOLS__;
    h.cleanup();
  }
});

test("mixed subscriptions keep one drain alive and silent event rings still acknowledge their batches", async () => {
  const raf = installRafMock();
  const doc = installFakeDocument("visible");
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            ...publishFixture,
            eventRings: [peakEventRing],
            midiRings: [midiOutFixture],
          }),
        ),
      h.fireReady,
    );
    doc.doc.__fire();
    const offState = node.state.v!.subscribe(() => {});
    const offEvent = node.events.peak!.on(() => {});
    const offMidi = node.midi.out!.onEvent("noteOn", () => {});
    const offMidiSecond = node.midi.out!.onEvent("noteOn", () => {});
    offState();
    offEvent();
    offMidi();
    expect(raf.pending).toBe(1);
    const options = h.lastNode!.__constructorRecord.options.processorOptions!;
    const eventHeader = new Int32Array(options.eventRingsBuffer as SharedArrayBuffer, 0, 3);
    eventHeader[0] = 1;
    const publish = new Int32Array(options.publishBuffer as SharedArrayBuffer);
    publish.set([42, 0, 1]);
    raf.flush();
    expect(eventHeader[1]).toBe(1);
    offMidiSecond();
    expect(raf.pending).toBe(0);
  } finally {
    h.cleanup();
    doc.restore();
    raf.restore();
  }
});

test("one event name can receive a worklet event and send a main-thread message", async () => {
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({
            eventRings: [peakEventRing],
            messageRings: [{ ...presetMessageRing, name: "peak" }],
          }),
        ),
      h.fireReady,
    );
    const received: unknown[] = [];
    node.events.peak!.on((value) => received.push(value));
    node.events.peak!.emit({ slot: 7 });
    const options = h.lastNode!.__constructorRecord.options.processorOptions!;
    expect(new Int32Array(options.messageRingsBuffer as SharedArrayBuffer, 12, 1)[0]).toBe(7);
    const ring = options.eventRingsBuffer as SharedArrayBuffer;
    new DataView(ring).setFloat32(16, 0.5, true);
    new Int32Array(ring, 0, 3)[0] = 1;
    raf.flush();
    expect(received).toEqual([{ atSample: 0, level: 0.5 }]);
  } finally {
    h.cleanup();
    raf.restore();
  }
});

test("MIDI scheduling uses the declared fallback clock in a host without numeric timing fields", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    Object.assign(h.context, { currentTime: "unavailable", sampleRate: 0 });
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ midiRings: [midiInFixture] })),
      h.fireReady,
    );
    const posted: unknown[] = [];
    h.lastNode!.port.postMessage = (message) => posted.push(message);
    node.midi.in!.send({ type: "noteOn", channel: 0, note: 60, velocity: 100 }, 0.001);
    expect(posted).toEqual([
      { kind: "midi", ringIndex: 0, item: { status: 0x90, data1: 60, data2: 100, atSample: 48 } },
    ]);
  } finally {
    h.cleanup();
  }
});

test("MIDI output ignores unsubscribed types and retired subscriptions while recycling frames", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]), { crossOriginIsolated: "deleted" });
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ midiRings: [midiOutFixture] })),
      h.fireReady,
    );
    const notes: MidiEvent[] = [];
    const emit = (status: number) => {
      const bytes = Uint8Array.from([status, 60, 100, 0, 0, 0, 0, 0]);
      const buffer = buildEgressFrame(
        [],
        [{ ringIndex: 0, head: 1, overflowCount: 0, slotsBytes: bytes }],
      );
      for (const listener of h.lastNode!.port.__listeners)
        listener({ data: { kind: "egress", buffer } });
    };
    emit(0x90);
    const off = node.midi.out!.onEvent("noteOn", (value) => notes.push(value));
    emit(0xb0);
    emit(0x90);
    off();
    emit(0x90);
    expect(notes).toEqual([{ type: "noteOn", channel: 0, note: 60, velocity: 100 }]);
  } finally {
    h.cleanup();
  }
});

test("a subscription and visibility event inside a callback leave exactly one drain scheduled", async () => {
  const raf = installRafMock();
  const doc = installFakeDocument("visible");
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () =>
        createNode(
          h.context as never,
          makeMockProcessor({ ...publishFixture, eventRings: [peakEventRing] }),
        ),
      h.fireReady,
    );
    node.state.v!.subscribe(() => {
      node.events.peak!.on(() => {});
      doc.doc.__fire();
    });
    const publish = new Int32Array(
      h.lastNode!.__constructorRecord.options.processorOptions!.publishBuffer as SharedArrayBuffer,
    );
    publish.set([1, 0, 1]);
    raf.flush();
    expect(raf.pending).toBe(1);
    const queued = doc.doc.__listeners[0]!;
    node.dispose();
    queued();
    expect(raf.pending).toBe(0);
  } finally {
    h.cleanup();
    doc.restore();
    raf.restore();
  }
});

test("visibility-triggered delivery does not restart after the last subscriber leaves", async () => {
  const raf = installRafMock();
  const doc = installFakeDocument("visible");
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor(publishFixture)),
      h.fireReady,
    );
    const off = node.state.v!.subscribe(() => off());
    new Int32Array(
      h.lastNode!.__constructorRecord.options.processorOptions!.publishBuffer as SharedArrayBuffer,
    ).set([1, 0, 1]);
    doc.doc.__fire();
    expect(raf.pending).toBe(0);
  } finally {
    h.cleanup();
    doc.restore();
    raf.restore();
  }
});

for (const applied of [false, true]) {
  test(`restore respects the worklet's param report when its AudioParam is absent (applied=${applied})`, async () => {
    const h = installMockGlobals(new Uint8Array([0, 1, 2]));
    try {
      const node = await startCreate(
        () => createNode(h.context as never, makeMockProcessor({ params: [{ name: "freq" }] })),
        h.fireReady,
      );
      h.lastNode!.parameters.get = () => undefined;
      h.lastNode!.port.postMessage = (message) => {
        const request = message as { kind: string; requestId: number };
        if (!["restore", "restore-prepare", "restore-barrier"].includes(request.kind)) return;
        for (const listener of h.lastNode!.port.__listeners)
          listener({
            data: {
              kind:
                request.kind === "restore-prepare" ? "restore-prepared" : `${request.kind}-done`,
              requestId: request.requestId,
              applied: applied ? ["freq"] : [],
              skipped: applied ? [] : ["freq"],
              missing: [],
            },
          });
      };
      const result = await node.restore(
        encodeSnapshot("test", null, [
          { name: "freq", kind: "param", type: "f32", data: encodeScalar("f32", 440) },
        ]),
      );
      expect(result).toMatchObject({
        ok: true,
        applied: applied ? ["freq"] : [],
        skipped: applied ? [] : ["freq"],
      });
    } finally {
      h.cleanup();
    }
  });
}

test("restore converts a non-Error transport rejection into a structured failure", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    h.lastNode!.port.postMessage = () => {
      throw "detached transport";
    };
    expect(await node.restore(encodeSnapshot("test", null, []))).toMatchObject({
      ok: false,
      error: { message: "restore did not complete" },
    });
  } finally {
    h.cleanup();
  }
});

test("SAB event serialization isolates a reentrant getter from its outer payload", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const ring = {
      ...presetMessageRing,
      slotSize: 8,
      fields: [
        { name: "a", offsetInSlot: 0, wireType: "f32" as const, byteSize: 4 },
        { name: "b", offsetInSlot: 4, wireType: "f32" as const, byteSize: 4 },
      ],
    };
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ messageRings: [ring] })),
      h.fireReady,
    );
    const options = h.lastNode!.__constructorRecord.options.processorOptions!;
    const access = new Int32Array(options.ingressAccessBuffer as SharedArrayBuffer);
    node.events.preset.emit({
      a: 10,
      get b() {
        expect(access[0]).toBe(0);
        node.events.preset.emit({ a: 2, b: 3 });
        return 20;
      },
    });
    const shared = options.messageRingsBuffer as SharedArrayBuffer;
    expect(new Int32Array(shared, 0, 3)[0]).toBe(2);
    expect(Array.from(new Float32Array(shared, 12, 4))).toEqual([2, 3, 10, 20]);
    node.dispose();
  } finally {
    h.cleanup();
  }
});

test("dispose sends a single shutdown message before closing the port", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const operations: unknown[] = [];
    h.lastNode!.port.postMessage = (m) => operations.push(m);
    h.lastNode!.port.close = () => operations.push("close");
    node.dispose();
    node.dispose();
    expect(operations).toEqual([{ kind: "shutdown" }, "close"]);
  } finally {
    h.cleanup();
  }
});

for (const [inputs, outputs, nativeOutputs, channels] of [
  [[], [], 1, [1]],
  [[{ name: "in", channels: 1 }], [], 0, undefined],
  [[], [{ name: "out", channels: 2 }], 1, [2]],
] as const) {
  test(`native audio layout for ${inputs.length} declared inputs and ${outputs.length} outputs`, async () => {
    const h = installMockGlobals(new Uint8Array([0, 1, 2]));
    try {
      const node = await startCreate(
        () =>
          createNode(
            h.context as never,
            makeMockProcessor({ inputs: [...inputs], outputs: [...outputs] }),
          ),
        h.fireReady,
      );
      expect(h.constructed[0]!.options).toMatchObject({
        numberOfInputs: inputs.length,
        numberOfOutputs: nativeOutputs,
      });
      expect(h.constructed[0]!.options.outputChannelCount).toEqual(channels);
      expect(Object.keys(node.inputs)).toEqual(inputs.map((port) => port.name));
      expect(Object.keys(node.outputs)).toEqual(outputs.map((port) => port.name));
      node.dispose();
    } finally {
      h.cleanup();
    }
  });
}

for (const contextState of ["suspended", "running"] as const) {
  for (const method of ["snapshot", "devDump"] as const) {
    test(`${method} uses ${contextState === "suspended" ? "current" : "rendered"} params when ${contextState}`, async () => {
      vi.stubGlobal("__UNWORKLET_DEVTOOLS__", true);
      const h = installMockGlobals(new Uint8Array([0, 1, 2]));
      Object.assign(h.context, { state: contextState });
      try {
        const node = await startCreate(
          () => createNode(h.context as never, makeMockProcessor({ params: [{ name: "freq" }] })),
          h.fireReady,
        );
        node.params.freq!.value = 440;
        const posted: unknown[] = [];
        h.lastNode!.port.postMessage = (m) => posted.push(m);
        const pending =
          method === "snapshot"
            ? node.snapshot()
            : getDevNodes()
                .find((n) => n.node === node)!
                .devDump();
        const request = posted[0] as { requestId: number };
        for (const listener of h.lastNode!.port.__listeners)
          listener({
            data: {
              kind: method === "snapshot" ? "snapshot-response" : "dev-dump-response",
              requestId: request.requestId,
              slots: [
                { name: "freq", kind: "param", type: "f32", data: encodeScalar("f32", 220) },
                { name: "missing", kind: "param", type: "f32", data: encodeScalar("f32", 12) },
                { name: "value", kind: "state", type: "f32", data: encodeScalar("f32", 7) },
              ],
            },
          });
        const result = await pending;
        const slots = result instanceof Uint8Array ? decodeSnapshot(result).slots : result.slots;
        expect(slots.map((s) => s.data)).toEqual([
          encodeScalar("f32", contextState === "suspended" ? 440 : 220),
          encodeScalar("f32", 12),
          encodeScalar("f32", 7),
        ]);
        node.dispose();
      } finally {
        h.cleanup();
        vi.unstubAllGlobals();
      }
    });
  }
}

for (const contextState of ["suspended", "running"] as const) {
  for (const method of ["snapshot", "devDump"] as const) {
    test(`${method} retains its ${contextState} capture source across a pending context transition`, async () => {
      vi.stubGlobal("__UNWORKLET_DEVTOOLS__", true);
      const h = installMockGlobals(new Uint8Array([0, 1, 2]));
      Object.assign(h.context, { state: contextState });
      try {
        const node = await startCreate(
          () => createNode(h.context as never, makeMockProcessor({ params: [{ name: "freq" }] })),
          h.fireReady,
        );
        node.params.freq!.value = 440;
        const posted: unknown[] = [];
        h.lastNode!.port.postMessage = (m) => posted.push(m);
        const pending =
          method === "snapshot"
            ? node.snapshot()
            : getDevNodes()
                .find((n) => n.node === node)!
                .devDump();
        Object.assign(h.context, { state: contextState === "suspended" ? "running" : "suspended" });
        node.params.freq!.value = 880;
        const request = posted[0] as { requestId: number };
        for (const listener of h.lastNode!.port.__listeners)
          listener({
            data: {
              kind: method === "snapshot" ? "snapshot-response" : "dev-dump-response",
              requestId: request.requestId,
              slots: [{ name: "freq", kind: "param", type: "f32", data: encodeScalar("f32", 220) }],
            },
          });
        const result = await pending;
        const slots = result instanceof Uint8Array ? decodeSnapshot(result).slots : result.slots;
        expect(slots[0]!.data).toEqual(
          encodeScalar("f32", contextState === "suspended" ? 440 : 220),
        );
        node.dispose();
      } finally {
        h.cleanup();
        vi.unstubAllGlobals();
      }
    });
  }
}

const restoreReport = { applied: ["freq"], skipped: [], missing: [] };
const replyRestore = (
  mock: MockAudioWorkletNode,
  posted: unknown[],
  requestKind: string,
  report = restoreReport,
): void => {
  const request = posted.findLast((m) => (m as { kind: string }).kind === requestKind) as
    | { requestId: number }
    | undefined;
  expect(request).toBeDefined();
  const kind = requestKind === "restore-prepare" ? "restore-prepared" : `${requestKind}-done`;
  for (const listener of mock.port.__listeners)
    listener({ data: { kind, requestId: request!.requestId, ...report } });
};

test("restore validates with the worklet, fences native params, then commits persistent slots", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ params: [{ name: "freq" }] })),
      h.fireReady,
    );
    const posted: unknown[] = [];
    h.lastNode!.port.postMessage = (m) => posted.push(m);
    const before = node.params.freq!.value;
    const restoring = node.restore(
      encodeSnapshot("test", null, [
        { name: "freq", kind: "param", type: "f32", data: encodeScalar("f32", 440) },
      ]),
    );
    expect(posted.map((m) => (m as { kind: string }).kind)).toEqual(["restore-prepare"]);
    expect(node.params.freq!.value).toBe(before);
    replyRestore(h.lastNode!, posted, "restore-prepare");
    expect(node.params.freq!.value).toBe(440);
    expect(findPosted(posted, "restore")).toBeUndefined();
    replyRestore(h.lastNode!, posted, "restore-barrier");
    expect(findPosted(posted, "restore")).toBeDefined();
    replyRestore(h.lastNode!, posted, "restore");
    expect(await restoring).toMatchObject({ ok: true, restored: 1 });
  } finally {
    h.cleanup();
  }
});

for (const phase of ["prepare", "barrier", "commit"] as const) {
  for (const failure of ["dispose", "processorerror"] as const) {
    test(`restore ${failure} at ${phase} settles active and queued requests without another commit`, async () => {
      const h = installMockGlobals(new Uint8Array([0, 1, 2]));
      try {
        const node = await startCreate(
          () => createNode(h.context as never, makeMockProcessor({ params: [{ name: "freq" }] })),
          h.fireReady,
        );
        const posted: unknown[] = [];
        h.lastNode!.port.postMessage = (m) => posted.push(m);
        const blob = encodeSnapshot("test", null, [
          { name: "freq", kind: "param", type: "f32", data: encodeScalar("f32", 440) },
        ]);
        const first = node.restore(blob);
        const second = node.restore(blob);
        if (phase !== "prepare") replyRestore(h.lastNode!, posted, "restore-prepare");
        if (phase === "commit") replyRestore(h.lastNode!, posted, "restore-barrier");
        if (failure === "dispose") node.dispose();
        else h.fireProcessorError("boom");
        const messagesAtFailure = posted.length;
        for (const requestKind of ["restore-prepare", "restore-barrier", "restore"]) {
          if (findPosted(posted, requestKind)) replyRestore(h.lastNode!, posted, requestKind);
        }
        expect(await first).toMatchObject({ ok: false });
        expect(await second).toMatchObject({ ok: false });
        expect(posted).toHaveLength(messagesAtFailure);
      } finally {
        h.cleanup();
      }
    });
  }
}

test("overlapping restores commit in invocation order without mixing their parameter settings", async () => {
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ params: [{ name: "freq" }] })),
      h.fireReady,
    );
    const posted: unknown[] = [];
    h.lastNode!.port.postMessage = (m) => posted.push(m);
    const blob = (value: number) =>
      encodeSnapshot("test", null, [
        { name: "freq", kind: "param", type: "f32", data: encodeScalar("f32", value) },
      ]);
    const first = node.restore(blob(440));
    const second = node.restore(blob(880));
    expect(posted).toHaveLength(1);
    replyRestore(h.lastNode!, posted, "restore-prepare");
    replyRestore(h.lastNode!, posted, "restore-barrier");
    expect(node.params.freq!.value).toBe(440);
    replyRestore(h.lastNode!, posted, "restore");
    expect(await first).toMatchObject({ ok: true });
    expect(posted.filter((m) => (m as { kind: string }).kind === "restore-prepare")).toHaveLength(
      2,
    );
    replyRestore(h.lastNode!, posted, "restore-prepare");
    replyRestore(h.lastNode!, posted, "restore-barrier");
    expect(node.params.freq!.value).toBe(880);
    replyRestore(h.lastNode!, posted, "restore");
    expect(await second).toMatchObject({ ok: true });
  } finally {
    h.cleanup();
  }
});

for (const capture of ["snapshot", "devDump"] as const) {
  test(`${capture} between restores captures the first committed state before the second restore`, async () => {
    (globalThis as { __UNWORKLET_DEVTOOLS__?: boolean }).__UNWORKLET_DEVTOOLS__ = true;
    const h = installMockGlobals(new Uint8Array([0, 1, 2]));
    try {
      const node = await startCreate(
        () => createNode(h.context as never, makeMockProcessor({ params: [{ name: "freq" }] })),
        h.fireReady,
      );
      const posted: unknown[] = [];
      h.lastNode!.port.postMessage = (m) => posted.push(m);
      Object.assign(h.context, { state: "suspended" });
      const initial = node.params.freq!.value;
      const blob = encodeSnapshot("test", null, [
        { name: "freq", kind: "param", type: "f32", data: encodeScalar("f32", 440) },
      ]);
      const first = node.restore(blob);
      const captured =
        capture === "snapshot"
          ? node.snapshot()
          : getDevNodes()
              .find((handle) => handle.node === node)!
              .devDump();
      Object.assign(h.context, { state: "running" });
      const second = node.restore(blob);
      const kind = capture === "snapshot" ? "snapshot-request" : "dev-dump-request";
      expect(findPosted(posted, kind)).toBeUndefined();
      replyRestore(h.lastNode!, posted, "restore-prepare");
      replyRestore(h.lastNode!, posted, "restore-barrier");
      replyRestore(h.lastNode!, posted, "restore");
      expect(await first).toMatchObject({ ok: true });
      expect(posted.map((m) => (m as { kind: string }).kind)).toEqual([
        "restore-prepare",
        "restore-barrier",
        "restore",
        kind,
        "restore-prepare",
      ]);
      const request = findPosted(posted, kind)!;
      for (const listener of h.lastNode!.port.__listeners)
        listener({
          data: {
            kind: capture === "snapshot" ? "snapshot-response" : "dev-dump-response",
            requestId: request.requestId,
            slots: [{ name: "freq", kind: "param", type: "f32", data: encodeScalar("f32", 440) }],
          },
        });
      const result = await captured;
      const slots = result instanceof Uint8Array ? decodeSnapshot(result).slots : result.slots;
      expect(slots[0]!.data).toEqual(encodeScalar("f32", initial));
      replyRestore(h.lastNode!, posted, "restore-prepare");
      replyRestore(h.lastNode!, posted, "restore-barrier");
      replyRestore(h.lastNode!, posted, "restore");
      expect(await second).toMatchObject({ ok: true });
    } finally {
      delete (globalThis as { __UNWORKLET_DEVTOOLS__?: boolean }).__UNWORKLET_DEVTOOLS__;
      h.cleanup();
    }
  });
}

for (const failure of [
  "setter",
  "restore-barrier",
  "restore",
  "queued-prepare",
  "capture",
] as const) {
  test(`restore ${failure} failure settles captures and permits the next queued request`, async () => {
    (globalThis as { __UNWORKLET_DEVTOOLS__?: boolean }).__UNWORKLET_DEVTOOLS__ = true;
    const h = installMockGlobals(new Uint8Array([0, 1, 2]));
    try {
      const node = await startCreate(
        () => createNode(h.context as never, makeMockProcessor({ params: [{ name: "freq" }] })),
        h.fireReady,
      );
      const posted: unknown[] = [];
      let failed = false;
      h.lastNode!.port.postMessage = (m) => {
        const message = m as { kind: string };
        const shouldFail =
          message.kind === failure ||
          (failure === "queued-prepare" &&
            message.kind === "restore-prepare" &&
            posted.length > 0) ||
          (failure === "capture" && message.kind === "snapshot-request");
        if (shouldFail && !failed) {
          failed = true;
          throw new Error("send failed");
        }
        posted.push(m);
      };
      if (failure === "setter") {
        Object.defineProperty(node.params.freq!, "value", {
          configurable: true,
          get: () => 0,
          set: () => {
            if (!failed) {
              failed = true;
              throw new Error("setter failed");
            }
          },
        });
      }
      const blob = encodeSnapshot("test", null, [
        { name: "freq", kind: "param", type: "f32", data: encodeScalar("f32", 440) },
      ]);
      const first = node.restore(blob);
      const second = failure === "queued-prepare" ? node.restore(blob) : undefined;
      const snapshot = node.snapshot().then(
        () => "ok",
        () => "failed",
      );
      const dump = getDevNodes()
        .find((handle) => handle.node === node)!
        .devDump();
      const last = node.restore(blob);
      replyRestore(h.lastNode!, posted, "restore-prepare");
      if (failure !== "setter" && failure !== "restore-barrier")
        replyRestore(h.lastNode!, posted, "restore-barrier");
      if (failure === "queued-prepare" || failure === "capture")
        replyRestore(h.lastNode!, posted, "restore");
      expect((await first).ok).toBe(failure === "queued-prepare" || failure === "capture");
      if (second) expect((await second).ok).toBe(false);
      for (const kind of ["snapshot-request", "dev-dump-request"]) {
        const request = findPosted(posted, kind);
        if (request)
          for (const listener of h.lastNode!.port.__listeners)
            listener({
              data: {
                kind: kind === "snapshot-request" ? "snapshot-response" : "dev-dump-response",
                requestId: request.requestId,
                slots: [],
              },
            });
      }
      expect(await snapshot).toBe(failure === "capture" ? "failed" : "ok");
      expect(await dump).toMatchObject({ slots: [] });
      replyRestore(h.lastNode!, posted, "restore-prepare");
      replyRestore(h.lastNode!, posted, "restore-barrier");
      replyRestore(h.lastNode!, posted, "restore");
      expect((await last).ok).toBe(true);
    } finally {
      delete (globalThis as { __UNWORKLET_DEVTOOLS__?: boolean }).__UNWORKLET_DEVTOOLS__;
      h.cleanup();
    }
  });
}

test("dispose rejects captures deferred behind a restore and ignores its late replies", async () => {
  (globalThis as { __UNWORKLET_DEVTOOLS__?: boolean }).__UNWORKLET_DEVTOOLS__ = true;
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor()),
      h.fireReady,
    );
    const posted: unknown[] = [];
    h.lastNode!.port.postMessage = (m) => posted.push(m);
    const restoring = node.restore(encodeSnapshot("test", null, []));
    const snapshot = node.snapshot().then(
      () => "ok",
      () => "disposed",
    );
    const dump = getDevNodes()
      .find((handle) => handle.node === node)!
      .devDump()
      .then(
        () => "ok",
        () => "disposed",
      );
    node.dispose();
    replyRestore(h.lastNode!, posted, "restore-prepare");
    expect((await restoring).ok).toBe(false);
    expect(await snapshot).toBe("disposed");
    expect(await dump).toBe("disposed");
    expect(posted.map((m) => (m as { kind: string }).kind)).toEqual([
      "restore-prepare",
      "shutdown",
    ]);
  } finally {
    delete (globalThis as { __UNWORKLET_DEVTOOLS__?: boolean }).__UNWORKLET_DEVTOOLS__;
    h.cleanup();
  }
});

for (const shutdownThrows of [false, true]) {
  for (const failure of ["init-error", "processorerror"] as const) {
    test(`failed ready handshake retries clean up (${failure}, send throws: ${shutdownThrows})`, async () => {
      const h = installMockGlobals(new Uint8Array([0, 1, 2]));
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          const pending = createNode(h.context as never, makeMockProcessor());
          await new Promise((resolve) => setTimeout(resolve, 0));
          const operations: unknown[] = [];
          h.lastNode!.port.postMessage = (message) => {
            operations.push(message);
            if (shutdownThrows) throw new Error("secondary shutdown failure");
          };
          h.lastNode!.disconnect = () => operations.push("disconnect");
          h.lastNode!.port.close = () => operations.push("close");
          if (failure === "init-error") h.fireInitError("original initialization failure");
          else h.fireProcessorError("original initialization failure");
          await expect(pending).rejects.toThrow("original initialization failure");
          expect(operations).toEqual([{ kind: "shutdown" }, "disconnect", "close"]);
          for (const node of h.nodes) {
            expect(node.port.__listeners).toHaveLength(0);
            expect(node.__processorErrorListeners).toHaveLength(0);
          }
        }
      } finally {
        h.cleanup();
      }
    });
  }
}

for (const surface of ["event", "midi", "state-only", "midi-in-only"] as const) {
  test(`stopped-context publication retries follow drain lifecycle (${surface})`, async () => {
    const raf = installRafMock();
    const h = installMockGlobals(new Uint8Array([0, 1, 2]));
    try {
      Object.assign(h.context, { state: "running" });
      const node = await startCreate(
        () =>
          createNode(
            h.context as never,
            makeMockProcessor({
              ...publishFixture,
              eventRings: surface === "event" ? [peakEventRing] : [],
              midiRings:
                surface === "midi"
                  ? [midiInFixture, midiOutFixture]
                  : surface === "midi-in-only"
                    ? [midiInFixture]
                    : [],
            }),
          ),
        h.fireReady,
      );
      const sent: unknown[] = [];
      h.lastNode!.port.postMessage = (message) => sent.push(message);
      const off = node.state.v!.subscribe(() => {});
      raf.flush();
      expect(sent).toEqual([]);
      const hasOutput = surface === "event" || surface === "midi";
      Object.assign(h.context, { state: "suspended" });
      raf.flush();
      expect(sent).toEqual(hasOutput ? [{ kind: "egress-flush" }] : []);
      sent.length = 0;
      for (const listener of h.lastNode!.port.__listeners)
        listener({ data: { kind: "egress-flushed" } });
      Object.assign(h.context, { state: "closed" });
      raf.flush();
      expect(sent).toEqual(hasOutput ? [{ kind: "egress-flush" }] : []);
      sent.length = 0;
      for (const listener of h.lastNode!.port.__listeners)
        listener({ data: { kind: "egress-flushed" } });
      Object.assign(h.context, { state: "interrupted" });
      raf.flush();
      expect(sent).toEqual(hasOutput ? [{ kind: "egress-flush" }] : []);
      sent.length = 0;
      off();
      raf.flush();
      expect(sent).toEqual([]);
      node.state.v!.subscribe(() => node.dispose());
      const publish = new Int32Array(
        h.lastNode!.__constructorRecord.options.processorOptions!
          .publishBuffer as SharedArrayBuffer,
      );
      publish.set([42, 0, 1]);
      raf.flush();
      expect(sent).toEqual([{ kind: "shutdown" }]);
      expect(raf.pending).toBe(0);
    } finally {
      h.cleanup();
      raf.restore();
    }
  });
}

test("stopped-context retry keeps only one control request in flight", async () => {
  const raf = installRafMock();
  const h = installMockGlobals(new Uint8Array([0, 1, 2]));
  try {
    Object.assign(h.context, { state: "closed" });
    const node = await startCreate(
      () => createNode(h.context as never, makeMockProcessor({ eventRings: [peakEventRing] })),
      h.fireReady,
    );
    const sent: unknown[] = [];
    h.lastNode!.port.postMessage = (message) => sent.push(message);
    node.events.peak!.on(() => {});
    raf.flush();
    raf.flush();
    expect(sent).toEqual([{ kind: "egress-flush" }]);
    for (const listener of h.lastNode!.port.__listeners)
      listener({ data: { kind: "egress-flushed" } });
    raf.flush();
    expect(sent).toEqual([{ kind: "egress-flush" }, { kind: "egress-flush" }]);
    node.dispose();
  } finally {
    h.cleanup();
    raf.restore();
  }
});

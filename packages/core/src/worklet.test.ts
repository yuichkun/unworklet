/**
 * Behavioral tests for `makeWorkletNamespace(graph)` — the per-processor
 * function namespace that backs `CompiledProcessor.worklet` (= `01-dsl.md` §11,
 * `04-worklet-runtime.md` §2, Q80).
 *
 * In the worklet, the namespace 3 entry points (`initialize` / `process` /
 * `parameterDescriptors`) are wired into a `class extends AudioWorkletProcessor`
 * (either the unplugin-emitted template auto-register path, or a
 * user-authored escape-hatch class). Tests stand in for the host by passing a
 * minimal `self` object with a `port.postMessage` collector + the same
 * `inputs` / `outputs` / `parameters` shape that AudioWorkletProcessor.process
 * receives.
 */

import "./dsl/primitives.ts"; // method form (= `.mul`) registration side-effect

import { expect, test, vi } from "vite-plus/test";

import { compile } from "./compile/index.ts";
import { CAPACITY_16, DEFAULT_RENDER_QUANTUM_SIZE } from "./dsl/constants.ts";
import { egressPoolBufferBytes } from "./egressFrame.ts";
import { f32, i32 } from "./dsl/constructors.ts";
import { audioInput, audioOutput, event, param } from "./dsl/declarations.ts";
import { forSample } from "./dsl/loop.ts";
import { defineProcessor } from "./processor.ts";
import { extractWorkletMeta, makeWorkletNamespaceFromMeta } from "./worklet.ts";

type CollectedMessage = unknown;

type PortListener = (event: MessageEvent) => void;

type MockSelf = {
  port: {
    postMessage: (m: CollectedMessage, transfer?: unknown[]) => void;
    addEventListener: (kind: string, fn: PortListener) => void;
    start: () => void;
    __listeners: PortListener[];
    __startCalled: boolean;
  };
  messages: CollectedMessage[];
  /**
   * The message objects and transfer lists exactly as `postMessage` received
   * them. `messages` holds snapshots instead (the transport structured-clones,
   * so a sender is free to reuse one envelope object), and reuse is precisely
   * what the allocation guard asserts — so identity has to be kept somewhere.
   */
  sent: Array<{ message: CollectedMessage; transfer: unknown[] | undefined }>;
};

const makeMockSelf = (): MockSelf => {
  const messages: CollectedMessage[] = [];
  const sent: MockSelf["sent"] = [];
  const listeners: PortListener[] = [];
  const self: MockSelf = {
    port: {
      postMessage: (m: CollectedMessage, transfer?: unknown[]) => {
        sent.push({ message: m, transfer });
        // Snapshot at send time = the structured-clone boundary of the real
        // port: a later mutation of the sender's envelope cannot rewrite an
        // already-delivered message.
        messages.push(typeof m === "object" && m !== null && !ArrayBuffer.isView(m) ? { ...m } : m);
      },
      addEventListener: (kind: string, fn: PortListener) => {
        if (kind === "message") listeners.push(fn);
      },
      start: () => {
        self.port.__startCalled = true;
      },
      __listeners: listeners,
      __startCalled: false,
    },
    messages,
    sent,
  };
  return self;
};

// Helper to fire a port.message event into all registered listeners (= simulates
// `port.postMessage(...)` from main into the worklet's listener path).
const firePortMessage = (self: MockSelf, data: unknown): void => {
  for (const listener of self.port.__listeners) {
    listener({ data } as MessageEvent);
  }
};

const stereoGain = defineProcessor(() => {
  const input = audioInput({ channels: 2, name: "main" });
  const out = audioOutput({ channels: 2, name: "main" });
  const gain = param.f32({ default: 1, min: 0, max: 4, automationRate: "a-rate" }).named("gain");
  return {
    process: () => {
      forSample((i) => {
        out.left.at(i).write(input.left.at(i).mul(gain.at(i)));
        out.right.at(i).write(input.right.at(i).mul(gain.at(i)));
      });
    },
  };
});

const monoGain = defineProcessor(() => {
  const input = audioInput({ channels: 1, name: "main" });
  const out = audioOutput({ channels: 1, name: "main" });
  const gain = param.f32({ default: 0.5, min: 0, max: 4, automationRate: "k-rate" }).named("gain");
  return {
    process: () => {
      forSample((i) => {
        out
          .ch(0)
          .at(i)
          .write(input.ch(0).at(i).mul(gain.at(i)));
      });
    },
  };
});

const ioOnly = defineProcessor(() => {
  const input = audioInput({ channels: 1, name: "main" });
  const out = audioOutput({ channels: 1, name: "main" });
  return {
    process: () => {
      forSample((i) => {
        out.ch(0).at(i).write(input.ch(0).at(i));
      });
    },
  };
});

test("`parameterDescriptors` reflects declared params (= name / default / min / max / automationRate)", () => {
  expect(stereoGain.worklet.parameterDescriptors).toEqual([
    {
      name: "gain",
      defaultValue: 1,
      minValue: 0,
      maxValue: 4,
      automationRate: "a-rate",
    },
  ]);
});

test("`parameterDescriptors` is empty when no `param` declarations exist", () => {
  expect(ioOnly.worklet.parameterDescriptors).toEqual([]);
});

test("`inputs` / `outputs` reflect declared audioInput / audioOutput ports in declaration order", () => {
  expect(stereoGain.worklet.inputs).toEqual([{ name: "main", channels: 2 }]);
  expect(stereoGain.worklet.outputs).toEqual([{ name: "main", channels: 2 }]);
  expect(monoGain.worklet.inputs).toEqual([{ name: "main", channels: 1 }]);
  expect(monoGain.worklet.outputs).toEqual([{ name: "main", channels: 1 }]);
});

test("`eventRings` is empty when no `event<T>` declarations exist", () => {
  expect(stereoGain.worklet.eventRings).toEqual([]);
});

test("`messageRings` is empty when no `message<T>` declarations exist", () => {
  expect(stereoGain.worklet.messageRings).toEqual([]);
});

test("`messageRings` reflects declared `message<T>` per-message ringbuffer descriptor", () => {
  const proc = defineProcessor(() => {
    const out = audioOutput({ channels: 1, name: "out" });
    event<{ slot: number }>({ from: "main", name: "preset", capacity: 16 });
    return {
      process: () => {
        forSample((i) => {
          out.ch(0).at(i).write(0);
        });
      },
    };
  });
  expect(proc.worklet.messageRings).toEqual([
    {
      name: "preset",
      wasmRingBase: 512,
      capacity: 16,
      // fields = [] (= no onReceive yet, slot size unsettled until the first onReceive
      // call resolves the capture proxy and seals the field layout).
      slotSize: 0,
      fields: [],
    },
  ]);
});

test("`eventRings` reflects declared `event<T>` per-event ringbuffer descriptor", () => {
  const proc = defineProcessor(() => {
    const out = audioOutput({ channels: 1, name: "out" });
    const peakEvt = event<{ level: number }>({ to: "main", name: "peak", capacity: 16 });
    return {
      process: () => {
        forSample((i) => {
          peakEvt.emitIf(true, { atSample: i, level: 0.5 });
          out.ch(0).at(i).write(0);
        });
      },
    };
  });
  expect(proc.worklet.eventRings).toEqual([
    {
      name: "peak",
      wasmRingBase: 512, // end of ioScratch region (= 1 ch × 128 samples × 4 bytes = 512)
      capacity: 16,
      slotSize: 8,
      fields: [
        { name: "atSample", wireType: "i32", offsetInSlot: 0, byteSize: 4 },
        { name: "level", wireType: "f32", offsetInSlot: 4, byteSize: 4 },
      ],
    },
  ]);
});

test("`initialize(self, opts)` instantiates WASM and posts a `ready` ack on the port", async () => {
  const { wasm } = await compile(stereoGain);
  const self = makeMockSelf();

  stereoGain.worklet.initialize(self, { processorOptions: { wasm } });

  expect(self.messages).toContainEqual({ kind: "ready" });
});

test("`process(self, ...)` reuses pre-bound memory views across consecutive calls", async () => {
  // Audio-thread invariant (00-foundations.md §5.1) = no Float32Array
  // allocation inside the per-quantum hot path. `initialize` pre-binds one
  // view per (port, channel) and per param, reused on every render. If a
  // future change rebinds a view inside `process()` (e.g. via a typo that
  // re-creates one against `memory.buffer`), the second call's output will
  // diverge because the underlying ArrayBuffer view would re-read scratch
  // memory that already holds the previous block's residue. This test
  // pins the deterministic "two identical inputs → two identical outputs"
  // contract that view reuse guarantees.
  const { wasm } = await compile(monoGain);
  const self = makeMockSelf();
  monoGain.worklet.initialize(self, { processorOptions: { wasm } });

  const input = new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.5);
  const inputs = [[input]];
  const outputsA = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  const outputsB = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  const parameters = { gain: new Float32Array([2]) };

  monoGain.worklet.process(self, inputs, outputsA, parameters);
  monoGain.worklet.process(self, inputs, outputsB, parameters);

  for (let i = 0; i < DEFAULT_RENDER_QUANTUM_SIZE; i++) {
    expect(outputsB[0][0]![i]).toBeCloseTo(outputsA[0][0]![i]!);
    expect(outputsB[0][0]![i]).toBeCloseTo(1.0);
  }
});

test("`process(self, ...)` returns true to keep the node alive", async () => {
  const { wasm } = await compile(monoGain);
  const self = makeMockSelf();
  monoGain.worklet.initialize(self, { processorOptions: { wasm } });

  const inputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.5)]];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  const parameters = { gain: new Float32Array([0.5]) };

  const ret = monoGain.worklet.process(self, inputs, outputs, parameters);
  expect(ret).toBe(true);
});

test("`process` runs WASM: input × k-rate gain (length-1 broadcast) = output", async () => {
  const { wasm } = await compile(monoGain);
  const self = makeMockSelf();
  monoGain.worklet.initialize(self, { processorOptions: { wasm } });

  const inputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.5)]];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  // k-rate: length-1, broadcast to every sample
  const parameters = { gain: new Float32Array([2]) };

  monoGain.worklet.process(self, inputs, outputs, parameters);

  const out0 = outputs[0][0]!;
  for (let i = 0; i < DEFAULT_RENDER_QUANTUM_SIZE; i++) {
    expect(out0[i]).toBeCloseTo(1.0);
  }
});

test("`process` runs WASM: input × a-rate gain (length-128 per-sample) = output", async () => {
  const { wasm } = await compile(stereoGain);
  const self = makeMockSelf();
  stereoGain.worklet.initialize(self, { processorOptions: { wasm } });

  const inputCh0 = new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.5);
  const inputCh1 = new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.25);
  const gainAutomation = new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE);
  for (let i = 0; i < DEFAULT_RENDER_QUANTUM_SIZE; i++) {
    gainAutomation[i] = i / DEFAULT_RENDER_QUANTUM_SIZE; // 0 .. ~1
  }
  const inputs = [[inputCh0, inputCh1]];
  const outputs = [
    [new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE), new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)],
  ];
  const parameters = { gain: gainAutomation };

  stereoGain.worklet.process(self, inputs, outputs, parameters);

  const outCh0 = outputs[0][0]!;
  const outCh1 = outputs[0][1]!;
  for (let i = 0; i < DEFAULT_RENDER_QUANTUM_SIZE; i++) {
    expect(outCh0[i]).toBeCloseTo(0.5 * (i / DEFAULT_RENDER_QUANTUM_SIZE));
    expect(outCh1[i]).toBeCloseTo(0.25 * (i / DEFAULT_RENDER_QUANTUM_SIZE));
  }
});

test("`process` fills param view with declared default when host passes length-0 array", async () => {
  const { wasm } = await compile(monoGain);
  const self = makeMockSelf();
  monoGain.worklet.initialize(self, { processorOptions: { wasm } });

  const inputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(1)]];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  // length-0 = no automation. Default `0.5` from declaration should apply.
  const parameters = { gain: new Float32Array(0) };

  monoGain.worklet.process(self, inputs, outputs, parameters);

  const out0 = outputs[0][0]!;
  for (let i = 0; i < DEFAULT_RENDER_QUANTUM_SIZE; i++) {
    expect(out0[i]).toBeCloseTo(0.5);
  }
});

test("`process` handles a disconnected input port (= empty channel array) as silence", async () => {
  const { wasm } = await compile(monoGain);
  const self = makeMockSelf();
  monoGain.worklet.initialize(self, { processorOptions: { wasm } });

  // Disconnected = port has zero channels in `inputs[portIdx]`.
  const inputs = [[]];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(99)]];
  const parameters = { gain: new Float32Array([0.5]) };

  monoGain.worklet.process(self, inputs, outputs, parameters);

  const out0 = outputs[0][0]!;
  // Silent input × gain(0.5) = silence.
  for (let i = 0; i < DEFAULT_RENDER_QUANTUM_SIZE; i++) {
    expect(out0[i]).toBeCloseTo(0);
  }
});

test("`process` up-mixes a mono input across a stereo-declared port (no left-only)", async () => {
  // A mono source connected to a stereo `audioInput({ channels: 2 })` effect:
  // AudioWorklet (channelCountMode 'max') hands the worklet ONE input channel.
  // The declared 2nd channel must be filled from channel 0 (Web Audio 'speakers'
  // up-mix), not zeroed — otherwise the right output is silent (the "left-only"
  // bug). A disconnected port (zero channels) still maps to silence (test above).
  const { wasm } = await compile(stereoGain);
  const self = makeMockSelf();
  stereoGain.worklet.initialize(self, { processorOptions: { wasm } });

  const mono = new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.5);
  const inputs = [[mono]]; // ONE channel feeding a 2-channel input port
  const outputs = [
    [new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE), new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)],
  ];
  const parameters = { gain: new Float32Array([2]) };

  stereoGain.worklet.process(self, inputs, outputs, parameters);

  for (let i = 0; i < DEFAULT_RENDER_QUANTUM_SIZE; i++) {
    expect(outputs[0][0]![i]).toBeCloseTo(1.0); // left  = 0.5 × 2
    expect(outputs[0][1]![i]).toBeCloseTo(1.0); // right = up-mixed 0.5 × 2 (currently 0)
  }
});

test("`process` on path-β escape hatch with missing `initialize(self, opts)` posts `worklet-initialize-not-called` exactly once", async () => {
  // Path β = user-authored `class extends AudioWorkletProcessor` whose
  // constructor forgot to invoke `def.worklet.initialize(this, opts)`
  // (= Q80 documents this as the worklet-initialize-not-called runtime
  // error path). The audio thread cannot throw, so the runtime posts a
  // structured event once and then continues emitting silence.
  const self = makeMockSelf();
  // Note: NO `initialize(...)` call — emulates the path-β bug.
  const inputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(1)]];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(99)]];
  const parameters = { gain: new Float32Array([0.5]) };

  const ret = monoGain.worklet.process(self, inputs, outputs, parameters);

  expect(ret).toBe(true);
  // Silenced (= no throw on the audio thread).
  for (let i = 0; i < DEFAULT_RENDER_QUANTUM_SIZE; i++) {
    expect(outputs[0][0]![i]).toBe(0);
  }
  expect(self.messages).toContainEqual({
    kind: "error",
    code: "worklet-initialize-not-called",
  });

  // Subsequent quanta keep emitting silence without re-posting the event.
  outputs[0][0]!.fill(99);
  monoGain.worklet.process(self, inputs, outputs, parameters);
  const initEvents = self.messages.filter(
    (m): m is { kind: string; code: string } =>
      typeof m === "object" &&
      m !== null &&
      (m as { code?: unknown }).code === "worklet-initialize-not-called",
  );
  expect(initEvents).toHaveLength(1);
});

test("`process` catches WASM trap inside state.process() and posts `wasm-trap` + emits silence", async () => {
  const { wasm } = await compile(monoGain);
  const self = makeMockSelf();
  monoGain.worklet.initialize(self, { processorOptions: { wasm } });
  const initialMessageCount = self.messages.length;

  // Inject a trap by replacing the WASM `process` function on the state
  // with one that throws — emulates how WebAssembly.RuntimeError would
  // surface from an out-of-bounds memory access or unreachable instruction.
  type SelfWithState = { [k: symbol]: { process: () => void; failed: boolean } };
  const stateBag = self as unknown as SelfWithState;
  const stateKey = Object.getOwnPropertySymbols(stateBag).find(
    (s) => s.description === "unworklet.workletState",
  )!;
  const state = stateBag[stateKey]!;
  state.process = () => {
    throw new Error("RuntimeError: out of bounds memory access");
  };

  const inputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.5)]];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(99)]];
  const parameters = { gain: new Float32Array([1]) };

  const ret = monoGain.worklet.process(self, inputs, outputs, parameters);

  expect(ret).toBe(true);
  // Silenced (= 00-foundations.md §5.1 invariant 3 + 05-client.md §4).
  for (let i = 0; i < DEFAULT_RENDER_QUANTUM_SIZE; i++) {
    expect(outputs[0][0]![i]).toBe(0);
  }
  const errorMessages = self.messages.slice(initialMessageCount);
  expect(errorMessages).toHaveLength(1);
  expect(errorMessages[0]).toMatchObject({
    kind: "error",
    code: "wasm-trap",
    message: expect.stringContaining("out of bounds"),
  });

  // Subsequent quanta keep emitting silence WITHOUT re-posting wasm-trap
  // (= node stays connected with silence output, single failure event).
  outputs[0][0]!.fill(99);
  monoGain.worklet.process(self, inputs, outputs, parameters);
  for (let i = 0; i < DEFAULT_RENDER_QUANTUM_SIZE; i++) {
    expect(outputs[0][0]![i]).toBe(0);
  }
  const errorMessagesAfter = self.messages.slice(initialMessageCount);
  expect(errorMessagesAfter).toHaveLength(1);
});

test("`process` on block-length mismatch emits silence + posts `block-length-mismatch` error", async () => {
  const { wasm } = await compile(monoGain);
  const self = makeMockSelf();
  monoGain.worklet.initialize(self, { processorOptions: { wasm } });
  // Drop the initial ready ack from the collector for clarity.
  const initialMessageCount = self.messages.length;

  // Host hands us a 64-sample block — the runtime guard from
  // `04-worklet-runtime.md` §3 / Q75 should kick in.
  const wrongLen = 64;
  const inputs = [[new Float32Array(wrongLen).fill(1)]];
  const outputs = [[new Float32Array(wrongLen).fill(7)]];
  const parameters = { gain: new Float32Array([0.5]) };

  const ret = monoGain.worklet.process(self, inputs, outputs, parameters);

  expect(ret).toBe(true);
  // Output must be silenced (= zero buffer per Q75).
  const out0 = outputs[0][0]!;
  for (let i = 0; i < wrongLen; i++) {
    expect(out0[i]).toBe(0);
  }
  // Main side should observe the runtime guard event.
  const errorMessages = self.messages.slice(initialMessageCount);
  expect(errorMessages).toContainEqual({
    kind: "error",
    code: "block-length-mismatch",
    expected: DEFAULT_RENDER_QUANTUM_SIZE,
    received: wrongLen,
  });

  // docs/04-worklet-runtime.md §3 + §8 + Q75 = uniform "silence on every
  // quantum after first detection, until disposed". A subsequent quantum
  // where the host returns to DEFAULT_RENDER_QUANTUM_SIZE must STILL emit silence
  // (= node is permanently silenced + connected, not transiently).
  const goodInputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(1)]];
  const goodOutputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(99)]];
  monoGain.worklet.process(self, goodInputs, goodOutputs, parameters);
  for (let i = 0; i < DEFAULT_RENDER_QUANTUM_SIZE; i++) {
    expect(goodOutputs[0][0]![i]).toBe(0);
  }
  // And no second `block-length-mismatch` event is posted (= single
  // event for the lifetime of the node, exact same shape as wasm-trap).
  const errorMessagesAfter = self.messages.slice(initialMessageCount);
  expect(errorMessagesAfter).toHaveLength(1);
});

test("a namespace built from a quantum-32 compile processes 32-sample blocks", async () => {
  const result = await compile(monoGain, { renderQuantumSize: 32 });
  const ns = makeWorkletNamespaceFromMeta(
    extractWorkletMeta(result.graph as unknown as Parameters<typeof extractWorkletMeta>[0]),
  );
  expect(ns.bakedRenderQuantumSize).toBe(32);
  const self = makeMockSelf();
  ns.initialize(self, { processorOptions: { wasm: result.wasm } });
  const inputs = [[new Float32Array(32).fill(1)]];
  const outputs = [[new Float32Array(32)]];
  ns.process(self, inputs, outputs, { gain: new Float32Array([0.5]) });
  expect(Array.from(outputs[0]![0]!)).toEqual(Array.from({ length: 32 }, () => 0.5));
});

test("a quantum-32 namespace reports block-length-mismatch with expected 32 on a 128-sample block", async () => {
  const result = await compile(monoGain, { renderQuantumSize: 32 });
  const ns = makeWorkletNamespaceFromMeta(
    extractWorkletMeta(result.graph as unknown as Parameters<typeof extractWorkletMeta>[0]),
  );
  const self = makeMockSelf();
  ns.initialize(self, { processorOptions: { wasm: result.wasm } });
  const before = self.messages.length;
  ns.process(self, [[new Float32Array(128)]], [[new Float32Array(128)]], {
    gain: new Float32Array([1]),
  });
  expect(self.messages.slice(before)).toContainEqual({
    kind: "error",
    code: "block-length-mismatch",
    expected: 32,
    received: 128,
  });
});

test("the eager namespace of defineProcessor is sized for 128-sample blocks", () => {
  expect(monoGain.worklet.bakedRenderQuantumSize).toBe(128);
});

test("`initialize` without `processorOptions.module` or `.wasm` posts a structured init-error", async () => {
  // Cover the `if (!wasmModule) throw new Error(...)` branch inside the
  // initialize try/catch = path β author hands an empty processorOptions
  // or the path α emit is somehow corrupted. The audio thread must not
  // throw; init-error is posted instead.
  const self = makeMockSelf();
  monoGain.worklet.initialize(self, { processorOptions: {} });
  const errorMessages = self.messages.filter(
    (m): m is { kind: string; message: string } =>
      typeof m === "object" && m !== null && (m as { kind?: unknown }).kind === "init-error",
  );
  expect(errorMessages).toHaveLength(1);
  expect(errorMessages[0]!.message).toMatch(/processorOptions\.module/);
});

test("`process` with no input port connected (= empty inputs[port]) emits silence cleanly", async () => {
  // Cover the `inputs[portIdx] ?? []` fallback branch in process().
  const { wasm } = await compile(monoGain);
  const self = makeMockSelf();
  monoGain.worklet.initialize(self, { processorOptions: { wasm } });
  // Host hands us a length-0 outer array → portInput defaults to [].
  const inputs: Float32Array[][] = [];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(7)]];
  const parameters = { gain: new Float32Array([2]) };
  monoGain.worklet.process(self, inputs, outputs, parameters);
  // Silent input × gain = silence (verified independently in another test);
  // here we just confirm the path executes without throwing.
  for (let i = 0; i < DEFAULT_RENDER_QUANTUM_SIZE; i++) {
    expect(outputs[0][0]![i]).toBeCloseTo(0);
  }
});

test("`process` skips output channels the host did not provide", async () => {
  // Cover the `if (dest)` false branch in the output marshal loop.
  const { wasm } = await compile(stereoGain);
  const self = makeMockSelf();
  stereoGain.worklet.initialize(self, { processorOptions: { wasm } });
  const inputs = [
    [
      new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(1),
      new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(1),
    ],
  ];
  // Provide only 1 channel of output where the processor declares 2 — the
  // missing channel slot is `undefined` and must be skipped without throwing.
  const outputs: Float32Array[][] = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0)]];
  const parameters = { gain: new Float32Array([1]) };
  expect(() => stereoGain.worklet.process(self, inputs, outputs, parameters)).not.toThrow();
});

test("`initialize` catches arbitrary throws inside the WASM boot path and posts init-error", async () => {
  // Cover the outer catch in `initialize` for non-trivial throws (= e.g.
  // a corrupt module that surfaces during instance construction).
  const self = makeMockSelf();
  // A `WebAssembly.Module`-shaped fake whose `instance` construction
  // throws — exercises the catch path post-`!wasmModule` check.
  const corruptModule = {} as unknown as WebAssembly.Module;
  // Stub WebAssembly.Instance to throw when this corrupt module flows
  // through.
  const originalInstance = WebAssembly.Instance;
  (WebAssembly as { Instance: unknown }).Instance = function FakeInstance(
    _mod: WebAssembly.Module,
  ): never {
    throw new Error("link error: missing import 'env.process'");
  } as unknown as typeof WebAssembly.Instance;
  try {
    monoGain.worklet.initialize(self, { processorOptions: { module: corruptModule } });
  } finally {
    (WebAssembly as { Instance: unknown }).Instance = originalInstance;
  }
  const initErrors = self.messages.filter(
    (m): m is { kind: string; message: string } =>
      typeof m === "object" && m !== null && (m as { kind?: unknown }).kind === "init-error",
  );
  expect(initErrors).toHaveLength(1);
  expect(initErrors[0]!.message).toMatch(/link error/);
});

test("`initialize` catches non-Error throws (e.g. a string) and stringifies them into init-error", async () => {
  // Cover the `err instanceof Error ? err.message : String(err)` non-Error
  // branch in `errorMessage`. Throwing a primitive from inside the boot path
  // (= unusual but legal in JS) must still surface a structured init-error
  // with a string `message` field.
  const self = makeMockSelf();
  const corruptModule = {} as unknown as WebAssembly.Module;
  const originalInstance = WebAssembly.Instance;
  (WebAssembly as { Instance: unknown }).Instance = function FakeInstance(
    _mod: WebAssembly.Module,
  ): never {
    // eslint-disable-next-line @typescript-eslint/only-throw-error
    throw "raw-string-from-instance";
  } as unknown as typeof WebAssembly.Instance;
  try {
    monoGain.worklet.initialize(self, { processorOptions: { module: corruptModule } });
  } finally {
    (WebAssembly as { Instance: unknown }).Instance = originalInstance;
  }
  const initErrors = self.messages.filter(
    (m): m is { kind: string; message: string } =>
      typeof m === "object" && m !== null && (m as { kind?: unknown }).kind === "init-error",
  );
  expect(initErrors).toHaveLength(1);
  expect(initErrors[0]!.message).toBe("raw-string-from-instance");
});

test("`initialize(self)` without an opts argument defaults to {} and posts init-error", async () => {
  // Cover the `args[1] ?? {}` fallback in initialize. Path β escape hatches
  // could omit the second argument entirely (e.g. a class constructor that
  // forwards `super()` without re-passing options). The runtime must treat
  // missing opts as an empty bag and surface the standard init-error rather
  // than throwing on the audio thread.
  const self = makeMockSelf();
  (monoGain.worklet.initialize as (s: unknown) => void)(self);
  const initErrors = self.messages.filter(
    (m): m is { kind: string; message: string } =>
      typeof m === "object" && m !== null && (m as { kind?: unknown }).kind === "init-error",
  );
  expect(initErrors).toHaveLength(1);
  expect(initErrors[0]!.message).toMatch(/processorOptions\.module/);
});

test("`process` handles a missing output port (= outputs outer array shorter than declared) without throwing", async () => {
  // Cover the `outputs[portIdx] ?? []` fallback in the output marshal loop.
  // A misbehaving host (= test harness, or a non-conformant engine) may hand
  // us an outputs array shorter than the declared number of output ports.
  // The audio-thread invariant forbids throwing, so the marshal loop must
  // silently no-op over the missing port (= `portOutput` defaults to `[]`,
  // `dest` is undefined, `if (dest)` is skipped).
  const { wasm } = await compile(monoGain);
  const self = makeMockSelf();
  monoGain.worklet.initialize(self, { processorOptions: { wasm } });
  const inputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.5)]];
  // Host hands us an empty outputs outer array even though monoGain declares
  // 1 output port = `outputs[0]` is undefined → `?? []` kicks in.
  const outputs: Float32Array[][] = [];
  const parameters = { gain: new Float32Array([1]) };
  expect(() => monoGain.worklet.process(self, inputs, outputs, parameters)).not.toThrow();
});

// ─────────────────────────────────────────────────────────────────────────
// publish copy logic (= sub-phase 7.4: the worklet template copies WASM publish
// slots into the shared buffer). Covers SAB mode (Atomics.store), the
// postMessage fallback (direct view write), and the "same version → skip" path.
// ─────────────────────────────────────────────────────────────────────────

import { state as stateDecl } from "./dsl/declarations.ts";

const publishProc = defineProcessor(() => {
  const input = audioInput({ channels: 1, name: "main" });
  const out = audioOutput({ channels: 1, name: "main" });
  const meter = stateDecl.f32(0).expose({ name: "meter", publish: { rateFps: 30 } });
  return {
    process: () => {
      forSample((i) => {
        out.ch(0).at(i).write(input.ch(0).at(i));
      });
      meter.write(input.ch(0).at(0));
    },
  };
});

test("publish copy (sab mode): due tick at end of quantum copies value to SAB via Atomics.store", async () => {
  const { wasm } = await compile(publishProc, { sampleRate: 48000 });
  const self = makeMockSelf();
  const publishBuffer = new SharedArrayBuffer(12); // 1 slot × 12 byte
  publishProc.worklet.initialize(self, {
    processorOptions: {
      wasm,
      publishBuffer,
      publishSlots: publishProc.worklet.publishSlots,
      transport: "sab",
      ingressAccessBuffer: new SharedArrayBuffer(8),
    },
  });

  // threshold = round(48000 / 30) = 1600; after 13 blocks, 1664 ≥ 1600 = due
  const input = new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.5);
  const inputs = [[input]];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  for (let b = 0; b < 13; b++) {
    publishProc.worklet.process(self, inputs, outputs, {});
  }
  const view = new Int32Array(publishBuffer);
  // valueBits: the i32 bit pattern of f32 0.5
  const valueBits = new Int32Array(new Float32Array([0.5]).buffer)[0]!;
  expect(view[0]).toBe(valueBits);
  expect(view[1]).toBe(64); // sample counter remainder = 1664 - 1600
  expect(view[2]).toBe(1); // version
});

test("publish copy (postMessage fallback): each due tick dispatched individually via port.postMessage (no publishBuffer)", async () => {
  // postMessage path = no publishBuffer (structured clone produces separate
  // instances in main and worklet, making shared-memory mirroring impossible;
  // the worklet notifies via port.postMessage instead). Asserts that exactly
  // one { kind: 'publish', ... } message lands in self.messages.
  const { wasm } = await compile(publishProc, { sampleRate: 48000 });
  const self = makeMockSelf();
  publishProc.worklet.initialize(self, {
    processorOptions: {
      wasm,
      publishSlots: publishProc.worklet.publishSlots,
      transport: "postMessage",
    },
  });
  // Consume the `ready` ack posted at the end of initialize so that only
  // publish messages are asserted below.
  self.messages.length = 0;

  const input = new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.5);
  const inputs = [[input]];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  for (let b = 0; b < 13; b++) {
    publishProc.worklet.process(self, inputs, outputs, {});
  }
  // After 13 blocks the counter reaches 1664 ≥ threshold 1600 = one due tick triggers a publish dispatch.
  const publishMessages = self.messages.filter(
    (m): m is { kind: string; slotIndex: number; valueBits: number; version: number } =>
      typeof m === "object" && m !== null && (m as { kind?: unknown }).kind === "publish",
  );
  expect(publishMessages.length).toBe(1);
  expect(publishMessages[0]!.slotIndex).toBe(0);
  const valueBits = new Int32Array(new Float32Array([0.5]).buffer)[0]!;
  expect(publishMessages[0]!.valueBits).toBe(valueBits);
  expect(publishMessages[0]!.version).toBe(1);
});

test("publish copy: view unchanged when block is not yet due (= skip path)", async () => {
  const { wasm } = await compile(publishProc, { sampleRate: 48000 });
  const self = makeMockSelf();
  const publishBuffer = new SharedArrayBuffer(12);
  publishProc.worklet.initialize(self, {
    processorOptions: {
      wasm,
      publishBuffer,
      publishSlots: publishProc.worklet.publishSlots,
      transport: "sab",
      ingressAccessBuffer: new SharedArrayBuffer(8),
    },
  });

  // 12 block = counter 1536 < 1600 = not due
  const input = new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.5);
  const inputs = [[input]];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  for (let b = 0; b < 12; b++) {
    publishProc.worklet.process(self, inputs, outputs, {});
  }
  const view = new Int32Array(publishBuffer);
  expect(view[2]).toBe(0); // version not yet updated
  expect(view[0]).toBe(0); // value not yet copied
});

test("publish copy: processor without publishBuffer skips the publish path entirely (= regression)", async () => {
  const { wasm } = await compile(monoGain);
  const self = makeMockSelf();
  monoGain.worklet.initialize(self, { processorOptions: { wasm } });
  const inputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.5)]];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  const parameters = { gain: new Float32Array([2]) };
  expect(() => monoGain.worklet.process(self, inputs, outputs, parameters)).not.toThrow();
});

// ─────────────────────────────────────────────────────────────────────────
// event ring SAB copy (= sub-phase 7.6 commit 5c). The audio thread emits
// (fills a slot in the WASM-internal ring and increments head); the worklet
// template bulk-copies that ring into the SAB ring at the end of each quantum
// via Atomics.store(head / tail / overflow). Verifies that the main side can
// read the expected values from the SAB.
// ─────────────────────────────────────────────────────────────────────────

const eventEmitProc = defineProcessor(() => {
  const input = audioInput({ channels: 1, name: "main" });
  const out = audioOutput({ channels: 1, name: "main" });
  // Reset gate state to true at the start of each quantum and use stateLoad as
  // the condition — a syntactic workaround for Q32-c (constant-truthy) that
  // keeps the dynamic-fire path reachable through the analyze pass.
  const gate = stateDecl.named("gate").bool(true);
  const peakEvt = event<{ level: number }>({ to: "main", name: "peak", capacity: 16 });
  return {
    process: () => {
      gate.write(true);
      forSample((i) => {
        peakEvt.emitIf(gate.read(), { atSample: i, level: 0.5 });
        out.ch(0).at(i).write(input.ch(0).at(i));
      });
    },
  };
});

for (const egressAccessBuffer of [undefined, new SharedArrayBuffer(4)]) {
  test(`SAB out-ring initialization refuses an absent or undersized access buffer (${egressAccessBuffer?.byteLength})`, async () => {
    const { wasm } = await compile(eventEmitProc);
    const self = makeMockSelf();
    const ring = eventEmitProc.worklet.eventRings[0]!;
    eventEmitProc.worklet.initialize(self, {
      processorOptions: {
        wasm,
        transport: "sab",
        ingressAccessBuffer: new SharedArrayBuffer(8),
        eventRings: eventEmitProc.worklet.eventRings,
        eventRingsBuffer: new SharedArrayBuffer(12 + ring.capacity * ring.slotSize),
        eventRingSabOffsets: [0],
        egressAccessBuffer,
      },
    });
    expect(self.messages).toContainEqual({
      kind: "init-error",
      message:
        "unworklet: SAB out-rings require an egress access and subscription word for each ring",
    });
  });
}

test("event ring copy (sab mode): WASM emit reflected into SAB header + slots via Atomics", async () => {
  const { wasm } = await compile(eventEmitProc);
  const self = makeMockSelf();
  const ring = eventEmitProc.worklet.eventRings[0]!;
  const ringTotalBytes = 12 + ring.capacity * ring.slotSize;
  const eventRingsBuffer = new SharedArrayBuffer(ringTotalBytes);
  eventEmitProc.worklet.initialize(self, {
    processorOptions: {
      wasm,
      eventRingsBuffer,
      egressAccessBuffer: new Int32Array([0, 1]).buffer,
      eventRings: eventEmitProc.worklet.eventRings,
      eventRingSabOffsets: [0],
      transport: "sab",
      ingressAccessBuffer: new SharedArrayBuffer(8),
    },
  });
  const input = new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.25);
  const inputs = [[input]];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  eventEmitProc.worklet.process(self, inputs, outputs, {});

  const headView = new Int32Array(eventRingsBuffer, 0, 3);
  // capacity 16 + 128 emits → repeated drop-oldest: head = 128, tail = 128 - 16 = 112,
  // overflowCount = 128 - 16 = 112
  expect(Atomics.load(headView, 0)).toBe(128); // head
  expect(Atomics.load(headView, 1)).toBe(112); // tail
  expect(Atomics.load(headView, 2)).toBe(112); // overflowCount

  // The 128th emit (atSample = 127) lands in slot 127 % 16 = 15.
  // Read slot 15 to verify atSample = 127 and level = 0.5.
  const slotsView = new DataView(eventRingsBuffer, 12);
  expect(slotsView.getInt32(15 * 8, true)).toBe(127); // atSample
  expect(slotsView.getFloat32(15 * 8 + 4, true)).toBe(0.5); // level
});

test("event ring copy (sab mode): only slots written since the last publish, and their content, are copied", async () => {
  // Emits a typed payload on quanta 1 and 3 only, into slots / content chunks 0 and 1.
  const proc = defineProcessor(() => {
    const out = audioOutput({ channels: 1, name: "main" });
    const blocks = stateDecl.named("blocks").i32(0);
    const data = stateDecl.buffer.f32({ size: 2 });
    const frame = event<{ data: Float32Array }>({
      to: "main",
      name: "frame",
      capacity: CAPACITY_16,
      payloadCapacity: 8,
    });
    return {
      process: () => {
        blocks.write(blocks.read().add(1));
        data.write(0, f32(blocks.read()));
        frame.emitIf(blocks.read().eq(1).or(blocks.read().eq(3)), {
          atSample: 0,
          data,
          length: 2,
        });
        out.ch(0).at(0).write(0);
      },
    };
  });
  const { wasm } = await compile(proc);
  const self = makeMockSelf();
  const ring = proc.worklet.eventRings[0]!;
  const eventRingsBuffer = new SharedArrayBuffer(12 + ring.capacity * ring.slotSize);
  const eventContentBuffer = new SharedArrayBuffer(ring.payloadContent!.capacity);
  proc.worklet.initialize(self, {
    processorOptions: {
      wasm,
      transport: "sab",
      ingressAccessBuffer: new SharedArrayBuffer(8),
      egressAccessBuffer: new Int32Array([0, 1]).buffer,
      eventRings: proc.worklet.eventRings,
      eventRingsBuffer,
      eventRingSabOffsets: [0],
      eventContentBuffer,
      eventContentSabOffsets: [0],
    },
  });
  const slots = new Uint8Array(eventRingsBuffer, 12);
  const content = new Float32Array(eventContentBuffer);
  const run = () =>
    proc.worklet.process(self, [], [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]], {});
  const marked = (): number[] => Array.from(content.fill(-1));
  run();
  expect(Array.from(content.subarray(0, 4))).toEqual([1, 0, 0, 0]);
  // Main-side marks: a publish that rewrote retained or unused regions would erase them.
  const untouched = marked();
  slots.fill(0xee);
  run(); // no emit
  expect(Array.from(content)).toEqual(untouched);
  expect(slots.every((b) => b === 0xee)).toBe(true);
  run(); // emit into slot 1 / chunk 1
  expect(Array.from(content)).toEqual([-1, -1, 3, 0, ...untouched.slice(4)]);
  expect(slots.subarray(0, ring.slotSize).every((b) => b === 0xee)).toBe(true);
  expect(slots.subarray(2 * ring.slotSize).every((b) => b === 0xee)).toBe(true);
  expect(Array.from(new Int32Array(eventRingsBuffer, 0, 3))).toEqual([2, 0, 0]);
});

for (const mode of ["sab", "postMessage", "shutdown"] as const) {
  test(`control publication is nonblocking and does not advance event DSP (${mode})`, async () => {
    const { wasm } = await compile(eventEmitProc);
    const self = makeMockSelf();
    const ring = eventEmitProc.worklet.eventRings[0]!;
    const eventRingsBuffer = new SharedArrayBuffer(12 + ring.capacity * ring.slotSize);
    const access = new Int32Array(new SharedArrayBuffer(8));
    access[1] = 1; // main subscribed
    eventEmitProc.worklet.initialize(self, {
      processorOptions: {
        wasm,
        eventRingsBuffer,
        egressAccessBuffer: access.buffer,
        eventRings: eventEmitProc.worklet.eventRings,
        eventRingSabOffsets: [0],
        transport: mode === "postMessage" ? "postMessage" : "sab",
        ingressAccessBuffer: new SharedArrayBuffer(8),
      },
    });
    access[0] = 1;
    eventEmitProc.worklet.process(self, [[new Float32Array(128)]], [[new Float32Array(128)]], {});
    const header = new Int32Array(eventRingsBuffer, 0, 3);
    firePortMessage(self, { kind: "egress-flush" });
    expect(Array.from(header)).toEqual([0, 0, 0]);
    expect(access[0]).toBe(1);
    access[0] = 0;
    if (mode === "shutdown") firePortMessage(self, { kind: "shutdown" });
    firePortMessage(self, { kind: "egress-flush" });
    const expected = mode === "sab" ? [128, 112, 112] : [0, 0, 0];
    expect(Array.from(header)).toEqual(expected);
    if (mode === "sab") header[1] = 128;
    firePortMessage(self, { kind: "egress-flush" });
    expect(Array.from(header)).toEqual(mode === "sab" ? [128, 128, 112] : expected);
    expect(access[0]).toBe(0);
  });
}

/** The `{ kind: 'egress' }` frames in `self.messages` (see `egressFrame.ts`). */
const postedEgressFrames = (self: MockSelf): ArrayBuffer[] =>
  self.messages
    .filter(
      (m): m is { kind: string; buffer: ArrayBuffer } =>
        typeof m === "object" &&
        m !== null &&
        (m as { kind?: unknown }).kind === "egress" &&
        (m as { buffer?: unknown }).buffer instanceof ArrayBuffer,
    )
    .map((m) => m.buffer);

test("event ring copy (postMessage fallback): new emits ride the pooled egress frame", async () => {
  // postMessage path = no eventRingsBuffer (structured clone produces separate
  // instances in main and worklet, making shared-memory mirroring impossible).
  // The worklet encodes the quantum's news into a pooled transferable frame
  // (`egressFrame.ts`) once main has seeded the pool via `egress-buffer`.
  const { wasm } = await compile(eventEmitProc);
  const self = makeMockSelf();
  const eventRings = eventEmitProc.worklet.eventRings;
  eventEmitProc.worklet.initialize(self, {
    processorOptions: {
      wasm,
      eventRings,
      eventRingSabOffsets: [0],
      transport: "postMessage",
    },
  });
  firePortMessage(self, {
    kind: "egress-buffer",
    buffer: new ArrayBuffer(egressPoolBufferBytes(eventRings, [])),
  });
  self.messages.length = 0;

  const inputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.25)]];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  eventEmitProc.worklet.process(self, inputs, outputs, {});

  const frames = postedEgressFrames(self);
  expect(frames.length).toBe(1);
  const dv = new DataView(frames[0]!);
  expect(dv.getUint32(0, true)).toBe(1); // one event section
  expect(dv.getUint32(4, true)).toBe(0); // no midi sections
  expect(dv.getUint32(8, true)).toBe(0); // ringIndex
  // 128 emits / capacity 16 = repeated drop-oldest; the last 16 slots remain in
  // the ring. The frame covers currentTail..currentHead (16 slots); overflow
  // slots are skipped.
  expect(dv.getUint32(16, true)).toBe(16); // newSlotCount
  expect(dv.getInt32(20, true)).toBe(112); // overflowCount = 128 - 16
});

test("egress frame (postMessage): a starved pool skips the post and the backlog ships once a buffer arrives", async () => {
  const { wasm } = await compile(eventEmitProc);
  const self = makeMockSelf();
  const eventRings = eventEmitProc.worklet.eventRings;
  eventEmitProc.worklet.initialize(self, {
    processorOptions: {
      wasm,
      eventRings,
      eventRingSabOffsets: [0],
      transport: "postMessage",
    },
  });
  self.messages.length = 0;
  const inputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.25)]];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];

  // No pool buffer yet: the quantum emits (128 emits, drop-oldest to 16) but
  // nothing can be posted — and the lastSent anchors must stay untouched.
  eventEmitProc.worklet.process(self, inputs, outputs, {});
  expect(postedEgressFrames(self).length).toBe(0);

  // A buffer arrival must publish the backlog even without another quantum.
  firePortMessage(self, {
    kind: "egress-buffer",
    buffer: new ArrayBuffer(egressPoolBufferBytes(eventRings, [])),
  });
  const frames = postedEgressFrames(self);
  expect(frames.length).toBe(1);
  const dv = new DataView(frames[0]!);
  expect(dv.getUint32(16, true)).toBe(16); // the ring window (backlog capped by drop-oldest)
  expect(dv.getInt32(20, true)).toBe(112); // 128 emits - 16 kept
  eventEmitProc.worklet.process(self, inputs, outputs, {});
  expect(postedEgressFrames(self).length).toBe(1);
  firePortMessage(self, { kind: "egress-recycle", buffer: frames[0], eventTails: [[0, 128]] });
  expect(postedEgressFrames(self).length).toBe(2);
  expect(new DataView(postedEgressFrames(self)[1]!).getInt32(20, true)).toBe(240);
  firePortMessage(self, {
    kind: "egress-recycle",
    buffer: postedEgressFrames(self)[1],
    eventTails: [[0, 256]],
  });
  expect(postedEgressFrames(self).length).toBe(2);
});

test("egress frame (postMessage): process does not allocate Uint8Array/DataView per quantum (pool views pre-bound, §5.1 realtime safety)", async () => {
  const { wasm } = await compile(eventEmitProc);
  const self = makeMockSelf();
  const eventRings = eventEmitProc.worklet.eventRings;
  eventEmitProc.worklet.initialize(self, {
    processorOptions: {
      wasm,
      eventRings,
      eventRingSabOffsets: [0],
      transport: "postMessage",
    },
  });
  // Seed enough buffers that every measured quantum has a free one (the mock
  // port never recycles). Binding views happens HERE, in the port handler —
  // the measurement target is the per-quantum hot path only.
  for (let k = 0; k < 4; k++) {
    firePortMessage(self, {
      kind: "egress-buffer",
      buffer: new ArrayBuffer(egressPoolBufferBytes(eventRings, [])),
    });
  }

  const RealU8 = globalThis.Uint8Array;
  const RealDataView = globalThis.DataView;
  let ctorCount = 0;
  globalThis.Uint8Array = new Proxy(RealU8, {
    construct(target, args, newTarget) {
      ctorCount++;
      return Reflect.construct(target, args, newTarget);
    },
  }) as typeof Uint8Array;
  globalThis.DataView = new Proxy(RealDataView, {
    construct(target, args, newTarget) {
      ctorCount++;
      return Reflect.construct(target, args, newTarget);
    },
  }) as typeof DataView;

  const inputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.25)]];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  try {
    for (let q = 0; q < 4; q++) {
      eventEmitProc.worklet.process(self, inputs, outputs, {});
    }
  } finally {
    globalThis.Uint8Array = RealU8;
    globalThis.DataView = RealDataView;
  }

  // Zero constructions inside process(): slots are copied with byte loops into
  // pool views bound at receive time; only the postMessage envelope remains.
  expect(ctorCount).toBe(0);
});

test("egress frame (postMessage): the message envelope and transfer list are reused across quanta (no per-quantum object literal)", async () => {
  // The pooled buffer removes the per-quantum payload copy, but an envelope
  // object plus a transfer array built inside process() is still garbage the
  // audio thread hands to the collector every quantum. Both are bound once at
  // initialize and mutated in place, so identity is stable across posts.
  const { wasm } = await compile(eventEmitProc);
  const self = makeMockSelf();
  const eventRings = eventEmitProc.worklet.eventRings;
  eventEmitProc.worklet.initialize(self, {
    processorOptions: {
      wasm,
      eventRings,
      eventRingSabOffsets: [0],
      transport: "postMessage",
    },
  });
  const frameBytes = egressPoolBufferBytes(eventRings, []);
  for (let k = 0; k < 2; k++) {
    firePortMessage(self, { kind: "egress-buffer", buffer: new ArrayBuffer(frameBytes) });
  }
  self.messages.length = 0;
  self.sent.length = 0;

  const inputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.25)]];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  eventEmitProc.worklet.process(self, inputs, outputs, {});
  eventEmitProc.worklet.process(self, inputs, outputs, {});

  expect(self.sent.length).toBe(2);
  expect(self.sent[0]!.message).toBe(self.sent[1]!.message);
  expect(self.sent[0]!.transfer).toBe(self.sent[1]!.transfer);

  // Reuse must not blur the two frames: each carries its own pool buffer, and
  // the snapshots taken at send time keep their own byteLength.
  const frames = postedEgressFrames(self);
  expect(frames.length).toBe(2);
  expect(frames[0]).not.toBe(frames[1]);
  expect(self.sent[1]!.transfer).toEqual([frames[1]]);
});

test("egress-recycle: rebinding a returned buffer costs two views, independent of frame size", async () => {
  // A transferred buffer comes back as a fresh ArrayBuffer identity, so its two
  // views have to be rebound — that pair is the floor for this transport, and
  // it belongs in the port handler rather than process(). What must never
  // appear here is work that scales: a per-slot view, a payload copy, or a
  // second pair for the same buffer.
  const { wasm } = await compile(eventEmitProc);
  const self = makeMockSelf();
  const eventRings = eventEmitProc.worklet.eventRings;
  eventEmitProc.worklet.initialize(self, {
    processorOptions: {
      wasm,
      eventRings,
      eventRingSabOffsets: [0],
      transport: "postMessage",
    },
  });
  const frameBytes = egressPoolBufferBytes(eventRings, []);
  const buffers = [new ArrayBuffer(frameBytes), new ArrayBuffer(frameBytes)];

  const RealU8 = globalThis.Uint8Array;
  const RealDataView = globalThis.DataView;
  let ctorCount = 0;
  globalThis.Uint8Array = new Proxy(RealU8, {
    construct(target, args, newTarget) {
      ctorCount++;
      return Reflect.construct(target, args, newTarget);
    },
  }) as typeof Uint8Array;
  globalThis.DataView = new Proxy(RealDataView, {
    construct(target, args, newTarget) {
      ctorCount++;
      return Reflect.construct(target, args, newTarget);
    },
  }) as typeof DataView;
  try {
    for (const buffer of buffers) {
      firePortMessage(self, { kind: "egress-recycle", buffer, eventTails: [[0, 4]] });
    }
  } finally {
    globalThis.Uint8Array = RealU8;
    globalThis.DataView = RealDataView;
  }

  expect(ctorCount).toBe(2 * buffers.length);
});

test("egress-recycle: malformed or stale tail acks are ignored without throwing (port input is a boundary)", async () => {
  const { wasm } = await compile(eventEmitProc);
  const self = makeMockSelf();
  const eventRings = eventEmitProc.worklet.eventRings;
  eventEmitProc.worklet.initialize(self, {
    processorOptions: {
      wasm,
      eventRings,
      eventRingSabOffsets: [0],
      transport: "postMessage",
    },
  });
  firePortMessage(self, {
    kind: "egress-buffer",
    buffer: new ArrayBuffer(egressPoolBufferBytes(eventRings, [])),
  });
  const inputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.25)]];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  eventEmitProc.worklet.process(self, inputs, outputs, {});

  expect(() => {
    // Every field malformed: non-buffer, non-array tails.
    firePortMessage(self, { kind: "egress-recycle", buffer: 42, eventTails: "nope", midiTails: 7 });
    // Pair-level garbage: null, wrong types, short pair, out-of-range indices
    // (this processor has no MIDI rings at all). The 8-byte buffer is far below
    // the frame size and must be REJECTED — pooling it would let the encoder
    // overrun it next quantum.
    firePortMessage(self, {
      kind: "egress-recycle",
      buffer: new ArrayBuffer(8),
      eventTails: [null, ["x", 1], [0], [99, 5]],
      midiTails: [[0, 1]],
    });
    // A stale ack (far behind the WASM tail after this quantum's drop-oldest)
    // must never rewind it.
    firePortMessage(self, { kind: "egress-recycle", eventTails: [[0, 1]], midiTails: [] });
  }).not.toThrow();

  // The undersized buffer was not pooled: with nothing usable, the next
  // quantum posts nothing (and must not throw against a too-small buffer).
  self.messages.length = 0;
  eventEmitProc.worklet.process(self, inputs, outputs, {});
  expect(postedEgressFrames(self).length).toBe(0);

  // A correctly-sized buffer restores service.
  firePortMessage(self, {
    kind: "egress-buffer",
    buffer: new ArrayBuffer(egressPoolBufferBytes(eventRings, [])),
  });
  eventEmitProc.worklet.process(self, inputs, outputs, {});
  expect(postedEgressFrames(self).length).toBe(1);
});

test("event ring copy: processor without eventRingsBuffer skips the event path entirely (= regression)", async () => {
  const { wasm } = await compile(monoGain);
  const self = makeMockSelf();
  monoGain.worklet.initialize(self, { processorOptions: { wasm } });
  const inputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.5)]];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  const parameters = { gain: new Float32Array([2]) };
  expect(() => monoGain.worklet.process(self, inputs, outputs, parameters)).not.toThrow();
});

// ─────────────────────────────────────────────────────────────────────────
// message ring mirror (= sub-phase 7.7d). At the start of each quantum the
// worklet template mirrors slots pushed by main into the SAB ring into the
// WASM-internal ring; WASM drain logic then runs (sub-phase 7.7c). At the end
// of drain the worklet commits the WASM tail back into the SAB tail so the
// main side can observe that drain has completed.
// ─────────────────────────────────────────────────────────────────────────

const messageRecvProc = defineProcessor(() => {
  const out = audioOutput({ channels: 1, name: "out" });
  const captured = stateDecl.named("captured").i32(0);
  const ctrl = event<{ slot: number }>({ from: "main", name: "ctrl", capacity: 16 });
  return {
    process: () => {
      ctrl.onReceive(({ slot }) => {
        // `slot` is a `number` field → `Node<'f32'>` on the wire; convert to the
        // i32 counter slot explicitly (the inbound number rides the f32 wire).
        captured.write(i32(slot));
      });
      forSample((i) => {
        out.ch(0).at(i).write(0);
      });
    },
  };
});

test("message ring mirror (sab mode): main SAB push → process mirrors into WASM ring + drain updates state", async () => {
  const { wasm } = await compile(messageRecvProc);
  const self = makeMockSelf();
  const ring = messageRecvProc.worklet.messageRings[0]!;
  const ringTotalBytes = 12 + ring.capacity * ring.slotSize;
  const messageRingsBuffer = new SharedArrayBuffer(ringTotalBytes);
  messageRecvProc.worklet.initialize(self, {
    processorOptions: {
      wasm,
      messageRingsBuffer,
      messageRings: messageRecvProc.worklet.messageRings,
      messageRingSabOffsets: [0],
      transport: "sab",
      ingressAccessBuffer: new SharedArrayBuffer(8),
    },
  });
  // Simulate a main-side push: write slot 0 = 42 into the SAB and Atomics.store head = 1.
  const headerView = new Int32Array(messageRingsBuffer, 0, 3);
  // The inbound `slot` field rides the f32 wire — push 42.0 as f32 bits.
  const slotsView = new Float32Array(messageRingsBuffer, 12);
  slotsView[0] = 42;
  Atomics.store(headerView, 0, 1); // head = 1
  const inputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  messageRecvProc.worklet.process(self, inputs, outputs, {});
  // After drain, the SAB tail must be committed to match head.
  expect(Atomics.load(headerView, 1)).toBe(1);
});

test("message ring mirror (sab mode): head acquire-load occurs before slot copy (= 02-messaging §5.5 acquire-before-read)", async () => {
  const { wasm } = await compile(messageRecvProc);
  const self = makeMockSelf();
  const ring = messageRecvProc.worklet.messageRings[0]!;
  const ringTotalBytes = 12 + ring.capacity * ring.slotSize;
  const messageRingsBuffer = new SharedArrayBuffer(ringTotalBytes);
  messageRecvProc.worklet.initialize(self, {
    processorOptions: {
      wasm,
      messageRingsBuffer,
      messageRings: messageRecvProc.worklet.messageRings,
      messageRingSabOffsets: [0],
      transport: "sab",
      ingressAccessBuffer: new SharedArrayBuffer(8),
    },
  });
  const headerView = new Int32Array(messageRingsBuffer, 0, 3);
  // The inbound `slot` field rides the f32 wire — push 42.0 as f32 bits.
  const slotsView = new Float32Array(messageRingsBuffer, 12);
  slotsView[0] = 42;
  Atomics.store(headerView, 0, 1); // head = 1 (= pending message)

  // §5.5 consumer protocol requires an acquire-load of head before reading slot
  // data. In the SAB mirror, Atomics.load(head) must happen before the slot-bytes
  // copy (Uint8Array.set from sabView → wasmView); otherwise a concurrent producer
  // write can produce a torn read. The vitest spy invocationCallOrder is used to
  // compare the two call sites. The Uint8Array.prototype.set spy captures only the
  // message ring copy (audio I/O marshalling uses Float32Array, a different
  // prototype's set).
  const loadSpy = vi.spyOn(Atomics, "load");
  const setSpy = vi.spyOn(Uint8Array.prototype, "set");
  try {
    const inputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
    const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
    messageRecvProc.worklet.process(self, inputs, outputs, {});
  } finally {
    vi.restoreAllMocks();
  }

  // Verify that head was acquire-loaded and slot bytes were copied.
  expect(loadSpy.mock.invocationCallOrder.length).toBeGreaterThan(0);
  expect(setSpy.mock.invocationCallOrder.length).toBeGreaterThan(0);
  // §5.5: the first head acquire-load must precede the first slot copy.
  expect(loadSpy.mock.invocationCallOrder[0]!).toBeLessThan(setSpy.mock.invocationCallOrder[0]!);
});

test("message ring mirror: processor without messageRingsBuffer skips the message path entirely (= regression)", async () => {
  const { wasm } = await compile(monoGain);
  const self = makeMockSelf();
  monoGain.worklet.initialize(self, { processorOptions: { wasm } });
  const inputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.5)]];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  const parameters = { gain: new Float32Array([2]) };
  expect(() => monoGain.worklet.process(self, inputs, outputs, parameters)).not.toThrow();
});

// ─────────────────────────────────────────────────────────────────────────
// message ring postMessage path (= postMessage fallback). No messageRingsBuffer:
// main sends directly via port.postMessage; the worklet receives via
// self.port.onmessage, pushes into a queue, and injects into the WASM ring at
// the start of each process() call.
// ─────────────────────────────────────────────────────────────────────────

const messagePostProc = defineProcessor(() => {
  const out = audioOutput({ channels: 1, name: "out" });
  const captured = stateDecl.i32(0).expose({ name: "captured", publish: { rateFps: 30 } });
  const ctrl = event<{ slot: number }>({ from: "main", name: "ctrl", capacity: CAPACITY_16 });
  return {
    process: () => {
      ctrl.onReceive(({ slot }) => {
        // `slot` is a `number` field → `Node<'f32'>` on the wire; convert to the
        // i32 counter slot explicitly (the inbound number rides the f32 wire).
        captured.write(i32(slot));
      });
      forSample((i) => {
        out.ch(0).at(i).write(0);
      });
    },
  };
});

test("message inject (postMessage): initialize registers port.addEventListener and calls port.start", async () => {
  const { wasm } = await compile(messagePostProc);
  const self = makeMockSelf();
  messagePostProc.worklet.initialize(self, {
    processorOptions: {
      wasm,
      messageRings: messagePostProc.worklet.messageRings,
      messageRingSabOffsets: [0],
      transport: "postMessage",
    },
  });
  expect(self.port.__listeners.length).toBeGreaterThan(0);
  expect(self.port.__startCalled).toBe(true);
});

test("message inject (postMessage): firePortMessage pushes payload to queue; process drains it into WASM ring", async () => {
  const { wasm } = await compile(messagePostProc);
  const self = makeMockSelf();
  messagePostProc.worklet.initialize(self, {
    processorOptions: {
      wasm,
      messageRings: messagePostProc.worklet.messageRings,
      messageRingSabOffsets: [0],
      transport: "postMessage",
      // Also supply publish slots to verify the full action chain via captured's publish.
      publishSlots: messagePostProc.worklet.publishSlots,
    },
  });
  self.messages.length = 0;
  // Simulate main → worklet delivery.
  firePortMessage(self, { kind: "message", ringIndex: 0, payload: { slot: 42 } });
  // process injects the message into the WASM ring; onReceive calls captured.write(42);
  // at the end of the due quantum the publish path notifies main via port.postMessage.
  const inputs: Float32Array[][] = [];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  // publish at 30fps = 1600-sample period; 13 blocks trigger the due tick.
  for (let b = 0; b < 13; b++) {
    messagePostProc.worklet.process(self, inputs, outputs, {});
  }
  const publishMessages = self.messages.filter(
    (m): m is { kind: string; valueBits: number } =>
      typeof m === "object" && m !== null && (m as { kind?: unknown }).kind === "publish",
  );
  expect(publishMessages.length).toBeGreaterThan(0);
  expect(publishMessages[0]!.valueBits).toBe(42);
});

test("message inject (postMessage): malformed messages are dropped and never pushed to the queue", async () => {
  const { wasm } = await compile(messagePostProc);
  const self = makeMockSelf();
  messagePostProc.worklet.initialize(self, {
    processorOptions: {
      wasm,
      messageRings: messagePostProc.worklet.messageRings,
      messageRingSabOffsets: [0],
      transport: "postMessage",
      publishSlots: messagePostProc.worklet.publishSlots,
    },
  });
  self.messages.length = 0;
  // All of the following must be dropped: wrong kind, out-of-range ringIndex,
  // null payload, non-object payload, null data.
  firePortMessage(self, { kind: "other-kind", ringIndex: 0, payload: { slot: 1 } });
  firePortMessage(self, { kind: "message", ringIndex: 99, payload: { slot: 2 } });
  firePortMessage(self, { kind: "message", ringIndex: 0, payload: null });
  firePortMessage(self, { kind: "message", ringIndex: 0, payload: "non-object" });
  firePortMessage(self, null);
  firePortMessage(self, { kind: "message", ringIndex: "not-a-number", payload: { slot: 3 } });
  // Run process and confirm no publish fires (empty queue → no inject → captured stays 0).
  const inputs: Float32Array[][] = [];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  for (let b = 0; b < 13; b++) {
    messagePostProc.worklet.process(self, inputs, outputs, {});
  }
  const publishMessages = self.messages.filter(
    (m): m is { kind: string; valueBits: number } =>
      typeof m === "object" && m !== null && (m as { kind?: unknown }).kind === "publish",
  );
  // captured stays at its initial value 0, so all published valueBits must be 0.
  for (const m of publishMessages) expect(m.valueBits).toBe(0);
});

test("message inject (postMessage): capacity overflow triggers WASM drop-oldest and posts an overflow notification", async () => {
  const { wasm } = await compile(messagePostProc);
  const self = makeMockSelf();
  messagePostProc.worklet.initialize(self, {
    processorOptions: {
      wasm,
      messageRings: messagePostProc.worklet.messageRings,
      messageRingSabOffsets: [0],
      transport: "postMessage",
    },
  });
  self.messages.length = 0;
  // capacity 16: sending 17 messages triggers one drop-oldest.
  for (let i = 0; i < 17; i++) {
    firePortMessage(self, { kind: "message", ringIndex: 0, payload: { slot: i } });
  }
  const inputs: Float32Array[][] = [];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  messagePostProc.worklet.process(self, inputs, outputs, {});
  // Exactly one overflow notification must be posted at the end of the quantum.
  const overflowMessages = self.messages.filter(
    (m): m is { kind: string; ringIndex: number; overflowCount: number } =>
      typeof m === "object" && m !== null && (m as { kind?: unknown }).kind === "message-overflow",
  );
  expect(overflowMessages.length).toBe(1);
  expect(overflowMessages[0]!.ringIndex).toBe(0);
  expect(overflowMessages[0]!.overflowCount).toBe(1);
});

test("message overflow notify (postMessage): no overflow notification posted when overflow count is unchanged", async () => {
  const { wasm } = await compile(messagePostProc);
  const self = makeMockSelf();
  messagePostProc.worklet.initialize(self, {
    processorOptions: {
      wasm,
      messageRings: messagePostProc.worklet.messageRings,
      messageRingSabOffsets: [0],
      transport: "postMessage",
    },
  });
  self.messages.length = 0;
  // Push just one message: no overflow; after one quantum self.messages must
  // contain no "message-overflow" entry.
  firePortMessage(self, { kind: "message", ringIndex: 0, payload: { slot: 1 } });
  const inputs: Float32Array[][] = [];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  messagePostProc.worklet.process(self, inputs, outputs, {});
  // No additional push in the next quantum = overflow count unchanged.
  messagePostProc.worklet.process(self, inputs, outputs, {});
  const overflowMessages = self.messages.filter(
    (m): m is { kind: string } =>
      typeof m === "object" && m !== null && (m as { kind?: unknown }).kind === "message-overflow",
  );
  expect(overflowMessages.length).toBe(0);
});

test("message inject (postMessage): process does not allocate DataView per quantum (ring view pre-bound at init, §5.1 realtime safety)", async () => {
  const { wasm } = await compile(messagePostProc);
  const self = makeMockSelf();
  messagePostProc.worklet.initialize(self, {
    processorOptions: {
      wasm,
      messageRings: messagePostProc.worklet.messageRings,
      messageRingSabOffsets: [0],
      transport: "postMessage",
    },
  });

  // Pre-binding during init is allowed. The measurement target is per-quantum
  // allocation inside the audio-thread hot path (process()), so the DataView
  // constructor is hooked after init completes.
  const RealDataView = globalThis.DataView;
  let ctorCount = 0;
  globalThis.DataView = new Proxy(RealDataView, {
    construct(target, args, newTarget) {
      ctorCount++;
      return Reflect.construct(target, args, newTarget);
    },
  }) as typeof DataView;

  const inputs: Float32Array[][] = [];
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  try {
    // Inject a message every quantum to ensure the inject path (field writes via
    // ring view) is always exercised. The queue drains each process() call, so
    // a fresh push is needed before each quantum.
    for (let b = 0; b < 5; b++) {
      firePortMessage(self, { kind: "message", ringIndex: 0, payload: { slot: b } });
      messagePostProc.worklet.process(self, inputs, outputs, {});
    }
  } finally {
    globalThis.DataView = RealDataView;
  }

  // Zero DataView constructions inside process() — the message ring view is pre-bound once during init.
  expect(ctorCount).toBe(0);
});

test("message inject (postMessage): ingress queue is bounded by ring capacity (drop-oldest prevents unbounded audio-thread loop, §5.1)", async () => {
  const { wasm } = await compile(messagePostProc);
  const self = makeMockSelf();
  messagePostProc.worklet.initialize(self, {
    processorOptions: {
      wasm,
      messageRings: messagePostProc.worklet.messageRings,
      messageRingSabOffsets: [0],
      transport: "postMessage",
    },
  });
  const capacity = messagePostProc.worklet.messageRings[0]!.capacity;

  // Burst more messages than the ring capacity without interleaving process()
  // calls — simulating main posting more than ring capacity in a single quantum.
  // Without a bound, the queue grows to burst size and the `for (const payload of queue)`
  // loop in process() would scale linearly with the burst = unbounded loop on the
  // audio thread (00-foundations §5.1 invariant 2 violation).
  const burst = capacity + 8;
  for (let i = 0; i < burst; i++) {
    firePortMessage(self, { kind: "message", ringIndex: 0, payload: { slot: i } });
  }

  // White-box read of the module-private Symbol to inspect the ingress queue length.
  const stateKey = Object.getOwnPropertySymbols(self).find(
    (s) => s.description === "unworklet.workletState",
  );
  expect(stateKey).toBeDefined();
  const state = (self as unknown as Record<symbol, { messageQueueMirrors: unknown[][] }>)[
    stateKey!
  ]!;
  // Ingress queue must not exceed ring capacity (drop-oldest enforces the bound).
  expect(state.messageQueueMirrors[0]!.length).toBe(capacity);
});

test("no message/midi rings: a port message listener is still registered + started (= snapshot/restore is universal, `11-midi.md` §4.4 / `05-client.md` §2.6)", async () => {
  // snapshot / restore travel as port request-response and must work for every
  // processor — even one with no message / midi rings — so `initialize` always
  // wires one message listener + starts the port. (Earlier this was gated on
  // message/midi rings; the universal snapshot capability superseded that.)
  const { wasm } = await compile(monoGain);
  const self = makeMockSelf();
  monoGain.worklet.initialize(self, { processorOptions: { wasm } });
  expect(self.port.__listeners.length).toBe(1);
  expect(self.port.__startCalled).toBe(true);
});

test("fallback MIDI rejects malformed port traffic, bounds a burst, and ignores stale recycle acknowledgements", async () => {
  const processor = defineProcessor(() => {
    const input = event.midi({ from: "main", name: "in", capacity: CAPACITY_16 });
    const output = event.midi({ to: "main", name: "out", capacity: CAPACITY_16 });
    const audio = audioOutput({ channels: 1, name: "main" });
    const note = stateDecl.f32(0);
    return {
      process: () => {
        input.onEvent("noteOn", ({ note: incoming }) => note.write(f32(incoming)));
        output.emitIf(true, { type: "noteOn", channel: 0, note: 60, velocity: 100, atSample: 0 });
        forSample((i) => audio.ch(0).at(i).write(note.read()));
      },
    };
  });
  const { wasm } = await compile(processor);
  const self = makeMockSelf();
  const midiRings = processor.worklet.midiRings;
  processor.worklet.initialize(self, {
    processorOptions: { wasm, transport: "postMessage", midiRings },
  });
  const inIndex = midiRings.findIndex((ring) => ring.direction === "in");
  const outIndex = midiRings.findIndex((ring) => ring.direction === "out");
  for (const data of [
    { kind: "midi" },
    { kind: "midi", ringIndex: "0", item: {} },
    { kind: "midi", ringIndex: 99, item: {} },
    { kind: "midi", ringIndex: outIndex, item: {} },
    { kind: "midi", ringIndex: inIndex, item: null },
    { kind: "midi", ringIndex: inIndex, item: 7 },
  ])
    firePortMessage(self, data);
  for (let n = 0; n < 20; n++)
    firePortMessage(self, {
      kind: "midi",
      ringIndex: inIndex,
      item: { status: 0x90, data1: n, data2: 100, atSample: 0 },
    });
  firePortMessage(self, {
    kind: "egress-buffer",
    buffer: new ArrayBuffer(egressPoolBufferBytes([], midiRings)),
  });
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  processor.worklet.process(self, [], outputs, {});
  expect(outputs[0]![0]![0]).toBe(19);
  expect(self.messages).toContainEqual({
    kind: "midi-overflow",
    ringIndex: inIndex,
    overflowCount: 4,
  });
  const frame = postedEgressFrames(self)[0]!;
  firePortMessage(self, {
    kind: "egress-recycle",
    buffer: frame,
    midiTails: [null, ["x", 1], [outIndex], [99, 1], [inIndex, 1], [outIndex, 1], [outIndex, 0]],
  });
  self.messages.length = 0;
  processor.worklet.process(self, [], outputs, {});
  expect(outputs[0]![0]![0]).toBe(19);
  expect(
    self.messages.some((message) => (message as { kind?: string }).kind === "midi-overflow"),
  ).toBe(false);
  expect(postedEgressFrames(self)).toHaveLength(1);
});

test("snapshot restore reports unknown buffers and omitted persistent buffers without corrupting live data", async () => {
  const processor = defineProcessor(() => {
    const stored = stateDecl.buffer
      .expose({ name: "stored", snapshot: "persistent" })
      .f32({ size: 4 });
    const transient = stateDecl.buffer.named("scratch").f32({ size: 4 });
    const rate = param
      .f32({ default: 440, min: 20, max: 20000, automationRate: "k-rate" })
      .named("rate");
    const out = audioOutput({ channels: 1, name: "main" });
    return {
      process: () => {
        forSample((i) =>
          out
            .ch(0)
            .at(i)
            .write(stored.read(0).add(transient.read(0)).add(rate.at(i))),
        );
      },
    };
  });
  const { wasm } = await compile(processor);
  const self = makeMockSelf();
  processor.worklet.initialize(self, { processorOptions: { wasm } });
  firePortMessage(self, {
    kind: "restore",
    requestId: 1,
    slots: [
      { kind: "buffer", name: "unknown", type: "f32", data: new Uint8Array(16) },
      { kind: "param", name: "rate", type: "f32", data: new Uint8Array(4) },
      { kind: "param", name: "absent", type: "f32", data: new Uint8Array(4) },
    ],
  });
  expect(self.messages).toContainEqual({
    kind: "restore-done",
    requestId: 1,
    applied: ["rate"],
    skipped: ["unknown", "absent"],
    missing: ["stored"],
  });
  firePortMessage(self, { kind: "restore", requestId: 2, slots: false });
  expect(self.messages).toContainEqual({
    kind: "restore-done",
    requestId: 2,
    applied: [],
    skipped: [],
    missing: ["stored", "rate"],
  });
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  processor.worklet.process(self, [], outputs, {});
  expect(outputs[0]![0]![0]).toBe(440);
});

for (const omitted of ["start", "addEventListener"] as const) {
  test(`worklet boot accepts a minimal host port without ${omitted}`, async () => {
    const { wasm } = await compile(ioOnly);
    const self = makeMockSelf();
    Reflect.deleteProperty(self.port, omitted);
    ioOnly.worklet.initialize(self, { processorOptions: { wasm } });
    expect(self.messages).toContainEqual({ kind: "ready" });
    const inputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.25)]];
    const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
    expect(ioOnly.worklet.process(self, inputs, outputs, {})).toBe(true);
    expect(outputs[0]![0]![0]).toBe(0.25);
  });
}

test("fallback frames include only the event or MIDI rings that changed in a quantum", async () => {
  const processor = defineProcessor(() => {
    const phase = stateDecl.i32(0);
    const a = event<{ n: number }>({ to: "main", name: "a", capacity: CAPACITY_16 });
    const b = event<{ n: number }>({ to: "main", name: "b", capacity: CAPACITY_16 });
    const m = event.midi({ to: "main", name: "m", capacity: CAPACITY_16 });
    const quiet = event.midi({ to: "main", name: "quiet", capacity: CAPACITY_16 });
    return {
      process: () => {
        a.emitIf(phase.read().eq(0), { n: 1 });
        b.emitIf(phase.read().eq(1), { n: 2 });
        m.emitIf(phase.read().eq(2), {
          type: "noteOn",
          channel: 0,
          note: 60,
          velocity: 100,
          atSample: 0,
        });
        quiet.emitIf(false, { type: "noteOn", channel: 0, note: 61, velocity: 100, atSample: 0 });
        phase.write(phase.read().add(1));
      },
    };
  });
  const { wasm } = await compile(processor);
  const self = makeMockSelf();
  const eventRings = processor.worklet.eventRings;
  const midiRings = processor.worklet.midiRings;
  processor.worklet.initialize(self, {
    processorOptions: { wasm, transport: "postMessage", eventRings, midiRings },
  });
  for (let i = 0; i < 3; i++)
    firePortMessage(self, {
      kind: "egress-buffer",
      buffer: new ArrayBuffer(egressPoolBufferBytes(eventRings, midiRings)),
    });
  for (let q = 0; q < 4; q++) processor.worklet.process(self, [], [], {});
  const frames = postedEgressFrames(self).map((buffer) => new DataView(buffer));
  expect(
    frames.map((frame) => [
      frame.getUint32(0, true),
      frame.getUint32(4, true),
      frame.getUint32(8, true),
    ]),
  ).toEqual([
    [1, 0, 0],
    [1, 0, 1],
    [0, 1, 0],
  ]);
});

test("fallback MIDI pool starvation keeps the retained window and reports overwritten slots on recovery", async () => {
  const processor = defineProcessor(() => {
    const n = stateDecl.i32(0);
    const output = event.midi({ to: "main", name: "out", capacity: CAPACITY_16 });
    return {
      process: () => {
        output.emitIf(true, {
          type: "noteOn",
          channel: 0,
          note: n.read(),
          velocity: 100,
          atSample: 0,
        });
        n.write(n.read().add(1));
      },
    };
  });
  const { wasm } = await compile(processor);
  const self = makeMockSelf();
  const midiRings = processor.worklet.midiRings;
  processor.worklet.initialize(self, {
    processorOptions: { wasm, transport: "postMessage", midiRings },
  });
  for (let q = 0; q < 21; q++) processor.worklet.process(self, [], [], {});
  expect(postedEgressFrames(self)).toEqual([]);
  firePortMessage(self, {
    kind: "egress-buffer",
    buffer: new ArrayBuffer(egressPoolBufferBytes([], midiRings)),
  });
  const buffer = postedEgressFrames(self)[0]!;
  const frame = new DataView(buffer);
  expect(frame.getUint32(16, true)).toBe(16);
  expect(frame.getInt32(20, true)).toBe(5);
  expect(Array.from({ length: 16 }, (_, i) => frame.getUint8(28 + i * 8 + 1))).toEqual(
    Array.from({ length: 16 }, (_, i) => i + 5),
  );
  firePortMessage(self, { kind: "egress-recycle", buffer, midiTails: [[0, 21]] });
  self.messages.length = 0;
  processor.worklet.process(self, [], [], {});
  const next = new DataView(postedEgressFrames(self)[0]!);
  expect(next.getUint32(16, true)).toBe(1);
  expect(next.getInt32(20, true)).toBe(5);
  expect(next.getUint8(29)).toBe(21);
});

test("restore skips prototype-property names without abandoning other valid slots", async () => {
  const processor = defineProcessor(() => {
    const value = stateDecl.named("value").f32(1);
    const table = stateDecl.buffer.named("table").f32({ size: 4 });
    const out = audioOutput({ channels: 1, name: "main" });
    return {
      process: () =>
        forSample((i) =>
          out
            .ch(0)
            .at(i)
            .write(value.read().add(table.read(0))),
        ),
    };
  });
  const { wasm } = await compile(processor);
  const self = makeMockSelf();
  processor.worklet.initialize(self, { processorOptions: { wasm } });
  const data = new Uint8Array(new Float32Array([2]).buffer);
  firePortMessage(self, {
    kind: "restore",
    requestId: 1,
    slots: [
      { kind: "state", name: "constructor", type: "f32", data },
      { kind: "buffer", name: "__proto__", type: "f32", data: new Uint8Array(16) },
      { kind: "state", name: "value", type: "f32", data },
    ],
  });
  expect(self.messages).toContainEqual({
    kind: "restore-done",
    requestId: 1,
    applied: ["value"],
    skipped: ["constructor", "__proto__"],
    missing: [],
  });
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  processor.worklet.process(self, [], outputs, {});
  expect(outputs[0]![0]![0]).toBe(2);
});

for (const kind of ["message", "midi"] as const) {
  test(`an undequeued ${kind} ring accounts for overwrites across separate fallback quanta`, async () => {
    const processor = defineProcessor(() => {
      if (kind === "message")
        event<{ n: number }>({ from: "main", name: "in", capacity: CAPACITY_16 });
      else event.midi({ from: "main", name: "in", capacity: CAPACITY_16 });
      return { process: () => {} };
    });
    const { wasm } = await compile(processor);
    const self = makeMockSelf();
    processor.worklet.initialize(self, {
      processorOptions: {
        wasm,
        transport: "postMessage",
        messageRings: processor.worklet.messageRings,
        midiRings: processor.worklet.midiRings,
      },
    });
    for (let quantum = 0; quantum < 2; quantum++) {
      for (let n = 0; n < 16; n++) {
        firePortMessage(
          self,
          kind === "message"
            ? { kind, ringIndex: 0, payload: { n } }
            : { kind, ringIndex: 0, item: { status: 0x90, data1: n, data2: 100, atSample: 0 } },
        );
      }
      processor.worklet.process(self, [], [], {});
    }
    expect(self.messages).toContainEqual({
      kind: `${kind}-overflow`,
      ringIndex: 0,
      overflowCount: 16,
    });
    self.messages.length = 0;
    processor.worklet.process(self, [], [], {});
    expect(self.messages).toEqual([]);
  });
}

test("malformed typed-array and scalar message fields do not trap the audio processor", async () => {
  const processor = defineProcessor(() => {
    const input = event<{ samples: Float32Array; value: number }>({
      from: "main",
      name: "upload",
      payloadCapacity: 16,
    });
    const buffer = stateDecl.buffer.f32({ size: 4 });
    const scalar = stateDecl.f32(0);
    const out = audioOutput({ channels: 1, name: "main" });
    return {
      process: () => {
        input.onReceive(({ samples, value }) => {
          buffer.copyFrom(samples);
          scalar.write(value);
        });
        forSample((i) => out.ch(0).at(i).write(buffer.read(0).add(scalar.read())));
      },
    };
  });
  const { wasm } = await compile(processor);
  const self = makeMockSelf();
  processor.worklet.initialize(self, {
    processorOptions: {
      wasm,
      transport: "postMessage",
      messageRings: processor.worklet.messageRings,
    },
  });
  firePortMessage(self, {
    kind: "message",
    ringIndex: 0,
    payload: { samples: null, value: "invalid" },
  });
  const outputs = [[new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE)]];
  expect(processor.worklet.process(self, [], outputs, {})).toBe(true);
  expect(outputs[0]![0]!.every(Number.isFinite)).toBe(true);
  firePortMessage(self, {
    kind: "message",
    ringIndex: 0,
    payload: { samples: Float32Array.from([1, 2, 3, 4]), value: 0.5 },
  });
  expect(processor.worklet.process(self, [], outputs, {})).toBe(true);
  expect(outputs[0]![0]![0]).toBe(1.5);
});

for (const phase of ["before processing", "after processing", "after failure"] as const) {
  test(`shutdown releases worklet lifetime ${phase}`, async () => {
    const processor = defineProcessor(() => {
      const out = audioOutput({ name: "main", channels: 1 });
      return { process: () => forSample((i) => out.ch(0).at(i).write(1)) };
    });
    const { wasm } = await compile(processor);
    const self = makeMockSelf();
    processor.worklet.initialize(self, { processorOptions: { wasm } });
    if (phase !== "before processing") {
      const output = new Float32Array(phase === "after failure" ? 64 : 128);
      expect(processor.worklet.process(self, [], [[output]], {})).toBe(true);
    }
    firePortMessage(self, { kind: "shutdown" });
    for (let i = 0; i < 3; i++) {
      const output = new Float32Array(128).fill(7);
      expect(processor.worklet.process(self, [], [[output]], {})).toBe(false);
      expect(Array.from(output)).toEqual(Array(128).fill(0));
    }
  });
}

for (const failure of ["missing module", "invalid module"] as const) {
  test(`shutdown releases lifetime after ${failure} initialization failure`, () => {
    const self = makeMockSelf();
    monoGain.worklet.initialize(self, {
      processorOptions: failure === "missing module" ? {} : { module: {} as WebAssembly.Module },
    });
    expect(self.messages).toHaveLength(1);
    expect(self.messages[0]).toMatchObject({ kind: "init-error" });
    const output = new Float32Array(128).fill(7);
    expect(monoGain.worklet.process(self, [], [[output]], {})).toBe(true);
    expect(output.every((value) => value === 0)).toBe(true);
    firePortMessage(self, null);
    firePortMessage(self, { kind: "unrelated" });
    firePortMessage(self, { kind: "shutdown" });
    for (let quantum = 0; quantum < 3; quantum++) {
      output.fill(7);
      expect(monoGain.worklet.process(self, [], [[output]], {})).toBe(false);
      expect(output.every((value) => value === 0)).toBe(true);
    }
    expect(self.messages).toHaveLength(1);
    expect(self.port.__startCalled).toBe(true);
  });
}

for (const transport of ["sab", "postMessage"] as const) {
  test(`buffer-arrival publication respects transport and shutdown (${transport})`, async () => {
    const { wasm } = await compile(eventEmitProc);
    const self = makeMockSelf();
    const eventRings = eventEmitProc.worklet.eventRings;
    eventEmitProc.worklet.initialize(self, {
      processorOptions: {
        wasm,
        transport,
        eventRings,
        eventRingSabOffsets: [0],
      },
    });
    eventEmitProc.worklet.process(self, [[new Float32Array(128)]], [[new Float32Array(128)]], {});
    if (transport === "postMessage") firePortMessage(self, { kind: "shutdown" });
    firePortMessage(self, {
      kind: "egress-buffer",
      buffer: new ArrayBuffer(egressPoolBufferBytes(eventRings, [])),
    });
    expect(postedEgressFrames(self)).toEqual([]);
  });
}

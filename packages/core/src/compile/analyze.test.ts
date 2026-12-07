/**
 * Behavior of the static-analysis stage (= `03-compiler.md` §3,
 * the first internal module of the Q-D stage plan).
 *
 * Phase 3 = noop = returns `[]` only (= Layer 3 checks in the layered error
 * model are filled by subsequent phases; plan specifies "analyze is Phase 3 = noop").
 */

import { expect, test } from "vite-plus/test";

import { analyze, checkMemoryBudget, type DiagnosticEntry } from "./analyze.ts";
import type { AstNode, CapturedGraph } from "./ast.ts";

const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;

test.each(["bufferRead", "bufferReadInterpolated"] as const)(
  "type analysis visits expressions used as a %s position",
  (kind) => {
    const invalid: AstNode = {
      kind: "select",
      type: "i32",
      cond: { kind: "literal", type: "bool", value: 1 },
      ifTrue: { kind: "literal", type: "i32", value: 0 },
      ifFalse: { kind: "literal", type: "f32", value: 1 },
    };
    const read: AstNode =
      kind === "bufferRead"
        ? { kind, elementType: "f32", name: "samples", index: invalid }
        : { kind, elementType: "f32", name: "samples", pos: invalid };
    const graph: CapturedGraph = {
      declarations: [{ kind: "buffer", type: "f32", name: "samples", size: 4, userNamed: true }],
      statements: [read],
    };
    expect(analyze(graph)).toContainEqual(
      expect.objectContaining({
        id: "select-branch-type-mismatch",
        severity: "error",
      }),
    );
  },
);

test("sysex thru rejects a literal length that cannot fit its content chunk", () => {
  const graph: CapturedGraph = {
    declarations: [
      { kind: "midiInput", name: "input", capacity: 16 },
      { kind: "midiOutput", name: "output", capacity: 16 },
    ],
    statements: [
      {
        kind: "midiOnEvent",
        port: "input",
        eventType: "sysex",
        body: [
          {
            kind: "midiEmitIf",
            port: "output",
            eventType: "sysex",
            cond: { kind: "literal", type: "bool", value: 1 },
            atSample: { kind: "literal", type: "i32", value: 0 },
            sysexSourcePort: "input",
            sysexLength: { kind: "literal", type: "i32", value: 1021 },
          },
        ],
      },
    ],
  };
  expect(analyze(graph)).toContainEqual(
    expect.objectContaining({
      id: "sysex-emit-exceeds-chunk",
      severity: "error",
      message: expect.stringContaining("as a thru"),
    }),
  );
});

test("checkMemoryBudget: under 64 MiB produces no diagnostic", () => {
  expect(checkMemoryBudget(0)).toEqual([]);
  expect(checkMemoryBudget(64 * MIB)).toEqual([]);
  expect(checkMemoryBudget(10 * MIB)).toEqual([]);
});

test("checkMemoryBudget: over 64 MiB produces a warning (not an error)", () => {
  const diags = checkMemoryBudget(64 * MIB + 1);
  expect(diags).toHaveLength(1);
  expect(diags[0]!.id).toBe("memory-budget");
  expect(diags[0]!.severity).toBe("warning");
});

test("checkMemoryBudget: over the 4 GiB WASM32 ceiling produces an error", () => {
  const diags = checkMemoryBudget(4 * GIB + 1);
  expect(diags).toHaveLength(1);
  expect(diags[0]!.id).toBe("memory-budget");
  expect(diags[0]!.severity).toBe("error");
});

const emptyGraph: CapturedGraph = { declarations: [], statements: [] };

const populatedGraph: CapturedGraph = {
  declarations: [
    { kind: "audioInput", name: "main", channels: 2 },
    { kind: "audioOutput", name: "main", channels: 2 },
    {
      kind: "param",
      name: "gain",
      type: "f32",
      default: 1,
      min: 0,
      max: 4,
      automationRate: "a-rate",
    },
  ],
  statements: [{ kind: "forSample", stride: 1, body: [] }],
};

test("`analyze(emptyGraph)` returns an empty diagnostics array", () => {
  expect(analyze(emptyGraph)).toEqual([]);
});

test("`analyze(populatedGraph)` returns an empty diagnostics array (= Phase 3 noop)", () => {
  expect(analyze(populatedGraph)).toEqual([]);
});

// ─────────────────────────────────────────────────────────────────────────
// Q32-c: constant-truthy `emitIf` inside `forSample` = static-analysis error
// (`01-dsl.md` §4.1 + `decisions-log.md` Q32-c). stable ID = `constant-truthy-emitif`.
// ─────────────────────────────────────────────────────────────────────────

const constantTruthyEmitInForSample: CapturedGraph = {
  declarations: [
    {
      kind: "event",
      name: "peak",
      capacity: 256,
      payloadCapacity: undefined,
      fields: [{ name: "level", wireType: "f32" }],
    },
  ],
  statements: [
    {
      kind: "forSample",
      stride: 1,
      body: [
        {
          kind: "eventEmitIf",
          name: "peak",
          cond: { kind: "literal", type: "i32", value: 1 }, // truthy literal
          atSample: { kind: "loopCounter" },
          fields: [
            {
              name: "level",
              wireType: "f32",
              value: { kind: "literal", type: "f32", value: 0.5 },
            },
          ],
        },
      ],
    },
  ],
};

test("`analyze`: constant-truthy cond literal inside forSample produces an error diagnostic with a stable ID", () => {
  const diags = analyze(constantTruthyEmitInForSample);
  expect(diags).toHaveLength(1);
  expect(diags[0]).toMatchObject({
    id: "constant-truthy-emitif",
    severity: "error",
  });
  expect(diags[0]!.message).toMatch(/peak/);
});

// MIDI emit shares the same ringbuffer-saturation hazard: `midiOut.emitIf(true,
// ...)` at sample rate fills the MIDI ring in milliseconds, so `midiEmitIf` must
// be subject to the same constant-truthy guard as `event`.
const constantTruthyMidiEmitInForSample: CapturedGraph = {
  declarations: [{ kind: "midiOutput", name: "out", capacity: 256 }],
  statements: [
    {
      kind: "forSample",
      stride: 1,
      body: [
        {
          kind: "midiEmitIf",
          port: "out",
          eventType: "noteOn",
          cond: { kind: "literal", type: "i32", value: 1 }, // truthy literal
          atSample: { kind: "loopCounter" },
          channel: { kind: "literal", type: "i32", value: 0 },
          arg1: { kind: "literal", type: "i32", value: 60 },
          arg2: { kind: "literal", type: "i32", value: 100 },
        },
      ],
    },
  ],
};

test("`analyze`: constant-truthy midiEmitIf cond literal inside forSample produces an error with a stable ID", () => {
  const diags = analyze(constantTruthyMidiEmitInForSample);
  expect(diags).toHaveLength(1);
  expect(diags[0]).toMatchObject({
    id: "constant-truthy-emitif",
    severity: "error",
  });
  expect(diags[0]!.message).toMatch(/out/);
});

test("`analyze`: a sample loop inside forIndex loops is still checked for constant-truthy emits", () => {
  // forIndex runs its body once per index per call, so a forSample nested in it
  // still emits at sample rate — count times over.
  const sampleLoop = (graph: CapturedGraph): AstNode => graph.statements[0]!;
  const nested = (inner: AstNode): AstNode => ({
    kind: "forIndex",
    count: 2,
    depth: 0,
    body: [{ kind: "forIndex", count: 3, depth: 1, body: [inner] }],
  });
  for (const graph of [constantTruthyEmitInForSample, constantTruthyMidiEmitInForSample]) {
    const diags = analyze({ ...graph, statements: [nested(sampleLoop(graph))] });
    expect(diags.map((d) => d.id)).toEqual(["constant-truthy-emitif"]);
  }
});

test("`analyze`: a constant-truthy emit in a forIndex outside every sample loop produces no error", () => {
  // Once per index per call, like writing the emit `count` times at the top level.
  const emit = (constantTruthyEmitInForSample.statements[0] as { body: AstNode[] }).body[0]!;
  const diags = analyze({
    ...constantTruthyEmitInForSample,
    statements: [{ kind: "forIndex", count: 4, depth: 0, body: [emit] }],
  });
  expect(diags).toEqual([]);
});

test("`analyze`: constant-truthy midiEmitIf cond literal at per-block top level produces no error", () => {
  // A `midiEmitIf(true)` outside `forSample` (= handler / per-block top) is the
  // canonical 1:1 projection form and must not be rejected.
  const graph: CapturedGraph = {
    declarations: [{ kind: "midiOutput", name: "out", capacity: 256 }],
    statements: [
      {
        kind: "midiEmitIf",
        port: "out",
        eventType: "noteOn",
        cond: { kind: "literal", type: "i32", value: 1 },
        atSample: { kind: "literal", type: "i32", value: 0 },
        channel: { kind: "literal", type: "i32", value: 0 },
        arg1: { kind: "literal", type: "i32", value: 60 },
        arg2: { kind: "literal", type: "i32", value: 100 },
      },
    ],
  };
  expect(analyze(graph)).toEqual([]);
});

test("`analyze`: falsy (= 0) cond literal inside forSample produces no error", () => {
  // A falsy literal is normally folded away at graph-capture time, but even if
  // it survives to the AST, analyze must not error — unconditional "never fires"
  // cannot saturate the ringbuffer, so it is not a violation.
  const graph: CapturedGraph = {
    declarations: [
      {
        kind: "event",
        name: "peak",
        capacity: 256,
        payloadCapacity: undefined,
        fields: [{ name: "level", wireType: "f32" }],
      },
    ],
    statements: [
      {
        kind: "forSample",
        stride: 1,
        body: [
          {
            kind: "eventEmitIf",
            name: "peak",
            cond: { kind: "literal", type: "i32", value: 0 },
            atSample: { kind: "loopCounter" },
            fields: [
              {
                name: "level",
                wireType: "f32",
                value: { kind: "literal", type: "f32", value: 0.5 },
              },
            ],
          },
        ],
      },
    ],
  };
  expect(analyze(graph)).toEqual([]);
});

test("`analyze`: constant-truthy cond literal at per-block top level produces no error (canonical spelling)", () => {
  // `emitIf(true, payload)` at handler context / per-block top level is canonical
  // unconditional emission and must be accepted. The error is forSample-scoped only.
  const graph: CapturedGraph = {
    declarations: [
      {
        kind: "event",
        name: "peak",
        capacity: 256,
        payloadCapacity: undefined,
        fields: [{ name: "level", wireType: "f32" }],
      },
    ],
    statements: [
      {
        kind: "eventEmitIf",
        name: "peak",
        cond: { kind: "literal", type: "i32", value: 1 },
        atSample: { kind: "literal", type: "i32", value: 0 },
        fields: [
          {
            name: "level",
            wireType: "f32",
            value: { kind: "literal", type: "f32", value: 0.5 },
          },
        ],
      },
    ],
  };
  expect(analyze(graph)).toEqual([]);
});

test("`analyze`: non-literal cond (= stateLoad) inside forSample produces no error", () => {
  // A state-edge-gated cond is dynamic and must be accepted. Only a constant-truthy
  // literal inside forSample is rejected.
  const graph: CapturedGraph = {
    declarations: [
      { kind: "state", name: "gate", type: "bool", initial: false, userNamed: true },
      {
        kind: "event",
        name: "peak",
        capacity: 256,
        payloadCapacity: undefined,
        fields: [{ name: "level", wireType: "f32" }],
      },
    ],
    statements: [
      {
        kind: "forSample",
        stride: 1,
        body: [
          {
            kind: "eventEmitIf",
            name: "peak",
            cond: { kind: "stateLoad", type: "bool", name: "gate" },
            atSample: { kind: "loopCounter" },
            fields: [
              {
                name: "level",
                wireType: "f32",
                value: { kind: "literal", type: "f32", value: 0.5 },
              },
            ],
          },
        ],
      },
    ],
  };
  expect(analyze(graph)).toEqual([]);
});

test("`analyze`: scans all emits inside forSample and reports every violation", () => {
  const graph: CapturedGraph = {
    declarations: [
      {
        kind: "event",
        name: "a",
        capacity: 256,
        payloadCapacity: undefined,
        fields: [],
      },
      {
        kind: "event",
        name: "b",
        capacity: 256,
        payloadCapacity: undefined,
        fields: [],
      },
    ],
    statements: [
      {
        kind: "forSample",
        stride: 1,
        body: [
          {
            kind: "eventEmitIf",
            name: "a",
            cond: { kind: "literal", type: "i32", value: 1 },
            atSample: { kind: "loopCounter" },
            fields: [],
          },
          {
            kind: "eventEmitIf",
            name: "b",
            cond: { kind: "literal", type: "i32", value: 1 },
            atSample: { kind: "loopCounter" },
            fields: [],
          },
        ],
      },
    ],
  };
  const diags = analyze(graph);
  expect(diags).toHaveLength(2);
  expect(diags.every((d) => d.id === "constant-truthy-emitif")).toBe(true);
});

// ─────────────────────────────────────────────────────────────────────────
// Type walk: after multi-type lowering, i32 / f64 / i64 arithmetic is valid
// (the former non-f32-arithmetic guard has been removed). walkForTypeErrors
// rejects only select branches with mismatched types. That multi-type arithmetic
// passes compilation is covered as a black-box behavioral guarantee by
// `__tests__/behavior/multitype.test.ts`.
// ─────────────────────────────────────────────────────────────────────────

test("`analyze` returns no diagnostics for a valid f32 graph walked end-to-end", () => {
  const graph: CapturedGraph = {
    declarations: [
      { kind: "audioInput", name: "main", channels: 1 },
      { kind: "audioOutput", name: "main", channels: 1 },
      {
        kind: "param",
        name: "gain",
        type: "f32",
        default: 1,
        min: 0,
        max: 4,
        automationRate: "a-rate",
      },
    ],
    statements: [
      {
        kind: "forSample",
        stride: 1,
        body: [
          {
            kind: "audioOutWrite",
            portName: "main",
            channel: 0,
            offset: { kind: "loopCounter" },
            value: {
              kind: "mul",
              type: "f32",
              lhs: {
                kind: "audioInRead",
                portName: "main",
                channel: 0,
                offset: { kind: "loopCounter" },
              },
              rhs: { kind: "paramAt", paramName: "gain", offset: { kind: "loopCounter" } },
            },
          },
        ],
      },
    ],
  };
  expect(analyze(graph)).toEqual([]);
});

test("`analyze` flags select with mismatched branch types as select-branch-type-mismatch", () => {
  const graph: CapturedGraph = {
    declarations: [{ kind: "state", name: "x", type: "i32", initial: 0 }],
    statements: [
      {
        kind: "stateStore",
        type: "i32",
        name: "x",
        value: {
          kind: "select",
          type: "i32",
          cond: { kind: "literal", type: "i32", value: 1 },
          ifTrue: { kind: "stateLoad", type: "i32", name: "x" },
          ifFalse: { kind: "literal", type: "f32", value: 5 },
        },
      },
    ],
  };
  expect(analyze(graph).some((d) => d.id === "select-branch-type-mismatch")).toBe(true);
});

test("`analyze` does NOT flag select with matching f32 branches", () => {
  const graph: CapturedGraph = {
    declarations: [{ kind: "audioOutput", name: "main", channels: 1 }],
    statements: [
      {
        kind: "audioOutWrite",
        portName: "main",
        channel: 0,
        offset: { kind: "literal", type: "i32", value: 0 },
        value: {
          kind: "select",
          type: "f32",
          cond: { kind: "literal", type: "i32", value: 1 },
          ifTrue: { kind: "literal", type: "f32", value: 1 },
          ifFalse: { kind: "literal", type: "f32", value: 0 },
        },
      },
    ],
  };
  expect(analyze(graph).some((d) => d.id === "select-branch-type-mismatch")).toBe(false);
});

test("`analyze`: a buffer declaration carrying publish is rejected (backstop for hand-built graphs, issue #38)", () => {
  // The declaration factories already throw at capture; a graph built by hand
  // (or by external tooling) bypasses them, so analyze re-checks — the publish
  // pipeline is scalar-only and a published buffer would silently never reach
  // `node.state`.
  const graph: CapturedGraph = {
    declarations: [
      { kind: "audioOutput", name: "main", channels: 1 },
      {
        kind: "buffer",
        name: "scope",
        type: "f32",
        size: 8,
        userNamed: true,
        publish: { rateFps: 30 },
      } as never,
    ],
    statements: [],
  };
  const diags = analyze(graph);
  expect(diags.some((d) => d.id === "buffer-publish-unsupported" && d.severity === "error")).toBe(
    true,
  );
});

test("`analyze`: a SIMD lane op on a buffer holding fewer than four elements is rejected (backstop for hand-built graphs)", () => {
  // A lane window spans 4 elements, so a 2-element buffer has no in-bounds
  // offset — the emitted clamp saturates into an empty range and the 16-byte
  // access still crosses into the next region.
  const graph: CapturedGraph = {
    declarations: [
      { kind: "audioOutput", name: "main", channels: 1 },
      { kind: "buffer", name: "tiny", type: "f32", size: 2, userNamed: true } as never,
    ],
    statements: [
      {
        kind: "forSample",
        body: [
          {
            kind: "bufferStoreVec",
            name: "tiny",
            offset: { kind: "loopCounter" },
            value: { kind: "vecSplat", value: { kind: "literal", type: "f32", value: 1 } },
          },
        ],
      } as never,
    ],
  };
  const diags = analyze(graph);
  expect(diags.some((d) => d.id === "simd-buffer-too-small" && d.severity === "error")).toBe(true);
});

test("`analyze`: a SIMD lane op nested in a MIDI handler body is reached by the buffer-window check", () => {
  // Handler bodies are a separate statement list; a walker that only descends
  // into forSample would pass this graph through to emit.
  const graph: CapturedGraph = {
    declarations: [
      { kind: "audioOutput", name: "main", channels: 1 },
      { kind: "buffer", name: "tiny", type: "f32", size: 3, userNamed: true } as never,
    ],
    statements: [
      {
        kind: "midiOnEvent",
        port: "in",
        eventType: "noteOn",
        body: [
          {
            kind: "bufferStoreVec",
            name: "tiny",
            offset: { kind: "literal", type: "i32", value: 0 },
            value: { kind: "vecSplat", value: { kind: "literal", type: "f32", value: 1 } },
          },
        ],
      } as never,
    ],
  };
  expect(analyze(graph).some((d) => d.id === "simd-buffer-too-small")).toBe(true);
});

test("`analyze`: a small buffer never touched by a SIMD lane op is accepted", () => {
  // The rule is about the access, not the declaration — scalar read/write on a
  // 2-element buffer is in bounds and stays legal.
  const graph: CapturedGraph = {
    declarations: [
      { kind: "audioOutput", name: "main", channels: 1 },
      { kind: "buffer", name: "tiny", type: "f32", size: 2, userNamed: true } as never,
    ],
    statements: [
      {
        kind: "forSample",
        body: [
          {
            kind: "bufferWrite",
            elementType: "f32",
            name: "tiny",
            index: { kind: "literal", type: "i32", value: 0 },
            value: { kind: "literal", type: "f32", value: 1 },
          },
        ],
      } as never,
    ],
  };
  expect(analyze(graph).some((d) => d.id === "simd-buffer-too-small")).toBe(false);
});

test("`analyze`: a sysex emit whose literal length exceeds the content chunk is rejected at compile", () => {
  // The sysex content chunk holds perChunk-4 = 1020 payload bytes. An emit
  // asking for more could never ship whole — shipping the prefix would deliver
  // a corrupt sysex (no 0xF7 terminator), so a length known at build time is a
  // build error, not a runtime drop.
  const graph: CapturedGraph = {
    declarations: [
      { kind: "audioOutput", name: "main", channels: 1 },
      { kind: "midiOutput", name: "mo", capacity: 256 },
      { kind: "buffer", name: "big", type: "u8", size: 2048, userNamed: true },
    ] as never[],
    statements: [
      {
        kind: "midiEmitIf",
        port: "mo",
        eventType: "sysex",
        cond: { kind: "stateLoad", name: "g", type: "bool" },
        sysexBufferName: "big",
        sysexLength: { kind: "literal", type: "i32", value: 2048 },
        fields: [],
      } as never,
    ],
  };
  const diags = analyze(graph);
  expect(diags.some((d) => d.id === "sysex-emit-exceeds-chunk" && d.severity === "error")).toBe(
    true,
  );
});

test("`analyze`: a large scratch buffer emitting a prefix that fits the chunk is accepted", () => {
  // The emitted length decides whether a message can leave whole. A reusable
  // buffer bigger than the chunk is fine as long as the emit selects a prefix
  // that fits — rejecting it would ban the buffer for every other use too.
  const graph: CapturedGraph = {
    declarations: [
      { kind: "audioOutput", name: "main", channels: 1 },
      { kind: "midiOutput", name: "mo", capacity: 256 },
      { kind: "buffer", name: "scratch", type: "u8", size: 2048, userNamed: true },
    ] as never[],
    statements: [
      {
        kind: "midiEmitIf",
        port: "mo",
        eventType: "sysex",
        cond: { kind: "stateLoad", name: "g", type: "bool" },
        sysexBufferName: "scratch",
        sysexLength: { kind: "literal", type: "i32", value: 100 },
        fields: [],
      } as never,
    ],
  };
  expect(analyze(graph).some((d) => d.id === "sysex-emit-exceeds-chunk")).toBe(false);
});

test("`analyze`: a sysex emit reading past its own source buffer is rejected at compile", () => {
  // 64 bytes requested out of a 16-byte buffer: the extra bytes would be the
  // neighboring region's, so the emit is refused even though 64 < 1020.
  const graph: CapturedGraph = {
    declarations: [
      { kind: "audioOutput", name: "main", channels: 1 },
      { kind: "midiOutput", name: "mo", capacity: 256 },
      { kind: "buffer", name: "small", type: "u8", size: 16, userNamed: true },
    ] as never[],
    statements: [
      {
        kind: "midiEmitIf",
        port: "mo",
        eventType: "sysex",
        cond: { kind: "stateLoad", name: "g", type: "bool" },
        sysexBufferName: "small",
        sysexLength: { kind: "literal", type: "i32", value: 64 },
        fields: [],
      } as never,
    ],
  };
  expect(analyze(graph).some((d) => d.id === "sysex-emit-exceeds-chunk")).toBe(true);
});

// A message field read reused across nested products: one node object, reached
// along 2^levels paths from the statement that stores it.
function nestedFieldProducts(levels: number): { graph: CapturedGraph; reads: () => number } {
  let count = 0;
  const field: AstNode = {
    kind: "messageFieldRead",
    name: "ctrl",
    field: "value",
    wireType: "f32",
  };
  const base = { kind: "add", type: "f32", rhs: { kind: "literal", type: "f32", value: 0 } };
  Object.defineProperty(base, "lhs", {
    enumerable: true,
    get: () => {
      count++;
      return field;
    },
  });
  let value = base as AstNode;
  for (let n = 0; n < levels; n++) value = { kind: "mul", type: "f32", lhs: value, rhs: value };
  const graph: CapturedGraph = {
    declarations: [
      { kind: "state", name: "s", type: "f32", initial: 0 },
      // Smaller than a SIMD window, so the SIMD fit check walks every expression.
      { kind: "buffer", name: "tiny", type: "f32", size: 2 },
      { kind: "message", name: "ctrl", capacity: 16, fields: [{ name: "value", wireType: "f32" }] },
    ],
    statements: [
      {
        kind: "messageOnReceive",
        name: "ctrl",
        body: [{ kind: "stateStore", type: "f32", name: "s", value }],
      },
    ],
  };
  return { graph, reads: () => count };
}

test("`analyze` reads below nested reuse a fixed number of times, whatever its depth", () => {
  const reads = (levels: number): number => {
    const nested = nestedFieldProducts(levels);
    expect(analyze(nested.graph)).toEqual([]);
    return nested.reads();
  };
  expect(reads(16)).toBe(reads(2));
});

test("`analyze` reports a field read once outside its handler, also when the handler reads the same node", () => {
  const field: AstNode = {
    kind: "messageFieldRead",
    name: "ctrl",
    field: "value",
    wireType: "f32",
  };
  const squared: AstNode = { kind: "mul", type: "f32", lhs: field, rhs: field };
  const graph: CapturedGraph = {
    declarations: [
      { kind: "audioOutput", name: "main", channels: 1 },
      { kind: "state", name: "s", type: "f32", initial: 0 },
      { kind: "message", name: "ctrl", capacity: 16, fields: [{ name: "value", wireType: "f32" }] },
    ],
    statements: [
      {
        kind: "messageOnReceive",
        name: "ctrl",
        body: [{ kind: "stateStore", type: "f32", name: "s", value: squared }],
      },
      {
        kind: "forSample",
        stride: 1,
        body: [
          {
            kind: "audioOutWrite",
            portName: "main",
            channel: 0,
            offset: { kind: "loopCounter" },
            value: squared,
          },
        ],
      },
    ],
  };
  expect(analyze(graph).filter((d) => d.id === "handler-field-escape")).toHaveLength(1);
});

// handler-outer-read: handlers drain before the rest of `process`, so a temp
// assigned outside a handler body is still unset when the handler reads it.
const outerReadDecls: CapturedGraph["declarations"] = [
  { kind: "state", name: "count", type: "f32", initial: 10 },
  { kind: "message", name: "bump", capacity: 16, fields: [] },
  { kind: "midiInput", name: "keys", capacity: 16 },
];
const readCount = (tempId: number): AstNode => ({
  kind: "tempAssign",
  tempId,
  valueType: "f32",
  value: { kind: "stateLoad", type: "f32", name: "count" },
});
const ref = (tempId: number): AstNode => ({ kind: "tempRef", tempId, type: "f32" });
const storeCount = (value: AstNode): AstNode => ({
  kind: "stateStore",
  type: "f32",
  name: "count",
  value: { kind: "add", type: "f32", lhs: value, rhs: { kind: "literal", type: "f32", value: 1 } },
});
const outerReads = (graph: CapturedGraph): DiagnosticEntry[] =>
  analyze(graph).filter((d) => d.id === "handler-outer-read");

test.each([
  ["message", (body: AstNode[]): AstNode => ({ kind: "messageOnReceive", name: "bump", body })],
  [
    "midi",
    (body: AstNode[]): AstNode => ({ kind: "midiOnEvent", port: "keys", eventType: "cc", body }),
  ],
] as const)(
  "`analyze` rejects a %s handler that reads a value read before it in process",
  (_label, handler) => {
    const graph: CapturedGraph = {
      declarations: outerReadDecls,
      statements: [readCount(0), handler([storeCount(ref(0))])],
    };
    expect(outerReads(graph)).toEqual([
      expect.objectContaining({
        severity: "error",
        message: expect.stringMatching(
          /read outside the handler[\s\S]*stable ID 'handler-outer-read'/,
        ),
      }),
    ]);
  },
);

test("`analyze` accepts a handler that reads its own values, including in a nested loop", () => {
  const graph: CapturedGraph = {
    declarations: outerReadDecls,
    statements: [
      {
        kind: "messageOnReceive",
        name: "bump",
        body: [
          readCount(0),
          storeCount(ref(0)),
          { kind: "forIndex", count: 2, depth: 0, body: [readCount(1), storeCount(ref(1))] },
        ],
      },
      readCount(2),
      storeCount(ref(2)),
    ],
  };
  expect(outerReads(graph)).toEqual([]);
});

test("`analyze` rejects a value read in one handler and used in another", () => {
  const graph: CapturedGraph = {
    declarations: outerReadDecls,
    statements: [
      { kind: "messageOnReceive", name: "bump", body: [readCount(0)] },
      {
        kind: "midiOnEvent",
        port: "keys",
        eventType: "cc",
        body: [{ kind: "forIndex", count: 2, depth: 0, body: [storeCount(ref(0))] }],
      },
    ],
  };
  expect(outerReads(graph)).toHaveLength(1);
});

test("`analyze` reports an outer read once per handler, however often the handler reuses it", () => {
  const shared: AstNode = { kind: "mul", type: "f32", lhs: ref(0), rhs: ref(0) };
  const graph: CapturedGraph = {
    declarations: outerReadDecls,
    statements: [
      readCount(0),
      readCount(1),
      {
        kind: "messageOnReceive",
        name: "bump",
        body: [storeCount(shared), storeCount(shared), storeCount(ref(1))],
      },
    ],
  };
  expect(outerReads(graph)).toHaveLength(1);
});
